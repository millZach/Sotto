import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { watcherOperationSchema, watcherPromptTurnSchema, watcherRequestSchema, type WatcherOperation, type WatcherPromptTurn,
  type WatcherRecord, type WatcherRequest } from '../../shared/watcher'
import { AtomicJsonStore } from '../storage/atomicJsonStore'
import { retryWindowsFileOperation } from '../storage/windowsFileRetry'

/**
 * Watcher's archive (#1759, ADR-0073 amendment of October 28, 2026): the closed work Watcher's live record no longer keeps.
 * The live record keeps every request that is not closed, every closed request something still names, and the newest
 * `WATCHER_LIVE_CLOSED_REQUESTS` closed ones with their operations and prompt turns. Older closed work moves here, to a
 * file beside `agents.json`, written only when work is archived, and read back only when a Watcher conversation is shown
 * back to the messages it belongs to, so every receipt card, takeover line and user message there shows as it did.
 */
export const WATCHER_LIVE_CLOSED_REQUESTS = 200
/** Work is archived this many requests at a time, so the record is rewritten for it once per this many closed requests. */
export const WATCHER_ARCHIVE_BATCH = 50
/** The archive's batches, one JSON line each. */
export const WATCHER_ARCHIVE_FILE = 'watcher-archive.jsonl'
/** Where each batch is in the archive file and the times it spans, so a read reads only the batches it needs. */
export const WATCHER_ARCHIVE_INDEX = 'watcher-archive.json'
/**
 * How far a request's own times may sit from its message's: the request is made as its message is admitted, so a batch
 * whose newest time is this much older than a conversation's oldest message held holds nothing that message's page shows.
 */
const RECALL_SLACK_MS = 60 * 60 * 1_000

/** What one batch, or one read back, holds: closed requests, their operations and the prompt turns those name. */
export interface WatcherArchived {
  readonly requests: readonly WatcherRequest[]
  readonly operations: readonly WatcherOperation[]
  readonly promptTurns: readonly WatcherPromptTurn[]
}
export const NOTHING_ARCHIVED: WatcherArchived = Object.freeze({ requests: Object.freeze([]), operations: Object.freeze([]), promptTurns: Object.freeze([]) })

const time = z.string().datetime()
const batchSchema = z.object({ version: z.literal(1), from: time, through: time, requests: z.array(watcherRequestSchema),
  operations: z.array(watcherOperationSchema), promptTurns: z.array(watcherPromptTurnSchema) }).strict()
type Batch = z.infer<typeof batchSchema>
/**
 * The compact index of one batch (#1759): where it is in the file, the times it spans, and the identities a lookup by ID
 * needs without reading it: its requests, each with the version archived (`watcherWorkVersion`); each operation with its request, retry key and prompt turn, the thread it
 * counts a prompt against (a start or send not refunded) or null, and the message it put in its thread or null; and the
 * threads Watcher started. About 40 bytes a request and 260 an operation. A batch holding requests a paired desktop made
 * here names them too (`remote`): one holding only those stays saved with Keep local history off (`desktopOnly`).
 */
const indexEntrySchema = z.object({ offset: z.number().int().nonnegative(), length: z.number().int().positive(), from: time, through: time,
  requests: z.array(z.tuple([z.string(), z.string()])), operations: z.array(z.tuple([z.string(), z.string(), z.string(), z.string().nullable(), z.string().nullable(), z.string().nullable()])),
  started: z.array(z.tuple([z.string(), z.string()])),
  // The requests a paired desktop made here (#1759), absent where there are none, as in every batch written before they went.
  remote: z.array(z.string()).optional() }).strict()
const indexSchema = z.object({ version: z.literal(1), batches: z.array(indexEntrySchema) }).strict()
type ArchiveIndex = z.infer<typeof indexSchema>
type IndexEntry = z.infer<typeof indexEntrySchema>
const emptyIndex = (): ArchiveIndex => ({ version: 1, batches: [] })

/** A thread's key in the archive's index and lookups. */
export const archivedTargetKey = (target: { readonly hostId: string; readonly threadId: string }): string => `${target.hostId}\n${target.threadId}`
const targetKey = archivedTargetKey
const closed = (request: Readonly<WatcherRequest>): boolean => request.state !== 'active'
/** An operation whose delivery Sotto has not settled yet: it and its request stay in the live record until it has. */
const unsettled = (operation: Readonly<WatcherOperation>): boolean => operation.creationUncertain === true
  || operation.deliveryState === 'queued' || operation.deliveryState === 'dispatching' || operation.deliveryState === 'uncertain'

/**
 * A participation Watcher stopped: one marked `automationStopped`, as a confirmed Stop all on a paired host or an unwatch
 * marks it, or a stopped request on a thread Watcher started. Watcher's own Stop marks none (November 29, 2026).
 * It holds the thread's queue for the user's review, and the user's own command in the thread is that review (ADR-0073).
 */
export const stoppedParticipation = (request: Readonly<WatcherRequest>, participant: Readonly<WatcherRequest['participants'][number]>): boolean =>
  participant.automationStopped === true || request.state === 'stopped' && participant.startedBy === 'watcher'

/** How many closed requests the record holds: the quick check for whether archiving could be due. */
export function closedWatcherRequests(record: Readonly<WatcherRecord>): number {
  let count = 0
  for (const request of record.requests) if (closed(request)) count++
  return count
}

/**
 * What keeps a closed request in the live record. `withWork` keeps a request with its work; `requestOnly` keeps a request
 * that holds a thread, as a request alone: its operations and the prompt turns they name may go to the archive (#1759).
 */
interface WatcherHolds { readonly withWork: ReadonlySet<string>; readonly requestOnly: ReadonlySet<string> }
function watcherHolds(record: Readonly<WatcherRecord>, retains: (operation: Readonly<WatcherOperation>) => boolean): WatcherHolds {
  const withWork = new Set<string>(), keep = new Set<string>()
  for (const reservation of record.reservations) withWork.add(reservation.requestId)
  for (const takeover of record.localTakeovers ?? []) if (takeover.lastRequestId !== null) keep.add(takeover.lastRequestId)
  const fenced = new Set((record.remoteAbsences ?? []).map(item => item.operationId))
  const reserved = new Set(record.reservations.map(item => item.operationId))
  const working = new Set<string>()
  for (const operation of record.operations) {
    const underWay = unsettled(operation) || retains(operation)
    if (underWay) working.add(operation.requestId)
    if (underWay || fenced.has(operation.id) || reserved.has(operation.id)) withWork.add(operation.requestId)
  }
  const takenOver = new Set<string>(), stopped = new Set<string>(), lined = new Set<string>()
  for (let index = record.requests.length - 1; index >= 0; index--) {
    const request = record.requests[index]!
    // A thread's stop is counted on a request only an act on the whole thread can change. An active request, one with
    // work still under way or a paired desktop's can let go of its own participation alone, as a settle under it does,
    // and that would end a hold the thread's older requests kept. Those stay in the record anyway.
    const fixed = closed(request) && !working.has(request.id) && !request.remoteOrigin
    for (const participant of request.participants) {
      const held = participant.state === 'taken-over' ? takenOver : fixed && participant.state === 'participating' && stoppedParticipation(request, participant) ? stopped : undefined
      if (!held) continue
      const target = targetKey(participant.target)
      if (!held.has(target)) { held.add(target); keep.add(request.id) }
      // The user's send in a stopped thread draws its takeover line from a request of that Watcher conversation that is
      // not a standing watch's (`watcherTakeovers`), so the newest such request stays for the line to come from.
      if (held !== stopped || request.standingWatchId !== undefined) continue
      const line = `${target}\n${targetKey(request.watcher)}`
      if (!lined.has(line)) { lined.add(line); keep.add(request.id) }
    }
  }
  // A paired desktop's request comes back to the record with its work (`returnArchivedWork`), which only a request the
  // record does not hold can do, so one that holds stays whole.
  const requestOnly = new Set<string>()
  for (const request of record.requests) {
    if (!keep.has(request.id) || withWork.has(request.id)) continue
    if (request.remoteOrigin) withWork.add(request.id); else requestOnly.add(request.id)
  }
  return { withWork, requestOnly }
}

/**
 * The closed requests whose work may leave the live record now, oldest first: every closed request older than the newest
 * `WATCHER_LIVE_CLOSED_REQUESTS`, unless something still names it or its work.
 *
 * Kept in the record with their work, whatever their age:
 * - a request a reservation names;
 * - a request with an instruction still queued for Watcher (a user follow-up with no message yet);
 * - a request with an operation whose delivery is unsettled, that a reservation or an exact read's fence names, or that
 *   `retains` keeps (Watcher's own in-memory work on it: a dispatch in flight, a check holding its place, an outcome still
 *   being observed);
 * - a paired desktop's request (`remoteOrigin`) that holds a thread as below, or records a stop: it can come back to the
 *   record, and one that came back after the user's review would hold the queue again.
 *
 * Kept as a request alone (`watcherArchiveChoice`'s `held`), its operations and their prompt turns archived (#1759, December 5, 2026):
 * - a local takeover's boundary (`localTakeovers[].lastRequestId`), whose order fences the requests before it;
 * - for each thread the user took over, the newest request that records it: a takeover with no local record, or on a
 *   paired thread, fences later requests by that participation alone;
 * - for each thread with a stopped participation, the newest closed request that records one, with no work still under
 *   way and not a paired desktop's: it holds the thread's queue for the user's review (`preserveUserQueue`, which asks only
 *   whether any request does), and only an act on the whole thread, the user's command there, clears it.
 *   Stop watching, and Watcher's Stop until November 29, 2026, mark every request the thread took part in, so keeping
 *   each of them kept nearly every closed request of a record for good: 3,036 of 3,206 in the owner's on November 12, 2026. With it stays the
 *   newest one of each Watcher conversation that is not a standing watch's, which the takeover line of the user's next
 *   send there is drawn from (`watcherTakeovers`): a standing watch's request draws none.
 * Every rule above reads a request's order, state and participations, never its operations, so each holds as before. A
 * held request is offered here while it still has operations in the record; once it holds nothing, it goes like any other.
 *
 * A request a paired desktop made here (`remoteOrigin`) goes like any other: that desktop's exact reads of its work are
 * answered from the archive, and a later operation or Stop it sends under the request brings it back to the record first.
 * Its batch is saved whatever Keep local history says (`desktopOnly`), so its retry still gives its first receipt after a restart.
 */
export function archivableWatcherRequests(record: Readonly<WatcherRecord>, retains: (operation: Readonly<WatcherOperation>) => boolean = () => false): readonly string[] {
  return watcherArchiveChoice(record, retains).archivable
}

/**
 * What archiving may take now (`archivableWatcherRequests`), and which of those requests stay in the record without their
 * work because they hold a thread (`held`), worked out in one pass over the record.
 */
export interface WatcherArchiveChoice { readonly archivable: readonly string[]; readonly held: ReadonlySet<string> }
export function watcherArchiveChoice(record: Readonly<WatcherRecord>, retains: (operation: Readonly<WatcherOperation>) => boolean = () => false): WatcherArchiveChoice {
  const { withWork, requestOnly: held } = watcherHolds(record, retains)
  const owning = new Set(record.operations.map(operation => operation.requestId))
  const archivable: string[] = []
  let newer = 0
  for (let index = record.requests.length - 1; index >= 0; index--) {
    const request = record.requests[index]!
    if (!closed(request)) continue
    if (newer < WATCHER_LIVE_CLOSED_REQUESTS) { newer++; continue }
    if (withWork.has(request.id) || held.has(request.id) && !owning.has(request.id) || request.userFollowups?.some(item => item.messageId === undefined)) continue
    // A thread whose automation was stopped holds its own queue for the user's review until the user clears it. The
    // newest request recording each thread's stop is that hold; a paired desktop's may come back, so it stays too.
    if (request.remoteOrigin && request.participants.some(participant => participant.state === 'participating' && stoppedParticipation(request, participant))) continue
    archivable.push(request.id)
  }
  return { archivable: archivable.reverse(), held }
}

/** The batch archiving `ids` writes: those requests, their operations and the prompt turns the operations name. */
export function watcherArchiveBatch(record: Readonly<WatcherRecord>, ids: readonly string[]): WatcherArchived {
  const wanted = new Set(ids)
  const requests = record.requests.filter(request => wanted.has(request.id))
  const operations = record.operations.filter(operation => wanted.has(operation.requestId))
  const turns = new Set(operations.flatMap(operation => operation.promptTurnId ? [operation.promptTurnId] : []))
  const promptTurns = (record.promptTurns ?? []).filter(turn => turns.has(turn.id))
  return { requests, operations, promptTurns }
}

/**
 * Takes `ids` out of a record being changed: their operations, and each request `held` does not name. A held request stays
 * where it is, so every hold it makes reads as before. Prompt turns are left to their own pruning.
 */
export function removeArchivedWork(record: WatcherRecord, ids: ReadonlySet<string>, held: ReadonlySet<string>): void {
  // A participation that never saw its thread's head is compared with Watcher's newest message there, from the record's
  // operations (`participationsMoved`). Each one that stays keeps that message as the head it saw when the operation that
  // named it leaves, so a send the user makes in the provider's own client is still seen as the user's.
  const before = newestMessages(record.operations)
  record.requests = record.requests.filter(request => !ids.has(request.id) || held.has(request.id))
  record.operations = record.operations.filter(operation => !ids.has(operation.requestId))
  const after = newestMessages(record.operations)
  for (const request of record.requests) for (const participant of request.participants) {
    if (participant.state !== 'participating' || participant.lastUserMessageId !== undefined) continue
    const thread = targetKey(participant.target), head = before.get(thread)
    if (head !== undefined && after.get(thread) !== head) participant.lastUserMessageId = head
  }
}
/** Watcher's newest message in each thread, by thread key, as its operations name them in order. */
function newestMessages(operations: readonly WatcherOperation[]): Map<string, string> {
  const heads = new Map<string, string>()
  for (const operation of operations) if (operation.messageId) heads.set(targetKey(operation.target), operation.messageId)
  return heads
}

/**
 * The IDs of a record's requests, worked out once per record: its request list is only ever replaced, so a read back and
 * the requests shown with it share one set while the record stands.
 */
const requestIds = new WeakMap<readonly WatcherRequest[], ReadonlySet<string>>()
export function liveRequestIds(requests: readonly WatcherRequest[]): ReadonlySet<string> {
  let ids = requestIds.get(requests)
  if (!ids) { ids = new Set(requests.map(request => request.id)); requestIds.set(requests, ids) }
  return ids
}
/**
 * `work` read back without the requests `record` holds, which are shown as the record has them. A request that holds a
 * thread stays in the record without its work (#1759), so the archive holds an older copy of it, and a takeover cleared
 * in the record since must not show again from that copy. Worked out once per read back.
 */
export function withoutLive(work: WatcherArchived, record: Readonly<WatcherRecord>): { readonly work: WatcherArchived; readonly hidden: ReadonlySet<string> } {
  const live = liveRequestIds(record.requests), hidden = new Set(work.requests.flatMap(request => live.has(request.id) ? [request.id] : []))
  if (!hidden.size) return { work, hidden }
  const requests = work.requests.filter(request => !hidden.has(request.id))
  return { work: requests.length || work.operations.length || work.promptTurns.length ? { ...work, requests } : NOTHING_ARCHIVED, hidden }
}

/** The earliest and latest times a batch's work names, for the index. */
function span(batch: WatcherArchived): { from: string; through: string } {
  let from = Number.POSITIVE_INFINITY, through = Number.NEGATIVE_INFINITY
  const see = (value: string | null | undefined): void => {
    if (!value) return
    const at = Date.parse(value)
    if (at < from) from = at
    if (at > through) through = at
  }
  for (const request of batch.requests) {
    see(request.createdAt); see(request.closedAt)
    for (const participant of request.participants) see(participant.takeover?.at)
  }
  for (const operation of batch.operations) { see(operation.createdAt); see(operation.updatedAt); see(operation.outcomeAt) }
  for (const turn of batch.promptTurns) see(turn.createdAt)
  if (!Number.isFinite(from)) from = through = 0
  return { from: new Date(from).toISOString(), through: new Date(through).toISOString() }
}

/** A Watcher conversation's messages as main holds them now: their IDs, and the oldest one's time. */
export interface WatcherHeldMessages {
  readonly threadId: string
  readonly ids: ReadonlySet<string>
  readonly from: string
}

/**
 * What of `batches` a conversation's held messages show: the requests rooted in or continued by one of them or taken over
 * after the oldest, the prompt turns one of them began, and those turns' operations.
 */
function placedOn(batches: readonly WatcherArchived[], held: WatcherHeldMessages): WatcherArchived {
  const since = Date.parse(held.from)
  const requests: WatcherRequest[] = [], promptTurns: WatcherPromptTurn[] = [], operations: WatcherOperation[] = []
  const turns = new Set<string>(), seen = new Set<string>()
  // Newest first, so a request archived again in a later batch is shown as that batch holds it, or not at all: an older
  // copy never shows what was cleared since, such as a takeover a watch took back before the request was archived again.
  for (const batch of [...batches].reverse()) {
    for (const request of batch.requests) {
      if (request.watcher.threadId !== held.threadId || seen.has(request.id)) continue
      seen.add(request.id)
      if (held.ids.has(request.rootUserMessageId) || request.userFollowups?.some(item => item.messageId !== undefined && held.ids.has(item.messageId))
        || request.participants.some(participant => participant.takeover && Date.parse(participant.takeover.at) >= since)) requests.push(request)
    }
    for (const turn of batch.promptTurns) {
      if (turn.watcher.threadId === held.threadId && turn.rootUserMessageId !== undefined && held.ids.has(turn.rootUserMessageId) && !turns.has(turn.id)) {
        turns.add(turn.id); promptTurns.push(turn)
      }
    }
  }
  const operationIds = new Set<string>()
  for (const batch of [...batches].reverse()) for (const operation of batch.operations) {
    if (operation.promptTurnId !== undefined && turns.has(operation.promptTurnId) && !operationIds.has(operation.id)) { operationIds.add(operation.id); operations.push(operation) }
  }
  return requests.length || operations.length || promptTurns.length ? { requests, operations, promptTurns } : NOTHING_ARCHIVED
}

/**
 * Which version of a request and its work this is: a digest of the request and its operations as they stand. A request
 * that changed after a batch archived it, as by a takeover recorded while that batch was written, has another version, so
 * it is archived again before the record lets go of it.
 */
export function watcherWorkVersion(request: Readonly<WatcherRequest>, operations: readonly Readonly<WatcherOperation>[]): string {
  return createHash('sha256').update(JSON.stringify([request, operations.filter(operation => operation.requestId === request.id)])).digest('hex')
}
/** Each request's operations, in order, read once for the whole batch. */
function operationsByRequest(operations: readonly WatcherOperation[]): Map<string, WatcherOperation[]> {
  const by = new Map<string, WatcherOperation[]>()
  for (const operation of operations) { const list = by.get(operation.requestId); if (list) list.push(operation); else by.set(operation.requestId, [operation]) }
  return by
}

/** The identities `indexEntrySchema` keeps for a batch. */
function identities(batch: WatcherArchived): Pick<IndexEntry, 'requests' | 'operations' | 'started' | 'remote'> {
  const owned = operationsByRequest(batch.operations as WatcherOperation[])
  const started = new Map<string, [string, string]>()
  for (const operation of batch.operations) if (operation.action === 'start') started.set(targetKey(operation.target), [operation.target.hostId, operation.target.threadId])
  for (const request of batch.requests) for (const participant of request.participants) {
    if (participant.startedBy === 'watcher') started.set(targetKey(participant.target), [participant.target.hostId, participant.target.threadId])
  }
  return { requests: batch.requests.map(request => [request.id, watcherWorkVersion(request, owned.get(request.id) ?? [])] as [string, string]),
    operations: batch.operations.map(operation => [operation.id, operation.requestId, operation.retryKey, operation.promptTurnId ?? null,
      (operation.action === 'start' || operation.action === 'send') && !operation.promptRefunded ? targetKey(operation.target) : null,
      operation.messageId !== undefined ? `${targetKey(operation.target)}\n${operation.messageId}` : null] as [string, string, string, string | null, string | null, string | null]),
    started: [...started.values()], ...remoteOf(batch) }
}
const remoteOf = (batch: WatcherArchived): Pick<IndexEntry, 'remote'> => {
  const remote = batch.requests.flatMap(request => request.remoteOrigin ? [request.id] : [])
  return remote.length ? { remote } : {}
}

/**
 * Puts archived work back in a record being changed (#1759): the requests it does not hold, their operations and the
 * prompt turns they name, each once. A paired desktop's work goes back this way before an archive that holds it goes.
 */
export function returnArchivedWork(record: WatcherRecord, work: WatcherArchived): void {
  const held = new Set(record.requests.map(request => request.id))
  const back = work.requests.filter(request => !held.has(request.id))
  if (!back.length) return
  const ids = new Set(back.map(request => request.id))
  const operations = new Set(record.operations.map(operation => operation.id)), turns = new Set((record.promptTurns ?? []).map(turn => turn.id))
  record.requests.push(...back)
  const returned = work.operations.filter(operation => ids.has(operation.requestId) && !operations.has(operation.id))
  record.operations.push(...returned)
  const named = new Set(returned.flatMap(operation => operation.promptTurnId ? [operation.promptTurnId] : []))
  const turnsBack = work.promptTurns.filter(turn => named.has(turn.id) && !turns.has(turn.id))
  if (turnsBack.length) (record.promptTurns ??= []).push(...turnsBack)
}

/**
 * Whether a batch holds only requests paired desktops made here (#1759). Such a batch is saved whatever Keep local history
 * says: it holds identities only, as the record does, and without it a desktop's retry after a restart would run again.
 * Archiving writes a desktop's requests in batches of their own, so a batch is one or the other.
 */
const desktopOnly = (entry: Pick<IndexEntry, 'requests' | 'remote'>): boolean => entry.requests.length > 0 && entry.remote?.length === entry.requests.length
const desktopBatch = (batch: WatcherArchived): boolean => batch.requests.length > 0 && batch.requests.every(request => request.remoteOrigin)
/** `work` as one batch, with the times it spans. */
const asBatch = (work: WatcherArchived): Batch => ({ version: 1, ...span(work), requests: [...work.requests], operations: [...work.operations], promptTurns: [...work.promptTurns] })
/** `requests` with their operations and the prompt turns those name, from `by` (operations by request) and `turns` (by ID). */
function withTheirWork(requests: readonly WatcherRequest[], by: ReadonlyMap<string, readonly WatcherOperation[]>, turns: ReadonlyMap<string, WatcherPromptTurn>): Batch {
  const operations = requests.flatMap(request => by.get(request.id) ?? [])
  const named = new Set(operations.flatMap(operation => operation.promptTurnId ? [operation.promptTurnId] : []))
  return asBatch({ requests, operations, promptTurns: [...named].flatMap(id => { const turn = turns.get(id); return turn ? [turn] : [] }) })
}
/**
 * The part of `batches` that paired desktops made here, each request as the newest batch holding it has it, written again
 * as batches of their own: their requests, those requests' operations and the prompt turns those name. One pass over
 * each, however much the archive holds.
 */
function desktopBatches(batches: readonly WatcherArchived[]): Batch[] {
  const requests = new Map<string, WatcherRequest>(), operations = new Map<string, WatcherOperation>(), turns = new Map<string, WatcherPromptTurn>()
  for (const batch of batches) {
    for (const request of batch.requests) if (request.remoteOrigin) { requests.delete(request.id); requests.set(request.id, request) }
    for (const operation of batch.operations) operations.set(operation.id, operation)
    for (const turn of batch.promptTurns) turns.set(turn.id, turn)
  }
  const by = operationsByRequest([...operations.values()].filter(operation => requests.has(operation.requestId)))
  const ordered = [...requests.values()], written: Batch[] = []
  for (let at = 0; at < ordered.length; at += WATCHER_ARCHIVE_BATCH) written.push(withTheirWork(ordered.slice(at, at + WATCHER_ARCHIVE_BATCH), by, turns))
  return written
}
/** What of a batch this computer's own Watcher made: everything but a paired desktop's requests and their work. */
function ownPart(batch: Batch): Batch | undefined {
  const requests = batch.requests.filter(request => !request.remoteOrigin)
  if (!requests.length) return undefined
  if (requests.length === batch.requests.length) return batch
  return withTheirWork(requests, operationsByRequest(batch.operations), new Map(batch.promptTurns.map(turn => [turn.id, turn] as const)))
}

/** A batch of archived work whose work the archive could not read: a lookup by ID refuses rather than call it absent. */
export class WatcherArchiveUnreadable extends Error {
  constructor() { super('Watcher’s archive could not be read.') }
}

/** Writes all of `bytes` at the end of `file`, however many writes it takes. */
async function writeAll(file: { write(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }> }, bytes: Uint8Array): Promise<void> {
  for (let done = 0; done < bytes.byteLength;) {
    const { bytesWritten } = await file.write(bytes, done, bytes.byteLength - done)
    if (!(bytesWritten > 0)) throw new Error('Watcher’s archive could not be written.')
    done += bytesWritten
  }
}

/**
 * One archived batch: on disk at its index entry, or held in memory while Keep local history is off. `thisRun` marks a
 * batch this run wrote, which turning history off keeps in memory rather than lets go of, as the conversation's own words.
 */
type Slot = { readonly entry: IndexEntry; readonly held?: Batch; readonly thisRun?: true }
/** How the archive opens its file: `node:fs/promises`' `open`, or a stand-in in a test. */
export type WatcherArchiveOpen = (path: string, flags: string) => Promise<{
  write(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  sync(): Promise<void>; close(): Promise<void> }>

/**
 * The archive on disk while Keep local history is on, and in memory for this run while it is off, as Watcher's
 * conversations themselves are kept (CONTEXT.md, **Watcher's archive**). Turning history off removes from the file all but
 * what paired desktops made here, which stays saved (`desktopOnly`); turning it back on writes what this run archived.
 * Reads and writes go one at a time.
 *
 * Its compact index is read once, at start, and kept in memory, so a lookup by ID (a retry of archived work, an archived
 * operation's read) knows which batch to read without reading any; nothing on the update path reads the archive.
 */
export class WatcherArchive {
  private readonly index: AtomicJsonStore<ArchiveIndex>
  private slots: Slot[] = []
  private requestSlot = new Map<string, Slot>()
  private operationSlot = new Map<string, Slot>()
  private retries = new Map<string, string>()
  private retryKeys = new Map<string, string[]>()
  private turnSlots = new Map<string, Slot[]>()
  /** Each batch's place in the order it was archived, given as it is added, so a read orders only the batches it reads. */
  private ordinals = new Map<Slot, number>()
  private nextOrdinal = 0
  /** The newest version archived of each request (`watcherWorkVersion`). */
  private versions = new Map<string, string>()
  /** Each archived operation's message in its thread, as `host\nthread\nmessage`. */
  private messages = new Set<string>()
  /** Each prompt turn's archived operations that count a prompt, with the thread each counts against. */
  private turnPromptsOf = new Map<string, [string, string][]>()
  /** Moves whenever the archive holds different batches, so a reader can tell its read back is out of date. */
  private changes = 0
  private startedTargets = new Set<string>()
  /** The newest time any batch names, kept as batches are added, so a look on a read path costs the same however many there are. */
  private latest: string | undefined
  private tail: Promise<unknown>
  private loaded = false
  /** Whether there was an index to read when the archive opened. Work is archived only after the read, so with none the lookups answer from the start. */
  private readonly indexFound: boolean
  constructor(private readonly directory: string, private readonly historyEnabled: () => boolean,
    private readonly openFile: WatcherArchiveOpen = (path, flags) => open(path, flags)) {
    const indexPath = join(directory, WATCHER_ARCHIVE_INDEX)
    this.index = new AtomicJsonStore(indexPath, input => indexSchema.parse(input), emptyIndex)
    this.indexFound = existsSync(indexPath)
    this.tail = this.load().catch(() => undefined)
  }
  private turn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => undefined).then(work)
    this.tail = next
    return next
  }
  private async load(): Promise<void> {
    this.forget()
    if (this.historyEnabled()) for (const entry of (await this.index.read()).batches) this.add({ entry })
    else for (const entry of await this.keptDesktopWork((await this.index.read()).batches)) this.add({ entry })
    this.loaded = true
  }
  private forget(): void {
    this.slots = []; this.requestSlot = new Map(); this.operationSlot = new Map(); this.retries = new Map(); this.retryKeys = new Map()
    this.turnSlots = new Map(); this.startedTargets = new Set(); this.latest = undefined; this.turnPromptsOf = new Map(); this.messages = new Set(); this.versions = new Map(); this.ordinals = new Map(); this.changes++
  }
  /** Which batches the archive holds, as a number that moves whenever they change. */
  get revision(): number { return this.changes }
  private add(slot: Slot): void {
    this.slots.push(slot)
    this.ordinals.set(slot, this.nextOrdinal++)
    this.changes++
    const { entry } = slot
    if (this.latest === undefined || entry.through > this.latest) this.latest = entry.through
    for (const [id, version] of entry.requests) { this.requestSlot.set(id, slot); this.versions.set(id, version) }
    for (const [id, requestId, retryKey, turnId, counts, message] of entry.operations) {
      if (message !== null) this.messages.add(message)
      if (turnId !== null && counts !== null) {
        const prompts = this.turnPromptsOf.get(turnId)
        if (!prompts) this.turnPromptsOf.set(turnId, [[id, counts]]); else if (!prompts.some(([other]) => other === id)) prompts.push([id, counts])
      }
      this.operationSlot.set(id, slot)
      this.retries.set(`${requestId}\n${retryKey}`, id)
      const same = this.retryKeys.get(retryKey)
      if (same) same.push(id); else this.retryKeys.set(retryKey, [id])
      if (turnId !== null) { const slots = this.turnSlots.get(turnId); if (!slots) this.turnSlots.set(turnId, [slot]); else if (!slots.includes(slot)) slots.push(slot) }
    }
    for (const [hostId, threadId] of entry.started) this.startedTargets.add(`${hostId}\n${threadId}`)
  }
  /** Settles once whatever was asked of the archive before it has settled. */
  settled(): Promise<void> { return this.tail.then(() => undefined, () => undefined) }
  /** Whether the lookups below answer for everything archived: the index is read, or there was none to read. */
  get lookupsReady(): boolean { return this.loaded || !this.indexFound }
  /** Settles once the index is read, so the lookups below answer for everything archived. */
  ready(): Promise<void> { return this.loaded ? Promise.resolve() : this.turn(async () => { if (!this.loaded) await this.load() }) }
  /** Whether this request was archived. */
  hasRequest(id: string): boolean { return this.requestSlot.has(id) }
  /** Whether this operation was archived. */
  hasOperation(id: string): boolean { return this.operationSlot.has(id) }
  /** The archived operation a request's retry key names, as `requestId:retryKey` names one operation in the record. */
  retryOperation(requestId: string, retryKey: string): string | undefined { return this.retries.get(`${requestId}\n${retryKey}`) }
  /** Every archived operation made with this retry key, whatever its request. */
  retryKeyOperations(retryKey: string): readonly string[] { return this.retryKeys.get(retryKey) ?? [] }
  /**
   * Whether an archived start or send put this message in this thread: it is Watcher's, never the user's. A look-up, so
   * the pass that asks of a watched thread's head on every update costs the same however much is archived.
   */
  sentMessage(target: { readonly hostId: string; readonly threadId: string }, messageId: string): boolean { return this.messages.has(`${targetKey(target)}\n${messageId}`) }
  /** The archived operations of a prompt turn that count a prompt, each with the thread key it counts against. */
  turnPrompts(turnId: string): readonly (readonly [string, string])[] { return this.turnPromptsOf.get(turnId) ?? [] }
  /** Whether Watcher started this thread, by an archived start or an archived participation it started. */
  started(hostId: string, threadId: string): boolean { return this.startedTargets.has(`${hostId}\n${threadId}`) }
  /** The newest time any archived work names, or undefined while nothing is archived (or the index is not read yet). */
  through(): string | undefined { return this.latest }
  /** Whether a conversation whose oldest held message is from `from` may show archived work. */
  reaches(from: string): boolean {
    const through = this.through()
    return through !== undefined && Date.parse(from) <= Date.parse(through) + RECALL_SLACK_MS
  }
  /** Adds a batch, before the live record lets go of it: a record saved without work never names work not yet archived. */
  append(work: WatcherArchived): Promise<void> {
    return this.turn(async () => {
      if (!this.loaded) await this.load()
      const batch = asBatch(work)
      if (!this.historyEnabled() && !desktopBatch(batch)) { this.add({ entry: { offset: 0, length: 1, from: batch.from, through: batch.through, ...identities(batch) }, held: batch }); return }
      await this.writeBatches([batch])
    })
  }
  private async writeBatches(batches: readonly Batch[]): Promise<void> {
    const path = join(this.directory, WATCHER_ARCHIVE_FILE)
    let offset = await stat(path).then(file => file.size, (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    })
    const added: IndexEntry[] = []
    const file = await retryWindowsFileOperation(() => this.openFile(path, 'a'))
    try {
      for (const batch of batches) {
        const bytes = Buffer.from(`${JSON.stringify(batch)}\n`, 'utf8')
        await writeAll(file, bytes)
        added.push({ offset, length: bytes.byteLength - 1, from: batch.from, through: batch.through, ...identities(batch) })
        offset += bytes.byteLength
      }
      await file.sync()
    } finally { await file.close() }
    const entries = [...this.slots.flatMap(slot => slot.held ? [] : [slot.entry]), ...added]
    await this.index.write({ version: 1, batches: entries })
    // Only now that the batches are on disk and indexed does anything held in memory for them go. Archiving adds its
    // batch alone; writing what history-off held replaces those, which only turning history back on does.
    const written = new Set(batches)
    if (this.slots.some(slot => slot.held && written.has(slot.held))) {
      const kept = this.slots.filter(slot => !slot.held || !written.has(slot.held))
      this.forget(); for (const slot of kept) this.add(slot)
    }
    for (const entry of added) this.add({ entry, thisRun: true })
  }
  /** The batches in `slots`, from the file or memory. A batch that cannot be read is left out; the others still come. */
  private async readSlots(slots: readonly Slot[], strict = false): Promise<Batch[]> {
    // In the order they were archived, so a request archived again comes after its older version.
    const ordered = [...slots].sort((one, other) => (this.ordinals.get(one) ?? 0) - (this.ordinals.get(other) ?? 0))
    const read = new Map<Slot, Batch>()
    for (const slot of ordered) if (slot.held) read.set(slot, slot.held)
    const wanted = ordered.filter(slot => !slot.held)
    const inOrder = (): Batch[] => ordered.flatMap(slot => { const batch = read.get(slot); return batch ? [batch] : [] })
    if (!wanted.length) return inOrder()
    const file = await retryWindowsFileOperation(() => this.openFile(join(this.directory, WATCHER_ARCHIVE_FILE), 'r')).catch(() => undefined)
    if (!file) { if (strict) throw new WatcherArchiveUnreadable(); return inOrder() }
    try {
      for (const slot of wanted) {
        const { entry } = slot
        try {
          const bytes = Buffer.alloc(entry.length)
          const { bytesRead } = await file.read(bytes, 0, entry.length, entry.offset)
          if (bytesRead !== entry.length) throw new WatcherArchiveUnreadable()
          read.set(slot, batchSchema.parse(JSON.parse(bytes.toString('utf8'))))
        } catch (error) {
          // A damaged batch is left out of what a conversation shows; a lookup by ID refuses rather than call it absent.
          if (strict) throw error instanceof WatcherArchiveUnreadable ? error : new WatcherArchiveUnreadable()
        }
      }
    } finally { await file.close() }
    return inOrder()
  }
  /** The archived work a conversation's held messages show, reading only the batches as new as its oldest held message. */
  recall(held: WatcherHeldMessages): Promise<WatcherArchived> {
    return this.turn(async () => {
      if (!this.loaded) await this.load()
      const since = Date.parse(held.from) - RECALL_SLACK_MS
      return placedOn(await this.readSlots(this.slots.filter(slot => Date.parse(slot.entry.through) >= since)), held)
    })
  }
  /**
   * Archived work by ID, for a lookup that did not find it in the live record (#1759): every batch holding one of these
   * requests or operations, and the batches holding the rest of their operations' prompt turns, so prompts are counted as
   * they were, unless `turns` is false. Read only for the IDs asked for, never on the update path.
   */
  read(ids: { readonly requests?: readonly string[]; readonly operations?: readonly string[]; readonly turns?: boolean }): Promise<WatcherArchived> {
    return this.turn(async () => {
      if (!this.loaded) await this.load()
      const slots = new Set<Slot>()
      for (const id of ids.requests ?? []) { const slot = this.requestSlot.get(id); if (slot) slots.add(slot) }
      for (const id of ids.operations ?? []) { const slot = this.operationSlot.get(id); if (slot) slots.add(slot) }
      if (ids.turns !== false) for (const slot of [...slots]) for (const [, , , turnId] of slot.entry.operations) if (turnId !== null) for (const other of this.turnSlots.get(turnId) ?? []) slots.add(other)
      if (!slots.size) return NOTHING_ARCHIVED
      const batches = await this.readSlots([...slots], true)
      // A batch archived again after a crash between its write and the record's save holds the same work twice: once each.
      const once = <T extends { readonly id: string }>(items: readonly T[]): T[] => [...new Map(items.map(item => [item.id, item] as const)).values()]
      return { requests: once(batches.flatMap(batch => batch.requests)), operations: once(batches.flatMap(batch => batch.operations)),
        promptTurns: once(batches.flatMap(batch => batch.promptTurns)) }
    })
  }
  /**
   * Keep local history changed: off removes what the saved archive holds of this computer's own work and keeps what
   * paired desktops made here (`keepDesktopWork`); on saves what this run archived while it was off.
   */
  privacyChanged(): Promise<void> {
    return this.turn(async () => {
      if (!this.historyEnabled()) {
        // What this run archived of its own work stays, in memory, as this run's conversation does; what earlier runs saved of it goes.
        const mine = (await this.readSlots(this.slots.filter(slot => !slot.held && slot.thisRun && !desktopOnly(slot.entry)), true)).flatMap(batch => ownPart(batch) ?? [])
        const held = this.slots.filter(slot => slot.held)
        // The lookups keep answering from what is held now until the saved archive is what it will be.
        const saved = await this.keptDesktopWork(this.slots.flatMap(slot => slot.held ? [] : [slot.entry]))
        this.forget()
        for (const entry of saved) this.add({ entry })
        for (const slot of held) this.add(slot)
        for (const batch of mine) this.add({ entry: { offset: 0, length: 1, from: batch.from, through: batch.through, ...identities(batch) }, held: batch })
        this.loaded = true
        return
      }
      if (!this.loaded) await this.load()
      const held = this.slots.flatMap(slot => slot.held ? [slot.held] : [])
      if (held.length) await this.writeBatches(held)
    })
  }
  /**
   * With Keep local history off the saved archive keeps only what paired desktops made here (#1759): identities a
   * desktop's retry needs after a restart, and nothing of this computer's own work. Gives the index entries it then holds.
   * One whose index names only that, and whose file holds nothing the index does not, is kept as it is. Otherwise its file
   * is read line by line, the index aside, so an index that cannot be read loses nothing of it, and written again with only
   * that. A file with a line that cannot be read is left as it is: the identities in that line may be a desktop's, and an
   * archive that keeps them unreadable refuses a retry of them rather than run it again.
   */
  private async keptDesktopWork(entries: readonly IndexEntry[]): Promise<IndexEntry[]> {
    const size = await stat(join(this.directory, WATCHER_ARCHIVE_FILE)).then(file => file.size, (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw error
    })
    const indexed = entries.reduce((end, entry) => Math.max(end, entry.offset + entry.length + 1), 0)
    if (entries.length && entries.every(desktopOnly) && size <= indexed) return [...entries]
    const saved = await this.savedBatches()
    if (saved.unreadable) return [...entries]
    const batches = desktopBatches(saved.batches)
    if (!batches.length) { await this.removeSaved(); return [] }
    return await this.replaceSaved(batches)
  }
  /** Every batch the archive's file holds, in order, found by its lines rather than its index, and whether any line could not be read. */
  private async savedBatches(): Promise<{ batches: Batch[]; unreadable: boolean }> {
    const text = await readFile(join(this.directory, WATCHER_ARCHIVE_FILE), 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    })
    let unreadable = false
    const batches = text.split('\n').flatMap(line => {
      if (!line.trim()) return []
      try { const batch = batchSchema.safeParse(JSON.parse(line)); if (batch.success) return [batch.data] } catch { /* counted below */ }
      unreadable = true
      return []
    })
    return { batches, unreadable }
  }
  /**
   * Writes `batches` as the whole archive: a new file beside the old, moved over it once every byte is down, then its index,
   * whose copies an unreadable earlier index left go too. Gives the new index's entries.
   */
  private async replaceSaved(batches: readonly Batch[]): Promise<IndexEntry[]> {
    const path = join(this.directory, WATCHER_ARCHIVE_FILE), next = `${path}.next`, entries: IndexEntry[] = []
    const file = await retryWindowsFileOperation(() => this.openFile(next, 'w'))
    try {
      let offset = 0
      for (const batch of batches) {
        const bytes = Buffer.from(`${JSON.stringify(batch)}\n`, 'utf8')
        await writeAll(file, bytes)
        entries.push({ offset, length: bytes.byteLength - 1, from: batch.from, through: batch.through, ...identities(batch) })
        offset += bytes.byteLength
      }
      await file.sync()
    } finally { await file.close() }
    await retryWindowsFileOperation(() => rename(next, path))
    await this.index.write({ version: 1, batches: entries })
    const names = await readdir(this.directory)
    await Promise.all(names.filter(name => name.startsWith(`${WATCHER_ARCHIVE_INDEX}.corrupt-`))
      .map(name => retryWindowsFileOperation(() => unlink(join(this.directory, name))).catch(() => undefined)))
    return entries
  }
  /** Whether the archive holds this request, on disk or in memory: what may leave the live record. */
  holds(id: string, version?: string): boolean { return this.requestSlot.has(id) && (version === undefined || this.versions.get(id) === version) }
  /** The archive, its index and anything the index's store left beside it. */
  private async removeSaved(): Promise<void> {
    const names = await readdir(this.directory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
      throw error
    })
    await Promise.all(names.filter(name => name === WATCHER_ARCHIVE_FILE || name === `${WATCHER_ARCHIVE_FILE}.next` || name === WATCHER_ARCHIVE_INDEX || name.startsWith(`${WATCHER_ARCHIVE_INDEX}.`))
      .map(name => retryWindowsFileOperation(() => unlink(join(this.directory, name))).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })))
  }
}

