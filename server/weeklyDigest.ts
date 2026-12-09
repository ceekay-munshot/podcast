import type { Episode, Podcast, Summary, WeeklySummary } from '../src/lib/types'
import { PODCASTS } from '../src/lib/mock-data'
import { assembleWeekly, buildCitations, buildWeeklySources, hashKey, mergeWeeklyAi } from '../src/lib/weeklyAssemble'
import { weeklyBriefEmailParts, bytesToBase64, sendInOrder, validMessageId, type EmailAttachment, type EmailPart, type EmailResult } from '../src/lib/email'
import { weeklyReportFilename } from '../src/lib/reportName'
import { hasLlmKey, redactSecrets, summarizeEpisode, synthesizeWeekly, type SummarizeConfig } from './summarize'
import type { KVNamespace, SummaryStore } from './summaryStore'
import type { SubscriberStore } from './subscriberStore'

// ─────────────────────────────────────────────────────────────────────────────
// The Monday weekly-digest job — runtime-agnostic (Vite dev middleware AND the
// Cloudflare Pages Function are thin wrappers). It builds ONE shared edition from
// the curated shows' episodes that are (a) summarised and (b) published in the
// last 7 days, renders it as a designed HTML email, and sends it to every
// subscriber. No browser needed: the digest is assembled entirely server-side
// from the deterministic engine (weeklyAssemble.ts) + the shared summary cache,
// so it never depends on anyone having opened the app this week.
//
// AUTO-PROCESSING: `processPendingBatch` runs on EVERY cron tick, not just the send,
// summarising a bounded batch of the week's pending episodes into the shared cache.
// Its episode universe is supplied by the caller — the cron passes the seed sources
// plus every user-added channel on the stored rosters (see getAllEpisodes), so a show
// added from Discover auto-processes like a built-in one.
//
// PRE-SEND BACKFILL: before assembling, the job makes sure every subscribed channel
// that published this week is represented. If nobody processed a channel's latest
// episode (so the brief would go out empty or thin), it summarises one episode per
// uncovered channel inline (pickBackfillTargets + makeEpisodeProcessor), writing the
// result to the shared cache so the app reuses it. This is the guarantee that the
// Monday email always carries real, freshly-processed content.
//
// Triggered over HTTP by a scheduled GitHub Actions workflow (Cloudflare Pages
// can't run cron itself), guarded by a shared CRON_SECRET.
// ─────────────────────────────────────────────────────────────────────────────

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** Constant-time-ish bearer check against the configured secret. No secret
 *  configured → always unauthorized (fail closed), so a misconfig can't open it. */
export function checkCronAuth(authHeader: string | null | undefined, secret: string | undefined): boolean {
  if (!secret) return false
  const m = /^Bearer\s+(.+)$/i.exec((authHeader ?? '').trim())
  return !!m && m[1] === secret
}

/** Episodes that belong in THIS week's edition: ready (summarised) and published
 *  within the last 7 days of `now`. */
export function readyThisWeek(episodes: Episode[], now: number): Episode[] {
  const cutoff = now - WEEK_MS
  return episodes.filter((e) => e.status === 'ready' && e.summary && +new Date(e.publishedAt) >= cutoff)
}

/** Pre-send backfill targets: ONE episode per channel that has no ready episode in
 *  this week's window yet but DOES have a recent, summarisable one waiting. Picks
 *  the most recent pending episode per show, so every channel that published this
 *  week contributes at least one episode to the brief — this is what stops the
 *  Monday digest going out empty when nobody opened the app all week. Channels with
 *  nothing published this week (nothing to summarise) are correctly left out. */
export function pickBackfillTargets(episodes: Episode[], now: number): Episode[] {
  const cutoff = now - WEEK_MS
  const inWindow = (e: Episode): boolean => +new Date(e.publishedAt) >= cutoff
  // Channels already represented in this week's edition need no backfill.
  const covered = new Set(episodes.filter((e) => e.status === 'ready' && e.summary && inWindow(e)).map((e) => e.podcastId))
  const best = new Map<string, Episode>()
  for (const e of episodes) {
    if (covered.has(e.podcastId)) continue
    if (e.status === 'ready' && e.summary) continue // already processed, just out of window — don't redo it
    if (!inWindow(e)) continue
    // Needs real source material to summarise from (free feed transcript, audio, or
    // show-notes); skip contentless items rather than spend a call on an empty prompt.
    if (!e.transcriptUrl && !e.audioUrl && !(e.notes && e.notes.trim())) continue
    const cur = best.get(e.podcastId)
    if (!cur || +new Date(e.publishedAt) > +new Date(cur.publishedAt)) best.set(e.podcastId, e)
  }
  return [...best.values()]
}

/** ALL pending (not-yet-summarised) episodes published in this week's window that
 *  have source material — the full set the auto-processor chips through so the whole
 *  week is ready by send time, vs `pickBackfillTargets`' one-per-channel floor.
 *  Newest first, so the freshest episodes are summarised first. */
export function pickPendingThisWeek(episodes: Episode[], now: number): Episode[] {
  const cutoff = now - WEEK_MS
  return episodes
    .filter(
      (e) =>
        e.status !== 'ready' &&
        !e.summary &&
        +new Date(e.publishedAt) >= cutoff &&
        (!!e.transcriptUrl || !!e.audioUrl || !!(e.notes && e.notes.trim())),
    )
    .sort((a, b) => +new Date(b.publishedAt) - +new Date(a.publishedAt))
}

/** Default backfill processor, derived from the digest's LLM config: summarise one
 *  episode through the real engine and return its summary, writing the full result
 *  to the shared store so the app and later runs reuse it. Returns undefined when no
 *  LLM key is configured (backfill then no-ops).
 *
 *  Transcription keys are intentionally NOT required here: the digest uses the free
 *  publisher transcript when the feed carries one, else the show-notes — keeping the
 *  Monday run fast and bounded instead of transcribing a dozen full episodes inline.
 *
 *  `resolveShow` names shows PODCASTS doesn't know — the user-added channels the
 *  auto-processor now covers. Without it their prompts would carry a raw podcastId
 *  as the show name, which is exactly the context the summariser leans on. */
export function makeEpisodeProcessor(
  cfg: SummarizeConfig | undefined,
  resolveShow?: (podcastId: string) => string | undefined,
): ((ep: Episode) => Promise<Summary | null>) | undefined {
  if (!cfg || !hasLlmKey(cfg)) return undefined
  return async (ep) => {
    const show = PODCASTS.find((p) => p.id === ep.podcastId)?.title ?? resolveShow?.(ep.podcastId) ?? ep.podcastId
    const res = await summarizeEpisode(
      { id: ep.id, title: ep.title, show, notes: ep.notes, transcriptUrl: ep.transcriptUrl, audioUrl: ep.audioUrl },
      cfg,
    )
    return res.summary
  }
}

export interface DigestDeps {
  /** Source of the curated shows' episodes (summaries overlaid) — getLiveEpisodes. */
  getEpisodes: (store?: SummaryStore) => Promise<Episode[]>
  summaryStore?: SummaryStore
  subscriberStore: SubscriberStore | null
  /** Sends one email; returns whether it went out. Injected so tests don't hit the wire. */
  sendEmail: (msg: { email: string; subject: string; html: string; attachments?: EmailAttachment[]; inReplyTo?: string }) => Promise<EmailResult>
  /** LLM config for the cross-episode synthesis. When present (a key is set), the
   *  emailed edition gets the SAME Guidepoint AI layer as the on-screen one; absent,
   *  it falls back to the deterministic base. */
  summarizeConfig?: SummarizeConfig
  /** Render the weekly edition to PDF bytes (jsPDF). Optional — paired with
   *  storePdf; when either is absent or throws, the brief sends without a link. */
  generatePdf?: (weekly: WeeklySummary, episodeById: (id: string) => Episode | undefined, podcastById: (id: string) => Podcast | undefined) => Promise<ArrayBuffer>
  /** Store the rendered PDF and return its hosted URL (the brief's download link).
   *  `downloadName` is the filename the link should save as (e.g. the dated brand name). */
  storePdf?: (bytes: ArrayBuffer, downloadName?: string) => Promise<string>
  /** Attach the rendered PDF to each email (in ADDITION to the hosted link). Gated so
   *  it only turns on once the send endpoint supports attachments (EMAIL_ATTACHMENTS).
   *  Requires `generatePdf`; a render failure silently falls back to the link only. */
  attachPdf?: boolean
  /** Summarise one not-yet-processed episode and return its summary (writing it to
   *  the shared store). Powers the pre-send backfill. Injected so tests don't hit the
   *  wire; in production it is derived from `summarizeConfig` when omitted. */
  processEpisode?: (ep: Episode) => Promise<Summary | null>
  /** Show title for a podcastId PODCASTS doesn't carry — i.e. a user-added channel.
   *  Only used to name the show in the summariser prompt. */
  resolveShow?: (podcastId: string) => string | undefined
  /** Pause before re-sending a refused later part of a split brief (default 1s). */
  retryDelayMs?: number
  /** Where a send that stopped part-way records what each reader is still owed, for
   *  `resumeOwedParts` on the next tick. Absent → a partial delivery is only reported. */
  pendingStore?: PendingDeliveryStore
  /** Overridable clock for tests. */
  now?: number
}

export interface DigestReport {
  ok: boolean
  sent: number
  failed: number
  recipients: number
  rangeLabel?: string
  episodeCount?: number
  /** Episodes processed inline by the pre-send backfill (0 when none was needed). */
  backfilled?: number
  /** Emails per recipient — >1 when a long edition was split to stay under Gmail's clip. */
  parts?: number
  /** Recipients who got some parts but not all — saved for the next tick to finish. */
  owed?: number
  /** Set when nothing was sent: 'no_ready_episodes' | 'no_subscribers'. */
  skipped?: string
}

/** What one auto-processing tick did. `skipped`/`failed` exist so a BROKEN processor
 *  can never look like an idle one: with only counts, a revoked LLM key reported
 *  `{processed: 0}` forever — identical to "nothing was pending" — and auto-processing
 *  could stay dead indefinitely with nothing anywhere saying so. The cron workflow
 *  reads these and raises an annotation. */
export interface BatchReport {
  processed: number
  remaining: number
  /** Why no work happened when some was available. Absent on a healthy tick,
   *  INCLUDING one that simply had nothing pending.
   *   • 'no_llm_key'   — no summariser is configured. Nothing will EVER process; needs a human.
   *   • 'budget_spent' — the wall-clock budget ran out mid-batch. Normal; the next tick continues. */
  skipped?: 'no_llm_key' | 'budget_spent'
  /** Episodes the summariser threw on or returned nothing for. Present only when
   *  non-zero: `failed` high with `processed` 0 means the provider itself is down. */
  failed?: number
  /** When `failed` > 0, the distinct failure reasons and how many episodes hit each
   *  (each truncated). This is what turns a bare "10 failed" into an actionable cause
   *  — e.g. `{ "openai 401: invalid api key": 10 }` or `{ "openai 404: model ... does
   *  not exist": 10 }` — instead of a silent count. The cron logs it and raises it as
   *  a GitHub annotation, so a down provider or a bad key/model can never go unseen. */
  failureReasons?: Record<string, number>
}

/** Auto-processor: summarise up to `limit` of THIS WEEK's pending episodes (writing
 *  each to the shared store), bounded by `budgetMs` of wall-clock so a single cron
 *  tick never runs long. The cron calls this every tick, so the week's backlog clears
 *  steadily before the Monday send — sustainable (no burst), and bounded (no timeout).
 *  No-op without an LLM key, and says so. */
export async function processPendingBatch(
  deps: Pick<DigestDeps, 'getEpisodes' | 'summaryStore' | 'summarizeConfig' | 'processEpisode' | 'resolveShow' | 'now'>,
  opts: { limit?: number; budgetMs?: number } = {},
): Promise<BatchReport> {
  const now = deps.now ?? Date.now()
  const limit = opts.limit ?? 5
  const budgetMs = opts.budgetMs ?? 75_000
  const processEpisode = deps.processEpisode ?? makeEpisodeProcessor(deps.summarizeConfig, deps.resolveShow)
  const pending = pickPendingThisWeek(await deps.getEpisodes(deps.summaryStore), now)
  // Reported even when nothing is pending: a missing key is worth surfacing on a quiet
  // tick, not only once a backlog has already built up unprocessed.
  if (!processEpisode) return { processed: 0, remaining: pending.length, skipped: 'no_llm_key' }
  if (!pending.length) return { processed: 0, remaining: 0 }
  const start = Date.now()
  let processed = 0
  let failed = 0
  let budgetSpent = false
  // Capture WHY each episode failed, not just that it did. The summariser throws a
  // descriptive error on a provider fault (e.g. `openai 401: ...`, `openai 404: model
  // ... does not exist`), but it used to be swallowed by a bare `catch {}` — which is
  // exactly why the weekly brief went quiet for weeks with nothing saying the cause.
  const reasons: Record<string, number> = {}
  const noteReason = (reason: string) => {
    const key = redactSecrets(reason).replace(/\s+/g, ' ').trim().slice(0, 180) || 'unknown error'
    reasons[key] = (reasons[key] ?? 0) + 1
  }
  for (const ep of pending.slice(0, limit)) {
    if (Date.now() - start > budgetMs) {
      budgetSpent = true
      break
    }
    try {
      if (await processEpisode(ep)) processed++
      else {
        failed++ // returned no summary — counts as a failure, not a silent skip
        noteReason('summariser returned no summary')
      }
    } catch (e) {
      failed++ // one episode's failure is isolated — keep going
      noteReason(e instanceof Error ? e.message : String(e))
    }
  }
  return {
    processed,
    remaining: Math.max(0, pending.length - processed),
    ...(budgetSpent ? { skipped: 'budget_spent' as const } : {}),
    ...(failed ? { failed } : {}),
    ...(failed ? { failureReasons: reasons } : {}),
  }
}

// ── Finishing a split brief that stopped part-way ───────────────────────────
// A split edition is several emails, so a send can stop after Part 1 with the rest
// undelivered. The schedule marker still claims the week (re-running the whole send
// would re-mail everyone who already has it), so what each such reader is still owed
// is saved instead, together with the exact parts sent — the edition can change
// between ticks, and Part 2 of a re-render needn't follow on from Part 1 — and every
// following tick sends them the rest. It resumes from the first part not confirmed
// delivered, so a part whose response was lost can arrive twice: a rare duplicate
// beats a reader stuck with half the brief.

/** A reader and the index of the first part they still need. */
export interface OwedParts {
  email: string
  next: number
  threadMessageId?: string
}
export interface PendingDelivery {
  parts: EmailPart[]
  attachments?: EmailAttachment[]
  owed: OwedParts[]
  /** Ticks already spent resuming; given up after MAX_RESUME_TICKS. */
  tries: number
  /** Marks the GitHub delivery journal (committed atomically with the schedule marker,
   *  so a runner restart never loses a reader's parts mid-tick). Retained for back-compat
   *  of stored records; it no longer extends retention past MAX_RESUME_TICKS — doing so
   *  wedged the weekly send permanently when a split edition stalled. */
  durable?: boolean
}
export interface PendingDeliveryStore {
  get(): Promise<PendingDelivery | null>
  /** `null` clears it. */
  put(p: PendingDelivery | null): Promise<void>
}

/** Resume attempts before a still-failing remainder is given up (~3h of 30-min ticks). */
export const MAX_RESUME_TICKS = 6
export const PENDING_DELIVERY_KEY = 'weekly:pending-delivery:v1'

/** Workers KV backend. A day's TTL so a stale remainder can never reach next week. */
export function kvPendingDeliveryStore(kv: KVNamespace): PendingDeliveryStore {
  return {
    async get() {
      try {
        const p = (await kv.get(PENDING_DELIVERY_KEY, 'json')) as PendingDelivery | null
        return p && Array.isArray(p.owed) && Array.isArray(p.parts) ? p : null
      } catch {
        return null
      }
    },
    async put(p) {
      // KV here has no delete; an expiring `null` reads back as "nothing pending".
      await kv.put(PENDING_DELIVERY_KEY, JSON.stringify(p), { expirationTtl: p ? 86_400 : 60 })
    },
  }
}

function partMessages(parts: EmailPart[], email: string, attachments?: EmailAttachment[]) {
  return parts.map((p) => ({ email, subject: p.subject, html: p.html, ...(attachments ? { attachments } : {}) }))
}

/** Recipients mailed at once. Each one's parts still go strictly in order; independent
 *  recipients overlap so a split edition (up to 8 emails each) fits the cron's deadline. */
const SEND_CONCURRENCY = 4

/** Run `fn` over `items` with at most `limit` in flight. */
async function forEachPooled<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) await fn(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** Send every reader a previous tick left part-way the rest of that SAME edition. The
 *  cron calls this on every tick; null when nothing is pending. Never throws. */
export async function resumeOwedParts(
  deps: Pick<DigestDeps, 'sendEmail' | 'retryDelayMs'> & { pendingStore: PendingDeliveryStore },
): Promise<{ delivered: number; owed: number } | null> {
  const p = await deps.pendingStore.get().catch(() => null)
  if (!p?.owed.length) return null
  const still: OwedParts[] = []
  await forEachPooled(p.owed, SEND_CONCURRENCY, async (o) => {
    // An old remainder without its original Message-ID cannot be safely threaded.
    // Keep the bounded expiry, but never start a new conversation for later parts.
    if (o.next > 0 && !validMessageId(o.threadMessageId)) { still.push(o); return }
    const res = await sendInOrder(partMessages(p.parts.slice(o.next), o.email, p.attachments), deps.sendEmail, { retryDelayMs: deps.retryDelayMs, threadMessageId: o.threadMessageId })
    if (!res.ok) still.push({ email: o.email, next: o.next + res.sent, threadMessageId: res.threadMessageId ?? o.threadMessageId })
  })
  const tries = p.tries + 1
  // Give up a still-failing remainder after MAX_RESUME_TICKS (~3h) on EVERY backend —
  // the durable GitHub journal included. Retaining a durable record forever (the old
  // `p.durable ||` that used to be here) turned one interrupted split-send into a
  // permanent wedge: the owed parts never cleared, so every tick re-reported
  // `delivery_needs_attention`, failed the run, and blocked all later editions (a new
  // edition can't begin while one is owed). Dropping the stale remainder costs at most
  // the tail of that single edition — the same tradeoff the KV backend already makes via
  // its one-day TTL — and lets the weekly send recover on its own.
  await deps.pendingStore.put(still.length && tries < MAX_RESUME_TICKS ? { ...p, owed: still, tries } : null)
  return { delivered: p.owed.length - still.length, owed: still.length }
}

/** Build this week's shared edition and mail it to every subscriber. Returns a
 *  report (also useful as the HTTP response body). Never throws on a single
 *  failed send — those are counted, not fatal. */
export async function runWeeklyDigest(deps: DigestDeps & { durableDelivery?: boolean; onDeliveryPrepared?: () => Promise<void> }): Promise<{ status: number; body: DigestReport }> {
  const now = deps.now ?? Date.now()
  const podcastById = (id: string): Podcast | undefined => PODCASTS.find((p) => p.id === id)

  // Recipients first: the pre-send backfill below can be expensive (one LLM call per
  // uncovered channel), so don't build an edition nobody is going to receive.
  const subscribers = deps.subscriberStore ? (await deps.subscriberStore.get()) ?? [] : []
  if (!subscribers.length) {
    return { status: 200, body: { ok: true, sent: 0, failed: 0, recipients: 0, skipped: 'no_subscribers' } }
  }

  const all = await deps.getEpisodes(deps.summaryStore)
  let ready = readyThisWeek(all, now)

  // Guarantee the brief isn't empty just because nobody opened the app this week:
  // for every subscribed channel with no ready episode in this week's window, process
  // its most recent pending episode now. Best-effort and per-channel isolated — one
  // channel's failure never blocks the others, nor the send.
  let backfilled = 0
  const processEpisode = deps.processEpisode ?? makeEpisodeProcessor(deps.summarizeConfig, deps.resolveShow)
  if (processEpisode) {
    const targets = pickBackfillTargets(all, now)
    if (targets.length) {
      const results = await Promise.allSettled(
        targets.map(async (t) => {
          const summary = await processEpisode(t)
          if (!summary) return false
          t.status = 'ready'
          t.summary = summary
          return true
        }),
      )
      backfilled = results.filter((r) => r.status === 'fulfilled' && r.value).length
      if (backfilled) ready = readyThisWeek(all, now)
    }
  }

  if (!ready.length) {
    return { status: 200, body: { ok: true, sent: 0, failed: 0, recipients: subscribers.length, backfilled, skipped: 'no_ready_episodes' } }
  }

  // Deterministic base, then the SAME cross-episode AI synthesis the on-screen
  // weekly uses (so the emailed edition isn't a poorer relation). The shared id
  // means a browser visit this week and this cron reuse each other's one LLM call.
  let weekly = assembleWeekly(ready, podcastById)
  const cfg = deps.summarizeConfig
  if (cfg && (cfg.openaiKey || cfg.anthropicKey)) {
    const citations = buildCitations(ready, podcastById)
    const sources = buildWeeklySources(ready, citations, podcastById)
    const ai = await synthesizeWeekly({ id: `weekly:${hashKey(ready)}`, range: weekly.rangeLabel, sources }, { ...cfg, store: deps.summaryStore }).catch(() => null)
    if (ai) weekly = mergeWeeklyAi(weekly, ai)
  }
  const episodeById = (id: string): Episode | undefined => ready.find((e) => e.id === id)

  // Render the PDF ONCE per edition, then reuse those bytes for BOTH the hosted
  // download link and (when enabled) the email attachment. Best-effort throughout: a
  // render/store failure just drops the link/attachment, never the send.
  const fileName = weeklyReportFilename(weekly.rangeLabel)
  let pdfUrl: string | undefined
  let pdfBytes: ArrayBuffer | undefined
  if (deps.generatePdf) {
    try {
      pdfBytes = await deps.generatePdf(weekly, episodeById, podcastById)
      if (deps.storePdf) pdfUrl = await deps.storePdf(pdfBytes, fileName)
    } catch {
      pdfBytes = undefined
      pdfUrl = undefined
    }
  }

  // A long edition becomes Part 1, Part 2, … (Gmail clips past ~102KB); every part
  // links — and, when enabled, attaches — the FULL PDF.
  const parts = weeklyBriefEmailParts(weekly, episodeById, podcastById, { pdfUrl })
  // Attach the same bytes when enabled; encoded once and shared across all recipients.
  const attachments: EmailAttachment[] | undefined =
    deps.attachPdf && pdfBytes ? [{ filename: fileName, content: bytesToBase64(pdfBytes), contentType: 'application/pdf' }] : undefined

  if (deps.durableDelivery) {
    if (!deps.pendingStore) throw new Error('Durable delivery requires a pending store')
    const previous = await deps.pendingStore.get()
    if (previous?.owed.length) throw new Error('Finish the saved edition before preparing another')
    // Freeze every part, attachment and recipient BEFORE any external send.
    await deps.onDeliveryPrepared?.()
    await deps.pendingStore.put({ parts, attachments, owed: subscribers.map(sub => ({ email: sub.email, next: 0 })), tries: 0, durable: true })
    const result = await resumeOwedParts({ ...deps, pendingStore: deps.pendingStore })
    return { status: 200, body: { ok: !result?.owed, sent: result?.delivered ?? 0, failed: result?.owed ?? 0, recipients: subscribers.length, backfilled, rangeLabel: weekly.rangeLabel, episodeCount: ready.length, parts: parts.length, owed: result?.owed ?? 0 } }
  }

  let sent = 0
  let failed = 0
  const owed: OwedParts[] = []
  await forEachPooled(subscribers, SEND_CONCURRENCY, async (sub) => {
    // In order, stopping at a part that fails — nobody gets Part 3 without Part 2. A
    // recipient only counts as sent once every part went out; one who got some parts
    // is owed the rest, which the next tick delivers (resumeOwedParts).
    const res = await sendInOrder(partMessages(parts, sub.email, attachments), deps.sendEmail, { retryDelayMs: deps.retryDelayMs })
    if (res.ok) sent++
    else {
      failed++
      if (res.sent > 0 && validMessageId(res.threadMessageId)) owed.push({ email: sub.email, next: res.sent, threadMessageId: res.threadMessageId })
    }
  })
  // This edition supersedes any older remainder (e.g. a forced resend after a failed
  // one): everyone just got the new brief, so a stale Part 3 must never follow it.
  if (deps.pendingStore) await deps.pendingStore.put(owed.length ? { parts, attachments, owed, tries: 0 } : null).catch(() => {})

  return {
    status: 200,
    body: {
      ok: failed === 0,
      sent,
      failed,
      recipients: subscribers.length,
      backfilled,
      rangeLabel: weekly.rangeLabel,
      episodeCount: ready.length,
      parts: parts.length,
      ...(owed.length ? { owed: owed.length } : {}),
    },
  }
}
