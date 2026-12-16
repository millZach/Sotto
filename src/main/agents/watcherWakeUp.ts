import { createHash } from 'node:crypto'
import { activityBodySize } from '../../shared/activityBodies'
import type { AgentActivity } from '../../shared/agentActivity'
import { EMPTY_AGENT_HOST, isThreadProviderConnected, type AgentCapabilities, type AgentHostSnapshot, type AgentThread } from '../../shared/agents'
import { isThreadArchived, isThreadClosed, isThreadTurnRunning, isWorkspaceThreadSettled } from '../../shared/threadActivity'
import { WATCHER_AT_REST_AGAIN_MS, WATCHER_AT_REST_MS, WATCHER_QUIET_MS, isWatcherWorkActive, watcherObservationKey, type WatcherObservation } from '../../shared/watcherOverview'
import type { WatcherEvidence, WatcherRecord, WatcherThreadTarget } from '../../shared/watcher'
import { WATCHER_BATCH_MS, WATCHER_BATCH_MAX_MS, WATCHER_ORDINARY_BATCH_MAX_MS, WATCHER_ORDINARY_BATCH_MS, WATCHER_RIDING_KINDS, WATCHER_UNWATCHED_REQUEST_ID, WATCHER_URGENT_KINDS,
  type WatcherEvent, type WatcherNews } from '../../shared/watcherNews'
import { GIT_PULL_REQUEST_LINKS_MAX, pullRequestKey } from '../../shared/gitPullRequests'
import { WAKING_ATTENTION, WatcherEvidenceStore, attentionFactParts, isMergeFact, observationDigest, targetKey, type CheckpointObservation, type PullRequestObservation, type WatcherAttentionKind } from './watcherEvidence'
import { carriesWords, eventSlot, foldWatcherEvents, foldWatcherNews, requestRevision, savedUntilTold, toldEventsForLater } from './watcherNews'
import type { HiddenWakeUpOutcome } from './hiddenWakeUp'
import { isImmutableActivities, isImmutableActivity, isImmutableRecord } from './activitySnapshots'
import { isFrozenPlainData } from './cloneHostSnapshot'
import { ThreadChangesDrift, verifyingThreadChanges } from './threadChanges'
import { byPlace, type WatcherHostsIndex, type WatcherHostsReader, type WatcherHostsTouched } from './watcherHosts'

const RETRY_LIMIT = 8
const RETRY_MAX_MS = 60_000
/** Grace window after the user answers a card before an idle snapshot reads at rest. */
const ANSWER_RESUME_GRACE_MS = 10_000
/** A thread whose own facts Watcher has not been told: the digest of none. */
const NOTHING_TOLD = observationDigest([])
/** No news held: the answer while nothing waits, made once. */
const NO_HELD_NEWS = Object.freeze({ count: 0, pullRequests: 0 })
/**
 * How long a Git-backed thread's turn end waits for the Git read its finish starts. The workspace reads the working
 * copy again 1.5 seconds after a turn's work settles; the read lands just after the two-second batch otherwise, and
 * would wait for the next turn's end. A read that changes the thread's own facts ends the wait early.
 */
const TURN_END_SETTLE_MS = 5_000
/**
 * How often, at most, an update that changes nothing the pass reacts to at once makes it look over every thread. The
 * coordinator publishes up to every 16 ms while threads stream, and news waits WATCHER_BATCH_MS before it goes.
 */
export const WATCHER_OBSERVE_MS = 250
const TURN_ENDS: ReadonlySet<WatcherEvent['kind']> = new Set(['turn-finished', 'turn-failed', 'work-settled'])
/** How many hidden wake-ups in a row may miss Watcher before only news that needs it makes another (hiddenWakeUp.ts). */
export const WAKE_UP_TRIES = 3
/**
 * How long news that needs Watcher may wait untold, or one step of the wake-up lane run, before the watchdog notes what
 * holds it (#2992): well past the ordinary batch's cap and the longest retry wait, and short of the idle clock's twenty minutes.
 */
export const WATCHER_WAKE_STALL_MS = 10 * 60_000
/** How often the wake-up watchdog looks. */
export const WATCHER_WAKE_WATCH_MS = 60_000
/**
 * What holds news that needs Watcher, as the watchdog finds it (#2992), checked in this order: a step of the wake-up lane
 * that has not finished (`lane`), Watcher's hold while its provider is limited or failing (`held`), Watcher's thread
 * taking no news (`cannot-deliver`), its hidden wake-up still in its queue, eight saves in a row that failed, wake-ups
 * that missed with no retry owed, or none of those (`waiting`).
 */
export type WatcherWakeGate = 'lane' | 'held' | 'cannot-deliver' | 'wake-up-queued' | 'retry-limit' | 'missed' | 'waiting'
/**
 * One line of the wake-up watchdog (#2992), written to `watcher-wake-diagnostics.jsonl`: gate names, kinds of news,
 * counts and times only, never a thread, a pull request or anything a person wrote.
 */
export interface WatcherWakeDiagnostic {
  readonly event: 'watcher-wake-stalled' | 'watcher-wake-recovered'
  readonly gate: WatcherWakeGate
  /** The lane's step that has not finished, for the `lane` gate. */
  readonly step?: 'deliver' | 'remember' | 'prune'
  /** How long the oldest news that needs Watcher has waited, or the lane's step has run; for a recovery, how long the stall lasted. */
  readonly waitedMs: number
  /** How many events wait that need Watcher, and their kinds. */
  readonly waiting: number
  readonly kinds: readonly string[]
  readonly misses: number
  readonly retryFailures: number
  /** How the last hidden wake-up left its queue, and how long ago. */
  readonly lastOutcome?: HiddenWakeUpOutcome
  readonly lastOutcomeAgoMs?: number
}

interface Progress { swarm?: string; fingerprint: string; connected: boolean; connectedAt: number; connectedAtIso: string; progressAt: number; progressAtIso: string; quiet: boolean; links?: Set<string>; cancel?: () => void
  /** The idle clock's timer, while one waits for the thread's next twenty minutes at rest (`restCheck`). */
  rest?: () => void
  /**
   * The idle stretch the clock counts in: `from`, the thread's last progress when Sotto saw it go at rest; `since`, when
   * Sotto saw that, which the count runs from and `stretch` names with it; how many at-rest events it has made, and when
   * the last was made. A new stretch starts when the progress moves or the thread comes back to rest.
   */
  rested?: { readonly from: number; readonly since: number; readonly stretch: string; made: number; lastMadeAt?: number }
  /** Snapshot of the last full `observeWatched` pass so untouched watched threads skip redundant hashing, evidence and timer churn. */
  lastSteady?: {
    readonly thread: AgentThread
    readonly record: Readonly<WatcherRecord>
    readonly fresh: boolean
    readonly settled: boolean
    readonly reportsWork: boolean
    readonly parked: boolean
    readonly swarmPending: boolean
    readonly told: boolean
    readonly atRest: boolean
    readonly quietEligible: boolean
    readonly fromExternalProgress: boolean
    readonly hasFinishedTurn: boolean
    readonly hasWorkingCopy: boolean
    evidenceVersion: number
    readonly seenDeleteVersion: number
    readonly owedVersion: number
    readonly answersVersion: number
  } }
/** Epoch ms when the next `at-rest` event is due for `rested`, or `null` when no repeat is configured after the first. */
function nextAtRestAt(rested: NonNullable<Progress['rested']>): number | null {
  if (rested.made && WATCHER_AT_REST_AGAIN_MS === null) return null
  return (rested.lastMadeAt ?? rested.since) + (rested.made ? WATCHER_AT_REST_AGAIN_MS ?? 0 : WATCHER_AT_REST_MS)
}
/** Stops a thread's quiet and at-rest timers, as its progress is let go or starts again. */
const stopTimers = (progress: Progress | undefined): void => { progress?.cancel?.(); delete progress?.cancel; progress?.rest?.(); delete progress?.rest }
/**
 * Opaque progress only: no plan, message, tool input or output text crosses the host projection. A remote thread's cut
 * bodies count at their whole size, so output growing on its host is progress (ADR-0025, October 18 amendment).
 */
export function watcherProgressFingerprint(thread: AgentThread): string {
  // A thread whose every part read here is owned is frozen all the way down and only ever replaced, so the same parts make
  // the same fingerprint: a watched thread an update left alone is not turned into JSON again on every pass (#1248).
  const parts = ownedParts(thread)
  const known = parts && threadFingerprints.get(thread)
  if (known && known.parts.every((part, at) => part === parts![at])) return known.digest
  const digest = progressDigest(thread)
  if (parts) threadFingerprints.set(thread, { parts, digest })
  return digest
}
/**
 * What a fingerprint reads of a thread, when each part that is an object is owned (`isImmutableRecord`): copied and frozen
 * all the way down, so nothing can write into it. Undefined when one is not, and the thread is read every time.
 */
function ownedParts(thread: AgentThread): readonly unknown[] | undefined {
  const parts = [thread.status, thread.lastTurn, thread.messages, thread.activities, thread.subagentSummary, thread.backgroundWork, thread.monitoring,
    thread.requests, thread.swarm]
  for (const part of parts) if (part !== null && typeof part === 'object' && !isImmutableRecord(part)) return undefined
  return parts
}
/** Each thread record's last fingerprint, with the owned parts it was worked out from. */
const threadFingerprints = new WeakMap<AgentThread, { readonly parts: readonly unknown[]; readonly digest: string }>()
function progressDigest(thread: AgentThread): string {
  // The digest of JSON of [status, lastTurn, messages, activities, subagentSummary, backgroundWork, monitoring, requests],
  // put together from each part's JSON so a long history's records are not turned into JSON again on every pass (#1331).
  // An owned part's JSON is kept by its identity, so a thread that streams turns only what changed into JSON (#1248).
  const { status, lastTurn, messages, subagentSummary, backgroundWork, monitoring, requests, swarm } = thread
  const head = `${statusJson(status)},${ownedJson(PARTS.lastTurn, lastTurn, () => json(lastTurn))},${messagesJson(messages)}`
  const tail = `${ownedJson(PARTS.subagentSummary, subagentSummary, () => json(subagentSummary))},${ownedJson(PARTS.backgroundWork, backgroundWork,
    () => json(backgroundWork?.map(work => [work.id, work.type])))},${ownedJson(PARTS.monitoring, monitoring, () => json(monitoring?.map(work => work.id)))},${
    ownedJson(PARTS.requests, requests, () => json(requests.map(card => [card.id, card.kind])))}${swarm === undefined ? '' : `,${ownedJson(PARTS.swarm, swarm, () => json(swarm))}`}`
  const activities = thread.activities, rest = `[${head},${tail}]`
  // A certified array is frozen to its last record and only ever replaced, so the same array with the same other facts
  // is the same fingerprint. A part that is not owned is read every time: it may change in place.
  const certified = activities != null && isImmutableActivities(activities)
  const last = certified ? fingerprints.get(activities) : undefined
  if (last?.rest === rest) return last.digest
  const digest = createHash('sha256').update(`[${head},${activitiesJson(activities)},${tail}]`).digest('hex')
  if (certified) fingerprints.set(activities, { rest, digest })
  return digest
}
/** What JSON.stringify writes for a value as an array element: `null` for undefined. */
const json = (value: unknown): string => value === undefined ? 'null' : JSON.stringify(value) ?? 'null'
/** Each part of a fingerprint as JSON, by the owned record it was read from: one map for each part, so no two share a record. */
const PARTS = { lastTurn: new WeakMap<object, string>(), messages: new WeakMap<object, string>(), message: new WeakMap<object, string>(),
  subagentSummary: new WeakMap<object, string>(), backgroundWork: new WeakMap<object, string>(), monitoring: new WeakMap<object, string>(),
  requests: new WeakMap<object, string>(), swarm: new WeakMap<object, string>() } as const
/**
 * A part as `write` writes it, kept by the identity of the owned record it is read from (`isImmutableRecord`): such a record
 * is frozen all the way down and only ever replaced, so its JSON never changes. Any other value is written every time.
 */
function ownedJson(part: WeakMap<object, string>, value: unknown, write: () => string): string {
  if (value === null || typeof value !== 'object' || !isImmutableRecord(value)) return write()
  let written = part.get(value)
  if (written === undefined) part.set(value, written = write())
  return written
}
/** A thread's status as JSON, by the status: there are a few, and a thread that streams asks on every pass. */
const statusJsons = new Map<string, string>()
function statusJson(status: unknown): string {
  if (typeof status !== 'string') return json(status)
  let written = statusJsons.get(status)
  if (written === undefined) { written = json(status); if (statusJsons.size < 64) statusJsons.set(status, written) }
  return written
}
/**
 * The messages' part, `[id, text length]` for each, as JSON.stringify writes the mapped list: an empty slot is `null`, as
 * `map` keeps it. An owned list is put together from each message's part, kept by the message: everything in an owned
 * list is frozen too, so a reply that grows adds one.
 */
function messagesJson(messages: AgentThread['messages']): string {
  return ownedJson(PARTS.messages, messages, () => {
    if (!isImmutableRecord(messages)) return json(messages.map(message => [message.id, message.text.length]))
    const parts = new Array<string>(messages.length), kept = PARTS.message
    for (let index = 0; index < messages.length; index++) {
      if (!(index in messages)) { parts[index] = 'null'; continue }
      const message = messages[index]!
      let part = kept.get(message)
      if (part === undefined) kept.set(message, part = json([message.id, message.text.length]))
      parts[index] = part
    }
    return `[${parts.join(',')}]`
  })
}
/** Each certified activity array's last fingerprint, and the thread's other facts it was worked out with. */
const fingerprints = new WeakMap<readonly AgentActivity[], { rest: string; digest: string }>()
/** Each certified record's part of a fingerprint, as JSON: such a record is frozen and only ever replaced, never edited. */
const activityParts = new WeakMap<AgentActivity, string>()
const activityPart = (activity: AgentActivity): string => json([activity.id, activity.status, activity.startedAt, activity.completedAt,
  activityBodySize(activity, 'text'), activityBodySize(activity, 'output'), ...activity.cut?.diffs ? [activity.cut.diffs] : [],
  activity.steps?.map(step => [step.status, step.text.length]), activity.agents?.map(agent => [agent.id, agent.status, agent.progress, agent.message?.length])])
/** The activities' part as JSON.stringify writes `activities?.map(activityPart)`: an empty slot is `null`, as `map` keeps it. */
function activitiesJson(activities: readonly AgentActivity[] | undefined | null): string {
  if (activities == null) return 'null'
  const parts = new Array<string>(activities.length)
  for (let index = 0; index < activities.length; index++) {
    if (!(index in activities)) { parts[index] = 'null'; continue }
    const activity = activities[index]!
    if (!isImmutableActivity(activity)) { parts[index] = activityPart(activity); continue }
    let part = activityParts.get(activity)
    if (part === undefined) activityParts.set(activity, part = activityPart(activity))
    parts[index] = part
  }
  return `[${parts.join(',')}]`
}
/**
 * A send turned away because the user sent to that thread themselves: they took it over, or their message changed its
 * watch. The user did that directly, and Watcher hears of the thread's turn, so a receipt saying so is not news (#1263).
 * A busy thread is not this: `THREAD_BUSY` is also an ordinary running turn, and that failure is news.
 */
const USER_MESSAGE_REFUSALS: ReadonlySet<string> = new Set(['THREAD_TAKEN_OVER'])
/**
 * Whether a receipt for one of Watcher's own sends is news to it: the send failed, was refused or may not have gone. An
 * ordinary delivered receipt is not; Watcher made the send and reads its receipts with read_operation when it wants them.
 * Nor is one refused because the user sent to that thread directly.
 */
export function receiptNeedsWatcher(operation: Pick<WatcherRecord['operations'][number], 'deliveryState' | 'refusalCode' | 'creationUncertain'>): boolean {
  if (operation.refusalCode !== undefined && USER_MESSAGE_REFUSALS.has(operation.refusalCode)) return false
  return operation.deliveryState === 'failed' || operation.deliveryState === 'uncertain'
    || operation.deliveryState === 'accepted' && (operation.creationUncertain === true || operation.refusalCode !== undefined)
}
const receiptRevisions = new Map<string, string>()
/** What a receipt says, as one revision: the news of it, and what a tool's answer already told Watcher of it. */
export function receiptRevision(operation: Pick<WatcherRecord['operations'][number], 'deliveryState' | 'refusalCode' | 'creationUncertain'>): string {
  const key = `${operation.deliveryState}\0${operation.refusalCode === undefined ? '\x01' : `s:${operation.refusalCode}`}\0${operation.creationUncertain === undefined ? '\x01' : operation.creationUncertain ? '1' : '0'}`
  let revision = receiptRevisions.get(key)
  if (revision === undefined) {
    revision = observationDigest([operation.deliveryState, operation.refusalCode, operation.creationUncertain])
    if (receiptRevisions.size < 256) receiptRevisions.set(key, revision)
  }
  return revision
}
const evidenceScopes = new WeakMap<WatcherEvent, { readonly requestId: string; readonly hostId: string; readonly threadId: string; readonly generation: number; readonly scope: string }>()
function evidenceEventScope(event: WatcherEvent): string {
  const cached = evidenceScopes.get(event)
  if (cached && cached.requestId === event.requestId && cached.hostId === event.target.hostId
    && cached.threadId === event.target.threadId && cached.generation === event.generation) return cached.scope
  const scope = observationDigest(['evidence-changed', event.requestId, event.target, event.generation])
  evidenceScopes.set(event, { requestId: event.requestId, hostId: event.target.hostId, threadId: event.target.threadId, generation: event.generation, scope })
  return scope
}
const attentionDigests = new WeakMap<readonly string[], string>()
function attentionDigest(attention: readonly string[]): string {
  if (!attention.length) return ''
  if (Object.isFrozen(attention)) {
    let digest = attentionDigests.get(attention)
    if (digest === undefined) attentionDigests.set(attention, digest = observationDigest(attention))
    return digest
  }
  return observationDigest(attention)
}
const isImmutableWatcherRecord = (record: Readonly<WatcherRecord>): boolean => isFrozenPlainData(record) || isImmutableRecord(record)
/** One thread's edge signature for `observeSoon` / `computeThreadEdges` (turn, cards, background work, connection). */
const threadEdgeText = (thread: AgentThread): string =>
  `|${thread.hostId ?? ''}/${thread.id}:${thread.status}:${thread.lastTurn?.id ?? ''}:${thread.lastTurn?.status ?? ''}:${watcherBackgroundWorkCount(thread)}:${thread.clientConnected ?? ''}:${thread.requests.map(card => `${card.id}@${requestRevision(card)}`).join(',')}`
/** Whether a finish still waits on the work it left running: its news rides with that work's work-settled news (#1190). */
const busyFinish = (event: WatcherEvent): boolean => event.kind === 'turn-finished' && (event.backgroundWorkCount ?? 0) > 0
/**
 * The work a finished turn is still waiting on: background work (Claude's background tasks), the roster's working
 * sub-agents (Codex's `subAgentActivity`) and monitoring. Claude's background sub-agents sit in both of the first two, so
 * the larger of those counts, never their sum. Sub-agents a restart left unknown may still be running, so they count with
 * the working ones: a finish with any of this is not done and is owed work-settled news, and zero is the only settled answer.
 */
export function watcherBackgroundWorkCount(thread: AgentThread): number {
  return Math.max(thread.backgroundWork?.length ?? 0, watcherRosterWork(thread)) + (thread.monitoring?.length ?? 0)
}
/**
 * Whether observing a settled thread at startup needs a provider client. A roster restored from history may still
 * list unknown subagents long after the user settled the thread. Those rows alone are not a reason to open a new
 * process. They still count for finish news and turn outcomes, and we never drop an open session or live work.
 */
export function threadNeedsAttention(thread: AgentThread): boolean {
  return thread.providerSessionOpen === true || isThreadTurnRunning(thread) || thread.requests.length > 0
    || !!thread.backgroundWork?.length || !!thread.monitoring?.length
    || thread.providerId !== 'claude' && !!thread.subagentSummary?.working
}
/**
 * The sub-agents the roster still holds as working or not known to have ended, as they count toward a thread's background
 * work. A Claude thread's count none (#2323): Claude Code reports its own live background work, which its adapter
 * keeps as `backgroundWork` from the native stream and clears on a stop or when its process ends, and a Claude Code
 * that has gone takes its background agents with it and never says how they ended. The roster is history read back
 * from activity, so for a Claude thread it can only lag that live report, and a row whose ending it missed would
 * otherwise hold the thread for good.
 */
export function watcherRosterWork(thread: AgentThread): number {
  if (thread.providerId === 'claude') return 0
  return (thread.subagentSummary?.working ?? 0) + (thread.subagentSummary?.unknown ?? 0)
}
const finishedTurn = (thread: AgentThread) => thread.status !== 'running' && thread.lastTurn && (thread.lastTurn.status === 'completed' || thread.lastTurn.status === 'failed') ? thread.lastTurn : undefined
const BUSY_TURN_ID = /^[a-f0-9]{64}\.([a-f0-9]{64})$/u
/**
 * The turn a work-settled event is for: one per watched thread and finished turn, whichever request told its finish, so a
 * thread that moves to a standing watch or a newer request is still owed it (#1190).
 */
const workSettledScope = (target: WatcherThreadTarget, turnId: string | undefined) => observationDigest(['work-settled', target, turnId ?? null])
/**
 * The kinds told once per thread whatever request tells them (#1190): their IDs leave the request out, so a thread that takes
 * part in a newer request is not told its last finish again, and the saved IDs say so after a restart too.
 */
const TOLD_ONCE: ReadonlySet<WatcherEvent['kind']> = new Set(['turn-finished', 'turn-failed', 'work-settled', 'needs-user', 'quiet',
  'request-closed', 'at-rest'])
/** Who answered a card, as the coordinator says when an answer goes: the user, or Sotto sending a prototype's question back. */
export type WatcherCardAnswerer = 'user' | 'sotto'
/**
 * A thread holding cards: the watched thread itself, or one it delegated to, which tells its cards as that thread's news.
 * Each card keeps the ID of its needs-user news, so its closing is news only once that news was told.
 */
interface CardHolder { readonly owner: string; readonly cards: ReadonlyMap<string, { readonly kind: 'question' | 'permission'; readonly told: readonly string[] }> }
/** How many of a card's revisions keep their news ID, so a card told once and changed since still makes its closing news. */
const CARD_REVISIONS_KEPT = 8
/**
 * Each thread delegated from a watched thread, directly or through a thread it delegated to (ADR-0081), by its key: the
 * key of the topmost watched thread above it, which answers for it (#1190). A delegated thread's cards are that thread's
 * news; nothing else of it is Watcher's.
 */
export function watcherDelegationOwners(snapshot: Pick<AgentHostSnapshot, 'hostId' | 'threads'>, watched: ReadonlySet<string>): Map<string, string> {
  const parentOf = new Map<string, string>()
  if (!snapshot.hostId) return parentOf
  for (const thread of snapshot.threads) if (thread.delegatedBy) {
    const hostId = thread.hostId ?? snapshot.hostId
    parentOf.set(targetKey({ hostId, threadId: thread.id }), targetKey({ hostId, threadId: thread.delegatedBy }))
  }
  return delegationOwnersOf(snapshot.hostId, parentOf, watched)
}
/**
 * `watcherDelegationOwners` by the hosts' look-ups (#925 step 5), reading only the threads under the watched threads: each
 * watched thread's delegated threads, a level at a time, then for each of those the threads above it, to find the topmost
 * watched one. A delegated thread under no watched thread is never read, however many there are. On a cycle, which saved
 * records allow though starts make trees, the walk down reaches the watched thread itself again and counts it as one of the
 * threads under it, as the whole walk does: climbing from it meets it again, so it can answer for itself. Each thread is
 * walked from once per watched thread, so a cycle ends the walk.
 */
export function delegationOwnersUnder(hostId: string | undefined, index: WatcherHostsIndex, watched: ReadonlySet<string>): Map<string, string> {
  const owners = new Map<string, string>()
  if (!hostId) return owners
  const under = new Set<string>()
  for (const key of watched) {
    const top = keyTarget(key), seen = new Set<string>()
    for (let level = [top.threadId]; level.length;) {
      const next: string[] = []
      for (const parent of level) for (const child of index.delegatedFrom({ hostId: top.hostId, threadId: parent })) {
        if (seen.has(child)) continue
        seen.add(child); next.push(child); under.add(targetKey({ hostId: top.hostId, threadId: child }))
      }
      level = next
    }
  }
  // The thread above each, as the whole path's walk keys it: the thread's own host, which the look-up has checked.
  const parentOf = (key: string): string | undefined => {
    const target = keyTarget(key), delegatedBy = index.thread(target)?.delegatedBy
    return delegatedBy === undefined ? undefined : targetKey({ hostId: target.hostId, threadId: delegatedBy })
  }
  for (const child of under) {
    let owner: string | undefined, up = parentOf(child)
    for (const seen = new Set<string>(); up !== undefined && !seen.has(up); up = parentOf(up)) { seen.add(up); if (watched.has(up)) owner = up }
    if (owner) owners.set(child, owner)
  }
  return owners
}
/** `watcherDelegationOwners` from each delegated thread's key and the key of the thread that delegated it. */
export function delegationOwnersOf(hostId: string | undefined, parentOf: ReadonlyMap<string, string>, watched: ReadonlySet<string>): Map<string, string> {
  const owners = new Map<string, string>()
  if (!hostId || !parentOf.size) return owners
  for (const child of parentOf.keys()) {
    let owner: string | undefined, up = parentOf.get(child)
    for (const seen = new Set<string>(); up !== undefined && !seen.has(up); up = parentOf.get(up)) { seen.add(up); if (watched.has(up)) owner = up }
    if (owner) owners.set(child, owner)
  }
  return owners
}
/**
 * `capabilitiesForThread`, read without copying the snapshot: it spreads the host to find the thread's own, and the
 * merged snapshot's thread list is put together only when something reads it (`WatcherHosts`), which a spread does.
 */
function threadCapabilities(snapshot: AgentHostSnapshot, thread: AgentThread): AgentCapabilities {
  const source = snapshot.clientHosts?.find(item => item.hostId === thread.hostId)
  const capabilities = source ? source.capabilities : snapshot.capabilities, providers = source ? source.providers : snapshot.providers
  if (!providers || !thread.providerId) return capabilities
  return providers.find(provider => provider.id === thread.providerId)?.capabilities ?? EMPTY_AGENT_HOST.capabilities
}
/**
 * `watcherObservationKey`, from the target keys already built: a thread that names its host is keyed by the same JSON of
 * that host and its ID, which `targetKey` keeps, so a pass builds none for a thread it has keyed before (#1248).
 */
const observationKey = (thread: AgentThread): string => thread.hostId === undefined ? watcherObservationKey(thread) : targetKey({ hostId: thread.hostId, threadId: thread.id })
/** The target a thread key (`targetKey`) names. */
const keyTarget = (key: string): WatcherThreadTarget => { const [hostId, threadId] = JSON.parse(key) as [string, string]; return { hostId, threadId } }
/** A thread as a look-up through the hosts' look-ups finds it, with its place in the merged list; null when none is found. */
type Row = { readonly thread: AgentThread; readonly place: readonly [number, number] } | null
/** Whether the merged list counts a thread among those a pass looks at (`WatcherHostsIndex.holds`): any but Watcher's own. */
const heldThread = (thread: AgentThread): boolean => thread.kind !== 'watcher' && thread.kind !== 'watcher-history'
/** The threads under the watched threads (`watcherDelegationOwners`), as a pass worked them out, and from what. */
interface Owners { readonly indexed: boolean; readonly watched: ReadonlySet<string>; readonly owners: Map<string, string>; readonly hostId?: string | undefined }
const sameKeys = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean => left === right || left.size === right.size && [...right].every(key => left.has(key))
/** One of the current Watcher's workers: a participation, or a standing watch as one, with its target's key. */
type Worker = { request: WatcherRecord['requests'][number]; participant: WatcherRecord['requests'][number]['participants'][number]
  /** Every open worker's, and a closed request's only when it is a takeover: nothing else asks for it by target. */
  key?: string }
interface Workers {
  readonly all: readonly Worker[]
  /** The workers with a key on each target, in order. */
  readonly byTarget: ReadonlyMap<string, readonly Worker[]>
  /** The first worker under each standing watch's scope. */
  readonly byStandingWatch: ReadonlyMap<string, Worker>
}
interface RecordWakeIndex {
  readonly record: Readonly<WatcherRecord>
  workersOpen?: Workers
  workersClosed?: Workers
  watchedByKey?: ReadonlyMap<string, WatcherThreadTarget>
  watchedKeys?: ReadonlySet<string>
  parked?: ReadonlySet<string>
  requestsById?: ReadonlyMap<string, WatcherRecord['requests'][number]>
  operationsById?: ReadonlyMap<string, WatcherRecord['operations'][number]>
  takenOverWorkers?: readonly Worker[]
  needsWatcherOps?: readonly { readonly operation: WatcherRecord['operations'][number]; readonly revision: string }[]
}
/** Lazy indexes derived from deeply frozen `WatcherRecord` views (`WatcherRecords.view()`), reused across passes until replaced. */
const recordWakeIndexes = new WeakMap<Readonly<WatcherRecord>, RecordWakeIndex>()
/** First item per ID in list order, preserving `.find(item => item.id === id)` duplicate-ID precedence. */
function firstById<T extends { readonly id: string }>(items: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>()
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item)
  return byId
}
interface ObservedEdgesFast {
  readonly hostId: string | undefined
  readonly connected: boolean
  readonly edgeKeys: ReadonlySet<string>
  readonly rowEdges: ReadonlyMap<string, { readonly thread: AgentThread; readonly text: string; readonly wasWatcher: boolean }>
}
export interface WatcherWakeOptions {
  snapshot: () => AgentHostSnapshot
  /**
   * Look-ups into what `snapshot` gives and which threads it gained and lost, so a pass reads only the threads it does
   * anything with (#925 step 5). Without it, every pass reads every thread.
   */
  hosts?: WatcherHostsReader
  /** The Watcher record, read only: the record is replaced on every change and never edited, so it is not copied. */
  record: () => Readonly<WatcherRecord>
  /** A thread's progress as its own host reports it, asked with the target's key (`targetKey`) so a pass builds none. */
  progress?: (target: WatcherThreadTarget, key: string) => string | undefined
  swarmPending?: (target: WatcherThreadTarget) => boolean
  /**
   * Which hosts report their threads' background work counts, read once per pass: the answer it returns is asked for each
   * host. Absent means every host does; one that does not reads as unknown.
   */
  reportsWork?: () => (hostId: string) => boolean
  /** The Watcher start or send a thread's newest turn answers, so its news can name that operation. */
  answers?: (target: WatcherThreadTarget, thread: AgentThread, record: Readonly<WatcherRecord>) => string | undefined
  restoredEvents?: () => readonly WatcherEvent[]
  /** Whether Watcher's queue holds its hidden wake-up (hiddenWakeUp.ts). While it does, news waits here for the next one. */
  wakeUpQueued?: () => boolean
  canDeliver: (target: WatcherThreadTarget) => boolean
  deliver: (news: WatcherNews) => Promise<void>; prune: () => Promise<void>
  remember: (ids: string[]) => Promise<void>; changed?: () => void; failed?: () => void
  /** Whether Watcher's hold keeps its news (#2234), which `canDeliver` also answers: named apart by the watchdog. */
  held?: () => boolean
  /** News saved until told (`savedUntilTold`) that is done with other than by a hidden wake-up's outcome: forgotten from the file. */
  forgetSaved?: (ids: ReadonlySet<string>) => void
  /** The wake-up watchdog's lines (#2992), each written once when what holds news that needs Watcher changes. */
  diagnostic?: (line: WatcherWakeDiagnostic) => void
  now?: () => number; schedule?: (callback: () => void, delay: number) => () => void
  /** How long ordinary news waits after the last of it, and at most after the first; WATCHER_ORDINARY_BATCH_MS and its cap. */
  ordinaryBatch?: { readonly quietMs: number; readonly maxMs: number }
}
/** Event subscriptions and cancellable deadlines only. It owns no provider writer, roster or GitHub poll. */
export class WatcherWakeUp {
  readonly evidence = new WatcherEvidenceStore(() => this.now())
  readonly observations = new Map<string, WatcherObservation>()
  private readonly progress = new Map<string, Progress>()
  private readonly seen = new Set<string>()
  private readonly latestEvidence = new Map<string, { fingerprint: string; id: string; legacyId?: string; restoredRefs?: Set<string>; attention?: string }>()
  private readonly rememberPending = new Set<string>()
  /** Each thread's own facts (working copy, Git, checkpoints) as Watcher was last told them, so a turn's end says only what differs. */
  private readonly toldLocal = new Map<string, string>()
  /** Each evidence event's thread's own facts when it was made: what Watcher is told of them once a wake-up carries it. */
  private readonly localAt = new Map<string, string>()
  /** Finished turns, per request and generation, that left background work running: each is owed one work-settled event. */
  private readonly owedWorkSettled = new Set<string>()
  /** Git-backed threads whose untold turn end waits for its Git read: until when, and their own facts when it ended. */
  private readonly settling = new Map<string, { target: WatcherThreadTarget; until: number; local: string }>()
  /** Evidence events a pull request's change made, which need Watcher's attention as a turn end does. */
  private readonly waking = new Set<string>()
  /**
   * Set while evidenceChanged makes an event for news that needs Watcher, so the event is marked before it is batched:
   * `fresh` for a pull request's own change, `inherited` for evidence that only keeps earlier waiting news current.
   */
  private evidenceWakes: false | 'fresh' | 'inherited' = false
  /**
   * Hidden wake-ups in a row that did not reach Watcher (hiddenWakeUp.ts). After one, the next is made only on a retry:
   * news that needs Watcher came since the last was made, or Watcher came to rest, or the miss was unknown, the last two
   * only while fewer than WAKE_UP_TRIES missed. Retries are counted, and a made wake-up consumes only those counted before
   * its news was taken, so one counted while it was being saved is not lost.
   */
  private misses = 0
  private retries = 0
  private consumedRetries = 0
  /** Whether Watcher rested at the last pass, so a pass can see it come to rest. */
  private watcherResting: boolean | undefined
  /**
   * What each thread's pull requests said when Watcher was last told of them, so news of them is what it has not heard,
   * and each merge it was told, which stays told when the thread no longer holds the fact (#1495).
   */
  private readonly toldAttention = new Map<string, ReadonlySet<string>>()
  /** What each made wake-up's evidence carried of its pull requests, which Watcher has been told once it is acknowledged. */
  private readonly carriedAttention = new Map<string, ReadonlySet<string>>()
  /**
   * Threads whose evidence news came back from the queue at this start and has not been told since. While nothing has read
   * their pull requests again, what those say is unknown, so that news keeps needing Watcher (`attentionUntold`).
   */
  private readonly restoredUnread = new Set<string>()
  /** Busy finishes whose ripening has counted as news that needs Watcher, once each. */
  private readonly ripened = new Set<string>()
  /** Set while evidenceChanged makes an event: the pull request facts evidence does not hold, as one digest. */
  private evidenceAttention = ''
  /** Each delegated thread a watched thread answers for, by its key: the key of the watched thread its news goes to. */
  private delegatedOwner = new Map<string, string>()
  /** What each receipt said when a tool's answer gave it to Watcher, which is no news to it afterwards (#1190). */
  private readonly toldReceipts = new Map<string, string>()
  /** When news that needs Watcher last came, for the ordinary batch's trailing wait. */
  private lastNewsAt = 0
  /** The wait for a finish held for its work-settled news to need Watcher anyway, once WATCHER_QUIET_MS has passed. */
  private cancelRipen: (() => void) | undefined
  /**
   * The cards each holding thread had open as the last pass that could read it saw them, by the holder's key, so a card
   * that is gone makes news that it no longer waits on the user (October 24, 2026). A holder not read in a pass, as while
   * it is disconnected, keeps what it had.
   */
  private readonly openCards = new Map<string, CardHolder>()
  /** Cards being answered now, by holder and card, and who answers them: the user, or Sotto sending a question back. */
  private readonly answers = new Map<string, WatcherCardAnswerer>()
  /** Threads whose card the user just answered, kept working briefly until the provider's running status lands. */
  private readonly answeredRecently = new Map<string, { readonly requestId: string; readonly until: number }>()
  /** Events an unknown send let go of: observed again, they are not news that came since. */
  private readonly reobserved = new Set<string>()
  private pending: WatcherEvent[] = []
  private recent: WatcherEvent[] = []
  private cancelBatch: (() => void) | undefined
  private firstPending = 0
  private deliveryAvailable = false
  private retryFailures = 0
  private retryAt = 0
  private started = false
  private startedAt = 0
  private closed = false
  /** The wake-up lane's step under way and since when, for the watchdog (#2992): one step runs at a time. */
  private laneStep: { readonly step: NonNullable<WatcherWakeDiagnostic['step']>; readonly since: number } | undefined
  /** The hidden wake-up made last and not yet out of its queue: when, and what it carries that needs Watcher (#2992). */
  private queuedWakeUp: { readonly since: number; readonly events: readonly WatcherEvent[] } | undefined
  /** How the last hidden wake-up left its queue, and when. */
  private lastSettled: { readonly outcome: HiddenWakeUpOutcome; readonly at: number } | undefined
  /** What the watchdog last found holding news, and since when; undefined while nothing has been held too long. */
  private stalled: { readonly gate: WatcherWakeGate; readonly since: number } | undefined
  private cancelWatchdog: (() => void) | undefined
  private readonly now: () => number
  private readonly ordinary: { readonly quietMs: number; readonly maxMs: number }
  private readonly schedule: NonNullable<WatcherWakeOptions['schedule']>
  private tail: Promise<unknown> = Promise.resolve()
  /** When the last pass ran, what it reacts to at once as it stood then, and the pass owed once WATCHER_OBSERVE_MS is up. */
  private observedAt = -Infinity
  private observedEdges: { record: Readonly<WatcherRecord>; threads: string; fast?: ObservedEdgesFast } | undefined
  private cancelObserve: (() => void) | undefined
  /** Version counters bumped on state deletions/updates so unchanged steady passes skip redundant scans. */
  private seenDeleteVersion = 0
  private owedWorkSettledVersion = 0
  private toldReceiptsVersion = 0
  private answersVersion = 0
  /** Last record/ownership state for which taken-over and delivery-changed loops completed cleanly. */
  private lastRecordScan: { readonly record: Readonly<WatcherRecord>; readonly delegatedOwner: ReadonlyMap<string, string>; readonly seenDeleteVersion: number; readonly toldReceiptsVersion: number } | undefined
  /** Set while a pass for one of Watcher's reads looks at every thread, watched or not. */
  private everyThread = false
  /**
   * The watched threads the last pass looked at, and every thread it saw, so one that was already there unwatched and has
   * just become watched starts from its facts as they are.
   */
  private lookedAt: Set<string> | undefined
  private sawThreads: Set<string> | undefined
  /** Each thread's key by host and thread ID, as the last pass built it, so a pass builds keys only for threads new to it. */
  private threadKeys = new Map<string, Map<string, string>>()
  /** What the owed pass would run after it, for a read's pass that takes its place. */
  private owedAfter: (() => void) | undefined
  /** The reads the synchronous pass under way shares; see `withPassReads`. */
  private pass: { snapshot?: AgentHostSnapshot; record?: Readonly<WatcherRecord>; recordIndex?: RecordWakeIndex; reportsWork?: (hostId: string) => boolean
    threads?: Map<string, Map<string, AgentThread>>; projects?: Map<string | undefined, Map<string, AgentHostSnapshot['projects'][number]>>
    index?: WatcherHostsIndex | null; owners?: Owners; indexedOwners?: Owners
    edges?: { readonly record: Readonly<WatcherRecord>; readonly threads: string; readonly fast?: ObservedEdgesFast }
    /** The pass's look-ups by thread key (`row`), and what the hosts' journal says changed since the last pass's (`touchedSince`). */
    rows?: Map<string, Row>; touched?: WatcherHostsTouched | null } | undefined
  /**
   * What the last pass looked up through the hosts' look-ups, by thread key, and the threads under the watched threads it
   * worked out, as they stood at its `takeChanges` (#1248). A look-up of a key the hosts' journal does not name since
   * finds the same (`WatcherHostsReader.touchedSince`), so a pass looks up only the threads that changed, however many
   * threads Watcher watches, and works the threads under them out again only when a thread's delegator changed.
   */
  private looked: { readonly rows: ReadonlyMap<string, Row>; readonly owners: Owners | undefined } | undefined
  /** How many wake-up passes read every thread and how many only what they act on, for a test that asks which ran. */
  observedWhole = 0
  observedChanges = 0
  /** How many passes verifying mode held to what reading every thread finds (`verifyPass`). */
  verifiedPasses = 0
  private readonly verifying = verifyingThreadChanges()
  constructor(private readonly options: WatcherWakeOptions) {
    this.now = options.now ?? Date.now
    this.ordinary = options.ordinaryBatch ?? { quietMs: WATCHER_ORDINARY_BATCH_MS, maxMs: WATCHER_ORDINARY_BATCH_MAX_MS }
    this.schedule = options.schedule ?? ((callback, delay) => { const timer = setTimeout(callback, delay); timer.unref?.(); return () => clearTimeout(timer) })
  }
  start(): void {
    if (this.closed || this.started) return
    this.started = true
    this.startedAt = this.now()
    if (this.options.diagnostic) this.cancelWatchdog = this.schedule(() => this.watchdog(), WATCHER_WAKE_WATCH_MS)
    const restored = this.options.restoredEvents?.() ?? []
    // A saved or queued finish that left background work running names the work-settled event it is owed, so a restart keeps it.
    for (const id of [...this.options.record().wakeEventIds ?? [], ...restored.map(event => event.id)]) {
      const busy = BUSY_TURN_ID.exec(id)?.[1]
      if (busy) this.oweWorkSettled(busy)
    }
    for (const id of this.options.record().wakeEventIds ?? []) {
      this.seen.add(id)
      const match = /^([a-f0-9]{64})\.([a-f0-9]{64})\.([a-f0-9]{64})$/u.exec(id)
      if (match) this.latestEvidence.set(match[1]!, { fingerprint: match[2]!, id })
    }
    for (const event of restored) {
      this.seen.add(event.id)
      // Which evidence needed Watcher is kept in memory only; evidence in a wake-up that was made is counted as having done.
      if (event.kind === 'evidence-changed') { this.wake(event.id); this.restoredUnread.add(targetKey(event.target)) }
      if (event.kind !== 'evidence-changed' || !event.evidenceIds?.length) continue
      const fingerprint = observationDigest([...event.evidenceIds].sort())
      if (event.revision !== fingerprint && event.revision !== observationDigest(event.evidenceIds)) continue
      const scope = observationDigest([event.kind, event.requestId, event.target, event.generation])
      const latest = this.latestEvidence.get(scope)
      if (latest && (latest.id !== event.id && latest.legacyId !== event.id
        || latest.fingerprint !== fingerprint && latest.fingerprint !== observationDigest(event.evidenceIds))) continue
      this.latestEvidence.set(scope, { ...latest ?? { fingerprint, id: event.id,
        .../^[a-f0-9]{64}$/u.test(event.id) ? { legacyId: event.id } : {} }, restoredRefs: new Set(event.evidenceIds) })
      this.seen.add(event.id)
      while (this.latestEvidence.size > 2_000) this.latestEvidence.delete(this.latestEvidence.keys().next().value!)
    }
    this.observe()
  }
  ready(): boolean { return this.started && !this.closed }
  private connected(snapshot: AgentHostSnapshot, thread: AgentThread): boolean {
    return snapshot.connected && thread.clientConnected !== false && isThreadProviderConnected(snapshot, thread)
  }
  /** Unknown roster entries keep work unsettled, but only provider-confirmed working agents can become quiet. */
  private active(thread: AgentThread): boolean { return isWatcherWorkActive(thread) }
  /**
   * Whether a thread may become quiet: its own turn is running. One whose turn ended and that only waits on its background
   * work or monitoring, as a CI watch or a review does, has its held finish's line for that, at the same twenty minutes,
   * and work-settled news when the work ends (#1152, Zach's pick on November 11, 2026). Quiet news beside it said the same
   * thing twice, and read as an alarm while a thread only waited on a queued runner.
   */
  private mayGoQuiet(thread: AgentThread): boolean { return isThreadTurnRunning(thread) }
  /**
   * The thread's work is confirmed ended: nothing running and nothing unknown. A sub-agent a restart left unknown may still
   * be running, so it keeps the turn unsettled until its provider says how it ended. A host that does not report the counts
   * leaves them unknown, so its threads never settle.
   */
  private workSettled(thread: AgentThread, hostId: string): boolean {
    return this.reportsWork(hostId) && watcherBackgroundWorkCount(thread) === 0
  }
  private reportsWork(hostId: string): boolean {
    const read = () => this.options.reportsWork?.() ?? (() => true)
    return (this.pass ? this.pass.reportsWork ??= read() : read())(hostId)
  }
  private isParked(target: WatcherThreadTarget, key: string): boolean {
    const record = this.record()
    if (this.pass || isImmutableWatcherRecord(record)) {
      const index = this.recordIndex()
      if (!index.parked) {
        const keys = new Set<string>()
        for (const watch of record.watches ?? []) if (watch.parked === true && !watch.remoteOrigin) keys.add(targetKey(watch.target))
        for (const request of record.requests) if (request.state === 'active') for (const participant of request.participants) {
          if (participant.state === 'participating' && !participant.automationStopped && participant.parked === true) keys.add(targetKey(participant.target))
        }
        index.parked = keys
      }
      return index.parked.has(key)
    }
    return (record.watches ?? []).some(watch => watch.parked === true && !watch.remoteOrigin
      && watch.target.hostId === target.hostId && watch.target.threadId === target.threadId)
      || record.requests.some(request => request.state === 'active' && request.participants.some(participant =>
        participant.state === 'participating' && !participant.automationStopped && participant.parked === true
        && participant.target.hostId === target.hostId && participant.target.threadId === target.threadId))
  }
  /** Deadline in epoch ms while a user card answer grace window is still active for `target`, or undefined. */
  private resumingAfterAnswerUntil(target: WatcherThreadTarget, key?: string): number | undefined {
    if (this.answeredRecently.size === 0) return undefined
    const k = key ?? targetKey(target), entry = this.answeredRecently.get(k)
    if (!entry) return undefined
    if (this.now() >= entry.until) { this.answeredRecently.delete(k); return undefined }
    return entry.until
  }
  /** Whether the user recently answered a card on `target` and the worker is still inside its resume grace window. */
  resumingAfterAnswer(target: WatcherThreadTarget, key?: string): boolean {
    return this.resumingAfterAnswerUntil(target, key) !== undefined
  }
  /**
   * Runs `read` as one synchronous pass that reads the merged snapshot, the Watcher record and which hosts report work at
   * most once. The snapshot copies a paired host's shell and the host list reads every host, so a pass that asked again
   * for every thread, operation or event grew with all of them (#1023); the record is read without a copy, but sharing it
   * keeps one pass to one record. Nothing in a pass changes them;
   * a pass already under way shares its reads, and the next pass, after any wait, reads afresh.
   */
  private withPassReads<T>(read: () => T): T {
    if (this.pass) return read()
    this.pass = {}
    try { return read() } finally { this.pass = undefined }
  }
  private snapshot(): AgentHostSnapshot { return this.pass ? this.pass.snapshot ??= this.options.snapshot() : this.options.snapshot() }
  private record(): Readonly<WatcherRecord> { return this.pass ? this.pass.record ??= this.options.record() : this.options.record() }
  private deleteSeen(id: string): void { if (this.seen.delete(id)) this.seenDeleteVersion++ }
  private recordIndex(): RecordWakeIndex {
    const record = this.record()
    if (this.pass?.recordIndex?.record === record) return this.pass.recordIndex
    const immutable = isImmutableWatcherRecord(record)
    let index = immutable ? recordWakeIndexes.get(record) : undefined
    if (!index) {
      index = { record }
      if (immutable) recordWakeIndexes.set(record, index)
    }
    if (this.pass) this.pass.recordIndex = index
    return index
  }
  /** Records a finished turn whose work is still running, so it is owed one work-settled event when that work ends. */
  private oweWorkSettled(scope: string): void {
    this.owedWorkSettled.delete(scope); this.owedWorkSettled.add(scope); this.owedWorkSettledVersion++
    while (this.owedWorkSettled.size > 2_000) this.owedWorkSettled.delete(this.owedWorkSettled.values().next().value!)
  }
  private workers(includeClosed = false): readonly Worker[] { return this.workerIndex(includeClosed).all }
  /**
   * The current Watcher's workers: each standing watch, then each participation in its active requests (and closed ones,
   * when asked) on a thread no standing watch covers. Worked out once per frozen record (or once per pass for mutable
   * records) and shared by everything the pass asks (#1231).
   */
  private workerIndex(includeClosed: boolean): Workers {
    const recIndex = this.recordIndex()
    const kept = includeClosed ? recIndex.workersClosed : recIndex.workersOpen
    if (kept) return kept
    const record = recIndex.record, current = record.current
    const watches = current ? (record.watches ?? []).filter(watch => !watch.remoteOrigin) : []
    const watchByHost = new Map<string, Set<string>>()
    const standing = watches.map((watch): Worker => {
      let ids = watchByHost.get(watch.target.hostId)
      if (!ids) watchByHost.set(watch.target.hostId, ids = new Set())
      ids.add(watch.target.threadId)
      const request: WatcherRecord['requests'][number] = { id: watch.id, watcher: current!.target, rootUserMessageId: `standing:${watch.id}`,
        standingWatchId: watch.id, state: 'active', createdAt: watch.createdAt, closedAt: null, participants: [] }
      const participant: WatcherRecord['requests'][number]['participants'][number] = { requestId: watch.id, target: watch.target,
        startedBy: 'user', generation: watch.generation, state: 'participating', promptCount: 0 }
      return { request, participant, key: targetKey(watch.target) }
    })
    // A closed request's participation is only ever news as a takeover, so only those need a key. Closed requests are most
    // of an old record, and the pass that asks for them runs every few hundred milliseconds while threads stream.
    // An active request of any of this computer's Watchers is the current one's (#1735); a closed one's takeover is news
    // only of the conversation that made it.
    const all: Worker[] = [...standing]
    if (current) {
      for (const request of record.requests) {
        if (request.remoteOrigin || request.watcher.hostId !== current.target.hostId) continue
        if (request.state !== 'active' && !(includeClosed && request.state === 'closed' && request.watcher.threadId === current.target.threadId)) continue
        for (const participant of request.participants) {
          if (watchByHost.get(participant.target.hostId)?.has(participant.target.threadId)) continue
          all.push(request.state === 'active' || participant.state === 'taken-over'
            ? { request, participant, key: targetKey(participant.target) } : { request, participant })
        }
      }
    }
    const byTarget = new Map<string, Worker[]>(), byStandingWatch = new Map<string, Worker>()
    for (const worker of all) {
      const list = worker.key === undefined ? undefined : byTarget.get(worker.key)
      if (list) list.push(worker); else if (worker.key !== undefined) byTarget.set(worker.key, [worker])
      if (worker.request.standingWatchId !== undefined && !byStandingWatch.has(worker.request.standingWatchId)) byStandingWatch.set(worker.request.standingWatchId, worker)
    }
    const index: Workers = { all, byTarget, byStandingWatch }
    if (includeClosed) recIndex.workersClosed = index; else recIndex.workersOpen = index
    return index
  }
  private takenOverWorkers(): readonly Worker[] {
    const recIndex = this.recordIndex()
    if (!recIndex.takenOverWorkers) {
      const list: Worker[] = []
      for (const worker of this.workerIndex(true).all) if (worker.participant.state === 'taken-over') list.push(worker)
      recIndex.takenOverWorkers = list
    }
    return recIndex.takenOverWorkers
  }
  private needsWatcherOps(): readonly { readonly operation: WatcherRecord['operations'][number]; readonly revision: string }[] {
    const recIndex = this.recordIndex()
    if (!recIndex.needsWatcherOps) {
      const list: { readonly operation: WatcherRecord['operations'][number]; readonly revision: string }[] = []
      for (const operation of recIndex.record.operations) {
        if (receiptNeedsWatcher(operation)) list.push({ operation, revision: receiptRevision(operation) })
      }
      recIndex.needsWatcherOps = list
    }
    return recIndex.needsWatcherOps
  }
  private watchedTargets(): WatcherThreadTarget[] { return [...this.watchedByKey().values()] }
  /** The threads Watcher watches, by their keys, from the pass's workers: every open worker has its key. */
  private watchedByKey(): ReadonlyMap<string, WatcherThreadTarget> {
    const recIndex = this.recordIndex()
    if (!recIndex.watchedByKey) {
      const byKey = new Map<string, WatcherThreadTarget>()
      for (const { participant, key } of this.workerIndex(false).all) {
        if (participant.state === 'participating' && !participant.automationStopped) byKey.set(key!, participant.target)
      }
      recIndex.watchedByKey = byKey
    }
    return recIndex.watchedByKey
  }
  private watchedKeySet(): ReadonlySet<string> {
    const recIndex = this.recordIndex()
    if (!recIndex.watchedKeys) recIndex.watchedKeys = new Set(this.watchedByKey().keys())
    return recIndex.watchedKeys
  }
  /** The threads Watcher watches, by target key, for its reads' watched-only filter and slim rows (#1191). */
  watchedKeys(): Set<string> { return this.withPassReads(() => new Set(this.watchedKeySet())) }
  watchedThreadIds(hostId: string): string[] {
    return this.withPassReads(() => this.watchedTargets().filter(target => target.hostId === hostId).map(target => target.threadId))
  }
  private project(snapshot: AgentHostSnapshot, thread: AgentThread) {
    if (thread.projectId === undefined) return undefined
    const hostId = thread.hostId ?? snapshot.hostId
    if (this.pass?.snapshot === snapshot) {
      let byHost = this.pass.projects
      if (!byHost) {
        byHost = this.pass.projects = new Map()
        for (const project of snapshot.projects) {
          const projectHost = project.hostId ?? snapshot.hostId
          let byId = byHost.get(projectHost)
          if (!byId) byHost.set(projectHost, byId = new Map())
          if (!byId.has(project.id)) byId.set(project.id, project)
        }
      }
      return byHost.get(hostId)?.get(thread.projectId)
    }
    return snapshot.projects.find(project => project.id === thread.projectId && (project.hostId ?? snapshot.hostId) === hostId)
  }
  news(): WatcherEvent[] { return this.withPassReads(() => this.recent.filter(event => this.due(event))) }
  /**
   * The news waiting here that needs Watcher, counted for the room's band while Watcher's provider is limited or failing
   * (#2234): how many, and how many of those are a pull request's news. Bounded as the batch is.
   */
  heldNews(): { readonly count: number; readonly pullRequests: number } {
    if (!this.pending.length) return NO_HELD_NEWS
    return this.withPassReads(() => {
      let count = 0, pullRequests = 0
      for (const event of this.pending) {
        if (!this.attends(event)) continue
        count++
        if (event.kind === 'evidence-changed') pullRequests++
      }
      return { count, pullRequests }
    })
  }
  /** Looks again whether waiting news may go, after what held it ended with no event of its own, as a hold's reset (#2234). */
  recheck(): void { if (!this.closed) this.batch() }
  /**
   * Whether news needs Watcher's attention: anything but evidence, or evidence of a pull request's link, state, checks,
   * review or merge changing. Evidence of a thread's own facts alone does not; it only rides with news that does. Which
   * evidence woke is kept in memory only, as Watcher's news is: a restart observes it all afresh.
   */
  needsAttention(events: readonly WatcherEvent[]): boolean {
    return events.some(event => this.attends(event))
  }
  /**
   * Whether this event needs Watcher by itself. A finish that left background work running does not: it rides with that
   * work's work-settled news, a question or a failure, and needs Watcher by itself only once it has waited WATCHER_QUIET_MS,
   * so work that never settles cannot hold a finish for ever (#1190). One whose thread has begun another turn never does:
   * the thread is working again, so it only rides with news that wakes Watcher (#2434). On November 10, 2026 about twenty
   * wakes said nothing but that, none of them for anything Watcher had to do.
   */
  private attends(event: WatcherEvent): boolean {
    if (event.kind === 'evidence-changed') return this.waking.has(event.id) && (this.attentionUntold(event.target) || this.restoredNews(event))
    // A card that closed, a swarm's progress, a restart and a finished move only ride with news that does (#2226).
    if (WATCHER_RIDING_KINDS.has(event.kind)) return false
    // A watch a settle ended wakes Watcher only for the open pull requests that left its merge train.
    if (event.kind === 'watch-ended') return !!event.openPullRequests?.length
    return !busyFinish(event) || (this.ripe(event) && !this.movedOn(event))
  }
  private ripe(event: WatcherEvent): boolean { return this.now() - Date.parse(event.observedAt) >= WATCHER_QUIET_MS }
  /**
   * How long a busy finish has been held, in whole minutes, once it goes by itself after WATCHER_QUIET_MS with its thread
   * idle on that turn, so its news says so plainly (#1263). Undefined for anything else: a finish told sooner with a
   * question or a failure, or one whose thread has begun another turn, which its note says instead.
   */
  heldMinutes(event: WatcherEvent): number | undefined {
    if (!busyFinish(event) || !this.ripe(event)) return undefined
    const thread = this.thread(this.snapshot(), event.target)
    if (!thread || thread.status === 'running' || thread.lastTurn?.id !== event.turnId) return undefined
    return Math.floor((this.now() - Date.parse(event.observedAt)) / 60_000)
  }
  /** Whether a finish's thread has begun another turn since: a held busy finish then rides with the next wake, never dropped. */
  private movedOn(event: WatcherEvent): boolean {
    const thread = this.thread(this.snapshot(), event.target)
    return !!thread?.lastTurn && thread.lastTurn.id !== event.turnId
  }
  /** Whether this is news of checks that newly failed: a failure, which goes in the short batch as a failed turn does. */
  private failedChecks(event: WatcherEvent): boolean {
    if (event.kind !== 'evidence-changed' || !this.waking.has(event.id)) return false
    const told = this.toldAttention.get(targetKey(event.target))
    return this.evidence.attentionFacts(event.target).some(fact => fact.kind === 'checks-failed' && !told?.has(fact.key))
  }
  /** Whether a pull request fact of this thread, by its key, is checks that failed. */
  private failedFact(target: WatcherThreadTarget, key: string): boolean {
    return this.evidence.attentionFacts(target).some(fact => fact.key === key && fact.kind === 'checks-failed')
  }
  /** What a thread's pull requests say that Watcher has not been told, for the words its news carries. */
  untoldAttention(target: WatcherThreadTarget): Map<string, Set<WatcherAttentionKind>> {
    const told = this.toldAttention.get(targetKey(target)), byPr = new Map<string, Set<WatcherAttentionKind>>()
    for (const fact of this.evidence.attentionFacts(target)) if (!told?.has(fact.key)) byPr.set(fact.pr, (byPr.get(fact.pr) ?? new Set()).add(fact.kind))
    return byPr
  }
  /**
   * Whether a thread's pull requests say something Watcher has not been told that wakes it (#1190, #2226): checks that
   * failed, every check passing or a merge. Checks that failed and then went back to running before the news went say
   * nothing new, so the news no longer needs Watcher by itself. The required checks passing while others still run rides
   * (#2432): the merge train waits for every check, so every check passing wakes Watcher even when it was told of the
   * required ones on that commit. The rest of what they say rides with news that wakes it.
   */
  private attentionUntold(target: WatcherThreadTarget): boolean {
    // Unread after a restart, before GitHub is read again, is unknown: news from before it keeps needing Watcher as it did.
    // Any other thread with no pull request facts has nothing to tell, however its news was marked (November 2, 2026).
    if (!this.evidence.readsPullRequests(target)) return this.restoredUnread.has(targetKey(target))
    const told = this.toldAttention.get(targetKey(target))
    for (const fact of this.evidence.attentionFacts(target)) {
      if (WAKING_ATTENTION.has(fact.kind) && !told?.has(fact.key)) return true
    }
    return false
  }
  /** Whether a thread's pull requests say something Watcher has not been told that only rides with news that wakes it (#2226). */
  private ridingUntold(target: WatcherThreadTarget): boolean {
    if (!this.evidence.readsPullRequests(target)) return false
    const told = this.toldAttention.get(targetKey(target))
    return this.evidence.attentionFacts(target).some(fact => !WAKING_ATTENTION.has(fact.kind) && !told?.has(fact.key))
  }
  /**
   * Forgets the pull request facts Watcher was told that are no longer true, so checks that fail again on the same commit,
   * or a conflict that comes back, are news again. A merge is always true: GitHub never unmerges, so one Watcher was told
   * stays told while its pull request is gone from the thread, and is no news when it comes back (#1495). Required checks
   * that passed stay told while every check has passed on the same commit, which says they did (#2226).
   */
  private forgetEnded(target: WatcherThreadTarget): void {
    const key = targetKey(target), told = this.toldAttention.get(key)
    if (!told?.size) return
    const now = this.evidence.attention(target)
    const passed = new Set([...now].flatMap(fact => { const { pr, kind, detail } = attentionFactParts(fact); return kind === 'checks-passed' ? [JSON.stringify([pr, detail])] : [] }))
    const passedOn = (fact: string): boolean => { const { pr, kind, detail } = attentionFactParts(fact); return kind === 'required-passed' && passed.has(JSON.stringify([pr, detail])) }
    const still = new Set([...told].filter(fact => now.has(fact) || isMergeFact(fact) || passed.size > 0 && passedOn(fact)))
    if (still.size !== told.size) this.toldAttention.set(key, still)
  }
  /** News a restart restored from the queue while its facts are not read again yet: it still needs Watcher, as it did. */
  private restoredNews(event: WatcherEvent): boolean {
    const latest = this.latestEvidence.get(evidenceEventScope(event))
    return !!latest?.restoredRefs && (latest.id === event.id || latest.legacyId === event.id)
  }
  /** When the earliest held busy finish starts to need Watcher by itself, if one is still waiting for that. */
  private ripensAt(): number | undefined {
    // One whose thread moved on never ripens into a wake (#2434), so it sets no deadline: past it, the pass would only run again at once.
    const times = this.pending.filter(event => busyFinish(event) && !this.attends(event) && !this.movedOn(event)).map(event => Date.parse(event.observedAt) + WATCHER_QUIET_MS)
    return times.length ? Math.min(...times) : undefined
  }
  /** A tool's answer gave Watcher this receipt as it stands: the same receipt is no news to it. */
  toldReceipt(operation: Pick<WatcherRecord['operations'][number], 'id' | 'deliveryState' | 'refusalCode' | 'creationUncertain'>): void {
    this.toldReceipts.delete(operation.id); this.toldReceipts.set(operation.id, receiptRevision(operation))
    while (this.toldReceipts.size > 2_000) this.toldReceipts.delete(this.toldReceipts.keys().next().value!)
    this.toldReceiptsVersion++
  }
  /**
   * Watcher's hidden wake-up left its queue whole (hiddenWakeUp.ts), holding these events. Told: Watcher has them. Failed
   * or withdrawn: what is still true waits again, to go in the next one. Unknown: the send may have gone, and is never
   * sent twice, so its news is forgotten and observed afresh, as after a restart. Anything but told is a miss, or a
   * withdrawal, and none of it is remembered as told.
   */
  settled(events: readonly WatcherEvent[], outcome: HiddenWakeUpOutcome): void {
    if (!this.started || this.closed) return
    this.lastSettled = { outcome, at: this.now() }; this.queuedWakeUp = undefined
    if (outcome !== 'told') for (const event of events) this.rememberPending.delete(event.id)
    this.noteToldAttention(events, outcome)
    // A held busy finish that earned its retry by ripening or by its thread moving on was not in this wake-up; one that
    // missed used that retry up, so the finish earns it again, within the same bound on tries (#1190).
    if (outcome !== 'told' && this.misses + 1 < WAKE_UP_TRIES) {
      const carried = new Set(events.map(event => event.id))
      for (const event of this.pending) if (busyFinish(event) && !carried.has(event.id)) this.ripened.delete(event.id)
    }
    // An unconsumed retry already says news that needs Watcher came since that one was made, which is news it did not carry.
    if (outcome === 'told') this.misses = 0
    else if (outcome === 'withdrawn') this.retries++
    else {
      this.misses++
      // Observed afresh, as after a restart, it goes again by itself, a bounded number of times. A sure failure waits for
      // news that needs Watcher, or for Watcher to come to rest.
      // A thread's own message cannot be observed afresh, and its thread was told it got through, so it goes again by itself too.
      // A watch's end that only rode earns none: it goes with the next news that wakes Watcher, as it would have.
      if ((outcome === 'unknown' || events.some(event => savedUntilTold(event) && this.attends(event))) && this.misses < WAKE_UP_TRIES) this.retries++
    }
    if (outcome === 'unknown') { this.forget(events); this.observe(); return }
    if (outcome !== 'told') this.withPassReads(() => this.returned(events))
    this.batch()
  }
  /** A send carries these events: what Watcher would be told of their threads' own and pull requests' facts with them. */
  private carrying(events: readonly WatcherEvent[]): void {
    for (const event of events) if (event.kind === 'evidence-changed') { this.toldLocalAs(event); this.carriedAttention.set(event.id, this.evidence.attention(event.target)) }
    while (this.carriedAttention.size > 2_000) this.carriedAttention.delete(this.carriedAttention.keys().next().value!)
  }
  /** What a send that carried these events tells of their pull requests' facts, by how it settled. */
  private noteToldAttention(events: readonly WatcherEvent[], outcome: HiddenWakeUpOutcome): void {
    for (const event of events) {
      if (outcome === 'told' && event.kind === 'evidence-changed') this.restoredUnread.delete(targetKey(event.target))
      const carried = this.carriedAttention.get(event.id)
      this.carriedAttention.delete(event.id)
      // A send whose result is unknown went out with these facts, so the same facts are no news again: a pull request
      // that merged is not told once more each time (#1263). Failed checks are, since a failure must not be lost.
      const told = outcome === 'told' ? carried : outcome === 'unknown' && carried ? new Set([...carried].filter(fact => !this.failedFact(event.target, fact))) : undefined
      if (!told) continue
      // A wake-up carries what holds as it goes, so a merge told before it, whose pull request has gone from the thread for
      // now, is kept (#1495): no more of them than a thread can link and its branch's own, the oldest going first, so
      // never one the wake-up carried.
      const key = targetKey(event.target), kept = new Set([...[...this.toldAttention.get(key) ?? []].filter(fact => isMergeFact(fact) && !told.has(fact)), ...told])
      for (const fact of [...kept].filter(isMergeFact).slice(0, -(GIT_PULL_REQUEST_LINKS_MAX + 1))) kept.delete(fact)
      this.toldAttention.delete(key); this.toldAttention.set(key, kept)
      while (this.toldAttention.size > 2_000) this.toldAttention.delete(this.toldAttention.keys().next().value!)
    }
  }
  /**
   * The news that rides, for a message the user sends Watcher (#2226): the user's own message is a wake too, so it carries
   * what waits that wakes no one, and no wake-up carries that again. A thread with news that wakes Watcher keeps its riding
   * news for that wake-up, and so does one whose turn end waits for its Git read; a finish waiting on its work is not news
   * that rides. `told` records what went as told once the provider has the message, or may have it; `back` puts it back to
   * wait, as it was, when the message never went.
   */
  takeRiding(watcher: WatcherThreadTarget): { readonly news: WatcherNews; told(): void; back(): void } | undefined {
    if (!this.started || this.closed) return undefined
    return this.withPassReads(() => {
      // What is no longer due leaves the wait now, as on every other pass: a watch's end dropped here was forgotten on disk.
      const due = this.pending = this.stillDue(this.pending), held = this.heldForGitRead()
      const waking = new Set(due.filter(event => this.attends(event)).map(event => targetKey(event.target)))
      const riding = due.filter(event => !this.attends(event) && !busyFinish(event) && !waking.has(targetKey(event.target)) && !this.waitsForGitRead(event, held))
      if (!riding.length) return undefined
      const news = foldWatcherNews(undefined, { source: 'watcher', watcher, events: riding, omitted: 0 })
      const events = news.events, ids = new Set(events.map(event => event.id))
      // Only what the news names leaves the wait: what its limits left out goes with the next news instead.
      this.pending = due.filter(event => !ids.has(event.id))
      this.carrying(events)
      let settled = false
      return { news: { ...news, omitted: 0 },
        told: () => {
          if (settled || this.closed) return
          settled = true
          this.noteToldAttention(events, 'told')
          void this.options.remember(events.map(event => event.id)).catch(() => undefined)
          // Told riding with the user's message: what was saved until told is done with (SBB-2996-L1).
          const saved = new Set(events.filter(savedUntilTold).map(event => event.id))
          if (saved.size) this.options.forgetSaved?.(saved)
        },
        back: () => {
          if (settled || this.closed) return
          settled = true
          for (const event of events) { this.carriedAttention.delete(event.id); if (event.kind === 'evidence-changed') this.toldLocal.delete(targetKey(event.target)) }
          this.withPassReads(() => {
            this.pending = this.stillDue(foldWatcherEvents(events, this.pending))
            // Pull request news that went out of date while the send was tried is made again as its facts stand, so what
            // they say that was not told still rides.
            const again = new Map(events.filter(event => event.kind === 'evidence-changed').map(event => [targetKey(event.target), event.target]))
            for (const [key, target] of again) {
              if (!this.pending.some(event => event.kind === 'evidence-changed' && targetKey(event.target) === key) && this.ridingUntold(target)) this.evidenceChanged(target, [], false, 'again')
            }
          })
          this.batch()
        } }
    })
  }
  /**
   * News that went back unsent waits again, ahead of what came since, which wins where both say the same. Evidence whose
   * facts moved on since, as a thread's own facts do, is told again as they stand now, with a turn end still waiting.
   * A pull request's change still needs Watcher: evidence that replaced it carries it, and so does its retelling.
   */
  private returned(events: readonly WatcherEvent[]): void {
    const later = new Map(this.pending.map(event => [eventSlot(event), event]))
    const again = new Map<string, { target: WatcherThreadTarget; wakes: boolean; scopes: Set<string> }>()
    for (const event of events) {
      if (event.kind !== 'evidence-changed') continue
      const replaced = later.get(eventSlot(event)), wakes = this.waking.has(event.id)
      // Not told after all, so Watcher's last word of the thread's own facts is no longer this one.
      this.toldLocal.delete(targetKey(event.target))
      if (replaced?.kind === 'evidence-changed') { if (wakes) this.wake(replaced.id) }
      else if (!this.due(event)) {
        const key = targetKey(event.target)
        const entry = again.get(key) ?? { target: event.target, wakes: false, scopes: new Set<string>() }
        entry.wakes = entry.wakes || wakes
        entry.scopes.add(evidenceEventScope(event))
        again.set(key, entry)
      }
    }
    this.pending = this.stillDue(foldWatcherEvents(events, this.pending))
    for (const [key, { target, wakes, scopes }] of again) {
      if (!this.pending.some(event => event.kind === 'evidence-changed' && targetKey(event.target) === key)) {
        // Clear superseded latestEvidence when a concurrent flush popped a newer non-waking event so waking PR news is not deduplicated away.
        if (wakes && this.attentionUntold(target)) for (const scope of scopes) this.latestEvidence.delete(scope)
        this.evidenceChanged(target, [], false, wakes ? 'again' : false)
      }
    }
  }
  /** Watcher is told this evidence's thread's own facts: a wake-up was made with it. */
  private toldLocalAs(event: WatcherEvent): void {
    const key = targetKey(event.target), local = this.localAt.get(event.id)
    this.toldLocal.delete(key)
    if (local !== undefined) this.toldLocal.set(key, local)
    while (this.toldLocal.size > 2_000) this.toldLocal.delete(this.toldLocal.keys().next().value!)
  }
  private wake(id: string): void {
    this.waking.delete(id); this.waking.add(id)
    while (this.waking.size > 2_000) this.waking.delete(this.waking.values().next().value!)
  }
  /**
   * Forgets that these events were told, so what is still true is observed afresh and told in a new wake-up; what is no
   * longer true stays untold. As a restart does: a quiet episode already told is open again, and the thread's own facts
   * ride with its turn's end told again. A pull request's facts the send carried stay told (`settled`), so they are made
   * into news again only while one of them is untold, as failed checks are.
   */
  private forget(events: readonly WatcherEvent[]): void {
    const pullRequests = new Map<string, WatcherThreadTarget>()
    for (const event of events) {
      this.deleteSeen(event.id); this.rememberPending.delete(event.id)
      this.reobserved.delete(event.id); this.reobserved.add(event.id)
      while (this.reobserved.size > 2_000) this.reobserved.delete(this.reobserved.values().next().value!)
      if (event.kind === 'evidence-changed') {
        const scope = evidenceEventScope(event)
        if (this.latestEvidence.get(scope)?.id === event.id) this.latestEvidence.delete(scope)
        this.toldLocal.delete(targetKey(event.target))
        if (this.waking.has(event.id) && this.attentionUntold(event.target)) pullRequests.set(targetKey(event.target), event.target)
      }
      if (event.kind === 'work-settled') this.oweWorkSettled(workSettledScope(event.target, event.turnId))
      if (event.kind === 'quiet') {
        const progress = this.progress.get(targetKey(event.target))
        if (progress) { progress.quiet = false; progress.cancel?.(); delete progress.cancel }
      }
    }
    this.recent = this.recent.filter(event => !events.some(item => item.id === event.id))
    for (const target of pullRequests.values()) this.evidenceChanged(target, [], false, 'again')
    // A closing is news of a change, which observing afresh cannot see again, so it is made again here while still due.
    for (const event of events) {
      const { requestCardId, requestCardKind, delegatedThreadId, answeredByUser, endedWithoutAnswer } = event
      const fields = { ...requestCardId === undefined ? {} : { requestCardId }, ...requestCardKind === undefined ? {} : { requestCardKind },
        ...delegatedThreadId === undefined ? {} : { delegatedThreadId }, ...answeredByUser ? { answeredByUser } : {}, ...endedWithoutAnswer ? { endedWithoutAnswer } : {} }
      if (event.kind === 'request-closed' && this.due(event)) this.event('request-closed', event.target, [requestCardId, delegatedThreadId ?? null], fields)
    }
    // A restart is news of a change too: one whose send may not have gone is told again while its thread is still there.
    // So is a move, or a watch a settle ended, which nothing observes again.
    const restarted = events.filter(event => (event.kind === 'threads-restarted' || event.kind === 'thread-moved' || event.kind === 'watch-ended') && this.due(event))
    if (restarted.length) this.tell(restarted)
  }
  /**
   * The events still due. Work-settled news whose work started again before delivery is not sent; its turn is owed it
   * again, so it comes once the work truly reaches zero. A turn end, quiet or card that is no longer due was never told,
   * so it is forgotten as seen: if it is true again, as under another request after its own stopped, it is news again.
   */
  private stillDue(events: readonly WatcherEvent[]): WatcherEvent[] {
    let rewatched: Set<string> | undefined
    const kept = events.filter(event => {
      if (this.due(event)) return true
      // A watch's end dropped because the thread is watched again is done with, on disk too (SBB-2996-L1).
      if (event.kind === 'watch-ended' && this.record().current && this.watchedAgain(event.target)) (rewatched ??= new Set()).add(event.id)
      // Never told: once it is true again it is news again, under whichever request then tells the thread's news.
      if (TOLD_ONCE.has(event.kind)) this.deleteSeen(event.id)
      if (event.kind === 'work-settled') this.oweWorkSettled(workSettledScope(event.target, event.turnId))
      return false
    })
    if (rewatched) this.options.forgetSaved?.(rewatched)
    return kept
  }
  /** Whether a standing watch or an open request works with the thread now, as the pass's workers say (CONTEXT.md, Watched thread). */
  private watchedAgain(target: WatcherThreadTarget): boolean {
    return (this.workerIndex(false).byTarget.get(targetKey(target)) ?? []).some(({ participant }) => participant.state === 'participating' && !participant.automationStopped)
  }
  /**
   * Sotto restarted these threads, Watcher's own among them or not, when the usage limit of `provider` that had stopped
   * them reset (ADR-0144). Watcher hears of each, watched or not, since unwatched threads carry on too: a watched one under
   * the request that watches it, as its other news goes, and one no request watches under none.
   */
  threadsRestarted(provider: string, targets: readonly WatcherThreadTarget[], cause?: 'work-left' | 'resumed'): void {
    if (!this.started || this.closed || !targets.length) return
    const observedAt = new Date(this.now()).toISOString()
    const events = this.withPassReads(() => targets.map((target): WatcherEvent => {
      const eligible = (this.workerIndex(false).byTarget.get(targetKey(target)) ?? []).filter(({ participant }) => participant.state === 'participating' && !participant.automationStopped)
      const one = eligible.find(item => item.request.standingWatchId !== undefined) ?? eligible.at(-1)
      return { kind: 'threads-restarted', target, requestId: one?.request.id ?? WATCHER_UNWATCHED_REQUEST_ID, generation: one?.participant.generation ?? 0,
        observedAt, restartedBy: provider, ...cause ? { restartCause: cause } : {}, id: observationDigest(['threads-restarted', target, observedAt]) }
    }))
    this.tell(events)
  }
  /**
   * A move the user made of a thread to another machine ended (#1178). Sotto ran it, not Watcher, so Watcher hears of
   * each, watched or not: under the request that watched the thread here, and one no request watched under none.
   */
  threadMoved(move: { readonly moveId: string; readonly source: WatcherThreadTarget; readonly movedTo?: WatcherThreadTarget | undefined; readonly machine: string; readonly outcome: 'moved' | 'stayed' | 'given-back' | 'kept' }): void {
    if (!this.started || this.closed) return
    const observedAt = new Date(this.now()).toISOString()
    const event = this.withPassReads((): WatcherEvent => {
      // A thread that moved took its watch with it before it settled, so the request is found on the new thread.
      const one = this.watching(move.source) ?? (move.movedTo ? this.watching(move.movedTo) : undefined)
      return { kind: 'thread-moved', target: move.source, requestId: one?.request.id ?? WATCHER_UNWATCHED_REQUEST_ID, generation: one?.participant.generation ?? 0,
        observedAt, moveId: move.moveId, moveOutcome: move.outcome, machine: move.machine.slice(0, 200), ...move.movedTo ? { movedTo: move.movedTo } : {},
        id: observationDigest(['thread-moved', move.moveId]) }
    })
    this.tell([event])
  }
  /**
   * The user settled a watched thread, or its project, and so ended Watcher's watch on it (ADR-0073, amendment of December
   * 5, 2026). Told once per watch, under no request, since none watches the thread now. It wakes Watcher by itself only when
   * `openPullRequests` names a pull request still open, which is out of the merge train now; otherwise it rides with the next news.
   * Undefined when Watcher's news is not running. The caller saves it with the told news and sends it with `tellSaved`.
   */
  watchEndedEvent(watchId: string, target: WatcherThreadTarget, openPullRequests: readonly number[]): WatcherEvent | undefined {
    if (!this.started || this.closed) return undefined
    return { kind: 'watch-ended', target, requestId: WATCHER_UNWATCHED_REQUEST_ID, generation: 0, observedAt: new Date(this.now()).toISOString(),
      ...openPullRequests.length ? { openPullRequests: openPullRequests.slice(0, 20) } : {}, id: observationDigest(['watch-ended', watchId]) }
  }
  /**
   * A thread sent Watcher a message with `tell_watcher` (ADR-0073, amendment of November 2, 2026): news whether or not a
   * request watches the thread, under the request Sotto opened for it, else the one that watches it, else none. Undefined
   * when Watcher's news is not running, so the thread is told nothing got through.
   */
  toldEvent(target: WatcherThreadTarget, id: string, told: NonNullable<WatcherEvent['told']>, opened: string | undefined): WatcherEvent | undefined {
    if (!this.started || this.closed) return undefined
    return this.withPassReads((): WatcherEvent => {
      const one = this.watching(target)
      return { kind: 'thread-told', target, requestId: opened ?? one?.request.id ?? WATCHER_UNWATCHED_REQUEST_ID, generation: one?.participant.generation ?? 0,
        observedAt: new Date(this.now()).toISOString(), told, id }
    })
  }
  /**
   * The user answered a card of Watcher's own question (#2228): news under the request the answer opened (#2482), else the
   * one that watches the thread a settle question names, else under none. Undefined when Watcher's news is not running.
   */
  answeredEvent(target: WatcherThreadTarget, id: string, answered: NonNullable<WatcherEvent['answered']>, opened?: string): WatcherEvent | undefined {
    if (!this.started || this.closed) return undefined
    return this.withPassReads((): WatcherEvent => {
      const one = answered.settle ? this.watching(target) : undefined
      return { kind: 'user-answered', target, requestId: opened ?? one?.request.id ?? WATCHER_UNWATCHED_REQUEST_ID, generation: one?.participant.generation ?? 0,
        observedAt: new Date(this.now()).toISOString(), answered, id }
    })
  }
  /**
   * A thread's READY TO MERGE (#2229): news whether or not a request watches the thread, under the request that watches
   * it, else none. It opens no request. Undefined when Watcher's news is not running, so the thread is told it did not get through.
   */
  readyEvent(target: WatcherThreadTarget, id: string, ready: NonNullable<WatcherEvent['ready']>): WatcherEvent | undefined {
    if (!this.started || this.closed) return undefined
    return this.withPassReads((): WatcherEvent => {
      const one = this.watching(target)
      return { kind: 'thread-ready', target, requestId: one?.request.id ?? WATCHER_UNWATCHED_REQUEST_ID, generation: one?.participant.generation ?? 0,
        observedAt: new Date(this.now()).toISOString(), ready, id }
    })
  }
  /**
   * The request news of a thread Sotto tells unasked goes under (a move, a thread's message, its READY TO MERGE): the one
   * whose standing watch keeps the thread, else the newest it takes part in, else none. Read inside `withPassReads`.
   */
  private watching(target: WatcherThreadTarget) {
    const eligible = (this.workerIndex(false).byTarget.get(targetKey(target)) ?? []).filter(({ participant }) => participant.state === 'participating' && !participant.automationStopped)
    return eligible.find(item => item.request.standingWatchId !== undefined) ?? eligible.at(-1)
  }
  /** Saved messages from threads go out: just made, or back from a restart that found them untold. */
  tellSaved(events: readonly WatcherEvent[]): void {
    if (this.started && !this.closed && events.length) this.tell(events)
  }
  /** Swarm changes are one piece of news about the watched lead, never one wake-up per angle. */
  swarmProgress(target: WatcherThreadTarget, swarm: NonNullable<WatcherEvent['swarm']>): void {
    this.event('swarm-progress', target, [swarm.id, swarm.done, swarm.failed, swarm.queued], { swarm })
  }
  /** News made outside a pass, which needs Watcher by itself: it waits in the ordinary batch with whatever else came. */
  private tell(events: readonly WatcherEvent[]): void {
    for (const event of events) this.seen.add(event.id)
    while (this.seen.size > 2_000) this.deleteSeen(this.seen.values().next().value!)
    this.retries++; this.lastNewsAt = this.now()
    if (this.retryFailures >= RETRY_LIMIT) { this.retryFailures = 0; this.retryAt = 0 }
    this.recent = foldWatcherEvents(this.recent, events).slice(-400)
    this.pending = this.stillDue(foldWatcherEvents(this.pending, events))
    this.batch()
  }
  /** `key` is the target's key, when the caller has it already. */
  private event(kind: WatcherEvent['kind'], target: WatcherThreadTarget, identity: unknown, extra: Partial<WatcherEvent> = {}, key = targetKey(target)): void {
    if (!this.started || this.closed) return
    if (kind === 'work-settled' && this.owedWorkSettled.size === 0) return
    if ((kind === 'turn-finished' || kind === 'work-settled') && this.options.swarmPending?.(target)) return
    // A thread a watched thread delegated to is that thread's to watch: its news reaches Watcher through it (#1190).
    if (this.delegatedOwner.has(key)) return
    const matching = this.workerIndex(kind === 'taken-over').byTarget.get(key) ?? []
    // A thread's news is told once, under one of the requests it takes part in: its standing watch, or else the newest.
    // A takeover is each participation's own.
    const eligible = kind === 'taken-over' ? matching : matching.filter(({ participant }) => participant.state === 'participating' && !participant.automationStopped)
    const one = kind === 'taken-over' ? undefined : eligible.find(item => item.request.standingWatchId !== undefined) ?? eligible.at(-1)
    const telling = kind === 'taken-over' ? matching : one ? [one] : []
    for (const { request, participant } of telling) {
      if (kind !== 'taken-over' && (participant.state !== 'participating' || participant.automationStopped)) continue
      if (kind === 'taken-over' && participant.state !== 'taken-over') continue
      const stableId = TOLD_ONCE.has(kind) ? observationDigest([kind, target, identity]) : observationDigest([kind, request.id, target, participant.generation, identity])
      let id = stableId
      // One work-settled event per turn that finished with background work running. A finish observed busy carries its
      // scope in its ID, so the saved ID alone tells a restart which turn still owes one.
      const settleScope = kind === 'turn-finished' || kind === 'turn-failed' || kind === 'work-settled' ? workSettledScope(target, extra.turnId) : undefined
      if (kind === 'work-settled' && !this.owedWorkSettled.has(settleScope!)) continue
      const busyId = settleScope && kind !== 'work-settled' ? `${stableId}.${settleScope}` : undefined
      if (kind === 'evidence-changed') {
        const scope = observationDigest([kind, request.id, target, participant.generation]), fingerprint = observationDigest(identity)
        const previous = this.latestEvidence.get(scope), attention = this.evidenceAttention
        if (previous?.fingerprint === fingerprint && (previous.attention ?? '') === attention) { delete previous.restoredRefs; continue }
        // Missing source observations at restart are unknown; the waiting queue supplies text-free references.
        if (previous?.restoredRefs) continue
        // Preserve the latest state across restart; a return to an earlier state is a new occurrence.
        id = [scope, fingerprint, observationDigest([stableId, previous?.id ?? null])].join('.')
        const legacyId = !previous ? [stableId, observationDigest([kind, request.id, target, participant.generation,
          this.evidence.read(target).map(item => item.id)])].find(candidate => this.seen.has(candidate)) : undefined
        this.latestEvidence.delete(scope); this.latestEvidence.set(scope, { fingerprint, id, ...(legacyId ? { legacyId } : {}), ...attention ? { attention } : {} })
        while (this.latestEvidence.size > 2_000) this.latestEvidence.delete(this.latestEvidence.keys().next().value!)
        // Older saved IDs remain readable and deduplicate only the first reconciled observation.
        if (legacyId) continue
      } else if (this.seen.has(id) || busyId && this.seen.has(busyId)) continue
      // Only a finish delivered as busy is owed: one already delivered as done stays done if work shows up later.
      else if (busyId && extra.backgroundWorkCount) { id = busyId; this.oweWorkSettled(settleScope!) }
      if (kind === 'work-settled') { this.owedWorkSettled.delete(settleScope!); this.owedWorkSettledVersion++ }
      const event: WatcherEvent = { ...extra, kind, target, requestId: request.id, generation: participant.generation,
        observedAt: new Date(this.now()).toISOString(), id }
      this.seen.add(event.id)
      if (kind === 'evidence-changed' && this.evidenceWakes) this.wake(event.id)
      // News that needs Watcher in itself, and was not just let go of, may make a wake-up after one that missed.
      if ((kind !== 'evidence-changed' || this.evidenceWakes === 'fresh') && !busyFinish(event) && !this.reobserved.has(event.id)) this.retries++
      if (this.attends(event)) this.lastNewsAt = this.now()
      if (kind === 'evidence-changed') {
        this.localAt.set(event.id, this.evidence.digest(target, 'local'))
        while (this.localAt.size > 2_000) this.localAt.delete(this.localAt.keys().next().value!)
      }
      // Seen identities are bounded in memory and persisted only after a successful queue save.
      while (this.seen.size > 2_000) this.deleteSeen(this.seen.values().next().value!)
      if (this.retryFailures >= RETRY_LIMIT) { this.retryFailures = 0; this.retryAt = 0 }
      this.recent = foldWatcherEvents(this.recent, [event]).slice(-400)
      this.pending = this.stillDue(foldWatcherEvents(this.pending, [event]))
      this.batch()
    }
  }
  private canDeliver(): boolean {
    const watcher = this.record().current?.target
    return !!watcher && this.options.canDeliver(watcher)
  }
  private batch(): void {
    const available = this.canDeliver()
    if (available !== this.deliveryAvailable) {
      this.deliveryAvailable = available
      this.retryFailures = 0; this.retryAt = 0
      this.cancelBatch?.(); this.cancelBatch = undefined
    }
    if (this.closed || !this.pending.length && !this.rememberPending.size
      || !available && !this.rememberPending.size || this.retryFailures >= RETRY_LIMIT) {
      this.cancelBatch?.(); this.cancelBatch = undefined
      return
    }
    this.cancelRipen?.(); this.cancelRipen = undefined
    // A held busy finish that ripens, or whose thread moves on, becomes news that needs Watcher: counted once, as new news.
    for (const event of this.pending) if (busyFinish(event) && (this.ripe(event) || this.movedOn(event)) && !this.ripened.has(event.id)) {
      this.ripened.add(event.id); this.retries++; this.lastNewsAt = this.now()
      while (this.ripened.size > 2_000) this.ripened.delete(this.ripened.values().next().value!)
    }
    // News waits in memory while it may not make a wake-up: a thread's own facts with nothing that needs Watcher beside
    // them, a finish still waiting on its work, anything while Watcher's hidden wake-up is still in its queue, and
    // anything after a miss until a retry is due.
    if (!this.rememberPending.size && !this.worthTelling(this.pending)) {
      this.cancelBatch?.(); this.cancelBatch = undefined
      const ripens = this.ripensAt()
      // Only once its time is up, so a timer that fires early cannot start the wait again from inside itself.
      if (ripens !== undefined) this.cancelRipen = this.schedule(() => { this.cancelRipen = undefined; if (this.now() + 5 >= ripens) this.batch() }, Math.max(0, ripens - this.now()))
      return
    }
    // Observations and new events cannot shorten an outstanding persistence backoff.
    if (this.retryAt && this.cancelBatch) return
    if (!this.cancelBatch) this.firstPending = this.now()
    this.cancelBatch?.()
    // A turn end waiting for its Git read holds only its own thread's turn end and riding evidence; waking PR news and other threads keep the batch's own limits.
    const held = this.heldForGitRead(), now = this.now(), gitRead = held.size ? Math.min(...held.values()) - now : 0
    // Single pass over pending events with zero array allocations; waking PR news never stretches to a Git read,
    // and an arriving urgent event never pushes a held urgent turn end past its Git-read deadline.
    let urgent = false, heldUrgent = false, wakingPr = false, unheldAttention = false
    for (const event of this.pending) {
      const isUrgent = WATCHER_URGENT_KINDS.has(event.kind) || this.failedChecks(event)
      if (held.size && this.waitsForGitRead(event, held)) {
        if (isUrgent) heldUrgent = true
      } else {
        if (isUrgent) urgent = true
        if (held.size && this.attends(event)) {
          unheldAttention = true
          if (event.kind === 'evidence-changed') wakingPr = true
        }
      }
    }
    const free = held.size > 0 && unheldAttention && (this.misses === 0 || this.retries > this.consumedRetries) && this.options.wakeUpQueued?.() !== true
    const ordinaryWindow = Math.min(Math.max(this.lastNewsAt, this.firstPending) + this.ordinary.quietMs, this.firstPending + this.ordinary.maxMs) - now
    const ordinary = !held.size || wakingPr ? ordinaryWindow : Math.max(ordinaryWindow, free ? Math.min(gitRead, this.firstPending + this.ordinary.maxMs - now) : gitRead)
    const urgentDelay = Math.min(WATCHER_BATCH_MS, this.firstPending + WATCHER_BATCH_MAX_MS - now)
    const delay = this.retryAt ? this.retryAt - now
      : urgent ? (heldUrgent ? Math.min(urgentDelay, gitRead) : urgentDelay)
        : heldUrgent ? Math.min(gitRead, ordinary)
          : ordinary
    this.cancelBatch = this.schedule(() => { this.cancelBatch = undefined; this.flush() }, Math.max(0, delay))
  }
  /**
   * One wake-up's news of these events. News that only rides goes last, so the note's size, which gives way from its last
   * line, never cuts what woke Watcher for it. When the limits on events and threads leave some out, what wakes Watcher
   * goes first and what was left out waits for the next wake-up rather than being lost (#2226); what folding replaced, as a
   * takeover does, is gone.
   */
  private newsWithRoom(watcher: WatcherThreadTarget, events: readonly WatcherEvent[]): WatcherNews {
    const folded = foldWatcherEvents([], events)
    const rides = (event: WatcherEvent): boolean => WATCHER_RIDING_KINDS.has(event.kind) || (event.kind === 'evidence-changed' || event.kind === 'watch-ended') && !this.attends(event)
    const all = [...folded.filter(event => !rides(event)), ...folded.filter(rides)]
    let news = foldWatcherNews(undefined, { source: 'watcher', watcher, events: all, omitted: 0 })
    if (news.events.length === all.length) return news
    const waking = new Set(all.filter(event => this.attends(event)).map(event => event.id))
    news = foldWatcherNews(undefined, { source: 'watcher', watcher, events: [...all.filter(event => waking.has(event.id)), ...all.filter(event => !waking.has(event.id))], omitted: 0 })
    const sent = new Set(news.events.map(event => event.id))
    this.pending = foldWatcherEvents(all.filter(event => !sent.has(event.id)), this.pending)
    return news
  }
  /**
   * Whether these events may make Watcher's next hidden wake-up (hiddenWakeUp.ts): some of them need Watcher, none is in
   * its queue, and none missed since the last that reached it, or a retry is due.
   */
  private worthTelling(events: readonly WatcherEvent[]): boolean {
    return events.length > 0 && this.needsAttention(events) && (this.misses === 0 || this.retries > this.consumedRetries) && this.options.wakeUpQueued?.() !== true
  }
  /** A turn end, and the thread's own riding facts that wait with it, wait for that thread's Git read; waking pull request news does not. */
  private waitsForGitRead(event: WatcherEvent, held: ReadonlyMap<string, number>): boolean {
    return held.has(targetKey(event.target)) && (TURN_ENDS.has(event.kind) || event.kind === 'evidence-changed' && !this.attends(event))
  }
  /**
   * The threads whose waiting turn end still holds their own news for its Git read, and until when: none once the read
   * has changed the thread's own facts, once its time is up, or when no turn end of that thread is waiting.
   */
  private heldForGitRead(): Map<string, number> {
    const held = new Map<string, number>()
    for (const [key, wait] of this.settling) {
      if (wait.until <= this.now() || this.evidence.digest(wait.target, 'local') !== wait.local) { this.settling.delete(key); continue }
      if (this.pending.some(event => targetKey(event.target) === key && TURN_ENDS.has(event.kind))) held.set(key, wait.until)
    }
    return held
  }
  private flush(): void {
    const { held, due, watcher } = this.withPassReads(() => ({ held: this.heldForGitRead(), due: this.canDeliver() ? this.stillDue(this.pending) : [], watcher: this.record().current?.target }))
    // A finish still waiting on its work goes with that work's news, a question or a failure, or once ripe; other
    // ordinary news going now does not take it along. One whose thread has moved on waits on nothing, and goes with any (#2434).
    const settling = new Set(due.filter(event => event.kind === 'work-settled').map(event => JSON.stringify([targetKey(event.target), event.turnId ?? null])))
    const toldLater = toldEventsForLater(due)
    const urgent = due.some(event => !toldLater.has(event.id) && !this.waitsForGitRead(event, held) && (WATCHER_URGENT_KINDS.has(event.kind) || this.failedChecks(event)))
    const stays = (event: WatcherEvent) => toldLater.has(event.id) || this.waitsForGitRead(event, held)
      || !urgent && busyFinish(event) && !this.attends(event) && !this.movedOn(event) && !settling.has(JSON.stringify([targetKey(event.target), event.turnId ?? null]))
    const ready = due.filter(event => !stays(event))
    const events = this.worthTelling(ready) ? ready : []
    if (events.length) this.pending = due.filter(stays)
    if (this.closed) return
    // Only news still waiting for its thread's Git read is left: it goes when that wait ends.
    if (!events.length && !this.rememberPending.size) { if (held.size) this.batch(); return }
    const news = watcher && events.length ? this.newsWithRoom(watcher, events) : undefined
    // The retries this wake-up answers: those counted by now. One counted while it is saved is for the next.
    const retries = this.retries
    this.tail = this.tail.catch(() => undefined).then(async () => {
      if (this.closed) return
      let failed = false
      // A fresh pass after the wait: the state may have moved, but one recheck reads it once for every event.
      // Waking pull request evidence whose local revision went stale while waiting in the lane is retold afresh via `returned`.
      const valid = news && { ...news, events: this.withPassReads(() => {
        const kept = this.stillDue(news.events)
        if (kept.length < news.events.length) {
          const keptIds = new Set(kept.map(event => event.id))
          const droppedWaking = news.events.filter(event => event.kind === 'evidence-changed' && !keptIds.has(event.id) && this.attends(event))
          if (droppedWaking.length) this.returned(droppedWaking)
        }
        return kept
      }) }
      // What went stale while it waited may leave a thread's own facts alone, which wake no one: they wait with the rest.
      if (valid?.events.length && !this.needsAttention(valid.events)) {
        const kept = valid.events; valid.events = []
        this.withPassReads(() => this.returned(kept))
      }
      if (valid?.events.length) {
        try {
          // Recheck after the serialized lane; recipient refusal is held, not retried by a timer. One hidden wake-up at a time.
          if (this.canDeliver() && this.options.wakeUpQueued?.() !== true) {
            await this.inLane('deliver', () => this.options.deliver(valid))
            if (this.closed) return
            this.consumedRetries = Math.max(this.consumedRetries, retries)
            this.queuedWakeUp = { since: this.now(), events: valid.events.filter(event => this.attends(event)) }
            this.carrying(valid.events)
            for (const event of valid.events) this.rememberPending.add(event.id)
            while (this.rememberPending.size > 1_000) this.rememberPending.delete(this.rememberPending.values().next().value!)
          } else this.withPassReads(() => this.returned(valid.events))
        } catch {
          if (this.closed) return
          // Keep the full batch behind the delivery limit; later observations and withdrawal still win, and waking PR facts stay waking.
          this.withPassReads(() => this.returned(valid.events))
          failed = this.canDeliver()
        }
      }
      const ids = [...this.rememberPending]
      if (ids.length) {
        try {
          await this.inLane('remember', () => this.options.remember(ids))
          for (const id of ids) this.rememberPending.delete(id)
        } catch { if (!this.closed) failed = true }
      }
      if (this.closed) return
      if (failed) {
        this.cancelBatch?.(); this.cancelBatch = undefined
        this.retryFailures++
        this.retryAt = this.now() + Math.min(RETRY_MAX_MS, WATCHER_BATCH_MS * 2 ** (this.retryFailures - 1))
        this.options.failed?.()
      } else { this.retryFailures = 0; this.retryAt = 0 }
      this.batch()
    })
  }
  observe(): void { this.withPassReads(() => this.observePass()) }
  /** A pass over every thread, watched or not, for a read of Watcher's that may name any of them. */
  observeAll(): void {
    const owed = this.cancelObserve ? this.owedAfter : undefined
    this.everyThread = true
    try { this.observe() } finally { this.everyThread = false }
    // It took the owed pass's place, so the room hears what it found, as it would have.
    if (owed && !this.cancelObserve) owed()
  }
  /**
   * The pass for an update. It runs at once when a turn, a request card, background work, a connection or the record
   * moved, since a turn that finishes as the next one starts is seen only in the update between them. Otherwise, as
   * while a thread streams, it runs at most every WATCHER_OBSERVE_MS, and once more after the last update, followed by
   * `after`. A pass that runs sooner, as one for a later update does, takes the owed one's place and `after` with it,
   * since its caller publishes what it found.
   */
  observeSoon(after: () => void): void {
    if (!this.started || this.closed) return
    this.withPassReads(() => {
      const wait = this.observedAt + WATCHER_OBSERVE_MS - this.now(), edges = this.observedEdges
      if (wait <= 0 || !edges) { this.observe(); return }
      const record = this.record()
      if (edges.record !== record) { this.observe(); return }
      const snapshot = this.snapshot()
      if (!this.edgesUnchanged(snapshot, record, edges) && edges.threads !== this.computeThreadEdges(snapshot, record).threads) { this.observe(); return }
      this.owedAfter = after
      this.cancelObserve ??= this.schedule(() => { this.cancelObserve = undefined; this.observe(); after() }, wait)
    })
  }
  /** Bounded O(1) proof that `computeThreadEdges(snapshot, record)` matches the last pass when touched threads keep identical edges. */
  private edgesUnchanged(snapshot: AgentHostSnapshot, record: Readonly<WatcherRecord>, edges: { record: Readonly<WatcherRecord>; fast?: ObservedEdgesFast }): boolean {
    const fast = edges.fast
    if (!fast || !isImmutableWatcherRecord(record) || fast.connected !== snapshot.connected || fast.hostId !== snapshot.hostId) return false
    const index = this.hostsIndex(snapshot)
    if (!index) return false
    const touched = this.touchedSince(snapshot)
    if (!touched || touched.delegations || touched.keys.size > 32) return false
    // `touchedSince` guarantees no thread was added, removed, or reordered, and every mutated thread is in `touched.keys`.
    // Check only the <= 32 touched threads: unwatched threads cannot become watchers, and touched watched/watcher threads
    // (e.g. text streaming) stay unchanged whenever their edge signature matches `fast.rowEdges`, avoiding `index.watchers()`.
    const edgeKeys = fast.edgeKeys, rowEdges = fast.rowEdges
    for (const key of touched.keys) {
      const nextThread = index.thread(keyTarget(key))
      if (!edgeKeys.has(key)) {
        if (nextThread?.kind === 'watcher') return false
        continue
      }
      const prev = rowEdges.get(key)
      if (!prev || !nextThread || (nextThread.kind === 'watcher') !== prev.wasWatcher || threadEdgeText(nextThread) !== prev.text) return false
    }
    return true
  }
  /**
   * Each watched thread's and Watcher's own turn, request cards, background work and connection: what a pass must not
   * miss between two looks. Other threads make no news, and no pass looks at them. With the hosts' look-ups (#925 step 5),
   * only those threads are read, in the merged list's order, which is what reading every thread finds of them.
   */
  private computeThreadEdges(snapshot: AgentHostSnapshot, record: Readonly<WatcherRecord>): { readonly record: Readonly<WatcherRecord>; readonly threads: string; readonly fast?: ObservedEdgesFast } {
    if (this.pass?.snapshot === snapshot && this.pass.edges?.record === record) return this.pass.edges
    let edges = String(snapshot.connected)
    const byKey = this.watchedByKey(), watched = this.watchedKeySet()
    const index = this.hostsIndex(snapshot)
    if (index) {
      const owners = this.ownersOf(snapshot, watched)
      const touched = this.touchedSince(snapshot)
      const prevRowEdges = touched ? this.observedEdges?.fast?.rowEdges : undefined
      const rows = new Map<string, { key: string; thread: AgentThread; place: readonly [number, number] }>()
      const edgeKeys = new Set<string>()
      const add = (target: WatcherThreadTarget, knownKey?: string) => {
        const key = knownKey ?? targetKey(target)
        edgeKeys.add(key)
        const row = this.row(snapshot, index, key, target)
        if (row) rows.set(key, { key, thread: row.thread, place: row.place })
      }
      for (const thread of index.watchers()) {
        const target = { hostId: thread.hostId ?? snapshot.hostId ?? '', threadId: thread.id }, key = targetKey(target)
        add(target, key)
      }
      for (const [key, target] of byKey) add(target, key)
      for (const child of owners.keys()) add(keyTarget(child), child)
      const rowEdges = new Map<string, { readonly thread: AgentThread; readonly text: string; readonly wasWatcher: boolean }>()
      for (const { key, thread } of [...rows.values()].sort((left, right) => byPlace(left.place, right.place))) {
        const prev = prevRowEdges && !touched!.keys.has(key) ? prevRowEdges.get(key) : undefined
        const text = prev && prev.thread === thread ? prev.text : threadEdgeText(thread)
        rowEdges.set(key, { thread, text, wasWatcher: thread.kind === 'watcher' })
        edges += text
      }
      const result = { record, threads: edges, fast: { hostId: snapshot.hostId, connected: snapshot.connected, edgeKeys, rowEdges } }
      if (this.pass?.snapshot === snapshot) this.pass.edges = result
      return result
    }
    const owners = this.ownersOf(snapshot, watched)
    // Watched threads by host, so the walk below asks of each thread without building its key: it runs on every publish.
    const byHost = new Map<string, Set<string>>()
    for (const target of byKey.values()) { const ids = byHost.get(target.hostId); if (ids) ids.add(target.threadId); else byHost.set(target.hostId, new Set([target.threadId])) }
    for (const thread of snapshot.threads) {
      const hostId = thread.hostId ?? snapshot.hostId ?? ''
      // A thread a watched thread delegated to tells its cards as that thread's news, so its cards are edges too.
      if (thread.kind !== 'watcher' && !byHost.get(hostId)?.has(thread.id) && !(owners.size && owners.has(targetKey({ hostId, threadId: thread.id })))) continue
      edges += threadEdgeText(thread)
    }
    const result = { record, threads: edges }
    if (this.pass?.snapshot === snapshot) this.pass.edges = result
    return result
  }
  /**
   * The threads under the watched threads, with the topmost watched thread above each (`watcherDelegationOwners`), worked
   * out once per pass and shared by the pass's edges and the pass itself: by the hosts' look-ups, from the watched threads
   * down, when the pass reads by them (`indexed`, which a pass reading every thread passes as false), otherwise from every
   * thread, as before.
   */
  private ownersOf(snapshot: AgentHostSnapshot, watched: ReadonlySet<string>, indexed = true): Map<string, string> {
    const index = indexed ? this.hostsIndex(snapshot) : undefined
    const kept = this.pass?.snapshot === snapshot ? this.pass.owners : undefined
    if (kept && kept.indexed === (index !== undefined) && sameKeys(kept.watched, watched)) return kept.owners
    // The last pass's, while the same threads are watched and no thread's delegator changed since (#1248).
    const last = index ? this.looked?.owners : undefined, touched = last && this.touchedSince(snapshot)
    if (last && touched && !touched.delegations && last.hostId === snapshot.hostId && sameKeys(last.watched, watched)) {
      if (this.pass?.snapshot === snapshot) this.pass.owners = this.pass.indexedOwners = last
      return last.owners
    }
    const owners = index ? delegationOwnersUnder(snapshot.hostId, index, watched) : watcherDelegationOwners(snapshot, watched)
    if (this.pass?.snapshot === snapshot) {
      this.pass.owners = { indexed: index !== undefined, watched, owners, hostId: snapshot.hostId }
      if (index) this.pass.indexedOwners = this.pass.owners
    }
    return owners
  }
  /**
   * What the hosts' journal says may have changed since the last pass's look-ups, asked once a pass and before its
   * `takeChanges`, which moves what the journal measures from. Undefined when every look-up may have.
   */
  private touchedSince(snapshot: AgentHostSnapshot): WatcherHostsTouched | undefined {
    const pass = this.pass
    if (!pass || pass.snapshot !== snapshot) return undefined
    if (pass.touched === undefined) pass.touched = (this.looked && this.options.hosts?.touchedSince?.(snapshot)) || null
    return pass.touched ?? undefined
  }
  /**
   * A thread by its key and its place, by the hosts' look-ups into `snapshot`: once a pass, and kept from the last pass
   * while the hosts' journal does not name it, which is the very record and place a look-up finds (#1248).
   */
  private row(snapshot: AgentHostSnapshot, index: WatcherHostsIndex, key: string, target: WatcherThreadTarget = keyTarget(key)): Row {
    const pass = this.pass?.snapshot === snapshot ? this.pass : undefined
    const read = pass?.rows?.get(key)
    if (read !== undefined) return read
    const touched = this.touchedSince(snapshot), kept = touched ? this.looked?.rows.get(key) : undefined
    let row: Row
    if (kept !== undefined && !touched!.keys.has(key)) row = kept
    // A thread that changed in its place: no thread moved since, or the journal would name every look-up, so its place stands.
    else if (kept) { const thread = index.thread(target); row = thread ? { thread, place: kept.place } : null }
    else { const thread = index.thread(target), place = thread && index.place(target); row = thread && place ? { thread, place } : null }
    if (pass) (pass.rows ??= new Map()).set(key, row)
    return row
  }
  /** The hosts' look-ups into `snapshot`, read once per pass, or undefined when a pass must search its list. */
  private hostsIndex(snapshot: AgentHostSnapshot): WatcherHostsIndex | undefined {
    if (!this.options.hosts) return undefined
    if (!this.pass || this.pass.snapshot !== snapshot) return this.options.hosts.index(snapshot)
    if (this.pass.index === undefined) this.pass.index = this.options.hosts.index(snapshot) ?? null
    return this.pass.index ?? undefined
  }
  private observePass(): void {
    if (!this.started || this.closed) return
    const snapshot = this.snapshot(), passNow = this.now(), stamp = new Date(passNow).toISOString()
    // Without this computer's host ID, as while Sotto starts, none of its threads can be named, so a pass would read every
    // thread as gone and let go of its evidence and news. It waits instead, and the next pass once the ID is back reads
    // them as they are (#1129).
    if (!snapshot.hostId) return
    this.cancelObserve?.(); this.cancelObserve = undefined
    const passSeenDeletesBefore = this.seenDeleteVersion, passOwedBefore = this.owedWorkSettledVersion
    const record = this.record()
    this.observedAt = passNow
    const computedEdges = this.computeThreadEdges(snapshot, record)
    this.observedEdges = { record: computedEdges.record, threads: computedEdges.threads, ...computedEdges.fast ? { fast: computedEdges.fast } : {} }
    // Asked before the journal moves on, so every look-up this pass keeps from the last is measured from that pass.
    this.touchedSince(snapshot)
    // Which threads the list gained and lost since the last pass, taken on every pass so the next compares with this one.
    const moved = this.options.hosts?.takeChanges(snapshot)
    // What this pass looks up stands for the next, which the journal now measures from this pass.
    const pass = this.pass
    this.looked = moved && pass?.snapshot === snapshot && pass.index ? { rows: pass.rows ??= new Map(), owners: undefined } : undefined
    const index = moved && this.sawThreads && !this.everyThread ? this.hostsIndex(snapshot) : undefined
    const watched = this.watchedKeySet()
    // A thread a watched thread delegated to is that thread's responsibility (ADR-0081): Watcher watches only the
    // delegating thread, and hears of the delegated thread's request cards as its news (#1190).
    const muted = this.delegatedOwner = this.ownersOf(snapshot, watched, index !== undefined)
    if (this.looked) this.looked = { rows: this.looked.rows, owners: pass?.indexedOwners }
    // News no longer due is let go first, so what is still true is told again in this pass, as under another request.
    if (this.pending.length) this.pending = this.stillDue(this.pending)
    const lookedAt = new Set<string>(), holders = new Set<string>()
    let listed: (key: string) => boolean
    if (index) {
      listed = this.observeChanged(snapshot, index, moved!, stamp, watched, muted, lookedAt, holders)
      this.observedChanges++
    } else {
      const targets = new Set<string>(), keys = new Map<string, Map<string, string>>()
      for (const thread of snapshot.threads) {
        if (thread.kind === 'watcher' || thread.kind === 'watcher-history' || !snapshot.hostId) continue
        // Each thread's key is kept from the last pass while the thread is there: this pass looks at every thread.
        const target = { hostId: thread.hostId ?? snapshot.hostId, threadId: thread.id }
        const key = this.threadKeys.get(target.hostId)?.get(thread.id) ?? targetKey(target)
        ;(keys.get(target.hostId) ?? keys.set(target.hostId, new Map()).get(target.hostId)!).set(thread.id, key)
        targets.add(key)
        // A thread Watcher does not watch makes no news, so a pass looks at it only for one of Watcher's own reads. It keeps
        // no progress, so watching it again starts a new quiet episode.
        if (!watched.has(key)) {
          stopTimers(this.progress.get(key)); this.progress.delete(key)
          if (this.everyThread) this.observeUnwatched(snapshot, thread, target, stamp)
          continue
        }
        this.observeWatched(snapshot, thread, target, key, stamp, watched, muted, lookedAt, holders, false)
      }
      // A delegated thread's card is news of the watched thread that answers for it as soon as the card is there, whether or
      // not that watched thread is connected now. The card stands on the delegated thread, which must be connected, and
      // that is the thread to open.
      if (muted.size) for (const child of snapshot.threads) {
        const childKey = targetKey({ hostId: child.hostId ?? snapshot.hostId ?? '', threadId: child.id }), owner = muted.get(childKey)
        if (owner) this.observeDelegatedCards(snapshot, child, childKey, owner, holders)
      }
      this.sawThreads = targets; this.threadKeys = keys
      listed = key => targets.has(key)
      this.observedWhole++
    }
    // A holder no watched thread answers for any more forgets its cards, so watching again starts from what is open then.
    for (const [holder, open] of this.openCards) if (!holders.has(holder) && !(watched.has(open.owner) && listed(holder) && (holder === open.owner || muted.get(holder) === open.owner))) this.openCards.delete(holder)
    this.lookedAt = lookedAt
    for (const [key, progress] of this.progress) if (!listed(key) || index && !watched.has(key)) { stopTimers(progress); this.progress.delete(key) }
    if (index) this.evidence.removeMissingOf(moved!.keys(), listed); else this.evidence.removeMissing(this.sawThreads!)
    if (index && this.verifying) this.verifyPass(snapshot, watched, muted)
    const immutableRecord = isImmutableWatcherRecord(record)
    const scanUnchanged = immutableRecord && this.lastRecordScan !== undefined
      && this.lastRecordScan.record === record
      && this.lastRecordScan.delegatedOwner === muted
      && this.lastRecordScan.seenDeleteVersion === this.seenDeleteVersion
      && this.lastRecordScan.toldReceiptsVersion === this.toldReceiptsVersion
    if (!scanUnchanged) {
      for (const { participant, key } of this.takenOverWorkers()) this.event('taken-over', participant.target, participant.takeover, {}, key)
      // A receipt for Watcher's own send wakes it only when the send did not plainly go: failed, refused or uncertain.
      // A receipt a tool's answer already gave Watcher, a refusal included, is no news to it (#1190).
      for (const { operation, revision } of this.needsWatcherOps()) {
        if (this.toldReceipts.get(operation.id) === revision) continue
        this.event('delivery-changed', operation.target, [operation.id, revision], { operationId: operation.id, revision })
      }
      this.lastRecordScan = immutableRecord && this.seenDeleteVersion === passSeenDeletesBefore && this.owedWorkSettledVersion === passOwedBefore
        ? { record, delegatedOwner: muted, seenDeleteVersion: this.seenDeleteVersion, toldReceiptsVersion: this.toldReceiptsVersion }
        : undefined
    }
    // Watcher coming to rest after a wake-up that missed is a retry, a bounded number of times.
    const watcher = record.current?.target
    const own = watcher && this.thread(snapshot, watcher)
    const resting = !!own && own.status !== 'running' && own.lastTurn?.status !== 'running' && !own.requests.length
    if (resting && this.watcherResting === false && this.misses > 0 && this.misses < WAKE_UP_TRIES) this.retries++
    this.watcherResting = resting
    this.pending = this.stillDue(this.pending)
    if (!this.pending.length && !this.rememberPending.size) { this.cancelBatch?.(); this.cancelBatch = undefined }
    this.batch()
    // Withdrawal is advisory; the queue also rechecks before claim and at the provider writer.
    this.tail = this.tail.catch(() => undefined).then(() => this.closed ? undefined : this.inLane('prune', () => this.options.prune())).catch(() => this.options.failed?.())
  }
  /**
   * The threads of a pass that follows the last (#925 step 5): only the watched threads and the threads they delegated to,
   * looked up and read in the merged list's order, which are the only threads the whole pass does anything with. Every
   * other thread the whole pass would only list, and forget any progress it kept, which the end of the pass does for each
   * thread it kept progress for that it no longer watches. Which threads the list holds now and held at the last pass come
   * from `moved`, the threads whose place in the list moved since. Returns whether the list holds a thread, by its key.
   */
  private observeChanged(snapshot: AgentHostSnapshot, index: WatcherHostsIndex, moved: ReadonlyMap<string, boolean>, stamp: string, watched: ReadonlySet<string>,
    muted: ReadonlyMap<string, string>, lookedAt: Set<string>, holders: Set<string>): (key: string) => boolean {
    const held = new Map<string, boolean>(), rows = this.pass?.snapshot === snapshot ? this.pass.rows : undefined
    // A thread this pass looked up is held as it was found: a look-up finds a thread exactly when the list holds its record.
    const holds = (key: string): boolean => { const row = rows?.get(key); return row === undefined ? index.holds(keyTarget(key)) : row !== null && heldThread(row.thread) }
    const listed = (key: string): boolean => { let holding = held.get(key); if (holding === undefined) held.set(key, holding = holds(key)); return holding }
    const read = (keys: Iterable<string>) => [...keys].flatMap(key => {
      const target = keyTarget(key), row = this.row(snapshot, index, key, target)
      return row ? [{ key, target, thread: row.thread, place: row.place }] : []
    }).sort((left, right) => byPlace(left.place, right.place))
    const touched = this.touchedSince(snapshot)
    for (const { key, target, thread } of read(watched)) {
      if (thread.kind === 'watcher' || thread.kind === 'watcher-history') continue
      this.observeWatched(snapshot, thread, target, key, stamp, watched, muted, lookedAt, holders, touched !== undefined && !touched.keys.has(key))
    }
    for (const { key, thread } of read(muted.keys())) this.observeDelegatedCards(snapshot, thread, key, muted.get(key)!, holders)
    // The threads listed at the last pass, now: what moved since takes its place as it stands.
    const saw = this.sawThreads!
    for (const key of moved.keys()) if (listed(key)) saw.add(key); else saw.delete(key)
    return listed
  }
  /** One watched thread, as every pass reads it (`observePass`). */
  private observeWatched(snapshot: AgentHostSnapshot, thread: AgentThread, target: WatcherThreadTarget, key: string, stamp: string, watched: ReadonlySet<string>,
    muted: ReadonlyMap<string, string>, lookedAt: Set<string>, holders: Set<string>, untouched: boolean): void {
    const connected = this.connected(snapshot, thread)
    // Looked at means its facts were read: one watched while disconnected starts from its facts once it connects.
    const wasLookedAt = this.lookedAt?.has(key) === true
    if (connected || wasLookedAt) lookedAt.add(key)
    const previous = this.progress.get(key)
    const record = this.record(), told = watched.has(key) && !muted.has(key)
    const fresh = connected && threadCapabilities(snapshot, thread).observe
    const settled = isWorkspaceThreadSettled(thread, this.project(snapshot, thread))
    const reportsWork = this.reportsWork(target.hostId)
    const parked = this.isParked(target, key)
    const swarmPending = this.options.swarmPending?.(target) === true
    const evidenceVersion = this.evidence.threadVersion(key)
    const externalProgress = this.options.progress?.(target, key)
    const steady = untouched && previous?.lastSteady
    const restSteady = !steady ? false : !steady.told ? previous.rest === undefined
      : steady.atRest
        ? (previous.rested !== undefined && previous.rested.from === Math.max(previous.progressAt, previous.connectedAt)
          && (() => { const dueAt = nextAtRestAt(previous.rested); return dueAt === null || (previous.rest !== undefined && this.now() < dueAt) })())
        : (previous.rest === undefined && previous.rested === undefined)
    if (steady && wasLookedAt && steady.thread === thread && steady.record === record && isImmutableWatcherRecord(record)
      && previous.connected === connected && steady.fresh === fresh && steady.settled === settled
      && steady.reportsWork === reportsWork && steady.parked === parked && steady.swarmPending === swarmPending
      && steady.told === told && steady.evidenceVersion === evidenceVersion
      && steady.seenDeleteVersion === this.seenDeleteVersion && steady.owedVersion === this.owedWorkSettledVersion
      && steady.answersVersion === this.answersVersion && !this.answeredRecently.has(key)
      && (externalProgress === undefined ? !steady.fromExternalProgress : (steady.fromExternalProgress && externalProgress === previous.fingerprint))
      && (!connected || !told || this.openCards.get(key)?.owner === key)
      && (steady.quietEligible ? (previous.quiet || previous.cancel !== undefined) : previous.cancel === undefined)
      && restSteady
      && (!connected || !steady.hasWorkingCopy || this.evidence.hasWorkingCopySlot(key))
      && (!connected || !steady.hasFinishedTurn || this.evidence.refreshTurnObservedAt(key, stamp))) {
      if (connected && steady.hasFinishedTurn) steady.evidenceVersion = this.evidence.threadVersion(key)
      if (connected && told) holders.add(key)
      this.observations.set(observationKey(thread), this.withLanding({ observedAt: stamp, fresh,
        connectedAt: previous.connectedAtIso, lastProgressAt: previous.progressAtIso }, target, connected, key))
      return
    }
    const fingerprint = externalProgress ?? watcherProgressFingerprint(thread)
    const changedProgress = !previous || previous.fingerprint !== fingerprint
    const seenDeletesBefore = this.seenDeleteVersion, owedBefore = this.owedWorkSettledVersion
    const now = this.now(), nowIso = now === this.observedAt ? stamp : new Date(now).toISOString()
    const progress: Progress = previous ?? { fingerprint, connected, connectedAt: now, connectedAtIso: nowIso, progressAt: now, progressAtIso: nowIso, quiet: false }
    if (connected && !progress.connected) { progress.connectedAt = now; progress.connectedAtIso = nowIso; progress.progressAt = now; progress.progressAtIso = nowIso; progress.quiet = false }
    if (changedProgress) { progress.fingerprint = fingerprint; progress.progressAt = now; progress.progressAtIso = nowIso; progress.quiet = false }
    progress.connected = connected
    delete progress.lastSteady
    this.progress.set(key, progress)
    if (this.answeredRecently.size > 0) {
      const recent = this.answeredRecently.get(key)
      if (recent && (isThreadTurnRunning(thread) || now >= recent.until || changedProgress && !thread.requests.length && thread.status !== 'idle')) {
        this.answeredRecently.delete(key)
      }
    }
    const observed: WatcherObservation = { observedAt: stamp, fresh,
      connectedAt: progress.connectedAtIso, lastProgressAt: progress.progressAtIso }
    // A thread that was already there unwatched and has just become watched starts from its facts as they are: what it
    // had before is no news. After a restart there is no last pass, and a thread that has just appeared, as one on a
    // host that reconnects, was not seen before: what changed is told, as it always was.
    if (connected && this.lookedAt && !wasLookedAt && this.sawThreads?.has(key)) this.evidence.observeThread(thread, target, stamp)
    const facts = this.evidence.read(target, connected, now, key)
    if (connected) {
      const before = this.knownEvidenceIds(target)
      const links = new Set([...thread.pullRequests ?? [], ...thread.worktree?.git?.pullRequest ? [thread.worktree.git.pullRequest] : []].flatMap(pr => { const key = pullRequestKey(pr.url); return key ? [key] : [] }))
      const added = progress.links !== undefined && [...links].some(link => !progress.links!.has(link))
      progress.links = links
      before.push(...facts.filter(item => item.source === 'github' && item.url && !links.has(pullRequestKey(item.url) ?? '')).map(item => item.id))
      // Only a watched thread's news is worked out, since no one else is told it; a read's pass only brings facts current.
      const attention = told ? this.evidence.attention(target) : undefined
      const changedEvidence = this.evidence.observeThread(thread, target, stamp)
      if (told) {
        const swarm = thread.swarm
        if (swarm?.leadThreadId === thread.id) {
          const revision = `${swarm.id}:${swarm.done}:${swarm.failed}:${swarm.queued}`
          if (progress.swarm !== revision) { progress.swarm = revision; this.swarmProgress(target, swarm) }
        }
        const turn = thread.lastTurn, finished = finishedTurn(thread)
        const ends = () => this.pending.filter(event => event.target.hostId === target.hostId && event.target.threadId === target.threadId && TURN_ENDS.has(event.kind)).map(event => event.id)
        const endsBefore = new Set(ends())
        let settles = false
        if (finished) {
          // The news names the delegation this turn answers, when there is one. The name is an identity, never words.
          const operationId = this.options.answers?.(target, thread, record)
          const answers = operationId ? { operationId } : {}
          // A host that does not report the counts sends no count: unknown, never none running. Unknown sub-agents count, so
          // a finish while they are unresolved says the turn is not done and is owed work-settled news.
          this.event(finished.status === 'failed' ? 'turn-failed' : 'turn-finished', target, [finished.id, finished.status],
            { turnId: finished.id, ...answers, ...reportsWork ? { backgroundWorkCount: watcherBackgroundWorkCount(thread) } : {},
              evidenceIds: this.evidence.read(target, true, now, key).filter(item => item.turnId === finished.id).map(item => item.id) }, key)
          if (reportsWork && watcherBackgroundWorkCount(thread) === 0) {
            const settling = () => this.pending.filter(event => event.kind === 'work-settled' && event.target.hostId === target.hostId && event.target.threadId === target.threadId).map(event => event.id)
            const waiting = new Set(settling())
            this.event('work-settled', target, [finished.id], { turnId: finished.id, ...answers, backgroundWorkCount: 0 }, key)
            settles = settling().some(id => !waiting.has(id))
          }
        }
        // A turn end of a thread with a Git working copy waits, briefly, for the read its finish starts (TURN_END_SETTLE_MS).
        if (thread.worktree?.git && ends().some(id => !endsBefore.has(id)) && !((this.settling.get(key)?.until ?? 0) > this.now())) {
          this.settling.delete(key)
          this.settling.set(key, { target, until: this.now() + TURN_END_SETTLE_MS, local: this.evidence.digest(target, 'local') })
          while (this.settling.size > 2_000) this.settling.delete(this.settling.keys().next().value!)
          this.batch()
        }
        for (const card of thread.requests) {
          const revision = requestRevision(card)
          this.event('needs-user', target, [card.id, revision],
            { requestCardId: card.id, requestCardKind: card.kind, revision, ...(turn ? { turnId: turn.id } : {}) }, key)
        }
        holders.add(key)
        this.cardsClosed(target, key, target, undefined, thread)
        // After the turn's own news, so a turn's end carries what its working copy became. A turn that finished with work
        // still running ends again when that work settles, which carries what the work changed since. A new turn end also
        // carries the thread's own facts when they differ from what Watcher was told, though nothing changed in this pass.
        const untold = ends().some(id => !endsBefore.has(id)) && (this.toldLocal.get(key) ?? NOTHING_TOLD) !== this.evidence.digest(target, 'local')
        // A pull request wakes Watcher only for news it needs: checks failed or passed, merged or closed, a review, a
        // comment or a conflict. A new link, a new head, a pending check or a check count rides with what does (#1190).
        if (changedEvidence || settles || untold) this.evidenceChanged(target, before, added, this.attentionMoved(target, attention!))
      }
    }
    this.observations.set(observationKey(thread), this.withLanding(observed, target, connected, key))
    const eligible = told && fresh && this.mayGoQuiet(thread) && !thread.requests.length && !isThreadClosed(thread) && !settled
    if (!eligible || changedProgress) { progress.cancel?.(); delete progress.cancel }
    if (eligible && !progress.quiet && !progress.cancel) progress.cancel = this.schedule(() => {
      delete progress.cancel
      // Fresh live state and ownership, not the old snapshot closed over by a timer.
      const current = this.options.snapshot(), live = this.lookUp(current, target)
      if (!live || !this.connected(current, live) || !this.mayGoQuiet(live) || live.requests.length || isThreadClosed(live)
        || isWorkspaceThreadSettled(live, this.project(current, live)) || !this.watchedTargets().some(item => targetKey(item) === key)) return
      // Progress in an update whose pass is still owed is progress all the same: that pass starts the deadline again.
      if ((this.options.progress?.(target, key) ?? watcherProgressFingerprint(live)) !== progress.fingerprint) return
      progress.quiet = true
      this.event('quiet', target, progress.progressAt, { ...(live.lastTurn ? { turnId: live.lastTurn.id } : {}) })
      this.options.changed?.()
    }, Math.max(0, Math.max(progress.progressAt, progress.connectedAt) + WATCHER_QUIET_MS - this.now()))
    let atRestNow = false
    if (told) { atRestNow = this.atRest(snapshot, thread, target, key); this.restCheck(snapshot, thread, target, key, progress, false, atRestNow) }
    else { progress.rest?.(); delete progress.rest }
    // Only cache steady state when this pass did not immediately withdraw/re-owe an event it just observed.
    if (isImmutableWatcherRecord(record) && this.seenDeleteVersion === seenDeletesBefore && this.owedWorkSettledVersion === owedBefore) {
      progress.lastSteady = { thread, record, fresh, settled, reportsWork, parked, swarmPending, told, atRest: atRestNow, quietEligible: eligible,
        fromExternalProgress: externalProgress !== undefined, hasFinishedTurn: finishedTurn(thread) !== undefined, hasWorkingCopy: thread.worktree?.git !== undefined,
        evidenceVersion: this.evidence.threadVersion(key), seenDeleteVersion: this.seenDeleteVersion, owedVersion: this.owedWorkSettledVersion, answersVersion: this.answersVersion }
    }
  }
  /**
   * Whether a watched thread is at rest, so its idle clock runs (#1152, #2307): connected and observed, not settled or
   * closed, after a turn of its own, with no background work, monitoring or sub-agent still counted, and either its turn
   * ended or it waits only on the user's card. A thread whose turn ended with work still running is not: its held finish's
   * line is the one check for that wait (Zach's pick on November 11, 2026). A thread waiting on the user's card is: Zach
   * chose no exemption for it on November 13, 2026.
   */
  private atRest(snapshot: AgentHostSnapshot, thread: AgentThread, target: WatcherThreadTarget, key: string = targetKey(target)): boolean {
    if (this.isParked(target, key) || this.resumingAfterAnswer(target, key)) return false
    // At rest after work: a thread that never ran a turn has not gone idle from work. A thread restored after a restart can
    // hold its history without its last turn's record, as a Claude Code thread does, and is at rest all the same.
    if (!thread.lastTurn && !thread.messages.length && !thread.summary?.messageCount && !thread.activities?.length) return false
    if (!this.connected(snapshot, thread) || !threadCapabilities(snapshot, thread).observe || isThreadClosed(thread)
      || isWorkspaceThreadSettled(thread, this.project(snapshot, thread)) || !this.workSettled(thread, target.hostId)) return false
    if (thread.requests.length) return !thread.subagentSummary?.working
    return thread.lastTurn?.status !== 'running' && !isThreadTurnRunning(thread) && !this.active(thread)
  }
  /**
   * The idle clock (#1152, #2307): a watched thread that has been at rest for WATCHER_AT_REST_MS since its last progress
   * brings Watcher at-rest news, and again each WATCHER_AT_REST_AGAIN_MS after that while it stays at rest (Zach's pick on
   * November 13, 2026), or once when that is null. Progress, a reconnect or the thread no longer being at rest starts a new
   * stretch at zero, so a settled thread restored starts one too. Each event's ID is its stretch and its count, so none is
   * told twice. Sotto keeps no stretch across a restart: the clock starts at zero when Sotto first sees the thread, as
   * quiet's does. The timer reads the thread again when it fires.
   */
  private restCheck(snapshot: AgentHostSnapshot, thread: AgentThread, target: WatcherThreadTarget, key: string, progress: Progress, fired = false, knownAtRest?: boolean): void {
    progress.rest?.(); delete progress.rest
    if (!(knownAtRest ?? this.atRest(snapshot, thread, target, key))) {
      delete progress.rested
      const graceUntil = !this.isParked(target, key) ? this.resumingAfterAnswerUntil(target, key) : undefined
      if (graceUntil !== undefined) {
        progress.rest = this.schedule(() => {
          delete progress.rest
          const current = this.options.snapshot(), live = this.lookUp(current, target)
          if (!live || this.progress.get(key) !== progress) return
          if ((this.options.progress?.(target, key) ?? watcherProgressFingerprint(live)) !== progress.fingerprint) return
          this.restCheck(current, live, target, key, progress, false)
          this.options.changed?.()
        }, Math.max(1, graceUntil - this.now()))
      }
      return
    }
    const from = Math.max(progress.progressAt, progress.connectedAt)
    // Counted from when Sotto saw the thread at rest: a pass follows its last progress at once, and a thread that comes back
    // to rest with no progress of its own, as a settled thread restored does, starts from then rather than an old stretch.
    if (progress.rested?.from !== from) {
      const since = this.now()
      progress.rested = { from, since, stretch: observationDigest(['at-rest', target, from, since]), made: 0 }
    }
    const rested = progress.rested
    const dueAt = nextAtRestAt(rested)
    if (dueAt === null) return
    const wait = dueAt - this.now()
    if (wait <= 0) {
      rested.made++; rested.lastMadeAt = this.now()
      this.event('at-rest', target, [rested.stretch, rested.made], { ...thread.lastTurn ? { turnId: thread.lastTurn.id } : {}, revision: rested.stretch }, key)
      if (WATCHER_AT_REST_AGAIN_MS !== null) this.restCheck(snapshot, thread, target, key, progress)
      return
    }
    // A timer that fired early waits for the next pass rather than set itself again.
    if (fired) return
    progress.rest = this.schedule(() => {
      delete progress.rest
      const current = this.options.snapshot(), live = this.lookUp(current, target)
      if (!live || this.progress.get(key) !== progress) return
      // Progress in an update whose pass is still owed is progress all the same: that pass starts the wait again.
      if ((this.options.progress?.(target, key) ?? watcherProgressFingerprint(live)) !== progress.fingerprint) return
      this.restCheck(current, live, target, key, progress, true)
      this.options.changed?.()
    }, wait)
  }
  /** A connected thread a watched thread delegated to: its cards are that watched thread's news (`observePass`). */
  private observeDelegatedCards(snapshot: AgentHostSnapshot, child: AgentThread, childKey: string, owner: string, holders: Set<string>): void {
    if (!this.connected(snapshot, child)) return
    const [hostId, threadId] = JSON.parse(owner) as [string, string]
    holders.add(childKey)
    this.cardsClosed({ hostId, threadId }, owner, { hostId, threadId: child.id }, child.id, child)
    for (const card of child.requests) {
      const revision = requestRevision(card)
      this.event('needs-user', { hostId, threadId }, [child.id, card.id, revision],
        { requestCardId: card.id, requestCardKind: card.kind, revision, delegatedThreadId: child.id }, owner)
    }
  }
  /** A target's thread in `snapshot`, by the hosts' look-ups when they have them, otherwise the first a search finds. */
  private lookUp(snapshot: AgentHostSnapshot, target: WatcherThreadTarget): AgentThread | undefined {
    const index = this.options.hosts?.index(snapshot)
    return index ? index.thread(target) : snapshot.threads.find(item => item.id === target.threadId && (item.hostId ?? snapshot.hostId) === target.hostId)
  }
  /**
   * Verifying mode (`SOTTO_VERIFY_THREAD_CHANGES=1`): a pass that read only the watched threads and those they delegated
   * to, held to what reading every thread finds: the threads the list holds, which the evidence, the progress and the
   * threads seen at the last pass follow; the threads delegated to; and each watched thread's record. It only reads.
   */
  private verifyPass(snapshot: AgentHostSnapshot, watched: ReadonlySet<string>, muted: ReadonlyMap<string, string>): void {
    this.verifiedPasses++
    const differences: string[] = [], targets = new Set<string>(), found = new Map<string, AgentThread>()
    for (const thread of snapshot.threads) {
      if (thread.kind === 'watcher' || thread.kind === 'watcher-history') continue
      const key = targetKey({ hostId: thread.hostId ?? snapshot.hostId ?? '', threadId: thread.id })
      targets.add(key)
      if (!found.has(key)) found.set(key, thread)
    }
    const saw = this.sawThreads ?? new Set<string>()
    for (const key of targets) if (!saw.has(key)) differences.push(`the list holds ${key}, which the pass did not count`)
    for (const key of saw) if (!targets.has(key)) differences.push(`the pass counted ${key}, which the list no longer holds`)
    for (const key of this.evidence.heldKeys()) if (!targets.has(key)) differences.push(`facts are kept for ${key}, which the list no longer holds`)
    for (const key of this.progress.keys()) if (!targets.has(key) || !watched.has(key)) differences.push(`progress is kept for ${key}, which is not a watched thread the list holds`)
    const owners = watcherDelegationOwners(snapshot, watched)
    if (owners.size !== muted.size || [...owners].some(([child, owner]) => muted.get(child) !== owner)) differences.push('the threads delegated from watched threads are not the ones reading every thread finds')
    for (const key of watched) {
      const thread = found.get(key), looked = this.lookUp(snapshot, keyTarget(key))
      if (thread !== undefined && looked !== thread) differences.push(`watched thread ${key} looks up as another record than the list holds`)
    }
    // Each thread the pass read, kept from the last pass or looked up in this one, is what a look-up finds now (#1248).
    const index = this.options.hosts?.index(snapshot)
    for (const [key, row] of this.pass?.snapshot === snapshot ? this.pass.rows ?? [] : []) {
      const target = keyTarget(key), thread = index?.thread(target), place = thread && index!.place(target)
      if (row?.thread !== (place ? thread : undefined) || row && (row.place[0] !== place![0] || row.place[1] !== place![1])) differences.push(`thread ${key} looks up as another record or place than the pass read`)
    }
    if (differences.length) throw new ThreadChangesDrift(differences)
  }
  /**
   * The coordinator is sending an answer to a card: `by` the user, or by Sotto sending a prototype's question back
   * (ADR-0108). The card's closing then says the user answered it, or, when Sotto did, is no news: its copy waits on the
   * user instead. The answer's words never come here. The undo is for an answer that did not go.
   */
  answering(holder: WatcherThreadTarget, requestId: string, by: WatcherCardAnswerer): () => void {
    const holderKey = targetKey(holder), slot = JSON.stringify([holderKey, requestId])
    this.answers.delete(slot); this.answers.set(slot, by); this.answersVersion++
    while (this.answers.size > 2_000) this.answers.delete(this.answers.keys().next().value!)
    if (by === 'user') {
      this.answeredRecently.delete(holderKey)
      this.answeredRecently.set(holderKey, { requestId, until: this.now() + ANSWER_RESUME_GRACE_MS })
      while (this.answeredRecently.size > 2_000) this.answeredRecently.delete(this.answeredRecently.keys().next().value!)
    }
    return () => {
      if (by === 'user' && this.answeredRecently.get(holderKey)?.requestId === requestId) this.answeredRecently.delete(holderKey)
      if (this.answers.get(slot) !== by) return
      this.answers.delete(slot); this.answersVersion++
      // A closing already made while this answer went claims the user answered: not so, so the claim is taken back.
      const claimed = (event: WatcherEvent) => event.kind === 'request-closed' && event.answeredByUser === true && event.requestCardId === requestId
        && event.target.hostId === holder.hostId && (event.delegatedThreadId ?? event.target.threadId) === holder.threadId
      const unclaimed = (event: WatcherEvent): WatcherEvent => { if (!claimed(event)) return event; const { answeredByUser: _claim, ...rest } = event; void _claim; return rest }
      if (this.pending.some(claimed)) this.pending = this.pending.map(unclaimed)
      if (this.recent.some(claimed)) this.recent = this.recent.map(unclaimed)
    }
  }
  /**
   * News that a card Watcher was told of no longer waits on the user (October 24, 2026): one the holding thread had open at
   * the last pass that read it, and has no longer. A card whose own news was never told, as one answered before its news
   * went or whose wake-up missed, makes none, and neither does one Sotto answered itself. One Sotto did not see answered
   * whose thread's turn has ended too ended without an answer (#2230); one whose turn still runs may have been answered
   * where Sotto does not see, as on a paired host's own phone, so it says neither.
   */
  private cardsClosed(owner: WatcherThreadTarget, ownerKey: string, holder: WatcherThreadTarget, delegatedThreadId: string | undefined,
    thread: Pick<AgentThread, 'requests' | 'status' | 'lastTurn'>): void {
    const requests = thread.requests, holderKey = targetKey(holder), before = this.openCards.get(holderKey)
    // The ID its needs-user news has, as `event` gives a kind told once.
    const told = (card: AgentThread['requests'][number]) => observationDigest(['needs-user', owner,
      delegatedThreadId === undefined ? [card.id, requestRevision(card)] : [delegatedThreadId, card.id, requestRevision(card)]])
    // A card's news is told again for each revision, so each revision's ID is kept: one told is enough for its closing.
    const earlier = before?.owner === ownerKey ? before.cards : undefined
    const cards = new Map(requests.map(card => {
      const ids = earlier?.get(card.id)?.told ?? [], id = told(card)
      return [card.id, { kind: card.kind, told: ids.includes(id) ? ids : [...ids, id].slice(-CARD_REVISIONS_KEPT) }]
    }))
    this.openCards.set(holderKey, { owner: ownerKey, cards })
    if (!earlier) return
    for (const [id, { kind, told: toldIds }] of earlier) {
      if (cards.has(id) || !toldIds.some(toldId => this.seen.has(toldId))) continue
      const by = this.answers.get(JSON.stringify([holderKey, id]))
      if (by === 'sotto') continue
      this.event('request-closed', owner, [id, delegatedThreadId ?? null], { requestCardId: id, requestCardKind: kind,
        ...delegatedThreadId === undefined ? {} : { delegatedThreadId }, ...by === 'user' ? { answeredByUser: true as const }
          : !isThreadTurnRunning(thread) ? { endedWithoutAnswer: true as const } : {} }, ownerKey)
    }
  }
  /**
   * An unwatched thread's facts brought current for one of Watcher's reads. No pass followed its progress, so it is never
   * Quiet, and its last activity is the thread's own.
   */
  private observeUnwatched(snapshot: AgentHostSnapshot, thread: AgentThread, target: WatcherThreadTarget, stamp: string): void {
    const connected = this.connected(snapshot, thread)
    if (connected) this.evidence.observeThread(thread, target, stamp)
    const activity = [thread.updatedAt, thread.messages.at(-1)?.createdAt].map(at => Date.parse(at ?? '')).filter(Number.isFinite)
    this.observations.set(observationKey(thread), this.withLanding({ observedAt: stamp, fresh: connected && threadCapabilities(snapshot, thread).observe,
      connectedAt: stamp, lastProgressAt: activity.length ? new Date(Math.max(...activity)).toISOString() : stamp }, target, connected))
  }
  private withLanding(observed: WatcherObservation, target: WatcherThreadTarget, connected: boolean, key = targetKey(target)): WatcherObservation {
    const landing = this.evidence.landing(target, connected, this.now(), key)
    if (landing) observed.landing = { source: landing.source === 'github' ? 'github' : 'user-landing-action', observedAt: landing.observedAt, fresh: true }
    return observed
  }
  private knownEvidenceIds(target: WatcherThreadTarget): string[] {
    return this.evidence.knownIdentities(target)
  }
  /**
   * A thread's facts changed. A pull request's link, state, checks, review or auto-merge is news at once (`wake`). The
   * thread's own facts (working copy, Git, checkpoints) change on nearly every tool call, so they are held: they ride
   * with a turn's end still waiting to be told, keep news already waiting current, and otherwise wait for the next
   * turn's end, which drops them when nothing differs from what Watcher was last told. A turn that finished with
   * background work running ends twice: what changed during that work rides with its work-settled news. `again` tells a
   * pull request's facts afresh, as after a restart: they need Watcher, but are no news that came since.
   */
  private evidenceChanged(target: WatcherThreadTarget, before: readonly string[] = [], added = false, wake: boolean | 'again' = true): void {
    this.forgetEnded(target)
    // Its pull requests have been read, so what they say is known, and stays known if the thread lets go of them.
    if (this.evidence.readsPullRequests(target)) this.restoredUnread.delete(targetKey(target))
    const evidenceIds = this.evidence.read(target, true, this.now()).map(item => item.id).sort()
    // A changed or removed already-observed fact is real news, including an unlink during incomplete recovery.
    const identities = this.evidence.identities(target)
    if (added || before.some(id => !identities.has(id))) for (const { request, participant } of this.workers()) {
      if (targetKey(participant.target) !== targetKey(target)) continue
      const latest = this.latestEvidence.get(observationDigest(['evidence-changed', request.id, target, participant.generation]))
      if (latest) delete latest.restoredRefs
    }
    let marks = wake !== false
    if (wake === false) {
      // Only news waiting here is kept current. Watcher's hidden wake-up never changes, and a turn's end it carries was told
      // with the facts it had; what changed since rides with the next turn's end.
      const key = targetKey(target), held = this.pending.filter(event => targetKey(event.target) === key)
      const waiting = held.filter(event => event.kind === 'evidence-changed')
      const ending = held.some(event => TURN_ENDS.has(event.kind))
      // What its pull requests say that wakes no one waits for news that does (#2226). News of the thread made in the same
      // pass, as a turn's end that brings its own evidence or a card beside a Git change, leaves that waiting news out of
      // date before this runs, so it is made again as the facts stand, to ride with that news.
      const beside = held.some(event => event.kind !== 'evidence-changed')
      if (!waiting.length && !(beside && this.ridingUntold(target)) && !(ending && (this.toldLocal.get(key) ?? NOTHING_TOLD) !== this.evidence.digest(target, 'local'))) return
      // Keeping a pull request's waiting news current keeps it news that needs Watcher, but no news that came since.
      marks = waiting.some(event => this.waking.has(event.id))
    }
    // A pull request's change needs Watcher; the thread's own facts only ride with what does (needsAttention).
    this.evidenceWakes = marks ? wake === true ? 'fresh' : 'inherited' : false
    // A conflict, a review asking for changes, remarks moving and required checks passing are not evidence, so they are
    // compared beside it: the saved event IDs and restored queues keep their evidence-only digests.
    const attention = this.evidence.attentionIdentity(target)
    this.evidenceAttention = attentionDigest(attention)
    try { this.event('evidence-changed', target, evidenceIds, { evidenceIds, revision: observationDigest(evidenceIds) }) } finally { this.evidenceWakes = false; this.evidenceAttention = '' }
  }
  /** Whether a pull request of this thread now says something that needs Watcher that it did not say `before`. */
  private attentionMoved(target: WatcherThreadTarget, before: ReadonlySet<string>): boolean {
    for (const fact of this.evidence.attention(target)) if (!before.has(fact)) return true
    return false
  }
  pairedEvidence(hostId: string, facts: readonly WatcherEvidence[]): void {
    if (!this.started || this.closed) return
    const changed = new Map<string, WatcherThreadTarget>(), before = new Map<string, string[]>(), attention = new Map<string, Set<string>>()
    for (const fact of facts) {
      if (fact.target.hostId !== hostId) continue
      const key = targetKey(fact.target)
      if (!before.has(key)) { before.set(key, this.knownEvidenceIds(fact.target)); attention.set(key, this.evidence.attention(fact.target)) }
      if (this.evidence.paired(fact)) changed.set(key, fact.target)
    }
    for (const [key, target] of changed) this.evidenceChanged(target, before.get(key), false, this.attentionMoved(target, attention.get(key)!))
  }
  pullRequest(read: PullRequestObservation): void {
    if (this.closed) return
    const snapshot = this.options.snapshot()
    if (!snapshot.hostId) return
    for (const thread of snapshot.threads) if ([...thread.pullRequests ?? [], ...thread.worktree?.git?.pullRequest ? [thread.worktree.git.pullRequest] : []]
      .some(pr => pullRequestKey(pr.url) === pullRequestKey(read.url))) {
      const target = { hostId: thread.hostId ?? snapshot.hostId, threadId: thread.id }
      const before = this.knownEvidenceIds(target), attention = this.evidence.attention(target)
      // Checks that only start running again, a new head or a new count ride with the next news that needs Watcher (#1190).
      if (this.evidence.pullRequest(target, read)) this.evidenceChanged(target, before, false, this.attentionMoved(target, attention))
    }
    this.options.changed?.()
  }
  restoreCheckpoint(read: CheckpointObservation): void {
    if (!this.started || this.closed) return
    const hostId = this.options.snapshot().hostId
    if (!hostId) return
    const target = { hostId, threadId: read.threadId }, id = this.evidence.checkpointIdentity(target, read)
    const referenced = this.workers().some(({ request, participant }) => targetKey(participant.target) === targetKey(target)
      && this.latestEvidence.get(observationDigest(['evidence-changed', request.id, target, participant.generation]))?.restoredRefs?.has(id))
    if (!referenced) return
    this.evidence.checkpoint(target, read)
    this.evidenceChanged(target)
  }
  checkpoint(read: CheckpointObservation): void {
    if (this.closed) return
    const snapshot = this.options.snapshot()
    if (!snapshot.hostId) return
    const target = { hostId: snapshot.hostId, threadId: read.threadId }
    const before = this.knownEvidenceIds(target)
    // A checkpoint is the thread's own working copy: it rides with its turn's end, never a wake-up of its own.
    if (this.evidence.checkpoint(target, read)) this.evidenceChanged(target, before, false, false)
    this.options.changed?.()
  }
  /** A request by its ID: the first, as a search of the record finds it. Indexed once per frozen record (or once per pass). */
  private request(id: string): WatcherRecord['requests'][number] | undefined {
    const record = this.record()
    if (!this.pass && !isImmutableWatcherRecord(record)) return record.requests.find(item => item.id === id)
    const index = this.recordIndex()
    index.requestsById ??= firstById(record.requests)
    return index.requestsById.get(id)
  }
  /** An operation by its ID: the first, as a search of the record finds it. Indexed once per frozen record (or once per pass). */
  private operation(id: string): WatcherRecord['operations'][number] | undefined {
    const record = this.record()
    if (!this.pass && !isImmutableWatcherRecord(record)) return record.operations.find(item => item.id === id)
    const index = this.recordIndex()
    index.operationsById ??= firstById(record.operations)
    return index.operationsById.get(id)
  }
  /** A target's thread in the pass's snapshot: the first, as a search of the snapshot finds it. Indexed once per pass. */
  private thread(snapshot: AgentHostSnapshot, target: WatcherThreadTarget): AgentThread | undefined {
    const index = this.hostsIndex(snapshot)
    if (index) return index.thread(target)
    if (!this.pass || this.pass.snapshot !== snapshot) return snapshot.threads.find(item => item.id === target.threadId && (item.hostId ?? snapshot.hostId) === target.hostId)
    if (!this.pass.threads) {
      const threads = this.pass.threads = new Map<string, Map<string, AgentThread>>()
      for (const thread of snapshot.threads) {
        const hostId = thread.hostId ?? snapshot.hostId, ids = threads.get(hostId ?? '') ?? threads.set(hostId ?? '', new Map()).get(hostId ?? '')!
        if (hostId !== undefined && !ids.has(thread.id)) ids.set(thread.id, thread)
      }
    }
    return this.pass.threads.get(target.hostId)?.get(target.threadId)
  }
  /**
   * Whether each of these events may still go, asked as one pass: main prunes its queued wake-ups after every pass, and
   * asking for each queued event alone read the merged snapshot and the record once per event (#1070).
   */
  dueAll(events: readonly WatcherEvent[]): boolean[] { return this.withPassReads(() => events.map(event => this.due(event))) }
  due(event: WatcherEvent): boolean {
    if (!this.started || this.closed) return false
    // A move is news while Watcher is there, whether or not a request watched the thread; a settled one is news too (#1178).
    // So is a thread's own message: the thread was told it got through, watched or not, delegated or not.
    if (event.kind === 'thread-moved' || carriesWords(event)) return !!this.record().current
    // A watch's end is news until the thread is watched again: then Watcher would be told it is refused a thread it watches (SBB-2994-N4).
    // Watched means a standing watch or an open request working with the thread, as the pass's workers are (CONTEXT.md, Watched thread).
    if (event.kind === 'watch-ended') return !!this.record().current && !this.watchedAgain(event.target)
    // A restart is news while Watcher is there and its thread still is, whether or not a request watches it (ADR-0144).
    if (event.kind === 'threads-restarted') {
      if (!this.record().current) return false
      const snapshot = this.snapshot()
      if (!snapshot.hostId) return true
      const thread = this.thread(snapshot, event.target)
      return !!thread && !isThreadArchived(thread)
    }
    // A delegated thread's own news is not Watcher's while a watched thread answers for it, even news made before then.
    let eventTargetKey: string | undefined
    const getTargetKey = () => eventTargetKey ??= targetKey(event.target)
    if (this.delegatedOwner.size > 0 && this.delegatedOwner.has(getTargetKey())) return false
    const record = this.record(), standing = this.workerIndex(false).byStandingWatch.get(event.requestId)
    const request = standing?.request ?? this.request(event.requestId)
    if (!record.current || !request || request.state !== 'active' && !(event.kind === 'taken-over' && request.state === 'closed')
      || record.current.target.hostId !== request.watcher.hostId || request.remoteOrigin
      || request.state === 'closed' && record.current.target.threadId !== request.watcher.threadId) return false
    const participant = standing?.participant ?? request.participants.find(item => item.target.hostId === event.target.hostId && item.target.threadId === event.target.threadId)
    if (!participant || participant.generation !== event.generation || participant.automationStopped) return false
    if (event.kind === 'taken-over') return participant.state === 'taken-over'
    if (participant.state !== 'participating') return false
    const snapshot = this.snapshot()
    // Without this computer's host ID its threads cannot be read, so nothing says the news is out of date: it stays, and
    // is asked again once the ID is back (#1129). Only a thread that can be read is checked.
    if (!snapshot.hostId) return true
    const thread = this.thread(snapshot, event.target)
    if (!thread || isThreadArchived(thread) || !standing && (isThreadClosed(thread) || isWorkspaceThreadSettled(thread, this.project(snapshot, thread)))) return false
    if ((event.kind === 'turn-finished' || event.kind === 'work-settled') && this.options.swarmPending?.(event.target)) return false
    if (event.kind === 'swarm-progress') return true
    if (event.kind === 'delivery-changed') {
      const operation = event.operationId ? this.operation(event.operationId) : undefined
      return !!operation && receiptNeedsWatcher(operation) && event.revision === receiptRevision(operation) && this.toldReceipts.get(operation.id) !== event.revision
    }
    if (event.kind === 'evidence-changed') {
      const scope = evidenceEventScope(event)
      const latest = this.latestEvidence.get(scope)
      if (!latest || latest.id !== event.id && latest.legacyId !== event.id) return false
      if (latest.restoredRefs) return true
      // What its pull requests said beside the evidence when it was made: a conflict that cleared since, with the
      // evidence otherwise the same, makes it outdated, and what is still true is told again as it stands.
      const key = getTargetKey()
      const attention = this.evidence.attentionIdentity(event.target, key)
      if ((latest.attention ?? '') !== attentionDigest(attention)) return false
      const current = this.evidence.readIdsDigest(event.target, key)
      return event.revision === current || Boolean(latest.legacyId === event.id && event.evidenceIds
        && event.revision === observationDigest(event.evidenceIds) && current === observationDigest([...event.evidenceIds].sort()))
    }
    // A delegated thread's card stands on that thread: it must still be there, its thread connected and still answered for
    // by this one. The thread that answers for it need not be connected.
    if (event.kind === 'needs-user' && event.delegatedThreadId !== undefined) {
      const holder = this.thread(snapshot, { hostId: event.target.hostId, threadId: event.delegatedThreadId })
      return !!holder && this.delegatedOwner.get(targetKey({ hostId: event.target.hostId, threadId: holder.id })) === getTargetKey()
        && this.connected(snapshot, holder) && holder.requests.some(card => card.id === event.requestCardId && requestRevision(card) === event.revision)
    }
    // A closed card stays news while it is still closed, wherever its holder is: one gone with its thread is closed too.
    if (event.kind === 'request-closed') {
      const holder = event.delegatedThreadId === undefined ? thread : this.thread(snapshot, { hostId: event.target.hostId, threadId: event.delegatedThreadId })
      return !holder?.requests.some(card => card.id === event.requestCardId)
    }
    if (!this.connected(snapshot, thread)) return false
    if (event.kind === 'needs-user') return thread.requests.some(card => card.id === event.requestCardId && requestRevision(card) === event.revision)
    if (event.kind === 'quiet') return !!this.progress.get(getTargetKey())?.quiet && this.mayGoQuiet(thread) && !thread.requests.length
    if (event.kind === 'at-rest') return this.progress.get(getTargetKey())?.rested?.stretch === event.revision && this.atRest(snapshot, thread, event.target, getTargetKey())
    // Work that started again withdraws it; stillDue keeps the turn owed it.
    if (event.kind === 'work-settled') return finishedTurn(thread)?.id === event.turnId && this.workSettled(thread, event.target.hostId)
    // A busy finish held for its work whose thread has begun another turn happened all the same, and is told (#1190).
    if (busyFinish(event) && thread.lastTurn && thread.lastTurn.id !== event.turnId) return true
    return !!thread.lastTurn && thread.lastTurn.id === event.turnId && thread.status !== 'running' && thread.lastTurn.status === (event.kind === 'turn-failed' ? 'failed' : 'completed')
  }
  /** One step of the wake-up lane, timed for the watchdog. */
  private async inLane<T>(step: NonNullable<WatcherWakeDiagnostic['step']>, work: () => Promise<T>): Promise<T> {
    this.laneStep = { step, since: this.now() }
    try { return await work() } finally { this.laneStep = undefined }
  }
  /**
   * The wake-up watchdog (#2992): once a minute, whether news that needs Watcher has waited untold for
   * WATCHER_WAKE_STALL_MS, or a step of the wake-up lane has run that long, and if so what holds it. It changes nothing:
   * it writes one line when what holds the news changes, and one when nothing is held any more. Every way out of the lane
   * that holds news is silent otherwise, and main's console reaches no file in a packaged build.
   */
  private watchdog(): void {
    this.cancelWatchdog = this.closed ? undefined : this.schedule(() => this.watchdog(), WATCHER_WAKE_WATCH_MS)
    if (this.closed || !this.options.diagnostic) return
    const now = this.now(), lane = this.laneStep && now - this.laneStep.since >= WATCHER_WAKE_STALL_MS ? this.laneStep : undefined
    // News handed to Watcher's queue has left `pending`, but is not told until its wake-up leaves the queue.
    const queued = this.options.wakeUpQueued?.() === true ? this.queuedWakeUp : undefined
    const waking = [...this.withPassReads(() => this.pending.filter(event => this.attends(event) && this.due(event))), ...queued?.events ?? []]
    // A busy finish waits WATCHER_QUIET_MS for its work on purpose; its wait counts from then.
    const from = (event: WatcherEvent) => Math.max((Date.parse(event.observedAt) || now) + (busyFinish(event) ? WATCHER_QUIET_MS : 0), this.startedAt)
    const oldest = waking.reduce((at, event) => Math.min(at, from(event)), now)
    const line = (event: WatcherWakeDiagnostic['event'], gate: WatcherWakeGate, waitedMs: number): WatcherWakeDiagnostic => ({ event, gate,
      ...gate === 'lane' && lane ? { step: lane.step } : {}, waitedMs: Math.round(waitedMs), waiting: waking.length,
      kinds: [...new Set(waking.map(event => event.kind))].sort(), misses: this.misses, retryFailures: this.retryFailures,
      ...this.lastSettled ? { lastOutcome: this.lastSettled.outcome, lastOutcomeAgoMs: Math.round(now - this.lastSettled.at) } : {} })
    if (!lane && now - oldest < WATCHER_WAKE_STALL_MS) {
      if (this.stalled) { this.options.diagnostic(line('watcher-wake-recovered', this.stalled.gate, now - this.stalled.since)); this.stalled = undefined }
      return
    }
    const gate: WatcherWakeGate = lane ? 'lane' : this.options.held?.() === true ? 'held' : !this.canDeliver() ? 'cannot-deliver' : this.options.wakeUpQueued?.() === true ? 'wake-up-queued'
      : this.retryFailures >= RETRY_LIMIT ? 'retry-limit' : this.misses > 0 && this.retries <= this.consumedRetries ? 'missed' : 'waiting'
    if (this.stalled?.gate === gate) return
    this.stalled = { gate, since: this.stalled?.since ?? (lane ? lane.since : oldest) }
    this.options.diagnostic(line('watcher-wake-stalled', gate, lane ? now - lane.since : now - oldest))
  }
  close(): void { this.closed = true; this.cancelWatchdog?.(); this.cancelWatchdog = undefined; this.cancelBatch?.(); this.cancelRipen?.(); this.cancelRipen = undefined; this.cancelObserve?.(); this.cancelObserve = undefined; for (const progress of this.progress.values()) stopTimers(progress); this.answeredRecently.clear(); this.pending = []; this.rememberPending.clear() }
  async drained(): Promise<void> { await this.tail }
}
