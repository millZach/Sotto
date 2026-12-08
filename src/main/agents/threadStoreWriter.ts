import { agentActivitySchema, MAX_AGENT_ACTIVITIES, type AgentActivity } from '../../shared/agentActivity'
import type { ThreadEvent } from '../../shared/threadEvents'
import type { WatcherAsk } from '../../shared/watcherAsks'
import type { AgentThreadPrompts } from '../../shared/threadPrompts'
import type { AgentThreadWords } from '../../shared/threadWords'
import type { StoreWorker, StoreWorkerResult, UnansweredWrite } from './storeWorker'
import type { WindowReadData } from './storeWorkerProtocol'
import { anonReceiptThread, type EventWriteReceipt, type StoredVisual, type ThreadStore } from './threadStore'

/**
 * Every write the workspace makes to the thread store, as main posts it (#1457, ADR-0016's October 26 amendment). A
 * write is data, so a writer on another thread can take it as it is. Each is applied in the transactions the store
 * uses today: an event batch is one transaction with a savepoint per thread, and every removal the user asks for
 * commits waiting for the disk.
 */
export type ThreadStoreWrite =
  /** A publish's waiting events, every thread in one transaction (`appendBatches`). */
  | { readonly kind: 'event-batches'; readonly batches: ReadonlyMap<string, readonly ThreadEvent[]> }
  /** One thread's events in one transaction (`appendMany`); a reset among them commits waiting for the disk. */
  | { readonly kind: 'events'; readonly threadId: string; readonly events: readonly ThreadEvent[] }
  /** Several threads' activity lists in one transaction (`syncActivitiesMany`). */
  | { readonly kind: 'activities'; readonly entries: readonly ActivityListEntry[] }
  /** One thread's activity list (`syncActivities`), as the start moves it; `flushed` waits for the disk. */
  | ({ readonly kind: 'activity-list'; readonly flushed?: boolean | undefined } & ActivityListEntry)
  /** The store may let a thread's records go, keeping its marker and count. */
  | { readonly kind: 'activities-released'; readonly threadId: string }
  | { readonly kind: 'activity-identities-redacted'; readonly threadId: string; readonly activityIds: readonly string[] }
  | { readonly kind: 'visual'; readonly threadId: string; readonly stored: StoredVisual }
  /** The visuals drawn in these turns go, waiting for the disk; the outcome says how many went. */
  | { readonly kind: 'visuals-removed'; readonly threadId: string; readonly userMessageIds: readonly string[] }
  | { readonly kind: 'wake-up'; readonly threadId: string; readonly messageId: string; readonly asks?: readonly WatcherAsk[] | undefined; readonly hidden: boolean }
  | { readonly kind: 'wake-ups'; readonly threadId: string; readonly messageIds: readonly string[]; readonly asks?: ReadonlyMap<string, readonly WatcherAsk[]> | undefined; readonly hidden: readonly string[] }
  /** Clearing threads forgets them: one transaction waiting for the disk, and one scrub. */
  | { readonly kind: 'forget'; readonly threadIds: readonly string[] }
  | { readonly kind: 'subagent-words-moved' }
  /**
   * Keep local history turned off: each thread's activity identities are kept so a replay cannot bring the records back,
   * then the file's words are taken out and this run goes on in memory. A thread with no `activityIds` redacts the ones
   * the store holds. `reopen` opens the file first, after a switch that failed closed it.
   */
  | { readonly kind: 'history-off'; readonly reopen: boolean; readonly threads: readonly { readonly threadId: string; readonly activityIds?: readonly string[] | undefined }[] }
  /** Keep local history turned back on: the file takes over from here. */
  | { readonly kind: 'history-on' }

export interface ActivityListEntry { readonly threadId: string; readonly activities: readonly AgentActivity[]; readonly epoch?: string | undefined }

/**
 * A stored thread's activity as the store worker read it back (step 3 of docs/plans/store-worker.md): its records, frozen
 * and owned on main as they arrived; that the worker could not read them; or that the worker went or stopped first.
 */
export type ActivityReadBack =
  | { readonly activities: readonly AgentActivity[] }
  | { readonly unreadable: true }
  | { readonly lost: true }

/** What came back of the message scrubber's read off main: the prompts, that they could not be read, or nothing (lost). */
export type PromptsReadBack =
  | { readonly prompts: AgentThreadPrompts }
  | { readonly unreadable: true }
  | { readonly lost: true }

/** What came back of Search threads' read of what was said off main: the threads found, that they could not be read, or nothing (lost). */
export type WordsReadBack =
  | { readonly words: AgentThreadWords }
  | { readonly unreadable: true }
  | { readonly lost: true }

/** What came back of a pane window read off main (#2733): the window and its annotations, unreadable, or lost. */
export type WindowReadBack =
  | { readonly data: WindowReadData }
  | { readonly unreadable: true }
  | { readonly lost: true }

/** What one write did, once it committed or failed. */
export interface ThreadStoreWriteOutcome {
  /** The threads whose part did not commit. Empty when all of it did. */
  readonly failed: ReadonlySet<string>
  /** Why, when the write threw. A write that names no thread fails whole with this alone. */
  readonly error?: unknown
  /** How many visuals a `visuals-removed` took out. */
  readonly removed?: number
}

/**
 * The seam every thread-store write goes through. A write is posted, and confirmed once it has committed or failed;
 * writes commit in the order they were posted. A writer that commits on main confirms inside `post`, before it
 * returns, so its caller sees the outcome at once, as it did when it wrote the store itself. A writer that commits
 * later confirms from its own task, and main holds what it posted until then: a read that needs a write it just
 * posted either lays the posted events over what the store returns (`posted`) or waits for `confirmed`.
 */
export interface ThreadStoreWriter {
  /** Posts a write. `confirm` is called once, with what committed. */
  post(write: ThreadStoreWrite, confirm?: (outcome: ThreadStoreWriteOutcome) => void): void
  /** The events of every write posted for this thread and not yet confirmed, in the order posted. */
  posted(threadId: string): readonly ThreadEvent[]
  /** Whether a write posted for this thread, or for any thread when none is named, is not yet confirmed. */
  unconfirmed(threadId?: string): boolean
  /** Settles once every write posted so far for this thread, or for every thread, is confirmed. */
  confirmed(threadId?: string): Promise<void>
  /**
   * Commits and confirms everything posted before it returns: for shutdown, which cannot wait for a confirmation. A writer
   * that commits elsewhere waits at most `limitMs`, and confirms what is left then as not saved.
   */
  drain(limitMs?: number): void
  /** Commits and confirms everything posted, then closes the store, within `limitMs` as `drain` is. */
  close(limitMs?: number): void
  /**
   * Reads a stored thread's activity back off main, behind every write posted before it. Undefined where this writer
   * cannot, as with no store worker, or while writes wait unsent: the caller reads on main, as before.
   */
  readActivities?(threadId: string): Promise<ActivityReadBack> | undefined
  /**
   * Reads the prompts above a pane's window off main (ADR-0109), behind every write posted before it, leaving out
   * `wakeUps` (main's own records) and the wake-ups the store holds. Undefined where this writer cannot, as
   * `readActivities` is: the caller reads on main, as before.
   */
  readPrompts?(threadId: string, beforeMessageId: string, wakeUps: ReadonlySet<string>): Promise<PromptsReadBack> | undefined
  /** Search threads' read of what was said, on the worker as `readPrompts` is; undefined when the caller reads on main. */
  readWords?(query: string): Promise<WordsReadBack> | undefined
  /** Reads a thread's message window and store-held annotations on the worker (#2733); undefined when the caller reads on main. */
  readWindow?(threadId: string, turns: number): Promise<WindowReadBack> | undefined
  /** True while store-worker writes are held unsent behind a privacy switch or recovery, so external SQLite reads must not answer. */
  readonly writesHeld?: boolean
}

export const NO_EVENTS: readonly ThreadEvent[] = Object.freeze([])
const NO_THREADS: ReadonlySet<string> = new Set()

/** The threads a write names; empty for one that covers the whole store. */
export function writeThreads(write: ThreadStoreWrite): readonly string[] {
  switch (write.kind) {
    case 'event-batches': return [...write.batches.keys()]
    case 'activities': return write.entries.map(entry => entry.threadId)
    case 'forget': return write.threadIds
    case 'history-off': return write.threads.map(thread => thread.threadId)
    case 'subagent-words-moved':
    case 'history-on': return []
    default: return [write.threadId]
  }
}

/** Whether a write changes every thread at once, so every thread's reads wait for it. */
export function writesWholeStore(write: ThreadStoreWrite): boolean {
  return write.kind === 'history-off' || write.kind === 'history-on'
}

/** The events a write carries for one thread, which a read lays over the store until it is confirmed. */
export function eventsOfWrite(write: ThreadStoreWrite, threadId: string): readonly ThreadEvent[] {
  if (write.kind === 'event-batches') return write.batches.get(threadId) ?? NO_EVENTS
  if (write.kind === 'events' && write.threadId === threadId) return write.events
  return NO_EVENTS
}

/** Applies one write to the store, on the calling thread, and says what committed. */
export function applyWrite(store: ThreadStore, write: ThreadStoreWrite, receipt?: EventWriteReceipt): ThreadStoreWriteOutcome {
  try {
    switch (write.kind) {
      case 'event-batches': return { failed: (receipt === undefined ? store.appendBatches(write.batches) : store.appendBatches(write.batches, receipt)).failed }
      case 'events':
        if (receipt === undefined) store.appendMany(write.threadId, write.events)
        else store.appendMany(write.threadId, write.events, receipt)
        break
      case 'activities': {
        const failed = new Set<string>()
        try {
          store.syncActivitiesMany(write.entries, receipt, failed)
          return { failed: NO_THREADS }
        } catch (error) {
          return { failed: failed.size > 0 ? failed : new Set(writeThreads(write)), error }
        }
      }
      case 'activity-list':
        if (write.flushed) {
          store.flushed(() => {
            if (receipt === undefined) store.syncActivities(write.threadId, write.activities, write.epoch)
            else store.syncActivities(write.threadId, write.activities, write.epoch, receipt)
          })
        } else if (receipt === undefined) {
          store.syncActivities(write.threadId, write.activities, write.epoch)
        } else {
          store.syncActivities(write.threadId, write.activities, write.epoch, receipt)
        }
        break
      case 'activities-released': store.releaseActivities(write.threadId); break
      case 'activity-identities-redacted': store.redactActivityIdentities(write.threadId, write.activityIds); break
      case 'visual':
        if (receipt === undefined) store.addVisual(write.threadId, write.stored)
        else store.addVisual(write.threadId, write.stored, receipt)
        break
      case 'visuals-removed':
        return {
          failed: NO_THREADS,
          removed: receipt === undefined
            ? store.deleteVisualsForTurns(write.threadId, write.userMessageIds)
            : store.deleteVisualsForTurns(write.threadId, write.userMessageIds, receipt),
        }
      case 'wake-up':
        if (receipt === undefined) store.addWakeUp(write.threadId, write.messageId, write.asks, write.hidden)
        else store.addWakeUp(write.threadId, write.messageId, write.asks, write.hidden, receipt)
        break
      case 'wake-ups':
        if (receipt === undefined) store.addWakeUps(write.threadId, write.messageIds, write.asks, write.hidden)
        else store.addWakeUps(write.threadId, write.messageIds, write.asks, write.hidden, receipt)
        break
      case 'forget':
        if (receipt === undefined) store.forgetMany(write.threadIds)
        else store.forgetMany(write.threadIds, receipt)
        break
      case 'subagent-words-moved': store.markSubagentWordsMoved(); break
      case 'history-off':
        // Reopened to take the words out here, on this connection.
        if (write.reopen) store.open({ onMain: true })
        // Identity suppression needs no output validation. Even if it fails, the durable text is erased.
        try {
          for (const thread of write.threads) store.redactActivityIdentities(thread.threadId, thread.activityIds ?? store.activityIds(thread.threadId))
        } finally { store.becomeEphemeral() }
        break
      case 'history-on': store.becomeDurable(); break
    }
    return { failed: NO_THREADS }
  } catch (error) {
    return { failed: new Set(writeThreads(write)), error }
  }
}

/** The first writer: it commits on main at once, as the workspace did before the seam, and confirms inside `post`. */
export class ThreadStoreWriterOnMain implements ThreadStoreWriter {
  constructor(private readonly store: ThreadStore) {}
  post(write: ThreadStoreWrite, confirm?: (outcome: ThreadStoreWriteOutcome) => void): void {
    const outcome = applyWrite(this.store, write)
    confirm?.(outcome)
  }
  posted(): readonly ThreadEvent[] { return NO_EVENTS }
  unconfirmed(): boolean { return false }
  confirmed(): Promise<void> { return Promise.resolve() }
  drain(): void {}
  close(): void { this.store.close() }
}

/** Returns the deterministic validation error (duplicate identity or non-redacted schema error) for a failed activity entry. */
function activityValidationError(
  store: ThreadStore,
  entries: readonly { readonly threadId: string; readonly activities: readonly AgentActivity[] }[],
  failed: ReadonlySet<string>,
): unknown {
  for (const entry of entries) {
    if (!failed.has(entry.threadId)) continue
    const kept = entry.activities.length > MAX_AGENT_ACTIVITIES ? entry.activities.slice(-MAX_AGENT_ACTIVITIES) : entry.activities
    const seen = new Set<string>()
    for (const activity of kept) {
      if (seen.has(activity.id)) return new Error('Duplicate thread activity identity')
      seen.add(activity.id)
    }
    for (const activity of kept) {
      if (store.isActivityRedacted(entry.threadId, activity.id)) continue
      const parsed = agentActivitySchema.safeParse(activity)
      if (!parsed.success) return parsed.error
    }
  }
  return undefined
}

/** Whether any part of a write did not commit. */
export function writeFailed(outcome: ThreadStoreWriteOutcome): boolean { return outcome.error !== undefined || outcome.failed.size > 0 }

/** Throws a write's failure as the store would have thrown it, for a caller that waits on a write it cannot do without. */
export function throwIfFailed(outcome: ThreadStoreWriteOutcome): void {
  if (!writeFailed(outcome)) return
  throw outcome.error ?? new Error('Thread history could not be saved')
}

interface PostedWrite {
  readonly write: ThreadStoreWrite
  readonly confirm: ((outcome: ThreadStoreWriteOutcome) => void) | undefined
  readonly threads: ReadonlySet<string>
  readonly whole: boolean
  /** Monotonic order among whole-store privacy switches so an older `history-on` can never clear a newer `history-off` barrier. */
  readonly switchEpoch?: number
  /** The worker it went to and its identity there, once sent; a write held behind a switch waits unsent. */
  sent?: { readonly worker: StoreWorker; readonly id: number }
}

/** FIFO per-thread pending-write set with O(1) add/delete and `.some()` compatibility for equivalence checks. */
class PendingThreadWrites {
  private readonly items = new Set<PostedWrite>()
  add(posted: PostedWrite): void { this.items.add(posted) }
  delete(posted: PostedWrite): void { this.items.delete(posted) }
  get size(): number { return this.items.size }
  get length(): number { return this.items.size }
  [Symbol.iterator](): IterableIterator<PostedWrite> { return this.items.values() }
  some(predicate: (posted: PostedWrite) => boolean): boolean {
    for (const posted of this.items) if (predicate(posted)) return true
    return false
  }
}

/**
 * The writer the workspace runs over (#1457, step 2): every write goes to the store worker, which commits it off main and
 * answers later, and main holds it until then. Where the store has no worker, as under the test runner, or once the worker
 * has gone, it commits on main and confirms inside `post`, as `ThreadStoreWriterOnMain` does, after the worker's
 * unanswered writes have been finished on main in the order posted.
 *
 * A write the worker commits shows to main's reads before its confirmation arrives. `posted` therefore leaves out the
 * writes main's connection already holds: the worker records each committed write's identity inside the same SQLite
 * transaction/savepoint (`event_write_receipts`), so reading those IDs inside the same read transaction as the window
 * (`ThreadStore.reading`) identifies which posted writes committed without serializing or parsing event payloads on main.
 */
export class ThreadStoreWriterOnWorker implements ThreadStoreWriter {
  /** Every write posted and not yet confirmed, in the order posted: each confirmation takes its own out at once. */
  private readonly queue = new Set<PostedWrite>()
  private readonly byThread = new Map<string, PendingThreadWrites>()
  private readonly waiters: { readonly threadId: string | undefined; readonly resolve: () => void }[] = []
  private wholeCount = 0
  private inFlightSwitches = 0
  private switchEpoch = 0
  private barrierEpoch = 0
  /** Held writes in FIFO order (`heldQueue.size` is the exact held count) so `flushHeld` dispatches in O(1). */
  private readonly heldQueue = new Set<PostedWrite>()
  /** Held whole-store privacy switches (`history-off` / `history-on`), kept separate so `flushHeld` finds maintenance in O(1). */
  private readonly heldMaintenance = new Set<PostedWrite>()
  private switching = false
  private recovering = false
  private flushing = false
  private abandoning = false
  private rejectAbandonPosts = false
  private abandonedRetryTotal = 0
  private drainDeadline: number | undefined
  private abandonedNextWave: { readonly write: ThreadStoreWrite; readonly confirm: ((outcome: ThreadStoreWriteOutcome) => void) | undefined }[] = []
  /** Per-recovery snapshot of worker write watermarks, redaction watermarks, thread receipts, and committed forgets so recovery reads once. */
  private recoveryCache: {
    readonly lastCommittedByRun: Map<string, { readonly value: number } | { readonly error: unknown }>
    readonly lastRedactionByRun: Map<string, { readonly value: number } | { readonly error: unknown }>
    readonly receiptsByKey: Map<string, {
      readonly minWriteId: number
      readonly details?: ReadonlyMap<number, number>
      readonly maxWriteId?: number
      readonly error?: unknown
      readonly failedBelow?: { readonly minWriteId: number; readonly error: unknown }
    }>
    readonly committedForgetByThread: Map<string, number>
    readonly forgetCheckErrorByThread: Map<string, { readonly id: number; readonly error: unknown }>
  } | undefined

  constructor(private readonly store: ThreadStore) {
    store.onUnanswered(unanswered => { this.recover(unanswered) })
  }

  post(write: ThreadStoreWrite, confirm?: (outcome: ThreadStoreWriteOutcome) => void): void {
    if (this.abandoning) {
      // Bound both depth and total re-entrant retries (preventing exponential branching OOM) while guaranteeing every
      // already-accepted post receives its confirmation without sending retries to a stalled worker or committing on main.
      if (this.rejectAbandonPosts || this.abandonedRetryTotal >= 10_000) {
        this.rejectAbandonPosts = true
        throw new Error('Thread store is shutting down')
      }
      this.abandonedRetryTotal++
      this.abandonedNextWave.push({ write, confirm })
      return
    }
    if (this.drainDeadline !== undefined && performance.now() >= this.drainDeadline) {
      // Hold follow-on posts from confirmations once the shutdown deadline has passed so `drain` abandons them without committing on main.
      const whole = writesWholeStore(write)
      const posted: PostedWrite = {
        write, confirm, threads: new Set(writeThreads(write)), whole,
        ...(whole ? { switchEpoch: ++this.switchEpoch } : {}),
      }
      this.enqueuePosted(posted)
      this.hold(posted)
      return
    }
    if (this.queue.size === 0 && !this.store.writer && !this.switching) {
      // Applied before the confirmation is called, which an optional call would skip with nobody to confirm to.
      const epoch = writesWholeStore(write) ? ++this.switchEpoch : undefined
      const outcome = applyWrite(this.store, write)
      if (write.kind === 'history-off' && !this.store.ephemeral) {
        this.switching = true
        this.barrierEpoch = Math.max(this.barrierEpoch, epoch!)
      }
      confirm?.(outcome)
      return
    }
    const whole = writesWholeStore(write)
    const posted: PostedWrite = {
      write, confirm, threads: new Set(writeThreads(write)), whole,
      ...(whole ? { switchEpoch: ++this.switchEpoch } : {}),
    }
    this.enqueuePosted(posted)
    if (this.heldQueue.size === 0 && !this.switching && !this.recovering && this.store.writer) this.send(posted)
    else {
      this.hold(posted)
      // Behind a failed switch, only privacy maintenance can run; ordinary writes wait in O(1) without scanning the queue.
      if (this.switching ? posted.whole : !this.store.writer) this.flushHeld()
    }
  }

  posted(threadId: string): readonly ThreadEvent[] {
    const list = this.byThread.get(threadId)
    if (!list) return NO_EVENTS
    let events: ThreadEvent[] | undefined
    let lastCommittedByRun: Map<string, number> | undefined
    const lastCommittedFor = (worker: StoreWorker): number => {
      let last = lastCommittedByRun?.get(worker.runId)
      if (last === undefined) {
        last = this.store.lastCommittedWriteId(worker.runId)
        ;(lastCommittedByRun ??= new Map()).set(worker.runId, last)
      }
      return last
    }
    for (const posted of list) {
      const own = eventsOfWrite(posted.write, threadId)
      if (own.length === 0) continue
      // The worker commits writes in FIFO order and updates `worker_write_state` inside each committed transaction
      // (event batches, single-thread events, and forgets). Any write at or before `lastCommitted` has already finished
      // on the worker in this read snapshot (committed, rolled back inside a committed batch, superseded, or forgotten).
      if (posted.sent && posted.sent.worker.started(posted.sent.id) && lastCommittedFor(posted.sent.worker) >= posted.sent.id) {
        continue
      }
      (events ??= []).push(...own)
    }
    return events ?? NO_EVENTS
  }

  unconfirmed(threadId?: string): boolean {
    return threadId === undefined ? this.queue.size > 0 : this.wholeCount > 0 || this.byThread.has(threadId)
  }

  /**
   * On the worker, which takes requests in the order posted, so the read comes after every write sent before it. A write
   * held unsent, behind a privacy switch or a recovery, would come after the read, so then the caller reads on main.
   */
  readActivities(threadId: string): Promise<ActivityReadBack> | undefined {
    const worker = this.store.writer
    if (!worker || this.heldQueue.size > 0 || this.switching || this.recovering) return undefined
    return new Promise(resolve => { worker.read(threadId, resolve) })
  }

  /** On the worker, behind every write sent before it, as `readActivities` is; with writes held unsent, the caller reads on main. */
  readPrompts(threadId: string, beforeMessageId: string, wakeUps: ReadonlySet<string>): Promise<PromptsReadBack> | undefined {
    const worker = this.store.writer
    if (!worker || this.heldQueue.size > 0 || this.switching || this.recovering) return undefined
    return new Promise(resolve => { worker.readPrompts(threadId, beforeMessageId, wakeUps, resolve) })
  }

  /** Writes held unsent are not in the file yet, so a search that read it would miss them. */
  get writesHeld(): boolean {
    return this.store.writer !== undefined && (this.heldQueue.size > 0 || this.switching || this.recovering)
  }

  /** On the worker, behind every write sent before it, as `readPrompts` is; with writes held unsent, the caller reads on main. */
  readWords(query: string): Promise<WordsReadBack> | undefined {
    const worker = this.store.writer
    if (!worker) return undefined
    // While writes are held behind a switch or a recovery, a read of every message would run on main and hold the window;
    // the search finds what the rows say this once instead.
    if (this.writesHeld) return Promise.resolve({ unreadable: true })
    return new Promise(resolve => { worker.readWords(query, resolve) })
  }

  /** On the worker, behind every write sent before it, as `readActivities` is; with writes held unsent, the caller reads on main. */
  readWindow(threadId: string, turns: number): Promise<WindowReadBack> | undefined {
    const worker = this.store.writer
    if (!worker || this.heldQueue.size > 0 || this.switching || this.recovering) return undefined
    return new Promise(resolve => { worker.readWindow(threadId, turns, resolve) })
  }

  confirmed(threadId?: string): Promise<void> {
    if (!this.unconfirmed(threadId)) return Promise.resolve()
    return new Promise(resolve => { this.waiters.push({ threadId, resolve }) })
  }

  drain(limitMs?: number): void {
    const deadline = limitMs === undefined ? undefined : performance.now() + limitMs
    this.drainDeadline = deadline
    let firstError: unknown
    try {
      for (let rounds = 0; this.queue.size && rounds < 1_000; rounds++) {
        const remaining = deadline === undefined ? undefined : Math.max(0, deadline - performance.now())
        if (deadline !== undefined && remaining === 0) {
          try { this.abandon() } catch (error) { firstError ??= error }
          break
        }
        const worker = this.store.writer
        const sizeBefore = this.queue.size
        const heldBefore = this.heldQueue.size
        const switchingBefore = this.switching
        const recoveringBefore = this.recovering
        let timedOut = false
        // Writes sent and unanswered are those not held.
        if (worker && this.queue.size > this.heldQueue.size) {
          try {
            if (!worker.drain(remaining)) timedOut = true
          } catch (error) {
            firstError ??= error
            // If this same worker still holds unanswered writes after throwing, its drain timed out before finishing them.
            if (this.store.writer === worker && this.queue.size > this.heldQueue.size) timedOut = true
          }
        } else {
          try {
            if (!worker && !this.drainExpired()) {
              this.store.finishTakeOver(remaining)
            }
            this.flushHeld()
          } catch (error) {
            firstError ??= error
          }
        }
        if (timedOut || (deadline !== undefined && performance.now() >= deadline && this.queue.size > 0)) {
          try { this.abandon() } catch (error) { firstError ??= error }
          break
        }
        if (this.queue.size && this.queue.size === sizeBefore && this.heldQueue.size === heldBefore
          && this.switching === switchingBefore && this.recovering === recoveringBefore && this.store.writer === worker) {
          try { this.abandon() } catch (error) { firstError ??= error }
          break
        }
      }
      if (this.queue.size) {
        try { this.abandon() } catch (error) { firstError ??= error }
      }
    } finally {
      this.drainDeadline = undefined
    }
    if (firstError !== undefined) throw firstError
  }

  close(limitMs?: number): void {
    const deadline = limitMs === undefined ? undefined : performance.now() + limitMs
    let firstError: unknown
    try {
      this.drain(limitMs)
    } catch (error) {
      firstError = error
    } finally {
      try {
        if (this.queue.size) this.abandon()
      } catch (error) {
        firstError ??= error
      } finally {
        this.store.onUnanswered(undefined)
        this.store.close(deadline === undefined ? undefined : Math.max(0, deadline - performance.now()))
      }
    }
    if (firstError !== undefined) throw firstError
  }

  private enqueuePosted(posted: PostedWrite): void {
    this.queue.add(posted)
    for (const threadId of posted.threads) {
      let list = this.byThread.get(threadId)
      if (!list) { list = new PendingThreadWrites(); this.byThread.set(threadId, list) }
      list.add(posted)
    }
    if (posted.whole) this.wholeCount++
  }

  private hold(posted: PostedWrite): void {
    this.heldQueue.add(posted)
    if (posted.whole) this.heldMaintenance.add(posted)
  }

  private send(posted: PostedWrite): void {
    const worker = this.store.writer!
    if (posted.write.kind === 'history-off') {
      this.switching = true
      this.barrierEpoch = Math.max(this.barrierEpoch, posted.switchEpoch ?? ++this.switchEpoch)
    }
    const sent = { worker, id: 0 }
    posted.sent = sent
    this.heldQueue.delete(posted)
    this.heldMaintenance.delete(posted)
    if (posted.whole) this.inFlightSwitches++
    try {
      sent.id = worker.post(posted.write, result => { this.answered(posted, result) }, () => this.store.preservedThreadIds())
    } catch (error) {
      // Nothing reached the worker: keep `posted.sent` set during `remove` so `inFlightSwitches` stays exact.
      this.remove(posted)
      delete posted.sent
      let confirmError: unknown
      try {
        posted.confirm?.({ failed: new Set(posted.threads), error })
      } catch (cbError) {
        confirmError = cbError
      }
      try { this.flushHeld() } catch (flushError) { confirmError ??= flushError } finally { this.wake() }
      if (confirmError !== undefined) throw confirmError
    }
  }

  private answered(posted: PostedWrite, result: StoreWorkerResult): void {
    if (!this.queue.has(posted)) return
    let outcome: ThreadStoreWriteOutcome & { memory?: true | undefined }
    if ('lost' in result) outcome = this.finishOnMain(posted, result.started)
    else {
      outcome = result.outcome
      // What main's connection held of the threads it names is read again; events leave nothing held there.
      if (posted.write.kind !== 'event-batches' && posted.write.kind !== 'events') this.store.committedElsewhere(posted.whole ? undefined : [...posted.threads])
    }
    this.remove(posted)
    if (posted.write.kind === 'history-off') {
      if (outcome.memory) {
        if (this.drainExpired()) {
          // Keep `this.switching = true` and skip SQLite redaction reads once the shutdown budget has expired.
          outcome = { failed: new Set(posted.threads), error: new Error('Thread history could not be saved') }
        } else {
          const remaining = this.drainDeadline === undefined ? undefined : Math.max(0, this.drainDeadline - performance.now())
          try {
            this.store.enterMemory(remaining)
            this.switching = false
          } catch (error) {
            // Keep `this.switching = true` so writes held behind `history-off` never flush onto the still-durable file.
            outcome = { failed: new Set(posted.threads), error }
          }
        }
      } else {
        this.switching = !this.store.ephemeral
        if (this.switching) this.barrierEpoch = Math.max(this.barrierEpoch, posted.switchEpoch ?? ++this.switchEpoch)
      }
    } else if (posted.write.kind === 'history-on') {
      // Only a `history-on` posted after the latest `history-off` barrier (with no newer switch in flight) may clear `switching`.
      if (!writeFailed(outcome) && !this.store.ephemeral && this.inFlightSwitches === 0 && (posted.switchEpoch ?? 0) >= this.barrierEpoch) {
        this.switching = false
      }
    }
    let confirmError: unknown
    try {
      posted.confirm?.(outcome)
    } catch (error) {
      confirmError = error
    }
    try {
      this.flushHeld()
    } catch (error) {
      confirmError ??= error
    } finally {
      this.wake()
    }
    if (confirmError !== undefined) throw confirmError
  }

  private drainExpired(): boolean {
    return this.drainDeadline !== undefined && performance.now() >= this.drainDeadline
  }

  private recoveryLastCommitted(runId: string): number {
    if (!this.recoveryCache) return this.store.lastCommittedWriteId(runId)
    let cached = this.recoveryCache.lastCommittedByRun.get(runId)
    if (cached === undefined) {
      try { cached = { value: this.store.lastCommittedWriteId(runId) } } catch (error) { cached = { error } }
      this.recoveryCache.lastCommittedByRun.set(runId, cached)
    }
    if ('error' in cached) throw cached.error
    return cached.value
  }

  private recoveryLastRedaction(runId: string): number {
    if (!this.recoveryCache) return this.store.lastRedactionWriteId(runId)
    let cached = this.recoveryCache.lastRedactionByRun.get(runId)
    if (cached === undefined) {
      try { cached = { value: this.store.lastRedactionWriteId(runId) } } catch (error) { cached = { error } }
      this.recoveryCache.lastRedactionByRun.set(runId, cached)
    }
    if ('error' in cached) throw cached.error
    return cached.value
  }

  private recoveryReceipts(threadId: string, runId: string, minWriteId: number, anonymized = false): { readonly details: ReadonlyMap<number, number>; readonly maxWriteId: number } {
    if (!this.recoveryCache) {
      const details = this.store.committedWriteReceipts(threadId, runId, minWriteId, anonymized)
      let maxWriteId = -1
      for (const writeId of details.keys()) if (writeId > maxWriteId) maxWriteId = writeId
      return { details, maxWriteId }
    }
    const key = `${runId}\0${anonymized ? '1' : '0'}\0${threadId}`
    let cached = this.recoveryCache.receiptsByKey.get(key)
    if (cached !== undefined && minWriteId < cached.minWriteId) {
      if (cached.failedBelow !== undefined && minWriteId >= cached.failedBelow.minWriteId) throw cached.failedBelow.error
      try {
        const details = this.store.committedWriteReceipts(threadId, runId, minWriteId, anonymized)
        let maxWriteId = -1
        for (const writeId of details.keys()) if (writeId > maxWriteId) maxWriteId = writeId
        cached = { minWriteId, details, maxWriteId }
        this.recoveryCache.receiptsByKey.set(key, cached)
      } catch (error) {
        if (cached.details !== undefined) {
          // Keep already-confirmed receipts `>= cached.minWriteId` intact while caching the widening failure for lower IDs.
          this.recoveryCache.receiptsByKey.set(key, { ...cached, failedBelow: { minWriteId, error } })
        } else {
          this.recoveryCache.receiptsByKey.set(key, { minWriteId, error })
        }
        throw error
      }
    } else if (cached === undefined) {
      try {
        const details = this.store.committedWriteReceipts(threadId, runId, minWriteId, anonymized)
        let maxWriteId = -1
        for (const writeId of details.keys()) if (writeId > maxWriteId) maxWriteId = writeId
        cached = { minWriteId, details, maxWriteId }
      } catch (error) {
        cached = { minWriteId, error }
      }
      this.recoveryCache.receiptsByKey.set(key, cached)
    }
    if (cached.details === undefined) throw cached.error
    return { details: cached.details, maxWriteId: cached.maxWriteId! }
  }

  /** The worker went without answering this write: what it had begun is checked in the file, and the rest is done here. */
  private finishOnMain(posted: PostedWrite, started: boolean): ThreadStoreWriteOutcome {
    const { write } = posted
    const activitiesOutcome = (
      activityWrite: Extract<ThreadStoreWrite, { kind: 'activities' }>,
      failed: ReadonlySet<string>,
      fallback?: unknown,
    ): ThreadStoreWriteOutcome => {
      if (failed.size === 0) return { failed: NO_THREADS }
      const cause = activityValidationError(this.store, activityWrite.entries, failed) ?? fallback
      return cause !== undefined ? { failed, error: cause } : { failed }
    }
    try {
      if (posted.sent && write.kind !== 'forget' && this.recoveryCache) {
        const { worker, id } = posted.sent
        const forgotten = (threadId: string): boolean => (this.recoveryCache!.committedForgetByThread.get(threadId) ?? -1) > id
        if (this.recoveryCache.forgetCheckErrorByThread.size > 0) {
          const erroredThreads: string[] = []
          let firstForgetError: unknown
          for (const threadId of posted.threads) {
            if ((write.kind === 'event-batches' || write.kind === 'events') && eventsOfWrite(write, threadId).length === 0) continue
            // A later confirmed forget already proves this thread's write was superseded, overriding an earlier read error.
            if (forgotten(threadId)) continue
            const forgetError = this.recoveryCache.forgetCheckErrorByThread.get(threadId)
            if (forgetError !== undefined && forgetError.id > id) {
              erroredThreads.push(threadId)
              if (firstForgetError === undefined) firstForgetError = forgetError.error
            }
          }
          if (erroredThreads.length > 0) {
            if (erroredThreads.length === posted.threads.size) {
              const failed = new Set(posted.threads)
              const cause = write.kind === 'activities' ? activityValidationError(this.store, write.entries, failed) : undefined
              return { failed, error: cause ?? firstForgetError }
            }
            const erroredSet = new Set(erroredThreads)
            if (write.kind === 'activities') {
              const healthy = write.entries.filter(entry => !erroredSet.has(entry.threadId))
              const rest = healthy.length === 0 ? { failed: NO_THREADS } : this.finishOnMain({ ...posted, write: { kind: 'activities', entries: healthy }, threads: new Set(healthy.map(entry => entry.threadId)) }, started)
              const failed = new Set([...rest.failed, ...erroredThreads])
              const cause = activityValidationError(this.store, write.entries, failed)
              return { failed, error: cause ?? rest.error ?? firstForgetError }
            }
            if (write.kind === 'event-batches') {
              const healthy = new Map([...write.batches].filter(([threadId]) => !erroredSet.has(threadId)))
              const rest = healthy.size === 0 ? { failed: NO_THREADS } : this.finishOnMain({ ...posted, write: { kind: 'event-batches', batches: healthy }, threads: new Set(healthy.keys()) }, started)
              const failed = new Set([...rest.failed, ...erroredThreads])
              // Keep `error` undefined on partial event-batch failure so `workspace.ts` retries only `failed` threads.
              return failed.size < write.batches.size ? { failed } : { failed, error: rest.error ?? firstForgetError }
            }
            return { failed: new Set(posted.threads), error: firstForgetError }
          }
        }
        if (this.recoveryCache.committedForgetByThread.size > 0) {
          // A later committed forget already erased this thread's data: never replay an earlier write that would resurrect it.
          if (posted.threads.size > 0 && [...posted.threads].every(forgotten)) {
            if (write.kind === 'visuals-removed') {
              if (this.drainExpired()) return { failed: new Set(posted.threads), error: new Error('Thread history could not be saved') }
              const detail = this.recoveryReceipts('', worker.runId, id).details.get(id) ?? 0
              return { failed: NO_THREADS, removed: detail > 0 ? detail - 1 : 0 }
            }
            return { failed: NO_THREADS }
          }
          if (write.kind === 'activities') {
            const surviving = write.entries.filter(entry => !forgotten(entry.threadId))
            if (surviving.length < write.entries.length) {
              return surviving.length === 0 ? { failed: NO_THREADS } : this.finishOnMain({ ...posted, write: { kind: 'activities', entries: surviving }, threads: new Set(surviving.map(entry => entry.threadId)) }, started)
            }
          } else if (write.kind === 'event-batches') {
            const surviving = new Map([...write.batches].filter(([threadId]) => !forgotten(threadId)))
            if (surviving.size < write.batches.size) {
              if (surviving.size === 0) return { failed: NO_THREADS }
              const rest = this.finishOnMain({ ...posted, write: { kind: 'event-batches', batches: surviving }, threads: new Set(surviving.keys()) }, started)
              return { failed: rest.failed }
            }
          }
        }
      }
      if (started && posted.sent && (
        write.kind === 'event-batches' || write.kind === 'events'
        || write.kind === 'activities' || write.kind === 'activity-list'
        || write.kind === 'visual' || write.kind === 'visuals-removed'
        || write.kind === 'wake-up' || write.kind === 'wake-ups'
      )) {
        const carried = write.kind === 'event-batches' || write.kind === 'events'
          ? [...posted.threads].filter(threadId => eventsOfWrite(write, threadId).length)
          : [...posted.threads]
        if (carried.length > 0) {
          const partialFailure = (failed: Set<string>, error: unknown): ThreadStoreWriteOutcome => {
            if (write.kind === 'event-batches' && failed.size < write.batches.size) return { failed }
            if (write.kind === 'activities') return activitiesOutcome(write, failed, error)
            return { failed, error }
          }
          const landed = new Set<string>()
          const landedDetails = new Map<string, number>()
          const receiptErrors = new Set<string>()
          const { worker, id } = posted.sent
          let lastCommitted: number | undefined
          let watermarkError: unknown
          if (this.drainExpired()) return partialFailure(new Set(carried), new Error('Thread history could not be saved'))
          try { lastCommitted = this.recoveryLastCommitted(worker.runId) } catch (error) { watermarkError = error }
          let redacted = watermarkError !== undefined
          if (!redacted && lastCommitted !== undefined && lastCommitted >= id) {
            if (this.drainExpired()) return partialFailure(new Set(carried), new Error('Thread history could not be saved'))
            try { redacted = this.recoveryLastRedaction(worker.runId) > id } catch { redacted = true }
          }
          let firstReceiptError: unknown
          let deadlineHit = false
          for (const threadId of carried) {
            if (this.drainExpired()) {
              deadlineHit = true
              break
            }
            let cleartextError: unknown
            let foundDetail: number | undefined
            try {
              foundDetail = this.recoveryReceipts(threadId, worker.runId, id).details.get(id)
            } catch (error) {
              cleartextError = error
            }
            if (foundDetail === undefined && redacted) {
              if (this.drainExpired()) {
                deadlineHit = true
                break
              }
              try {
                foundDetail = this.recoveryReceipts(anonReceiptThread(worker.runId, threadId), worker.runId, id, true).details.get(id)
              } catch (anonError) {
                receiptErrors.add(threadId)
                if (firstReceiptError === undefined) firstReceiptError = cleartextError ?? anonError
                continue
              }
            }
            if (foundDetail !== undefined) {
              landed.add(threadId)
              if (foundDetail > 0) landedDetails.set(threadId, foundDetail)
            } else if (cleartextError !== undefined) {
              receiptErrors.add(threadId)
              if (firstReceiptError === undefined) firstReceiptError = cleartextError
            }
          }
          // Its transaction committed for every thread whose receipt landed: absent, timed-out, or unreadable receipts fail only their own threads.
          if (landed.size > 0) {
            const failed = new Set(carried.filter(threadId => !landed.has(threadId)))
            if (write.kind === 'visuals-removed') {
              const detail = landedDetails.get(write.threadId) ?? 0
              return { failed, removed: detail > 0 ? detail - 1 : 0 }
            }
            if (write.kind === 'event-batches') {
              // Keep `error` undefined on partial event-batch failure so `workspace.ts` retries only `failed` threads.
              return failed.size < write.batches.size ? { failed } : (firstReceiptError !== undefined ? { failed, error: firstReceiptError } : { failed })
            }
            if (write.kind === 'activities' && failed.size > 0) {
              const cause = activityValidationError(this.store, write.entries, failed) ?? firstReceiptError
              return cause !== undefined ? { failed, error: cause } : { failed }
            }
            return firstReceiptError !== undefined && failed.size > 0 ? { failed, error: firstReceiptError } : { failed }
          }
          if (deadlineHit) return partialFailure(new Set(carried), new Error('Thread history could not be saved'))
          if (firstReceiptError !== undefined) {
            // When the batch did not commit yet (`lastCommitted < id`) and some threads had readable empty receipts,
            // replay only those eligible siblings instead of failing the whole batch for one thread's read error.
            if (watermarkError === undefined && lastCommitted! < id && receiptErrors.size < carried.length) {
              if (this.drainExpired()) {
                return partialFailure(new Set(carried), new Error('Thread history could not be saved'))
              }
              if (write.kind === 'event-batches') {
                const eligible = new Map([...write.batches].filter(([threadId]) => !receiptErrors.has(threadId)))
                if (this.drainExpired()) return partialFailure(new Set(carried), new Error('Thread history could not be saved'))
                const replayed = eligible.size === 0 ? { failed: NO_THREADS } : applyWrite(this.store, { kind: 'event-batches', batches: eligible })
                const failed = new Set([...replayed.failed, ...receiptErrors])
                return failed.size < write.batches.size ? { failed } : { failed, error: replayed.error ?? firstReceiptError }
              }
              if (write.kind === 'activities') {
                const eligible = write.entries.filter(entry => !receiptErrors.has(entry.threadId))
                if (this.drainExpired()) return activitiesOutcome(write, new Set(carried), new Error('Thread history could not be saved'))
                const replayed = eligible.length === 0 ? { failed: NO_THREADS } : applyWrite(this.store, { kind: 'activities', entries: eligible })
                const failed = new Set([...replayed.failed, ...receiptErrors])
                return activitiesOutcome(write, failed, replayed.error ?? firstReceiptError)
              }
            }
            return partialFailure(new Set(carried), firstReceiptError)
          }
          if (watermarkError !== undefined) return partialFailure(new Set(carried), watermarkError)
          // The FIFO worker already committed this write's transaction or a later one (e.g. history-off, visuals-removed,
          // or a later event/activity write), so this write cannot be replayed out of order.
          if (lastCommitted! >= id) {
            const failed = new Set(carried)
            if (write.kind === 'event-batches' && failed.size < write.batches.size) return { failed }
            const cause = write.kind === 'activities' ? activityValidationError(this.store, write.entries, failed) : undefined
            return { failed, error: cause ?? new Error('Thread history could not be saved') }
          }
        }
      }
      if (started && posted.sent && write.kind === 'forget') {
        const { worker, id } = posted.sent
        if (this.drainExpired()) return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
        if (this.recoveryReceipts('', worker.runId, id).details.has(id)) {
          if (this.drainExpired()) {
            return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
          }
          // The deletion transaction already committed on the worker: finish the WAL scrub without re-deleting threads
          // (which could erase a later committed write) and report failure if the scrub itself cannot complete.
          this.store.scrubLog()
          return { failed: NO_THREADS }
        }
        // If the forget rolled back on the worker and either a later write committed for one of its threads OR a later
        // `history-off` redaction wiped per-thread receipts, do not replay the forget out of order and erase later state.
        if (this.drainExpired()) return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
        if (this.recoveryLastCommitted(worker.runId) >= id) {
          if (this.drainExpired()) return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
          if (this.recoveryLastRedaction(worker.runId) > id) {
            return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
          }
          for (const threadId of write.threadIds) {
            if (this.drainExpired()) {
              return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
            }
            // A later overlapping forget (committed or unreadable) wrote a thread-free receipt; do not replay this rolled-back forget out of order.
            if ((this.recoveryCache?.committedForgetByThread.get(threadId) ?? -1) > id
              || (this.recoveryCache?.forgetCheckErrorByThread.get(threadId)?.id ?? -1) > id) {
              return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
            }
            if (this.recoveryReceipts(threadId, worker.runId, id).maxWriteId > id) {
              return { failed: new Set(write.threadIds), error: new Error('Thread history could not be saved') }
            }
          }
        }
      }
    } catch (error) {
      const failed = new Set(posted.threads)
      if (write.kind === 'activities') return activitiesOutcome(write, failed, error)
      return { failed, error }
    }
    if (this.drainExpired()) {
      const failed = write.kind === 'event-batches'
        ? new Set([...posted.threads].filter(threadId => eventsOfWrite(write, threadId).length))
        : new Set(posted.threads)
      if (write.kind === 'event-batches' && failed.size < write.batches.size) return { failed }
      if (write.kind === 'activities') return activitiesOutcome(write, failed, new Error('Thread history could not be saved'))
      return { failed, error: new Error('Thread history could not be saved') }
    }
    // Not begun, or a write that may be applied again: it is applied here.
    const outcome = applyWrite(this.store, write)
    if (write.kind === 'activities' && outcome.failed.size > 0) {
      return activitiesOutcome(write, outcome.failed, outcome.error)
    }
    return outcome
  }

  private remove(posted: PostedWrite): void {
    if (!this.queue.delete(posted)) return
    this.heldQueue.delete(posted)
    this.heldMaintenance.delete(posted)
    if (posted.whole) {
      this.wholeCount--
      if (posted.sent) this.inFlightSwitches--
    }
    for (const threadId of posted.threads) {
      const list = this.byThread.get(threadId)
      if (!list) continue
      list.delete(posted)
      if (list.size === 0) this.byThread.delete(threadId)
    }
  }

  /** Sends what waited behind a switch or a recovery, or, with no worker, commits it here, in the order posted. */
  private flushHeld(): void {
    if (this.flushing) return
    this.flushing = true
    let firstConfirmError: unknown
    try {
      while (this.heldQueue.size > 0 && !this.recovering) {
        if (this.drainExpired()) break
        let next: PostedWrite | undefined
        if (this.switching) {
          // While privacy-blocked after a failed `history-off`, keep ordinary writes off durable SQLite while letting a
          // queued `history-off` retry or `history-on` run in O(1) once no earlier switch is still in flight.
          if (this.inFlightSwitches > 0 || this.heldMaintenance.size === 0) break
          next = this.heldMaintenance.values().next().value
          if (!next) break
          // Without a worker, privacy maintenance waits only behind already-sent writes (O(1) count check).
          if (!this.store.writer && this.queue.size > this.heldQueue.size) break
          // Re-enabling history resumes writing from that moment (ADR-0016): private writes posted while history was
          // off (ahead of `history-on` in FIFO order) must never flush onto durable SQLite when `history-on` clears the barrier.
          if (next.write.kind === 'history-on' && !this.store.ephemeral) {
            const preHistoryOn: PostedWrite[] = []
            for (const posted of this.heldQueue) {
              if (posted === next) break
              if (!posted.whole) preHistoryOn.push(posted)
            }
            for (const earlier of preHistoryOn) {
              this.remove(earlier)
              try {
                earlier.confirm?.({ failed: new Set(earlier.threads), error: new Error('Thread history could not be saved') })
              } catch (error) {
                firstConfirmError ??= error
              }
              this.wake()
            }
          }
        } else {
          // O(1) FIFO pop of the oldest held write without rescanning already-sent entries at the front of `this.queue`.
          next = this.heldQueue.values().next().value
          if (!next) break
        }
        if (this.store.writer) {
          try { this.send(next) } catch (error) { firstConfirmError ??= error }
          continue
        }
        // Without a worker: ordinary writes wait behind everything posted ahead; privacy maintenance waits only for sent writes.
        if (!this.switching && this.queue.values().next().value !== next) break
        const outcome = applyWrite(this.store, next.write)
        this.remove(next)
        if (next.write.kind === 'history-off') {
          this.switching = !this.store.ephemeral
          if (this.switching) this.barrierEpoch = Math.max(this.barrierEpoch, next.switchEpoch ?? ++this.switchEpoch)
        } else if (next.write.kind === 'history-on') {
          if (!writeFailed(outcome) && !this.store.ephemeral && this.inFlightSwitches === 0 && (next.switchEpoch ?? 0) >= this.barrierEpoch) {
            this.switching = false
          }
        }
        try {
          next.confirm?.(outcome)
        } catch (error) {
          firstConfirmError ??= error
        }
        this.wake()
      }
    } finally {
      this.flushing = false
      this.wake()
    }
    if (firstConfirmError !== undefined) throw firstConfirmError
  }

  /** The worker went: this connection writes again, and finishes what the worker had not answered, in order. */
  private recover(unanswered: readonly UnansweredWrite[]): void {
    this.recovering = true
    const committedForgetByThread = new Map<string, number>()
    const forgetCheckErrorByThread = new Map<string, { readonly id: number; readonly error: unknown }>()
    this.recoveryCache = { lastCommittedByRun: new Map(), lastRedactionByRun: new Map(), receiptsByKey: new Map(), committedForgetByThread, forgetCheckErrorByThread }
    let firstConfirmError: unknown
    try {
      // Respect an already-expired shutdown deadline before issuing any forget receipt reads.
      if (this.drainDeadline !== undefined && performance.now() >= this.drainDeadline) return
      // Pre-index ONLY started forgets matched 1-to-1 by distinct `PostedWrite` instance in FIFO order (so reusing the
      // same forget payload object across two posts never conflates a started post with a later unstarted post).
      const sentQueue: PostedWrite[] = []
      const minWriteIdByRun = new Map<string, number>()
      for (const posted of this.queue) {
        if (!posted.sent) continue
        sentQueue.push(posted)
        const prevMin = minWriteIdByRun.get(posted.sent.worker.runId)
        if (prevMin === undefined || posted.sent.id < prevMin) minWriteIdByRun.set(posted.sent.worker.runId, posted.sent.id)
      }
      const startedForgetPosts = new Set<PostedWrite>()
      let queueCursor = 0
      for (const item of unanswered) {
        let matched: PostedWrite | undefined
        while (queueCursor < sentQueue.length) {
          const candidate = sentQueue[queueCursor++]!
          if (candidate.write === item.write) { matched = candidate; break }
        }
        if (matched && item.started && matched.write.kind === 'forget') startedForgetPosts.add(matched)
      }
      for (const posted of startedForgetPosts) {
        if (this.drainDeadline !== undefined && performance.now() >= this.drainDeadline) return
        if (posted.write.kind !== 'forget' || !posted.sent) continue
        const { worker, id } = posted.sent
        let committed = false
        try {
          // Query from the run's earliest unanswered write ID once so thread-free `visuals-removed` details and forgets share one read.
          const queryMin = minWriteIdByRun.get(worker.runId) ?? id
          committed = this.recoveryReceipts('', worker.runId, queryMin).details.has(id)
        } catch (error) {
          for (const threadId of posted.write.threadIds) {
            const prev = forgetCheckErrorByThread.get(threadId)
            if (prev === undefined || id > prev.id) forgetCheckErrorByThread.set(threadId, { id, error })
          }
          continue
        }
        if (!committed) continue
        for (const threadId of posted.write.threadIds) {
          const prev = committedForgetByThread.get(threadId)
          if (prev === undefined || id > prev) committedForgetByThread.set(threadId, id)
        }
      }
      for (const write of unanswered) {
        if (this.drainDeadline !== undefined && performance.now() >= this.drainDeadline) break
        try {
          write.settle({ lost: true, started: write.started })
        } catch (error) {
          firstConfirmError ??= error
        }
      }
    } finally {
      this.recovering = false
      this.recoveryCache = undefined
    }
    try {
      this.flushHeld()
    } catch (error) {
      firstConfirmError ??= error
    } finally {
      this.wake()
    }
    if (firstConfirmError !== undefined) throw firstConfirmError
  }

  /** The worker never answered: shutdown cannot wait longer, so what is left is confirmed as not saved. */
  private abandon(): void {
    console.warn('thread-store-worker-unanswered')
    const MAX_ABANDON_WAVES = 1_001
    this.abandoning = true
    this.rejectAbandonPosts = false
    this.abandonedRetryTotal = 0
    // Preserve an active or abandoned `history-off` privacy barrier while the store stays durable so post-drain shutdown
    // writes (such as `workspace.dispose() -> writeEvents(true)`) never commit private content onto durable SQLite.
    let keepPrivacyBarrier = this.switching && !this.store.ephemeral
    let firstError: unknown
    try {
      let wave: { readonly threads: Iterable<string>; readonly confirm: ((outcome: ThreadStoreWriteOutcome) => void) | undefined }[] = []
      for (const posted of [...this.queue]) {
        if (posted.write.kind === 'history-off' && !this.store.ephemeral) {
          keepPrivacyBarrier = true
          this.barrierEpoch = Math.max(this.barrierEpoch, posted.switchEpoch ?? ++this.switchEpoch)
        }
        this.remove(posted)
        wave.push({ threads: posted.threads, confirm: posted.confirm })
      }
      for (let depth = 0; wave.length > 0; depth++) {
        if (depth >= MAX_ABANDON_WAVES) this.rejectAbandonPosts = true
        this.abandonedNextWave = []
        for (const item of wave) {
          try {
            item.confirm?.({ failed: new Set(item.threads), error: new Error('Thread history could not be saved') })
          } catch (error) {
            firstError ??= error
          }
        }
        wave = this.abandonedNextWave.map(retry => {
          if (retry.write.kind === 'history-off' && !this.store.ephemeral) {
            keepPrivacyBarrier = true
            this.barrierEpoch = Math.max(this.barrierEpoch, ++this.switchEpoch)
          }
          return { threads: writeThreads(retry.write), confirm: retry.confirm }
        })
      }
    } finally {
      this.abandonedNextWave = []
      this.abandonedRetryTotal = 0
      this.rejectAbandonPosts = false
      this.abandoning = false
      this.heldQueue.clear()
      this.heldMaintenance.clear()
      this.inFlightSwitches = 0
      this.switching = keepPrivacyBarrier && !this.store.ephemeral
      this.wake()
    }
    if (firstError !== undefined) throw firstError
  }

  private wake(): void {
    for (let index = this.waiters.length - 1; index >= 0; index--) {
      const waiter = this.waiters[index]!
      if (this.unconfirmed(waiter.threadId)) continue
      this.waiters.splice(index, 1)
      waiter.resolve()
    }
  }
}
