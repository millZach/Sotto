import { existsSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'

import { summarizeThread, type AgentMessage, type AgentThreadSummary } from '../../shared/agents'
import { agentActivitySchema, MAX_AGENT_ACTIVITIES, type AgentActivity } from '../../shared/agentActivity'
import { sameMessageContent, threadEventSchema, type StoredThreadEvent, type ThreadEvent } from '../../shared/threadEvents'
import { isImmutableActivities, isImmutableActivity, ownBuiltActivity } from './activitySnapshots'
import { clonePlainData } from './cloneHostSnapshot'
import { agentVisualSchema, type AgentVisual } from '../../shared/visuals'
import { clipText, promptReplyText, THREAD_PROMPT_REPLY_HEAD, THREAD_PROMPT_REPLY_TAIL, THREAD_PROMPT_TEXT, THREAD_PROMPTS_MOST, type AgentThreadPrompt, type AgentThreadPrompts } from '../../shared/threadPrompts'
import { THREAD_WORDS_BEFORE, THREAD_WORDS_MORE, THREAD_WORDS_MOST, THREAD_WORDS_QUOTE, threadWordQuote, threadWordsQuery, type AgentThreadWords, type ThreadWordMatch } from '../../shared/threadWords'
import { watcherOwnChangeSchema, watcherObservedChangesSchema } from '../../shared/watcherChanges'
import { watcherAsksSchema, type WatcherAsk } from '../../shared/watcherAsks'
import { visitUserMessageInstants, type StoredUserMessageInstant } from './usageHistory/sottoPrompts'
import { flushedCommits, SAVE_SYNCHRONOUS } from '../storage/sqliteDurability'
import { BUILT_STORE_WORKER, StoreWorker, type StoreWorkerOptions, type UnansweredWrite } from './storeWorker'

/** The first window a pane is given, and what each later request adds, both counted in turns. */
export const FIRST_WINDOW_TURNS = 10
export const LATER_WINDOW_TURNS = 20
export const RECORDED_USER_MESSAGES_MAX = 128
export interface RecordedUserMessageIdentity { readonly threadId: string; readonly messageId: string }
/**
 * How long main looks, without waiting on its own thread, for a gone worker's write lock to come free before it takes
 * over anyway and waits for the lock as any write on main does.
 */
const TAKE_OVER_PATIENCE_MS = 10_000
/** Shared zero slot for bounded synchronous waits when shutdown finishes a deferred worker takeover. */
const TAKE_OVER_SLEEP = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/**
 * A read on main this long or longer is reported (`onSlowRead`). Every read of a pane is a few milliseconds even at the
 * owner's 1.5 GB store, yet on November 17, 2026 one held main 1.8 s, and a hang recording cannot see inside a native call.
 */
export const SLOW_READ_MS = 250

/** Times each `get` and `all` of a statement, and reports one that took `SLOW_READ_MS` or more, by its SQL on one line. */
function reportSlowReads(statement: StatementSync, sql: string, report: (statement: string, ms: number) => void): void {
  const name = sql.replace(/\s+/gu, ' ').trim().slice(0, 160)
  for (const method of ['get', 'all'] as const) {
    const read = statement[method]
    Object.defineProperty(statement, method, { configurable: true, value: (...args: unknown[]): unknown => {
      const started = performance.now()
      try { return Reflect.apply(read, statement, args) } finally {
        const ms = performance.now() - started
        if (ms >= SLOW_READ_MS) report(name, ms)
      }
    } })
  }
}

/**
 * The projection's shape. A change here means the `messages` table is rebuilt from `events` on the next
 * open, so nothing about a thread's history depends on a projection written by an older run.
 */
const PROJECTION_VERSION = 2

const migrations = [{
  version: 1,
  sql: `
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      at TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX events_thread ON events(thread_id, seq);
    CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      command_id TEXT,
      attachments TEXT,
      PRIMARY KEY (thread_id, position)
    );
    CREATE INDEX messages_thread_message ON messages(thread_id, message_id);
    CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  `,
}, {
  version: 2,
  sql: `
    CREATE TABLE activities (
      thread_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (thread_id, activity_id)
    );
    CREATE INDEX activities_thread_position ON activities(thread_id, position);
    CREATE TABLE activity_epochs (thread_id TEXT PRIMARY KEY NOT NULL, epoch TEXT);
    CREATE TABLE activity_redactions (identity_hash TEXT PRIMARY KEY NOT NULL);
  `,
}, {
  version: 3,
  sql: `
    CREATE INDEX events_thread_resets ON events(thread_id, seq) WHERE kind = 'messages-reset';
    ALTER TABLE activity_epochs ADD COLUMN message_reset_seq INTEGER;
  `,
}, {
  // Visuals an agent drew (ADR-0056). Not thread events: a messages-reset rebuilds the projection from the provider's
  // own history, which knows nothing of them. Each is anchored to the newest message, and the newest user message, the
  // projection held when the call arrived. The sequence keeps their order through a VACUUM.
  version: 4,
  sql: `
    CREATE TABLE visuals (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      visual_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      anchor_message_id TEXT,
      anchor_user_message_id TEXT,
      payload TEXT NOT NULL,
      UNIQUE (thread_id, visual_id)
    );
    CREATE INDEX visuals_thread ON visuals(thread_id, seq);
  `,
}, {
  // The messages babysitting sent a thread as wake-ups (ADR-0061 decision 8), by ID alone. Not thread events, for the
  // reason visuals are not: a messages-reset rebuilds the projection from the provider's history, which knows nothing
  // of which prompts were Sotto's. The thread's record names only the newest; this keeps every one.
  version: 5,
  sql: `
    CREATE TABLE wake_ups (
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id)
    );
  `,
}, {
  // A Watcher reply keeps its observed file changes after the bounded activity window has moved on.
  version: 6,
  sql: `ALTER TABLE messages ADD COLUMN watcher_own_change TEXT;
    ALTER TABLE messages ADD COLUMN watcher_observed_changes TEXT;`,
}, {
  // An observed reply keeps its Sotto turn anchor when native history corrects its timestamp.
  version: 7,
  sql: 'ALTER TABLE messages ADD COLUMN turn_message_id TEXT;',
}, {
  // The requests a Watcher wake-up's news said waited on the user, kept with the wake-up as identities alone, so its
  // conversation shows their cards under it after a messages-reset and a restart (ADR-0073). Null for every other wake-up.
  version: 8,
  sql: 'ALTER TABLE wake_ups ADD COLUMN watcher_asks TEXT;',
}, {
  // A wake-up that carried only delegation news, which no window or phone shows (ADR-0081, October 19, 2026): the mark
  // alone, never its words, so it stays hidden however many come after and through a messages-reset. Null for every other.
  version: 9,
  sql: 'ALTER TABLE wake_ups ADD COLUMN hidden INTEGER;',
}, {
  // A reply the provider made of its own API error (#2234), marked by the provider and never read from its text, so
  // Watcher's room still leaves it out after a restart. Null for every other message.
  version: 10,
  sql: 'ALTER TABLE messages ADD COLUMN provider_error INTEGER;',
}, {
  // Covers newest-turns boundary lookups (`readMessages`) and role-filtered lookups (`summaryMessages`, `promptsBefore`)
  // without scanning wide message rows (#2733).
  version: 11,
  sql: 'CREATE INDEX IF NOT EXISTS messages_thread_role_position ON messages(thread_id, role, position);',
}, {
  // Exact per-worker-run write receipts and committed write watermark committed inside each transaction/savepoint so
  // main's read snapshots and crash recovery identify committed writes by ID without serializing payloads on main.
  version: 12,
  sql: `
    CREATE TABLE IF NOT EXISTS event_write_receipts (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      write_id INTEGER NOT NULL,
      detail INTEGER NOT NULL DEFAULT 0,
      anonymized INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, run_id, write_id, anonymized)
    );
    CREATE INDEX IF NOT EXISTS event_write_receipts_run_write ON event_write_receipts(run_id, write_id);
    CREATE TABLE IF NOT EXISTS worker_write_state (
      run_id TEXT PRIMARY KEY NOT NULL,
      last_write_id INTEGER NOT NULL
    );
  `,
}]

/** Worker write identity committed atomically beside a thread's events inside the same SQLite transaction/savepoint. */
export interface EventWriteReceipt {
  readonly runId: string
  readonly writeId: number
  /** Receipts strictly older than this write ID have already been confirmed on main and may be pruned for this thread. */
  readonly pruneBefore?: number | undefined
}

/** One visual as the store keeps it: the visual, when it arrived, and where in the thread it was drawn. */
export interface StoredVisual {
  readonly visual: AgentVisual
  readonly createdAt: string
  /** The newest message the projection held when the call arrived; null when it held none. */
  readonly anchorMessageId: string | null
  /** The newest user message then: the turn the visual belongs to. */
  readonly anchorUserMessageId: string | null
}

/** A stored record, and the frozen record it was last taken from or matched, when it was one. */
interface StoredActivityRecord { position: number; activity: AgentActivity; input?: AgentActivity }

interface ActivityState {
  known: boolean
  epoch: string | undefined
  resetSequence: number | undefined
  records: Map<string, StoredActivityRecord>
  input?: { activities: readonly AgentActivity[]; redactionRevision: number } | undefined
  /** Identities of stored rows older than the newest `MAX_AGENT_ACTIVITIES`: not held, and deleted by the next save. */
  overflow?: readonly string[] | undefined
}

/** The newest `MAX_AGENT_ACTIVITIES` of rows read in position order: a list over the limit on disk reads as its newest records. */
function newestActivityRows<T>(rows: readonly T[]): readonly T[] {
  return rows.length > MAX_AGENT_ACTIVITIES ? rows.slice(-MAX_AGENT_ACTIVITIES) : rows
}

/** What one thread's activity list changes in the store: worked out before the transaction, written inside it. */
interface ActivitySyncPlan {
  threadId: string
  epoch: string | undefined
  resetSequence: number
  reset: boolean
  previousKnown: boolean
  previousResetSequence: number | undefined
  next: ActivityState
  changed: { position: number; activity: AgentActivity }[]
  moved: { id: string; position: number }[]
  removed: string[]
  immutable: boolean
  activities: readonly AgentActivity[]
}

/** What is known of a thread's stored activity without its records: its marker and how many records it holds (#918). */
interface ActivityMeta {
  known: boolean
  epoch: string | undefined
  resetSequence: number | undefined
  count: number
}

function activityIdentityHash(threadId: string, activityId: string): string {
  return createHash('sha256').update(`${threadId.length}:`).update(threadId).update(activityId).digest('hex')
}

/** Per-worker-run salted SHA-256 hex hash replacing cleartext thread IDs in `event_write_receipts` across `history-off` redaction. */
export function anonReceiptThread(runId: string, threadId: string): string {
  return createHash('sha256').update(`${runId.length}:`).update(runId).update(threadId).digest('hex')
}

/** One window of a thread's history, newest first in the store's own order (oldest to newest here). */
export interface ThreadMessageWindow {
  readonly messages: AgentMessage[]
  /** True when the thread holds messages older than this window's first one. */
  readonly earlierAvailable: boolean
  /** The projection positions this window covers, or -1 when it is empty. */
  readonly firstPosition: number
  readonly lastPosition: number
}

export interface ThreadWindowOptions {
  /** Whole turns, newest first: a user message and the assistant messages after it. */
  readonly turns?: number
  /** A plain message count, when turns are not what the caller is counting. */
  readonly limit?: number
  /** Read the window that ends just before this position, for a caller walking backwards. */
  readonly beforePosition?: number
}

export const EMPTY_WINDOW: ThreadMessageWindow = { messages: [], earlierAvailable: false, firstPosition: -1, lastPosition: -1 }

/** One deferred alias-free hidden-row update tagged with its monotonic overlay sequence number. */
export interface DeferredHiddenOp {
  readonly seq: number
  readonly event: ThreadEvent
}

/** Append-only versioned log of deferred alias-free hidden updates: O(1) append with zero older-entry copies on linear chains. */
export interface DeferredHiddenLog {
  readonly entries: Map<string, { readonly version: number; readonly barrier: number; readonly op: DeferredHiddenOp }[]>
  version: number
}

/** Immutable point-in-time snapshot into a `DeferredHiddenLog`. */
export interface DeferredHiddenSnapshot {
  readonly log: DeferredHiddenLog
  readonly version: number
}

/** Hidden/outside message mutation stamped with the deferred sequence it supersedes. */
export interface HiddenMessageEntry {
  readonly message: AgentMessage | undefined
  readonly seq: number
}

/** Append-only versioned log of mutated hidden/outside entries so linear chains are O(1) with zero copies and branches stay immutable. */
export interface HiddenStateLog {
  readonly entries: Map<string, { readonly version: number; readonly entry: HiddenMessageEntry }[]>
  version: number
}

/** Immutable point-in-time snapshot into a `HiddenStateLog`. */
export interface HiddenStateSnapshot {
  readonly log: HiddenStateLog
  readonly version: number
}

/** Newest surviving hidden row strictly before `boundaryPosition`, cached until its `messageId` is deleted. */
export interface WindowFloorEntry {
  readonly position: number
  readonly messageId: string | null
}

/** Lazy position and hidden-row lookups attached to sparse or partial windows so ordinary reads allocate no position arrays. */
export interface WindowPositionSource {
  readonly positions: () => readonly number[]
  readonly lastBefore: (beforePosition: number, deletedIds?: ReadonlySet<string>) => number
  /** Base SQLite `lastBefore` kept flat so chained overlays never nest `lastBefore` closures. */
  readonly baseLastBefore?: ((beforePosition: number, deletedIds?: ReadonlySet<string>) => number) | undefined
  /** SQLite floor-row lookup returning both position and messageId so unrelated deletions reuse `cachedFloor` in O(1). */
  readonly lastBeforeEntry?: ((beforePosition: number, deletedIds?: ReadonlySet<string>) => WindowFloorEntry) | undefined
  readonly cachedFloor?: WindowFloorEntry | undefined
  readonly oldestBefore?: ((messageId: string, beforePosition: number) => AgentMessage | undefined) | undefined
  /** Original firstPosition boundary preserved across chained overlays even if the visible window empties. */
  readonly boundaryPosition?: number | undefined
  /** Persistent versioned map of mutated outside/hidden message entries (deleted -> undefined, or updated) carried across chained overlays. */
  readonly hiddenState?: HiddenStateSnapshot | undefined
  /** Append-only versioned snapshot of deferred alias-free hidden updates (O(1) append on linear chains, immutable on branch). */
  readonly pendingHiddenState?: DeferredHiddenSnapshot | undefined
  readonly pendingHiddenSeq?: number | undefined
  /** Base sparse positions loader and accumulated tail additions kept flat so chained overlays never nest closures. */
  readonly basePositions?: (() => readonly number[]) | undefined
  readonly baseCount?: number | undefined
  readonly baseLastPosition?: number | undefined
  readonly addedCount?: number | undefined
  readonly firstAddedPosition?: number | undefined
}

const windowPositionSources = new WeakMap<ThreadMessageWindow, WindowPositionSource>()

/** Lazy position source attached to a sparse or partial window without altering `ThreadMessageWindow`'s shape. */
export function windowPositionSource(window: ThreadMessageWindow): WindowPositionSource | undefined {
  return windowPositionSources.get(window)
}

/** Records a lazy position source for a derived window without altering `ThreadMessageWindow`'s shape. */
export function noteWindowPositionSource(window: ThreadMessageWindow, source: WindowPositionSource): void {
  windowPositionSources.set(window, source)
}

/** How many messages a thread holds, and its newest user and assistant messages: what its summary is made from. */
export interface ThreadSummaryMessages {
  readonly count: number
  readonly user: AgentMessage | undefined
  readonly assistant: AgentMessage | undefined
}

/** The sidebar's facts from the messages they are made from, as `ThreadStore.summary` gives them. */
export function summaryOf({ count, user, assistant }: ThreadSummaryMessages): AgentThreadSummary {
  const summary = summarizeThread({ messages: [...(user ? [user] : []), ...(assistant ? [assistant] : [])] })
  return { ...summary, messageCount: count }
}

/** The events that make a thread's history exactly these messages: a reset, then each message added. */
export function replacementEvents(messages: readonly AgentMessage[], historyEpoch?: string): ThreadEvent[] {
  const at = new Date().toISOString()
  return [
    { kind: 'messages-reset', at, ...(historyEpoch === undefined ? {} : { historyEpoch }) },
    ...messages.map(message => ({ kind: 'message-added' as const, at: message.createdAt || at, message })),
  ]
}

function messageOf(row: Record<string, SQLOutputValue>): AgentMessage {
  const attachments = row.attachments === null || row.attachments === undefined ? undefined : JSON.parse(String(row.attachments)) as AgentMessage['attachments']
  const ownChange = row.watcher_own_change === null || row.watcher_own_change === undefined ? undefined
    : watcherOwnChangeSchema.safeParse(JSON.parse(String(row.watcher_own_change)))
  const observedChanges = row.watcher_observed_changes === null || row.watcher_observed_changes === undefined ? undefined
    : watcherObservedChangesSchema.safeParse(JSON.parse(String(row.watcher_observed_changes)))
  return {
    id: String(row.message_id), role: String(row.role) as AgentMessage['role'],
    text: String(row.text), createdAt: String(row.created_at),
    ...(row.command_id === null || row.command_id === undefined ? {} : { commandId: String(row.command_id) }),
    ...(row.turn_message_id === null || row.turn_message_id === undefined ? {} : { turnMessageId: String(row.turn_message_id) }),
    ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
    ...(ownChange?.success ? { watcherOwnChange: ownChange.data } : {}),
    ...(observedChanges?.success ? { watcherObservedChanges: observedChanges.data } : {}),
    ...(row.provider_error === 1 || row.provider_error === 1n ? { providerError: true as const } : {}),
  }
}

/**
 * A thread's own history: an append-only log of what happened to it, and the message projection the
 * window reads. `workspace.json` keeps organization; everything a thread said lives here.
 *
 * Every call is synchronous, because `node:sqlite` is. Callers keep them off a per-event path: a
 * publish appends the differences it found in one transaction rather than one statement per message.
 */
export class ThreadStore {
  private db: DatabaseSync | undefined
  private memory = false
  /** Prepared once per connection; a statement is bound to its database, so `close` clears the map. */
  private readonly statements = new Map<string, StatementSync>()
  /** Independent successful values: providers may mutate their records after a publish. */
  private readonly activityStates = new Map<string, ActivityState>()
  /** Markers and counts for threads whose records are not held in `activityStates`. */
  private readonly activityMetas = new Map<string, ActivityMeta>()
  private readonly activityRedactions = new Set<string>()
  private redactionRevision = 0
  private readonly redactionChecks = new Map<string, Map<string, boolean>>()
  /** While history is off, this connection writes identity hashes alone, never activity text. */
  private durableRedactions: ThreadStore | undefined
  /** Each thread's visuals as last read or written, so a window read per publish costs no query. */
  private readonly visualCache = new Map<string, readonly StoredVisual[]>()
  /** Each thread's wake-up message IDs as last read or written, for the same reason. */
  private readonly wakeUpCache = new Map<string, ReadonlySet<string>>()
  /** Each thread's Watcher wake-up asks, by wake-up message ID, as last read or written. */
  private readonly wakeUpAskCache = new Map<string, ReadonlyMap<string, readonly WatcherAsk[]>>()
  private readonly hiddenWakeUpCache = new Map<string, ReadonlySet<string>>()
  /**
   * The store worker, which makes every write to the durable file and checkpoints its log (#1457); while it runs, this
   * connection only reads. Absent, this connection writes and SQLite checkpoints in the save.
   */
  private worker: StoreWorker | undefined
  /** Deferred takeover after a gone worker still held SQLite's write lock, so shutdown can wait for it within budget. */
  private pendingTakeOver: { readonly worker: StoreWorker; readonly unanswered: readonly UnansweredWrite[]; timer: ReturnType<typeof setTimeout> | undefined } | undefined
  /** Set when `writeOnMain` failed to reload `activity_redactions`, so writes stay `query_only=ON` and retry takeover on next write. */
  private mainWritePending = false
  /** Tracks whether a durable receipt deletion in memory mode still needs its WAL scrub retried, or the durable file is known receipt-free. */
  private durableScrubPending = false
  private durableReceiptsClean = false
  /** Whether a read transaction is open on this connection (`reading`). */
  private inRead = false
  /** Hears every write the worker went without answering, in order, once this connection writes again. */
  private unansweredListener: ((unanswered: readonly UnansweredWrite[]) => void) | undefined
  /** How long this connection waits for the write lock, as it was opened with. */
  private busyTimeoutMs = 5_000
  /** Hears each read that held this connection's thread `SLOW_READ_MS` or more (`onSlowRead`). */
  private slowRead: ((statement: string, ms: number) => void) | undefined

  /**
   * The main runtime supplies a path under `app.getPath('userData')`. `storeWorker` is the built store worker, or null to
   * write on this connection, as where no worker file sits beside this module (the test runner).
   */
  constructor(private readonly path: string, private readonly preserveThread?: (threadId: string) => boolean,
    private readonly storeWorker: string | StoreWorkerOptions | null = BUILT_STORE_WORKER) {}

  /**
   * Opens the database. `ephemeral` keeps this run's history in memory, for Keep local history off; `redacted` says the
   * store worker has already taken the file's words out, and carries the identities it kept. `onMain` writes on this
   * connection whatever worker the store was given, as the worker's own store and a privacy switch retried on main do.
   */
  open(options: { ephemeral?: boolean; onMain?: boolean; busyTimeoutMs?: number; redacted?: readonly string[] } = {}): void {
    if (this.db !== undefined) return
    const ephemeral = options.ephemeral === true
    let redactions: string[] = [...options.redacted ?? []]
    // Keep local history was turned off while Sotto was not running: the words an earlier run kept come out first.
    if (ephemeral && options.redacted === undefined && existsSync(this.path)) {
      this.open({ onMain: true }); this.redactAll(); redactions = [...this.activityRedactions]; this.close()
    }
    if (!ephemeral) mkdirSync(dirname(this.path), { recursive: true })
    this.busyTimeoutMs = options.busyTimeoutMs ?? 5_000
    const db = new DatabaseSync(ephemeral ? ':memory:' : this.path, { timeout: this.busyTimeoutMs })
    try {
      prepareThreadDatabase(db)
      if (readMeta(db, 'projectionVersion') !== String(PROJECTION_VERSION)) {
        rebuildProjection(db)
        writeMeta(db, 'projectionVersion', String(PROJECTION_VERSION))
      }
      this.db = db
      this.memory = ephemeral
      for (const row of this.statement('SELECT identity_hash FROM activity_redactions').all()) {
        this.activityRedactions.add(String(row.identity_hash))
      }
      for (const hash of redactions) this.activityRedactions.add(hash)
      if (!ephemeral && options.onMain !== true) this.startWorker(db)
    } catch (error) {
      this.statements.clear()
      this.activityRedactions.clear()
      this.db = undefined
      this.memory = false
      db.close()
      throw error
    }
  }

  /**
   * Hands every write and the log's checkpoints to the store worker, and makes this connection read only. A worker that
   * goes without being stopped hands both back (`writeOnMain`).
   */
  private startWorker(db: DatabaseSync): void {
    const worker = StoreWorker.start(this.path, this.storeWorker, (unanswered, deadline) => {
      const since = Date.now()
      // A worker that goes can still hold the write lock while it ends. Main never waits for it on its own thread, where
      // a busy wait for each write it finishes would hold the window for seconds: it looks without waiting, and while
      // the lock is held looks again shortly. The writes stay unanswered, so nothing posted after them goes first.
      const takeOver = (wait: number, budgetDeadline?: number): boolean => {
        if (worker === undefined || this.worker !== worker || this.db === undefined) return true
        if (budgetDeadline !== undefined && performance.now() >= budgetDeadline) {
          this.pendingTakeOver = { worker, unanswered, timer: undefined }
          return false
        }
        if (unanswered.length && Date.now() - since < TAKE_OVER_PATIENCE_MS && !this.writeLockFree(this.db)) {
          if (budgetDeadline !== undefined && performance.now() >= budgetDeadline) {
            this.pendingTakeOver = { worker, unanswered, timer: undefined }
            return false
          }
          const timer = setTimeout(() => { takeOver(Math.min(wait * 2, 200)) }, wait)
          timer.unref?.()
          this.pendingTakeOver = { worker, unanswered, timer }
          return true
        }
        if (budgetDeadline !== undefined && performance.now() >= budgetDeadline) {
          this.pendingTakeOver = { worker, unanswered, timer: undefined }
          return false
        }
        const active = this.pendingTakeOver
        if (active?.worker === worker) {
          if (active.timer !== undefined) clearTimeout(active.timer)
          this.pendingTakeOver = undefined
        }
        try {
          this.writeOnMain()
        } catch {
          // During a bounded shutdown drain, report takeover failure so `drain` abandons immediately without retrying writes.
          if (budgetDeadline !== undefined) return false
          // Outside drain, keep `query_only=ON` retryable while the listener settles unanswered writes cleanly.
        }
        this.unansweredListener?.(unanswered)
        return true
      }
      return takeOver(5, deadline)
    })
    if (worker === undefined) return
    try { db.exec('PRAGMA query_only=ON; PRAGMA wal_autocheckpoint=0') } catch (error) { worker.stop(); throw error }
    this.worker = worker
  }

  /** The store worker while it writes this store; undefined while this connection writes. */
  get writer(): StoreWorker | undefined { return this.worker?.live ? this.worker : undefined }

  /** Hears the writes the store worker went without answering, once this connection has taken over writing. */
  onUnanswered(listener: ((unanswered: readonly UnansweredWrite[]) => void) | undefined): void { this.unansweredListener = listener }

  /**
   * Completes a deferred worker takeover synchronously during shutdown, waiting up to `limitMs` (or `TAKE_OVER_PATIENCE_MS`
   * when unbounded) for a gone worker's write lock to clear so recoverable writes are not abandoned. When a bounded
   * budget expires while the lock is still held, returns false rather than falling through into blocked replays.
   */
  finishTakeOver(limitMs?: number): boolean {
    const pending = this.pendingTakeOver
    if (!pending || this.worker !== pending.worker || this.db === undefined) return false
    const waitLimit = limitMs === undefined ? TAKE_OVER_PATIENCE_MS : Math.max(0, limitMs)
    if (limitMs !== undefined && waitLimit === 0) return false
    const deadline = performance.now() + waitLimit
    for (;;) {
      if (limitMs !== undefined && performance.now() >= deadline) return false
      if (this.writeLockFree(this.db)) break
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        if (limitMs !== undefined) return false
        break
      }
      Atomics.wait(TAKE_OVER_SLEEP, 0, 0, Math.min(25, Math.ceil(remaining)))
    }
    if (limitMs !== undefined && performance.now() >= deadline) return false
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    this.pendingTakeOver = undefined
    try {
      this.writeOnMain()
    } catch {
      return false
    }
    this.unansweredListener?.(pending.unanswered)
    return true
  }

  /** Whether the write lock is free now, asked without waiting for it and without writing anything. */
  private writeLockFree(db: DatabaseSync): boolean {
    db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=OFF')
    try {
      db.exec('BEGIN IMMEDIATE')
      db.exec('ROLLBACK')
      return true
    } catch {
      return false
    } finally {
      db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${this.busyTimeoutMs}`)
    }
  }

  /**
   * The store worker went: this connection writes again, with SQLite's own checkpoints, and forgets what it held, since
   * the worker wrote what this connection never saw. Redactions are read again, so nothing the worker redacted comes back.
   */
  private writeOnMain(): void {
    this.worker = undefined
    const db = this.db
    if (db === undefined) return
    this.forgetHeld()
    this.mainWritePending = true
    this.ensureMainWritable()
  }

  /** Completes deferred main-thread write enablement by reloading `activity_redactions` before unlocking `query_only=OFF`. */
  private ensureMainWritable(): void {
    if (!this.mainWritePending) return
    const db = this.db
    if (db === undefined) { this.mainWritePending = false; return }
    const rows = this.statement('SELECT identity_hash FROM activity_redactions').all()
    for (const row of rows) this.activityRedactions.add(String(row.identity_hash))
    this.redactionRevision++
    this.redactionChecks.clear()
    db.exec('PRAGMA query_only=OFF; PRAGMA wal_autocheckpoint=1000')
    this.mainWritePending = false
  }

  /** Lets go of what this connection holds of these threads, or of every thread, as when another connection wrote. */
  private forgetHeld(threadIds?: readonly string[]): void {
    if (threadIds === undefined) {
      this.activityStates.clear(); this.activityMetas.clear(); this.visualCache.clear()
      this.wakeUpCache.clear(); this.wakeUpAskCache.clear(); this.hiddenWakeUpCache.clear()
    } else for (const threadId of threadIds) {
      this.activityStates.delete(threadId); this.activityMetas.delete(threadId); this.visualCache.delete(threadId)
      this.wakeUpCache.delete(threadId); this.wakeUpAskCache.delete(threadId); this.hiddenWakeUpCache.delete(threadId)
    }
    this.redactionChecks.clear()
  }

  /**
   * The store worker committed a write naming these threads, or every thread: what this connection held of them is read
   * again when next asked, so nothing here outlives what the file now holds.
   */
  committedElsewhere(threadIds: readonly string[] | undefined): void { this.forgetHeld(threadIds) }

  /**
   * Runs `read` in one read transaction, so every statement in it sees the file at one moment whatever the store worker
   * commits meanwhile: a window, and the check of which posted writes it already holds, agree. Without a worker nothing
   * else writes, and it simply runs.
   */
  reading<T>(read: () => T): T {
    const db = this.db
    if (db === undefined || this.worker === undefined || this.inRead) return read()
    db.exec('BEGIN')
    this.inRead = true
    try {
      // A deferred transaction takes its snapshot at its first read, which here is now: whatever `read` works out first,
      // such as which posted writes the worker has begun, is checked against the file as it already stands.
      this.statement('SELECT 1 FROM meta LIMIT 1').get()
      return read()
    } finally {
      this.inRead = false
      try { db.exec('COMMIT') } catch { /* A read transaction has nothing to keep. */ }
    }
  }

  /** Newest worker write ID whose transaction has committed for `runId` in this read snapshot, or 0. */
  lastCommittedWriteId(runId: string): number {
    const row = this.statement('SELECT last_write_id FROM worker_write_state WHERE run_id = ?').get(runId)
    return row?.last_write_id === null || row?.last_write_id === undefined ? 0 : Number(row.last_write_id)
  }

  /** Committed worker write IDs and their integer detail values for this thread in this read snapshot, from `minWriteId` up. */
  committedWriteReceipts(threadId: string, runId: string, minWriteId: number, anonymized = false): Map<number, number> {
    const rows = this.statement('SELECT write_id, detail FROM event_write_receipts WHERE thread_id = ? AND run_id = ? AND write_id >= ? AND anonymized = ?')
      .all(threadId, runId, minWriteId, anonymized ? 1 : 0)
    const receipts = new Map<number, number>()
    for (const row of rows) receipts.set(Number(row.write_id), Number(row.detail))
    return receipts
  }

  /** Which worker event writes for this thread have committed in this read snapshot, from `minWriteId` up. */
  committedWriteIds(threadId: string, runId: string, minWriteId: number, anonymized = false): Set<number> {
    return new Set(this.committedWriteReceipts(threadId, runId, minWriteId, anonymized).keys())
  }

  /** Integer detail stored alongside a committed receipt (such as the visual deletion count), or 0. */
  committedWriteDetail(threadId: string, runId: string, writeId: number, anonymized = false): number {
    const row = this.statement('SELECT detail FROM event_write_receipts WHERE thread_id = ? AND run_id = ? AND write_id = ? AND anonymized = ?')
      .get(threadId, runId, writeId, anonymized ? 1 : 0)
    return row?.detail === null || row?.detail === undefined ? 0 : Number(row.detail)
  }

  /** Newest `history-off` redaction write ID committed for `runId` (0 when none), read once per recovery pass. */
  lastRedactionWriteId(runId: string): number {
    const row = this.statement("SELECT MAX(write_id) AS last FROM event_write_receipts WHERE thread_id = '' AND run_id = ? AND detail = -1 AND anonymized = 0")
      .get(runId)
    return row?.last === null || row?.last === undefined ? 0 : Number(row.last)
  }

  /** Drops receipts and watermarks from earlier worker runs, called when a store worker opens the file. */
  pruneWriteReceipts(keepRunId: string): void {
    this.statement('DELETE FROM event_write_receipts WHERE run_id != ?').run(keepRunId)
    this.statement('DELETE FROM worker_write_state WHERE run_id != ?').run(keepRunId)
  }

  /** Drops receipts already confirmed on main for `runId` so idle threads leave no receipt accumulation. */
  pruneConfirmedWriteReceipts(runId: string, beforeWriteId: number): void {
    this.statement('DELETE FROM event_write_receipts WHERE run_id = ? AND write_id < ?').run(runId, beforeWriteId)
  }

  /** Whether the thread holds this visual. */
  hasVisual(threadId: string, visualId: string): boolean {
    return this.statement('SELECT 1 AS found FROM visuals WHERE thread_id = ? AND visual_id = ? LIMIT 1').get(threadId, visualId) !== undefined
  }

  /** The threads Keep local history turning off leaves as they are: those the store holds that this runtime does not own. */
  preservedThreadIds(): string[] {
    if (!this.preserveThread) return []
    return this.statement('SELECT thread_id FROM events UNION SELECT thread_id FROM messages UNION SELECT thread_id FROM activities UNION SELECT thread_id FROM activity_epochs UNION SELECT thread_id FROM visuals')
      .all().map(row => String(row.thread_id)).filter(id => this.preserveThread!(id))
  }

  /**
   * Keep local history turned off, and the store worker took the file's words out and closed it: this run goes on in
   * memory without a second pass over the file. The identities the file keeps are read before it closes.
   */
  enterMemory(limitMs?: number): void {
    if (this.memory) return
    if (limitMs !== undefined && limitMs <= 0) throw new Error('Thread history could not be saved')
    const deadline = limitMs === undefined ? undefined : performance.now() + limitMs
    const redactions = this.db === undefined ? [] : this.statement('SELECT identity_hash FROM activity_redactions').all().map(row => String(row.identity_hash))
    this.close(deadline === undefined ? undefined : Math.max(0, deadline - performance.now()))
    this.open({ ephemeral: true, redacted: redactions })
  }

  /** This store's own connection, for the store worker's checkpoints. */
  connection(): DatabaseSync { return this.requireOpen() }

  /** True while this run's history is being kept in memory rather than on disk. */
  get ephemeral(): boolean { return this.memory }

  /**
   * Keep local history was turned off. What is on disk is redacted first, then this run continues in
   * memory so the state on screen stays right while nothing said reaches the file again.
   */
  becomeEphemeral(): void {
    if (this.memory) return
    if (this.db !== undefined) { this.redactAll(); this.close() }
    else {
      // Nothing is open, but a file from an earlier run may still hold text.
      this.open({ onMain: true })
      this.redactAll()
      this.close()
    }
    this.open({ ephemeral: true })
  }

  /** Keep local history was turned back on. What was not kept is gone; the file takes over from here. */
  becomeDurable(): void {
    if (!this.memory) return
    this.close()
    this.open()
  }

  /** Closes the store; `limitMs` bounds how long it waits for the store worker to close its connection first. */
  close(limitMs?: number): void {
    this.durableRedactions?.close()
    this.durableRedactions = undefined
    this.statements.clear()
    this.activityStates.clear()
    this.activityMetas.clear()
    this.activityRedactions.clear()
    this.redactionChecks.clear()
    this.visualCache.clear()
    this.wakeUpCache.clear()
    this.wakeUpAskCache.clear()
    this.hiddenWakeUpCache.clear()
    // The worker's connection closes first, so main's close is the file's last and checkpoints the log as it always did; it
    // may write again for that, since a connection that only reads leaves the log behind.
    if (this.pendingTakeOver?.timer !== undefined) clearTimeout(this.pendingTakeOver.timer)
    this.pendingTakeOver = undefined
    if (this.worker) {
      this.worker.stop(limitMs)
      try { this.db?.exec('PRAGMA query_only=OFF') } catch { /* The connection is going either way. */ }
    }
    this.worker = undefined
    this.mainWritePending = false
    this.durableScrubPending = false
    this.durableReceiptsClean = false
    this.inRead = false
    this.db?.close()
    this.db = undefined
    this.memory = false
  }

  /**
   * Hears every read through this connection's prepared statements (`get` and `all`) that took `SLOW_READ_MS` or more:
   * the statement, collapsed to one line, and how long. Opening the store and its projection rebuild are not timed. Main's store is given one before it opens, so a freeze inside a read names the read (November 17, 2026).
   */
  onSlowRead(listener: ((statement: string, ms: number) => void) | undefined): void { this.slowRead = listener }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (statement === undefined) {
      statement = this.requireOpen().prepare(sql)
      if (this.slowRead) reportSlowReads(statement, sql, (name, ms) => { this.slowRead?.(name, ms) })
      this.statements.set(sql, statement)
    }
    return statement
  }


  private activityIdentityHashes(threadId?: string): string[] {
    const rows = threadId === undefined
      ? this.statement('SELECT thread_id, activity_id FROM activities').all()
      : this.statement('SELECT thread_id, activity_id FROM activities WHERE thread_id = ?').all(threadId)
    return rows.map(row => activityIdentityHash(String(row.thread_id), String(row.activity_id)))
  }

  private rememberActivityRedactions(hashes: readonly string[]): void {
    const added = hashes.filter(hash => !this.activityRedactions.has(hash))
    if (added.length === 0) return
    this.requireOpen()
    if (this.memory) {
      // Persist before accepting the activity in memory. Quitting while history is off must
      // not make a later provider replay eligible for retention.
      if (this.durableRedactions === undefined) {
        // It writes a few identity hashes, each waiting for the disk: SQLite's own checkpoints are enough for it.
        const durable = new ThreadStore(this.path, undefined, null)
        durable.open()
        this.durableRedactions = durable
      }
      this.durableRedactions.rememberActivityRedactions(added)
    } else {
      const db = this.requireWritable()
      // A redaction a power cut undid would let a provider replay bring the record back.
      flushedCommits(db, () => {
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const hash of added) this.statement('INSERT OR IGNORE INTO activity_redactions (identity_hash) VALUES (?)').run(hash)
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
      })
    }
    for (const hash of added) this.activityRedactions.add(hash)
    this.redactionRevision++
    this.redactionChecks.clear()
  }

  /** Suppresses later replay of unsaved records without reading or persisting their payloads. */
  redactActivityIdentities(threadId: string, activityIds: readonly string[]): void {
    this.requireOpen()
    this.rememberActivityRedactions(activityIds.map(id => activityIdentityHash(threadId, id)))
  }

  /** Read-only check used by crash recovery to skip redacted activities when reconstructing deterministic validation errors. */
  isActivityRedacted(threadId: string, activityId: string): boolean {
    return this.activityWasRedacted(threadId, activityId)
  }

  private activityWasRedacted(threadId: string, activityId: string): boolean {
    if (this.memory || this.activityRedactions.size === 0) return false
    let checks = this.redactionChecks.get(threadId)
    if (checks === undefined) { checks = new Map(); this.redactionChecks.set(threadId, checks) }
    let redacted = checks.get(activityId)
    if (redacted === undefined) {
      redacted = this.activityRedactions.has(activityIdentityHash(threadId, activityId))
      checks.set(activityId, redacted)
    }
    return redacted
  }

  private activityState(threadId: string): ActivityState {
    let state = this.activityStates.get(threadId)
    if (state === undefined) {
      const epochRow = this.statement('SELECT epoch, message_reset_seq FROM activity_epochs WHERE thread_id = ?').get(threadId)
      const epoch = epochRow?.epoch
      const all = this.statement('SELECT activity_id, position, payload FROM activities WHERE thread_id = ? ORDER BY position').all(threadId)
      const rows = newestActivityRows(all)
      const records: ActivityState['records'] = new Map()
      for (const row of rows) {
        const activity = ownBuiltActivity(storedActivity(row))
        records.set(activity.id, { position: Number(row.position), activity })
      }
      // More rows than the limit: the newest are held, the rest go at the next save.
      const overflow = all.length > rows.length ? all.slice(0, all.length - rows.length).map(row => String(row.activity_id)) : undefined
      state = { known: epochRow !== undefined, epoch: epoch === undefined || epoch === null ? undefined : String(epoch), resetSequence: epochRow?.message_reset_seq === null || epochRow?.message_reset_seq === undefined ? undefined : Number(epochRow.message_reset_seq), records, ...(overflow ? { overflow } : {}) }
      this.activityStates.set(threadId, state)
      this.activityMetas.delete(threadId)
    }
    return state
  }

  /**
   * A thread's activity marker and record count. Read from the records this store holds for the thread, or else from one
   * marker row and a count, so asking about every thread at start reads no record (#918).
   */
  private activityMeta(threadId: string): ActivityMeta {
    const state = this.activityStates.get(threadId)
    if (state !== undefined) return { known: state.known, epoch: state.epoch, resetSequence: state.resetSequence, count: state.records.size }
    let meta = this.activityMetas.get(threadId)
    if (meta === undefined) {
      const epochRow = this.statement('SELECT epoch, message_reset_seq FROM activity_epochs WHERE thread_id = ?').get(threadId)
      const countRow = this.statement('SELECT COUNT(*) AS count FROM activities WHERE thread_id = ?').get(threadId)
      meta = { known: epochRow !== undefined,
        epoch: epochRow?.epoch === undefined || epochRow.epoch === null ? undefined : String(epochRow.epoch),
        resetSequence: epochRow?.message_reset_seq === null || epochRow?.message_reset_seq === undefined ? undefined : Number(epochRow.message_reset_seq),
        count: Math.min(MAX_AGENT_ACTIVITIES, Number(countRow?.count ?? 0)) }
      this.activityMetas.set(threadId, meta)
    }
    return meta
  }

  /**
   * Whether the records here have been read whole once since subagent task words moved to the agent roster, so none of
   * them still carries words the roster lacks (#918). Until then a start reads every record, as each start used to.
   */
  subagentWordsMoved(): boolean {
    return this.statement('SELECT value FROM meta WHERE key = ?').get('subagentWordsMoved')?.value === '1'
  }

  markSubagentWordsMoved(): void {
    writeMeta(this.requireWritable(), 'subagentWordsMoved', '1')
  }

  /** Usage's history import (ADR-0083): each user message's identity, instant and wake-up mark. Reads no text. */
  visitUserMessageInstants(visitor: (message: StoredUserMessageInstant) => void, before?: string): void {
    visitUserMessageInstants(this.requireOpen(), visitor, before)
  }

  /** True once an authoritative list has been stored, even when that list is empty. */
  hasActivities(threadId: string): boolean {
    return this.activityMeta(threadId).known
  }

  /** How many records the stored list holds, read without them. */
  activityCount(threadId: string): number {
    return this.activityMeta(threadId).count
  }

  /**
   * Lets the records go while keeping what is known of them. The next read or save loads them again; a thread nobody
   * looks at then costs its marker and count, not every record (#918).
   */
  releaseActivities(threadId: string): void {
    const state = this.activityStates.get(threadId)
    if (state === undefined) return
    this.activityMetas.set(threadId, { known: state.known, epoch: state.epoch, resetSequence: state.resetSequence, count: state.records.size })
    this.activityStates.delete(threadId)
  }

  /** Latest committed message reset; a present unversioned reset differs from no reset at all. */
  readMessageEpoch(threadId: string): { epoch: string | undefined; sequence: number } | undefined {
    const row = this.statement("SELECT seq, payload FROM events WHERE thread_id = ? AND kind = 'messages-reset' ORDER BY seq DESC LIMIT 1").get(threadId)
    if (!row) return undefined
    const event = threadEventSchema.parse(JSON.parse(String(row.payload)))
    if (event.kind !== 'messages-reset') throw new Error('Stored message reset does not match its event')
    return { epoch: event.historyEpoch, sequence: Number(row.seq) }
  }
  /** Reset sequence committed beside activity; undefined identifies a pre-marker activity snapshot. */
  readActivityResetSequence(threadId: string): number | undefined {
    return this.activityMeta(threadId).resetSequence
  }
  /** The epoch committed with the list; hasActivities distinguishes unknown from unversioned. */
  readActivityEpoch(threadId: string): string | undefined {
    return this.activityMeta(threadId).epoch
  }

  /**
   * A caller owns its returned records, including nested plan steps and file changes. With `keep: false` a read of records
   * this store does not hold leaves them unheld, for a caller that only looks (#918). With `shared` the caller gets the held
   * records themselves, frozen and owned (`ownBuiltActivity`), read from the disk the first time: for a caller that keeps
   * records as they are and replaces rather than edits them, as the workspace does with every list it holds. They are
   * shared rather than copied, and a later save of the same records knows them by identity.
   *
   * Every held record was checked against the schema when it came off the disk or was saved, so a read hands out a copy
   * of it rather than checking it again: checking each of two thousand records twice was a quarter of the longest freezes
   * main had (#1333). The copy keeps the caller's records apart from the held ones; it shares the strings, so it costs a
   * few milliseconds where the second check cost tens. The copy is for Watcher, an adapter's restore and the start; the
   * workspace reads `shared` and copies nothing.
   */
  readActivities(threadId: string, options: { keep?: boolean; shared?: boolean } = {}): AgentActivity[] {
    const held = this.activityStates.get(threadId)
    if (held === undefined && options.keep === false && options.shared !== true) {
      return newestActivityRows(this.statement('SELECT activity_id, payload FROM activities WHERE thread_id = ? ORDER BY position').all(threadId)).map(storedActivity)
    }
    const records = Array.from((held ?? this.activityState(threadId)).records.values(), ({ activity }) => activity)
    return options.shared === true ? records : clonePlainData(records)
  }

  /** The identities of a thread's stored records, read without the records. */
  activityIds(threadId: string): string[] {
    const held = this.activityStates.get(threadId)
    if (held !== undefined) return [...held.records.keys()]
    return this.statement('SELECT activity_id FROM activities WHERE thread_id = ? ORDER BY position').all(threadId).map(row => String(row.activity_id))
  }

  /** Persists the bounded authoritative list, encoding only records whose values changed. */
  syncActivities(threadId: string, activities: readonly AgentActivity[], epoch?: string, receipt?: EventWriteReceipt): void {
    this.syncActivitiesMany([{ threadId, activities, epoch }], receipt)
  }

  /**
   * Several threads' lists in one transaction, so a save with several busy threads pays one disk flush rather than one
   * per thread. A savepoint per thread keeps one thread's failure from undoing the others: they commit, and the first
   * failure is thrown after them. A thread whose write failed keeps its earlier state, so the next save retries it.
   */
  syncActivitiesMany(
    entries: readonly { threadId: string; activities: readonly AgentActivity[]; epoch?: string | undefined }[],
    receipt?: EventWriteReceipt,
    failed?: Set<string>,
  ): void {
    const db = this.requireWritable()
    let failure: unknown
    const plans: ActivitySyncPlan[] = []
    const unchanged: string[] = []
    for (const entry of entries) {
      try {
        const plan = this.planActivitySync(entry.threadId, entry.activities, entry.epoch)
        if (plan) plans.push(plan)
        else unchanged.push(entry.threadId)
      } catch (error) { failed?.add(entry.threadId); failure ??= error }
    }
    if (plans.length || (receipt !== undefined && unchanged.length > 0)) {
      const written: ActivitySyncPlan[] = []
      try {
        db.exec('BEGIN IMMEDIATE')
      } catch (error) {
        failed?.clear()
        throw error
      }
      try {
        for (const plan of plans) {
          db.exec('SAVEPOINT activity_sync')
          try {
            this.writeActivityPlan(plan)
            if (receipt !== undefined) {
              this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
                .run(plan.threadId, receipt.runId, receipt.writeId)
            }
            db.exec('RELEASE SAVEPOINT activity_sync')
            written.push(plan)
          } catch (error) {
            db.exec('ROLLBACK TO SAVEPOINT activity_sync')
            db.exec('RELEASE SAVEPOINT activity_sync')
            failed?.add(plan.threadId)
            failure ??= error
          }
        }
        if (receipt !== undefined) {
          // Record receipts for unchanged threads inside per-thread savepoints so one thread's failure never undoes another's.
          for (const threadId of unchanged) {
            db.exec('SAVEPOINT activity_sync')
            try {
              this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
                .run(threadId, receipt.runId, receipt.writeId)
              db.exec('RELEASE SAVEPOINT activity_sync')
            } catch (error) {
              db.exec('ROLLBACK TO SAVEPOINT activity_sync')
              db.exec('RELEASE SAVEPOINT activity_sync')
              failed?.add(threadId)
              failure ??= error
            }
          }
          this.recordWriteState(receipt)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* The commit's own failure is the one to report. */ }
        failed?.clear()
        throw error
      }
      // Only a committed revision can suppress the next save. A failed transaction keeps its retry.
      for (const plan of written) {
        if (plan.immutable) plan.next.input = { activities: plan.activities, redactionRevision: this.redactionRevision }
        this.activityStates.set(plan.threadId, plan.next)
        this.activityMetas.delete(plan.threadId)
      }
    }
    if (failure !== undefined) throw failure
  }

  /** What one thread's list changes in the store, worked out without writing; undefined when nothing does. */
  private planActivitySync(threadId: string, given: readonly AgentActivity[], epoch: string | undefined): ActivitySyncPlan | undefined {
    // A list over the limit keeps its newest records rather than failing this save and every save after it.
    const activities = newestActivityRows(given)
    const previous = this.activityState(threadId)
    const resetSequence = this.readMessageEpoch(threadId)?.sequence ?? 0
    const reset = previous.epoch !== epoch || (previous.resetSequence !== undefined && previous.resetSequence !== resetSequence)
    const immutable = isImmutableActivities(activities)
    if (immutable && previous.known && !reset && previous.resetSequence === resetSequence
      && previous.input?.activities === activities && previous.input.redactionRevision === this.redactionRevision) return undefined
    const next: ActivityState = { known: true, epoch, resetSequence, records: new Map() }
    const changed: { position: number; activity: AgentActivity }[] = []
    const moved: { id: string; position: number }[] = []
    const seen = new Set<string>()
    const kept: { activity: AgentActivity; prior: StoredActivityRecord | undefined; same: boolean; input: AgentActivity | undefined }[] = []
    for (const activity of activities) {
      if (seen.has(activity.id)) throw new Error('Duplicate thread activity identity')
      seen.add(activity.id)
      if (this.activityWasRedacted(threadId, activity.id)) continue
      const prior = reset ? undefined : previous.records.get(activity.id)
      // A frozen record is only ever replaced, never edited: the same one as last time is unchanged without comparing.
      // Comparing every record of a busy thread on every save was most of the save's time.
      const input = isImmutableActivity(activity) ? activity : undefined
      kept.push({ activity, prior, input, same: prior !== undefined && ((input !== undefined && prior.input === input) || isDeepStrictEqual(prior.activity, activity)) })
    }
    // Positions only order the records. A list that drops from its front and adds at its end, as a thread at the record
    // limit does with every new record, keeps the positions it has, and new records go after them; renumbering every
    // record of such a thread on each save rewrote two thousand rows at a time.
    let last = -1, appended = false, stable = !reset
    for (const { prior } of kept) {
      if (!stable) break
      if (prior === undefined) appended = true
      else if (appended || prior.position <= last) stable = false
      else last = prior.position
    }
    let nextFree = stable ? Math.max(-1, ...[...previous.records.values()].map(record => record.position)) + 1 : 0
    for (const [index, { activity, prior, input, same }] of kept.entries()) {
      const position = stable ? prior?.position ?? nextFree++ : index
      if (same) {
        next.records.set(activity.id, { position, activity: prior!.activity, ...(input ? { input } : {}) })
        if (prior!.position !== position) moved.push({ id: activity.id, position })
      } else {
        const record = { position, activity: ownBuiltActivity(agentActivitySchema.parse(activity)), ...(input ? { input } : {}) }
        next.records.set(activity.id, record)
        changed.push(record)
      }
    }
    const removed = [...previous.records.keys()].filter(id => !next.records.has(id))
    if (!reset && previous.overflow) removed.push(...previous.overflow.filter(id => !next.records.has(id)))
    if (previous.known && previous.resetSequence === resetSequence && !reset && changed.length === 0 && moved.length === 0 && removed.length === 0) {
      // Keep what the records were compared from, so the next save of the same records skips the comparison too.
      for (const [id, record] of next.records) { const held = previous.records.get(id); if (held && record.input) held.input = record.input }
      previous.input = immutable ? { activities, redactionRevision: this.redactionRevision } : undefined
      return undefined
    }
    if (this.memory) this.redactActivityIdentities(threadId, changed.map(({ activity }) => activity.id))
    return { threadId, epoch, resetSequence, reset, previousKnown: previous.known, previousResetSequence: previous.resetSequence, next, changed, moved, removed, immutable, activities }
  }

  /** One thread's planned changes, inside the caller's transaction. */
  private writeActivityPlan(plan: ActivitySyncPlan): void {
    const { threadId, epoch, resetSequence, reset } = plan
    if (reset) {
      this.statement('DELETE FROM activities WHERE thread_id = ?').run(threadId)
    } else {
      for (const id of plan.removed) this.statement('DELETE FROM activities WHERE thread_id = ? AND activity_id = ?').run(threadId, id)
    }
    if (!plan.previousKnown || reset || plan.previousResetSequence !== resetSequence) {
      this.statement('INSERT INTO activity_epochs (thread_id, epoch, message_reset_seq) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET epoch = excluded.epoch, message_reset_seq = excluded.message_reset_seq').run(threadId, epoch ?? null, resetSequence)
    }
    for (const { position, activity } of plan.changed) {
      this.statement('INSERT INTO activities (thread_id, activity_id, position, payload) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, activity_id) DO UPDATE SET position = excluded.position, payload = excluded.payload')
        .run(threadId, activity.id, position, JSON.stringify(activity))
    }
    for (const { id, position } of plan.moved) this.statement('UPDATE activities SET position = ? WHERE thread_id = ? AND activity_id = ?').run(position, threadId, id)
  }

  /** Writes one event and applies it to the projection in a single transaction. */
  append(threadId: string, event: ThreadEvent): number {
    return this.appendMany(threadId, [event])
  }

  /** The same for a run of events, so a publish costs one transaction. Returns the last sequence written. */
  /** A reset waits for the disk: whatever it took out, a rewind's turns among them, a power cut must not bring back. */
  appendMany(threadId: string, events: readonly ThreadEvent[], receipt?: EventWriteReceipt): number {
    return resets(events) ? flushedCommits(this.requireWritable(), () => this.appendManyNow(threadId, events, receipt)) : this.appendManyNow(threadId, events, receipt)
  }
  private appendManyNow(threadId: string, events: readonly ThreadEvent[], receipt?: EventWriteReceipt): number {
    const db = this.requireWritable()
    if (events.length === 0) return this.latestSeq()
    db.exec('BEGIN IMMEDIATE')
    try {
      const seq = this.insertEvents(db, threadId, events, receipt)
      if (receipt !== undefined) this.recordWriteState(receipt)
      db.exec('COMMIT')
      return seq
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Every thread's waiting events in one transaction, so a publish window with several streaming
   * threads pays one fsync rather than one per thread (#991). A savepoint per thread keeps the rule
   * appendMany gave one batch: a thread whose batch fails rolls back alone and is named in `failed`,
   * while the others commit. A failure of the commit itself throws, with nothing written.
   */
  /** A window that carries a reset commits waiting for the disk, as `appendMany` does. */
  appendBatches(batches: ReadonlyMap<string, readonly ThreadEvent[]>, receipt?: EventWriteReceipt): { failed: Set<string> } {
    return [...batches.values()].some(resets) ? flushedCommits(this.requireWritable(), () => this.appendBatchesNow(batches, receipt)) : this.appendBatchesNow(batches, receipt)
  }
  private appendBatchesNow(batches: ReadonlyMap<string, readonly ThreadEvent[]>, receipt?: EventWriteReceipt): { failed: Set<string> } {
    const db = this.requireWritable()
    const due = [...batches].filter(([, events]) => events.length > 0)
    const failed = new Set<string>()
    if (due.length === 0) return { failed }
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const [threadId, events] of due) {
        db.exec('SAVEPOINT thread_batch')
        try {
          this.insertEvents(db, threadId, events, receipt)
          db.exec('RELEASE SAVEPOINT thread_batch')
        } catch {
          try {
            db.exec('ROLLBACK TO SAVEPOINT thread_batch')
            db.exec('RELEASE SAVEPOINT thread_batch')
          } catch (error) {
            db.exec('ROLLBACK')
            throw error
          }
          failed.add(threadId)
        }
      }
      if (receipt !== undefined) this.recordWriteState(receipt)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* The commit's own failure is the one to report. */ }
      throw error
    }
    return { failed }
  }

  /** Updates the run's committed write watermark and prunes confirmed receipts inside the caller's transaction. */
  private recordWriteState(receipt: EventWriteReceipt): void {
    if (receipt.pruneBefore !== undefined) {
      this.statement('DELETE FROM event_write_receipts WHERE run_id = ? AND write_id < ?')
        .run(receipt.runId, receipt.pruneBefore)
    }
    this.statement('INSERT INTO worker_write_state (run_id, last_write_id) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET last_write_id = MAX(last_write_id, excluded.last_write_id)')
      .run(receipt.runId, receipt.writeId)
  }

  /** One thread's events into the log and the projection, inside the caller's transaction. */
  private insertEvents(db: DatabaseSync, threadId: string, events: readonly ThreadEvent[], receipt?: EventWriteReceipt): number {
    let seq = 0
    for (const event of events) {
      const parsed = threadEventSchema.parse(event)
      this.statement('INSERT INTO events (thread_id, kind, at, payload) VALUES (?, ?, ?, ?)')
        .run(threadId, parsed.kind, parsed.at, JSON.stringify(parsed))
      seq = Number(this.statement('SELECT last_insert_rowid() AS seq').get()!.seq)
      applyEvent(db, threadId, parsed, sql => this.statement(sql))
    }
    if (receipt !== undefined) {
      this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
        .run(threadId, receipt.runId, receipt.writeId)
    }
    return seq
  }

  /**
   * The newest window of a thread's messages. With `turns`, the window starts at a user message so a
   * reader never opens halfway through an exchange; with neither `turns` nor `limit`, it is the
   * whole history, which is what a one-time read at start asks for.
   */
  readMessages(threadId: string, options: ThreadWindowOptions = {}): ThreadMessageWindow {
    const bound = options.beforePosition
    const clause = bound === undefined ? '' : ' AND position < ?'
    const parameters = bound === undefined ? [threadId] : [threadId, bound]
    const last = this.statement(`SELECT MAX(position) AS last FROM messages WHERE thread_id = ?${clause}`).get(...parameters)?.last
    if (last === null || last === undefined) return EMPTY_WINDOW
    const lastPosition = Number(last)
    let firstPosition = 0
    if (options.turns !== undefined) {
      const starts = this.statement(`SELECT position FROM messages WHERE thread_id = ? AND role = 'user'${clause} ORDER BY position DESC LIMIT ?`)
        .all(...parameters, options.turns).map(row => Number(row.position))
      firstPosition = starts.length < options.turns ? 0 : starts.at(-1)!
    } else if (options.limit !== undefined) {
      firstPosition = Math.max(0, lastPosition - options.limit + 1)
    }
    const rows = this.statement('SELECT * FROM messages WHERE thread_id = ? AND position BETWEEN ? AND ? ORDER BY position')
      .all(threadId, firstPosition, lastPosition)
    const messages = rows.map(messageOf)
    const earlierAvailable = firstPosition > 0
    const window: ThreadMessageWindow = { messages, earlierAvailable, firstPosition, lastPosition }
    const sparse = messages.length > 0 && lastPosition - firstPosition + 1 !== messages.length
    if (sparse || earlierAvailable) {
      // Lazy index-only lookups so ordinary streaming reads allocate no per-row position arrays.
      windowPositionSources.set(window, {
        positions: () => (this.db === undefined ? [] : this.messagePositions(threadId, firstPosition, lastPosition)),
        lastBefore: (beforePosition, deletedIds) => (this.db === undefined ? (beforePosition > 0 ? beforePosition - 1 : -1) : this.lastPositionBefore(threadId, beforePosition, deletedIds)),
        lastBeforeEntry: (beforePosition, deletedIds) => (this.db === undefined ? { position: beforePosition > 0 ? beforePosition - 1 : -1, messageId: null } : this.lastPositionEntryBefore(threadId, beforePosition, deletedIds)),
        oldestBefore: (messageId, beforePosition) => (this.db === undefined ? undefined : this.messageBefore(threadId, messageId, beforePosition)),
        boundaryPosition: firstPosition,
      })
    }
    return window
  }

  /** Covering primary-key scan for a sparse window's row positions, called only when an overlay applies an alias. */
  private messagePositions(threadId: string, firstPosition: number, lastPosition: number): number[] {
    return this.statement('SELECT position FROM messages WHERE thread_id = ? AND position BETWEEN ? AND ? ORDER BY position')
      .all(threadId, firstPosition, lastPosition)
      .map(row => Number(row.position))
  }

  /** Oldest row for `messageId` strictly before `beforePosition`, reading at most 1 row via `messages_thread_message`. */
  private messageBefore(threadId: string, messageId: string, beforePosition: number): AgentMessage | undefined {
    // `messages_thread_message (thread_id, message_id)` is ordered by insertion rowid (= ascending position), so the
    // very first row is the oldest: checking its position in JS reads at most 1 row even with thousands of duplicates.
    const row = this.statement('SELECT * FROM messages WHERE thread_id = ? AND message_id = ? LIMIT 1')
      .get(threadId, messageId)
    return row !== undefined && Number(row.position) < beforePosition ? messageOf(row) : undefined
  }

  /** The newest surviving message position and ID strictly before `beforePosition`, skipping `deletedIds`. */
  lastPositionEntryBefore(threadId: string, beforePosition: number, deletedIds?: ReadonlySet<string>): WindowFloorEntry {
    if (!deletedIds || deletedIds.size === 0) {
      const row = this.statement('SELECT position, message_id FROM messages WHERE thread_id = ? AND position < ? ORDER BY position DESC LIMIT 1')
        .get(threadId, beforePosition)
      return row === undefined ? { position: -1, messageId: null } : { position: Number(row.position), messageId: String(row.message_id) }
    }
    if (deletedIds.size === 1) {
      const [only] = deletedIds
      const row = this.statement('SELECT position, message_id FROM messages WHERE thread_id = ? AND position < ? AND message_id != ? ORDER BY position DESC LIMIT 1')
        .get(threadId, beforePosition, only!)
      return row === undefined ? { position: -1, messageId: null } : { position: Number(row.position), messageId: String(row.message_id) }
    }
    const row = this.statement('SELECT position, message_id FROM messages WHERE thread_id = ? AND position < ? AND message_id NOT IN (SELECT value FROM json_each(?)) ORDER BY position DESC LIMIT 1')
      .get(threadId, beforePosition, JSON.stringify([...deletedIds]))
    return row === undefined ? { position: -1, messageId: null } : { position: Number(row.position), messageId: String(row.message_id) }
  }

  /** The newest surviving message position strictly before `beforePosition`, skipping `deletedIds`, or -1 when none exists. */
  lastPositionBefore(threadId: string, beforePosition: number, deletedIds?: ReadonlySet<string>): number {
    return this.lastPositionEntryBefore(threadId, beforePosition, deletedIds).position
  }

  /** Forward positions for automation; this never moves a pane's backwards history window. */
  readForwardMessages(threadId: string, afterPosition: number | undefined, limit: number): { messages: { message: AgentMessage; position: number }[]; earlierAvailable: boolean; hasMore: boolean } {
    const count = Math.max(1, Math.min(50, limit))
    const newest = afterPosition === undefined
    const rows = newest
      ? this.statement('SELECT * FROM messages WHERE thread_id = ? ORDER BY position DESC LIMIT ?').all(threadId, count + 1).reverse()
      : this.statement('SELECT * FROM messages WHERE thread_id = ? AND position > ? ORDER BY position LIMIT ?').all(threadId, afterPosition, count + 1)
    const hasMore = !newest && rows.length > count
    const page = newest ? rows.slice(-count) : rows.slice(0, count)
    return { messages: page.map(row => ({ message: messageOf(row), position: Number(row.position) })),
      earlierAvailable: (page[0] ? Number(page[0].position) : 0) > 0, hasMore }
  }

  /** Every message this thread holds, by ID and role, oldest first: what an adapter needs to recognise
   * a message the store already has without reading the words back out of it. */
  messageIdentities(threadId: string): { id: string; role: 'user' | 'assistant'; turnMessageId?: string }[] {
    return this.statement('SELECT message_id, role, turn_message_id FROM messages WHERE thread_id = ? ORDER BY position')
      .all(threadId).map(row => ({ id: String(row.message_id), role: String(row.role) as 'user' | 'assistant',
        ...(row.turn_message_id === null ? {} : { turnMessageId: String(row.turn_message_id) }) }))
  }

  /** One indexed message; identity repairs never read the whole transcript. */
  message(threadId: string, messageId: string): AgentMessage | undefined {
    const row = this.statement('SELECT * FROM messages WHERE thread_id = ? AND message_id = ?').get(threadId, messageId)
    return row === undefined ? undefined : messageOf(row)
  }

  /**
   * The messages the user sent before this one, oldest first, each with its turn's last reply with words: what the message
   * scrubber marks above a pane's window (ADR-0109). Only the start of each message and the start and end of each reply
   * are read, a page of the newest at a time: `next` is the message the next page is read before, absent once the page
   * reaches the first. A message the store does not hold has nothing before it.
   */
  promptsBefore(threadId: string, messageId: string, skip: ReadonlySet<string>): AgentThreadPrompts {
    const before = this.statement('SELECT position FROM messages WHERE thread_id = ? AND message_id = ? LIMIT 1').get(threadId, messageId)?.position
    if (before === null || before === undefined) return { prompts: [] }
    // Only the newest prompts an answer carries are read, so a longer history costs no more. The page is counted in the
    // messages the user's role sent, wake-ups among them, so where it starts says whether there is more.
    const start = this.statement(`SELECT position, message_id FROM messages WHERE thread_id = ? AND role = 'user' AND position < ? ORDER BY position DESC LIMIT 1 OFFSET ${THREAD_PROMPTS_MOST - 1}`).get(threadId, before)
    const from = start?.position ?? 0
    const whole = THREAD_PROMPT_REPLY_HEAD + THREAD_PROMPT_REPLY_TAIL
    const rows = this.statement(`SELECT role, message_id, created_at, attachments, substr(text, 1, CASE WHEN role = 'user' THEN ${THREAD_PROMPT_TEXT} ELSE ${whole} END) AS head,
      CASE WHEN role = 'assistant' AND length(text) > ${whole} THEN substr(text, -${THREAD_PROMPT_REPLY_TAIL * 2}) END AS tail
      FROM messages WHERE thread_id = ? AND position >= ? AND position < ? AND (role = 'user' OR trim(text, char(32, 9, 10, 11, 12, 13)) <> '') ORDER BY position`).all(threadId, from, before)
    const prompts: { -readonly [K in keyof AgentThreadPrompt]: AgentThreadPrompt[K] }[] = []
    let current: typeof prompts[number] | undefined
    for (const row of rows) {
      const id = String(row.message_id)
      if (row.role === 'user') {
        // A wake-up is Sotto's and starts a turn of its own, so what answers it is no prompt's reply.
        if (skip.has(id)) { current = undefined; continue }
        const attached = row.attachments === null || row.attachments === undefined ? 0 : (JSON.parse(String(row.attachments)) as unknown[]).length
        current = { id, createdAt: String(row.created_at), text: clipText(String(row.head), THREAD_PROMPT_TEXT), ...(attached > 0 ? { attachments: Math.min(attached, 1000) } : {}) }
        prompts.push(current)
      } else if (current) {
        const tail = row.tail === null || row.tail === undefined ? null : String(row.tail)
        // A reply of space alone is no reply with words, whatever kind of space the store's own trim leaves.
        if (tail !== null || String(row.head).trim().length > 0) current.reply = { id, text: promptReplyText(String(row.head), tail) }
      }
    }
    return { prompts, ...(start !== undefined && Number(from) > 0 ? { next: String(start.message_id) } : {}) }
  }

  /**
   * The threads whose messages hold `query`, for Search threads (Zach's picks of November 19, 2026): the user's messages
   * and the agents' replies, never a wake-up, matched as SQLite's LIKE matches, ignoring the case of ASCII letters. The
   * newest matches lead, at most `THREAD_WORDS_MOST` threads, each with a quote of its newest matching message and how many
   * others match. Every message is read once, about 0.1 s on the owner's 76,000 (November 19, 2026), so it runs on the
   * store worker; only the quotes' stretches leave the store.
   */
  threadWords(query: string): AgentThreadWords {
    const needle = threadWordsQuery(query)
    if (needle === '') return { found: [] }
    const pattern = `%${needle.replace(/[\\%_]/gu, mark => `\\${mark}`)}%`
    // The matching messages are read in one pass over the table first: grouped as it is read, SQLite walks the threads'
    // index instead, which took the owner's store twice as long (November 19, 2026, 114 ms against 51 ms).
    const threads = this.statement(`WITH hits AS MATERIALIZED (SELECT m.thread_id, m.message_id, m.position, m.created_at FROM messages m
        WHERE m.role IN ('user', 'assistant') AND m.text LIKE ? ESCAPE '\\')
      SELECT g.thread_id AS thread_id, g.hits AS hits, g.last AS last FROM (
        SELECT h.thread_id AS thread_id, COUNT(*) AS hits, MAX(h.position) AS last FROM hits h
          WHERE NOT EXISTS (SELECT 1 FROM wake_ups w WHERE w.thread_id = h.thread_id AND w.message_id = h.message_id)
          GROUP BY h.thread_id) g
      -- A thread's newest match is its last in the conversation, the one it quotes, and threads are ordered by when that was said.
      JOIN messages n ON n.thread_id = g.thread_id AND n.position = g.last
      ORDER BY n.created_at DESC LIMIT ${THREAD_WORDS_MOST}`).all(pattern)
    const stretch = THREAD_WORDS_BEFORE + THREAD_WORDS_QUOTE + 1
    const from = `max(0, instr(lower(text), lower($needle)) - 1 - ${THREAD_WORDS_BEFORE})`
    const newest = this.statement(`SELECT role, message_id, length(text) AS size, ${from} AS start, substr(text, ${from} + 1, ${stretch}) AS stretch
      FROM messages WHERE thread_id = $thread AND position = $position`)
    const found: ThreadWordMatch[] = []
    for (const thread of threads) {
      const threadId = String(thread.thread_id)
      const hit = newest.get({ needle, thread: threadId, position: Number(thread.last) })
      if (!hit) continue
      const start = Number(hit.start)
      found.push({ threadId, messageId: String(hit.message_id), role: hit.role === 'user' ? 'user' : 'assistant',
        quote: threadWordQuote(String(hit.stretch ?? ''), start, start + stretch >= Number(hit.size)), more: Math.min(THREAD_WORDS_MORE, Math.max(0, Number(thread.hits) - 1)) })
    }
    return { found }
  }

  /** How many turns run from this message to the newest, counting its own, or undefined when the store does not hold it. */
  turnsFrom(threadId: string, messageId: string): number | undefined {
    const at = this.statement('SELECT position FROM messages WHERE thread_id = ? AND message_id = ? LIMIT 1').get(threadId, messageId)?.position
    if (at === null || at === undefined) return undefined
    return Number(this.statement(`SELECT COUNT(*) AS turns FROM messages WHERE thread_id = ? AND role = 'user' AND position >= ?`).get(threadId, at)!.turns)
  }

  /** Whether the thread holds this message: one indexed lookup, never a read of the thread. */
  hasMessage(threadId: string, messageId: string): boolean {
    return this.statement('SELECT 1 AS found FROM messages WHERE thread_id = ? AND message_id = ? LIMIT 1').get(threadId, messageId) !== undefined
  }

  /** Exact user-message evidence, including an event whose words were removed or rewound. */
  hasRecordedUserMessage(threadId: string, messageId: string): boolean {
    return this.statement(`SELECT 1 FROM events WHERE thread_id = ? AND kind IN ('message-added', 'message-replaced')
      AND json_extract(payload, '$.message.id') = ? AND json_extract(payload, '$.message.role') = 'user' LIMIT 1`)
      .get(threadId, messageId) !== undefined
  }

  /** One text-free event scan for a bounded recovery batch, including redacted and rewound messages. */
  recordedUserMessages(identities: readonly RecordedUserMessageIdentity[]): RecordedUserMessageIdentity[] {
    if (identities.length > RECORDED_USER_MESSAGES_MAX) throw new RangeError('Too many message identities')
    if (identities.length === 0) return []
    return this.statement(`WITH requested(thread_id,message_id) AS (VALUES ${identities.map(() => '(?,?)').join(',')})
      SELECT DISTINCT thread_id,json_extract(payload,'$.message.id') AS message_id FROM events
      WHERE thread_id IN (SELECT thread_id FROM requested) AND kind IN ('message-added','message-replaced')
        AND json_extract(payload,'$.message.role')='user'
        AND (thread_id,json_extract(payload,'$.message.id')) IN (SELECT thread_id,message_id FROM requested)
      ORDER BY thread_id,message_id`)
      .all(...identities.flatMap(identity => [identity.threadId, identity.messageId]))
      .map(row => ({ threadId: String(row.thread_id), messageId: String(row.message_id) }))
  }

  messageCount(threadId: string): number {
    return Number(this.statement('SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?').get(threadId)!.count)
  }

  /** The sidebar's facts about a thread, taken from the projection rather than from its history. */
  summary(threadId: string): AgentThreadSummary {
    return summaryOf(this.summaryMessages(threadId))
  }

  /** What a summary is made from: how many messages the thread holds, and its newest user and assistant messages. */
  summaryMessages(threadId: string): ThreadSummaryMessages {
    const count = this.messageCount(threadId)
    const newest = (role: 'user' | 'assistant'): AgentMessage | undefined => {
      const row = this.statement('SELECT * FROM messages WHERE thread_id = ? AND role = ? ORDER BY position DESC LIMIT 1').get(threadId, role)
      return row === undefined ? undefined : messageOf(row)
    }
    return { count, user: newest('user'), assistant: newest('assistant') }
  }

  /** Everything after `seq`, in the order it was written. */
  eventsAfter(seq: number, threadId?: string, limit = -1, excludedThreadIds: readonly string[] = []): StoredThreadEvent[] {
    // Visibility belongs before LIMIT so hidden history cannot exhaust a client's catch-up page.
    const exclusion = excludedThreadIds.length ? ' AND thread_id NOT IN (SELECT value FROM json_each(?))' : ''
    const excluded = excludedThreadIds.length ? [JSON.stringify(excludedThreadIds)] : []
    const rows = threadId === undefined
      ? this.statement(`SELECT seq, thread_id, payload FROM events WHERE seq > ?${exclusion} ORDER BY seq LIMIT ?`).all(seq, ...excluded, limit)
      : this.statement(`SELECT seq, thread_id, payload FROM events WHERE seq > ? AND thread_id = ?${exclusion} ORDER BY seq LIMIT ?`).all(seq, threadId, ...excluded, limit)
    return rows.map(row => ({ seq: Number(row.seq), threadId: String(row.thread_id), event: JSON.parse(String(row.payload)) as ThreadEvent }))
  }

  latestSeq(): number {
    const row = this.statement('SELECT MAX(seq) AS seq FROM events').get()
    return row?.seq === null || row?.seq === undefined ? 0 : Number(row.seq)
  }

  /** Drops one thread's projection and takes the words out of its log, leaving only that it happened. */
  forget(threadId: string): void {
    this.forgetMany([threadId])
  }

  /**
   * The same for several threads at once, as clearing settled threads asks (ADR-0140): one transaction, one commit that
   * waits for the disk, and one scrub, however many threads go.
   */
  forgetMany(threadIds: readonly string[], receipt?: EventWriteReceipt): void {
    const ids = [...new Set(threadIds)]
    if (!ids.length) return
    flushedCommits(this.requireWritable(), () => this.forgetFlushed(ids, receipt))
  }

  private forgetFlushed(threadIds: readonly string[], receipt?: EventWriteReceipt): void {
    const db = this.requireWritable()
    const hashes = threadIds.flatMap(threadId => this.activityIdentityHashes(threadId))
    db.exec('BEGIN IMMEDIATE')
    try {
      const anonRuns = this.statement('SELECT DISTINCT run_id FROM event_write_receipts WHERE anonymized = 1')
        .all().map(row => String(row.run_id))
      for (const threadId of threadIds) {
        this.statement('DELETE FROM messages WHERE thread_id = ?').run(threadId)
        this.statement('DELETE FROM activities WHERE thread_id = ?').run(threadId)
        this.statement('DELETE FROM activity_epochs WHERE thread_id = ?').run(threadId)
        this.statement('DELETE FROM visuals WHERE thread_id = ?').run(threadId)
        this.statement('DELETE FROM wake_ups WHERE thread_id = ?').run(threadId)
        this.statement("UPDATE OR IGNORE event_write_receipts SET thread_id = '' WHERE thread_id = ? AND anonymized = 0 AND detail > 0").run(threadId)
        this.statement('DELETE FROM event_write_receipts WHERE thread_id = ? AND anonymized = 0').run(threadId)
        for (const runId of anonRuns) {
          const anonThread = anonReceiptThread(runId, threadId)
          this.statement("UPDATE OR IGNORE event_write_receipts SET thread_id = '', anonymized = 0 WHERE thread_id = ? AND run_id = ? AND anonymized = 1 AND detail > 0")
            .run(anonThread, runId)
          this.statement('DELETE FROM event_write_receipts WHERE thread_id = ? AND run_id = ? AND anonymized = 1')
            .run(anonThread, runId)
        }
        redactEvents(db, threadId)
      }
      for (const hash of hashes) this.statement('INSERT OR IGNORE INTO activity_redactions (identity_hash) VALUES (?)').run(hash)
      if (receipt !== undefined) {
        // Record a thread-free forget receipt (`thread_id = ''`) atomically inside the deletion transaction so crash
        // recovery distinguishes a committed forget (requiring only the scrub) from one that rolled back.
        this.statement("INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES ('', ?, ?)")
          .run(receipt.runId, receipt.writeId)
        this.recordWriteState(receipt)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const threadId of threadIds) {
      this.activityStates.delete(threadId)
      this.activityMetas.delete(threadId)
      this.visualCache.delete(threadId)
      this.wakeUpCache.delete(threadId)
      this.wakeUpAskCache.delete(threadId)
      this.hiddenWakeUpCache.delete(threadId)
    }
    for (const hash of hashes) this.activityRedactions.add(hash)
    this.redactionRevision++
    this.redactionChecks.clear()
    scrub(db)
    if (this.memory) this.forgetDurableReceipts(threadIds)
  }

  /**
   * Erases cleartext and salted receipts for `threadIds` left on the durable file when `forgetMany` runs in memory mode,
   * using a lightweight direct SQLite handle (skipping migrations) and retrying any interrupted WAL scrub on subsequent calls.
   */
  private forgetDurableReceipts(threadIds: readonly string[]): void {
    if (!this.memory || !existsSync(this.path)) return
    if (this.durableReceiptsClean && !this.durableScrubPending) return
    const existing = this.durableRedactions
    const db = existing !== undefined ? existing.connection() : new DatabaseSync(this.path, { timeout: this.busyTimeoutMs })
    try {
      const hasTable = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'event_write_receipts' LIMIT 1").get() !== undefined
      if (!hasTable) {
        this.durableReceiptsClean = true
        return
      }
      const anyThreadReceipts = db.prepare("SELECT 1 AS found FROM event_write_receipts WHERE thread_id != '' LIMIT 1").get() !== undefined
      if (!anyThreadReceipts) {
        if (this.durableScrubPending) {
          flushedCommits(db, () => {
            scrub(db)
            this.durableScrubPending = false
          })
        }
        this.durableReceiptsClean = true
        return
      }
      const anonRuns = db.prepare('SELECT DISTINCT run_id FROM event_write_receipts WHERE anonymized = 1')
        .all().map(row => String(row.run_id))
      let hasMatches = false
      const findClear = db.prepare('SELECT 1 AS found FROM event_write_receipts WHERE thread_id = ? AND anonymized = 0 LIMIT 1')
      const findAnon = db.prepare('SELECT 1 AS found FROM event_write_receipts WHERE thread_id = ? AND run_id = ? AND anonymized = 1 LIMIT 1')
      for (const threadId of threadIds) {
        if (findClear.get(threadId) !== undefined) { hasMatches = true; break }
        for (const runId of anonRuns) {
          if (findAnon.get(anonReceiptThread(runId, threadId), runId) !== undefined) { hasMatches = true; break }
        }
        if (hasMatches) break
      }
      if (!hasMatches) {
        if (this.durableScrubPending) {
          flushedCommits(db, () => {
            scrub(db)
            this.durableScrubPending = false
          })
        }
        return
      }
      flushedCommits(db, () => {
        db.exec('BEGIN IMMEDIATE')
        try {
          const moveClear = db.prepare("UPDATE OR IGNORE event_write_receipts SET thread_id = '' WHERE thread_id = ? AND anonymized = 0 AND detail > 0")
          const delClear = db.prepare('DELETE FROM event_write_receipts WHERE thread_id = ? AND anonymized = 0')
          const moveAnon = db.prepare("UPDATE OR IGNORE event_write_receipts SET thread_id = '', anonymized = 0 WHERE thread_id = ? AND run_id = ? AND anonymized = 1 AND detail > 0")
          const delAnon = db.prepare('DELETE FROM event_write_receipts WHERE thread_id = ? AND run_id = ? AND anonymized = 1')
          for (const threadId of threadIds) {
            moveClear.run(threadId)
            delClear.run(threadId)
            for (const runId of anonRuns) {
              const anonThread = anonReceiptThread(runId, threadId)
              moveAnon.run(anonThread, runId)
              delAnon.run(anonThread, runId)
            }
          }
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        // Mark the scrub pending before running it so a retry after a busy checkpoint still finishes the scrub.
        this.durableScrubPending = true
        scrub(db)
        this.durableScrubPending = false
      })
    } finally {
      if (existing === undefined) db.close()
    }
  }

  /** The same for every thread: what Keep local history turning off asks of the file. */
  redactAll(receipt?: EventWriteReceipt): void {
    flushedCommits(this.requireWritable(), () => this.redactAllFlushed(receipt))
  }

  private redactAllFlushed(receipt?: EventWriteReceipt): void {
    const db = this.requireWritable()
    // A release gate can keep dormant threads outside this runtime's privacy ownership.
    const threadIds = this.preserveThread ? this.statement("SELECT thread_id FROM events UNION SELECT thread_id FROM messages UNION SELECT thread_id FROM activities UNION SELECT thread_id FROM activity_epochs UNION SELECT thread_id FROM visuals UNION SELECT thread_id FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0").all().map(row => String(row.thread_id)) : undefined
    const selected = threadIds?.some(id => this.preserveThread!(id)) ? threadIds.filter(id => !this.preserveThread!(id)) : undefined
    const hashes = selected ? selected.flatMap(id => this.activityIdentityHashes(id)) : this.activityIdentityHashes()
    const anonymizeReceipts = (rows: readonly Record<string, unknown>[]): void => {
      for (const row of rows) {
        const tid = String(row.thread_id)
        const runId = String(row.run_id)
        const writeId = Number(row.write_id)
        const detail = Number(row.detail)
        this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id, detail, anonymized) VALUES (?, ?, ?, ?, 1)')
          .run(anonReceiptThread(runId, tid), runId, writeId, detail)
      }
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const hash of hashes) this.statement('INSERT OR IGNORE INTO activity_redactions (identity_hash) VALUES (?)').run(hash)
      if (selected) {
        // Anonymize every cleartext receipt (including preserved dormant threads) so zero cleartext thread IDs remain in
        // `event_write_receipts` after redaction while keeping dormant history rows intact and recovery outcomes readable.
        anonymizeReceipts(this.statement("SELECT thread_id, run_id, write_id, detail FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0").all())
        this.statement("DELETE FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0").run()
        for (const id of selected) {
          for (const table of ['messages', 'activities', 'activity_epochs', 'visuals']) this.statement('DELETE FROM ' + table + ' WHERE thread_id = ?').run(id)
          redactEvents(db, id)
        }
      } else {
        anonymizeReceipts(this.statement("SELECT thread_id, run_id, write_id, detail FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0").all())
        db.exec("DELETE FROM messages; DELETE FROM activities; DELETE FROM activity_epochs; DELETE FROM visuals; DELETE FROM event_write_receipts WHERE thread_id != '' AND anonymized = 0;")
        redactEvents(db)
      }
      // Keep `worker_write_state` and thread-free receipts (ephemeral runId + writeId only, never thread IDs or words),
      // and mark this redaction with detail = -1 so recovery never replays an earlier rolled-back forget over retained wake-ups.
      if (receipt !== undefined) {
        this.statement("INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id, detail) VALUES ('', ?, ?, -1)")
          .run(receipt.runId, receipt.writeId)
        this.recordWriteState(receipt)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    this.activityStates.clear()
    this.activityMetas.clear()
    this.visualCache.clear()
    for (const hash of hashes) this.activityRedactions.add(hash)
    this.redactionRevision++
    this.redactionChecks.clear()
    scrub(db)
  }

  /** The newest message the projection holds, and the newest user message: where a visual arriving now is drawn. */
  newestMessages(threadId: string): { messageId: string | null; userMessageId: string | null } {
    const newest = this.statement('SELECT message_id FROM messages WHERE thread_id = ? ORDER BY position DESC LIMIT 1').get(threadId)
    const user = this.statement("SELECT message_id FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position DESC LIMIT 1").get(threadId)
    return { messageId: newest === undefined ? null : String(newest.message_id), userMessageId: user === undefined ? null : String(user.message_id) }
  }

  /** A thread's visuals, oldest first. A row this version cannot read is left out rather than refusing the rest. */
  readVisuals(threadId: string): readonly StoredVisual[] {
    const held = this.visualCache.get(threadId)
    if (held) return held
    const visuals: StoredVisual[] = []
    for (const row of this.statement('SELECT visual_id, created_at, anchor_message_id, anchor_user_message_id, payload FROM visuals WHERE thread_id = ? ORDER BY seq').all(threadId)) {
      let payload: unknown
      try { payload = JSON.parse(String(row.payload)) } catch { continue }
      const visual = agentVisualSchema.safeParse(payload)
      if (!visual.success || visual.data.id !== String(row.visual_id)) continue
      visuals.push({ visual: visual.data, createdAt: String(row.created_at),
        anchorMessageId: row.anchor_message_id === null || row.anchor_message_id === undefined ? null : String(row.anchor_message_id),
        anchorUserMessageId: row.anchor_user_message_id === null || row.anchor_user_message_id === undefined ? null : String(row.anchor_user_message_id) })
    }
    this.visualCache.set(threadId, visuals)
    return visuals
  }

  /** The IDs of every message babysitting sent this thread as a wake-up. */
  wakeUps(threadId: string): ReadonlySet<string> {
    const held = this.wakeUpCache.get(threadId)
    if (held) return held
    const ids = new Set(this.statement('SELECT message_id FROM wake_ups WHERE thread_id = ?').all(threadId).map(row => String(row.message_id)))
    this.wakeUpCache.set(threadId, ids)
    return ids
  }

  /**
   * The requests each of this thread's Watcher wake-ups said waited on the user, by the wake-up's message ID
   * (ADR-0073). Identities alone; a row this build cannot read is left out.
   */
  wakeUpAsks(threadId: string): ReadonlyMap<string, readonly WatcherAsk[]> {
    const held = this.wakeUpAskCache.get(threadId)
    if (held) return held
    const asks = new Map<string, readonly WatcherAsk[]>()
    for (const row of this.statement('SELECT message_id, watcher_asks FROM wake_ups WHERE thread_id = ? AND watcher_asks IS NOT NULL').all(threadId)) {
      let parsed: ReturnType<typeof watcherAsksSchema.safeParse> | undefined
      try { parsed = watcherAsksSchema.safeParse(JSON.parse(String(row.watcher_asks))) } catch { /* Unreadable: left out. */ }
      if (parsed?.success && parsed.data.length) asks.set(String(row.message_id), parsed.data)
    }
    this.wakeUpAskCache.set(threadId, asks)
    return asks
  }

  /** The IDs of this thread's wake-ups that carried only delegation news, which no window or phone shows (ADR-0081). */
  hiddenWakeUps(threadId: string): ReadonlySet<string> {
    const held = this.hiddenWakeUpCache.get(threadId)
    if (held) return held
    const ids = new Set(this.statement('SELECT message_id FROM wake_ups WHERE thread_id = ? AND hidden = 1').all(threadId).map(row => String(row.message_id)))
    this.hiddenWakeUpCache.set(threadId, ids)
    return ids
  }

  /**
   * Keeps a wake-up's message ID with its thread, and, for a Watcher wake-up, the requests its news said waited on the
   * user; `hidden` marks one that carried only delegation news. Throws when the store refuses it.
   */
  addWakeUp(threadId: string, messageId: string, asks?: readonly WatcherAsk[], hidden = false, receipt?: EventWriteReceipt): void {
    const beforeHidden = hidden ? this.hiddenWakeUps(threadId) : undefined
    const needsHidden = hidden && !beforeHidden!.has(messageId)
    const before = this.wakeUps(threadId)
    const beforeAsks = asks?.length ? this.wakeUpAsks(threadId) : undefined
    const needsWakeUp = !before.has(messageId) || (beforeAsks !== undefined && !beforeAsks.has(messageId))
    if (!needsHidden && !needsWakeUp && receipt === undefined) return
    const writeRows = (): void => {
      if (needsHidden) {
        this.statement('INSERT INTO wake_ups (thread_id, message_id, hidden) VALUES (?, ?, 1) ON CONFLICT (thread_id, message_id) DO UPDATE SET hidden = 1').run(threadId, messageId)
      }
      if (needsWakeUp) {
        if (beforeAsks === undefined) this.statement('INSERT OR IGNORE INTO wake_ups (thread_id, message_id) VALUES (?, ?)').run(threadId, messageId)
        else this.statement('INSERT INTO wake_ups (thread_id, message_id, watcher_asks) VALUES (?, ?, ?) ON CONFLICT (thread_id, message_id) DO UPDATE SET watcher_asks = excluded.watcher_asks')
          .run(threadId, messageId, JSON.stringify(asks))
      }
    }
    if (receipt !== undefined || (needsHidden && needsWakeUp)) {
      const db = this.requireWritable()
      db.exec('BEGIN IMMEDIATE')
      try {
        writeRows()
        if (receipt !== undefined) {
          this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
            .run(threadId, receipt.runId, receipt.writeId)
          this.recordWriteState(receipt)
        }
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    } else {
      this.requireWritable()
      writeRows()
    }
    if (needsHidden) this.hiddenWakeUpCache.set(threadId, new Set([...beforeHidden!, messageId]))
    if (needsHidden || needsWakeUp) this.wakeUpCache.set(threadId, new Set([...before, messageId]))
    if (needsWakeUp && beforeAsks !== undefined) this.wakeUpAskCache.set(threadId, new Map([...beforeAsks, [messageId, [...asks!]]]))
  }

  /**
   * Keeps every one of these wake-up message IDs with its thread, with the asks of those that have them, in one
   * transaction. Throws when the store refuses them.
   */
  addWakeUps(threadId: string, messageIds: readonly string[], asks?: ReadonlyMap<string, readonly WatcherAsk[]>, hidden: readonly string[] = [], receipt?: EventWriteReceipt): void {
    const beforeHidden = hidden.length ? this.hiddenWakeUps(threadId) : undefined
    const addedHidden = hidden.length ? [...new Set(hidden)].filter(id => !beforeHidden!.has(id)) : []
    const before = this.wakeUps(threadId)
    const beforeAsks = asks?.size ? this.wakeUpAsks(threadId) : new Map<string, readonly WatcherAsk[]>()
    const added = [...new Set(messageIds)].filter(id => !before.has(id) || asks?.has(id) && !beforeAsks.has(id))
    if (!addedHidden.length && !added.length && receipt === undefined) return
    const db = this.requireWritable()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of addedHidden) {
        this.statement('INSERT INTO wake_ups (thread_id, message_id, hidden) VALUES (?, ?, 1) ON CONFLICT (thread_id, message_id) DO UPDATE SET hidden = 1').run(threadId, id)
      }
      for (const id of added) {
        const kept = asks?.get(id)
        if (kept?.length) this.statement('INSERT INTO wake_ups (thread_id, message_id, watcher_asks) VALUES (?, ?, ?) ON CONFLICT (thread_id, message_id) DO UPDATE SET watcher_asks = excluded.watcher_asks')
          .run(threadId, id, JSON.stringify(kept))
        else this.statement('INSERT OR IGNORE INTO wake_ups (thread_id, message_id) VALUES (?, ?)').run(threadId, id)
      }
      if (receipt !== undefined) {
        this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
          .run(threadId, receipt.runId, receipt.writeId)
        this.recordWriteState(receipt)
      }
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    if (addedHidden.length) this.hiddenWakeUpCache.set(threadId, new Set([...beforeHidden!, ...addedHidden]))
    if (addedHidden.length || added.length) this.wakeUpCache.set(threadId, new Set([...before, ...addedHidden, ...added]))
    if (added.length && asks?.size) this.wakeUpAskCache.set(threadId, new Map([...beforeAsks, ...added.flatMap(id => asks.get(id)?.length ? [[id, asks.get(id)!] as const] : [])]))
  }

  /** Keeps one visual with its thread. Throws when the store refuses it, so nothing is shown that was not kept. */
  addVisual(threadId: string, stored: StoredVisual, receipt?: EventWriteReceipt): void {
    const visual = agentVisualSchema.parse(stored.visual)
    const before = this.readVisuals(threadId)
    if (receipt !== undefined) {
      const db = this.requireWritable()
      db.exec('BEGIN IMMEDIATE')
      try {
        this.statement('INSERT INTO visuals (thread_id, visual_id, created_at, anchor_message_id, anchor_user_message_id, payload) VALUES (?, ?, ?, ?, ?, ?)')
          .run(threadId, visual.id, stored.createdAt, stored.anchorMessageId, stored.anchorUserMessageId, JSON.stringify(visual))
        this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id) VALUES (?, ?, ?)')
          .run(threadId, receipt.runId, receipt.writeId)
        this.recordWriteState(receipt)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    } else {
      this.requireWritable()
      this.statement('INSERT INTO visuals (thread_id, visual_id, created_at, anchor_message_id, anchor_user_message_id, payload) VALUES (?, ?, ?, ?, ?, ?)')
        .run(threadId, visual.id, stored.createdAt, stored.anchorMessageId, stored.anchorUserMessageId, JSON.stringify(visual))
    }
    this.visualCache.set(threadId, [...before, { ...stored, visual }])
  }

  /** Removes the visuals drawn in these turns, named by their user messages: a confirmed rewind took the turns back. */
  deleteVisualsForTurns(threadId: string, userMessageIds: readonly string[], receipt?: EventWriteReceipt): number {
    const doomed = new Set(userMessageIds)
    const before = this.readVisuals(threadId)
    const removed = before.filter(stored => stored.anchorUserMessageId !== null && doomed.has(stored.anchorUserMessageId))
    if (removed.length === 0 && receipt === undefined) return 0
    const db = this.requireWritable()
    const run = (): void => {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const stored of removed) this.statement('DELETE FROM visuals WHERE thread_id = ? AND visual_id = ?').run(threadId, stored.visual.id)
        if (receipt !== undefined) {
          // Encode `removed.length + 1` (>= 1) so committed zero-removal deletes stay distinguishable from absent receipts after forget/redaction.
          this.statement('INSERT OR IGNORE INTO event_write_receipts (thread_id, run_id, write_id, detail) VALUES (?, ?, ?, ?)')
            .run(threadId, receipt.runId, receipt.writeId, removed.length + 1)
          this.recordWriteState(receipt)
        }
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    }
    if (removed.length > 0) flushedCommits(db, run)
    else run()
    if (removed.length > 0) this.visualCache.set(threadId, before.filter(stored => !removed.includes(stored)))
    return removed.length
  }

  /**
   * This thread's history is now exactly these messages: a rewind the provider confirmed, or the
   * one-time move of a thread out of `workspace.json`. One transaction, so a failure leaves the
   * thread as it was. Its reset waits for the disk (`appendMany`), so a power cut cannot bring back what it replaced.
   */
  replaceThreadMessages(threadId: string, messages: readonly AgentMessage[], historyEpoch?: string): void {
    this.appendMany(threadId, replacementEvents(messages, historyEpoch))
  }

  /** Runs a flushed WAL truncate checkpoint and VACUUM: what crash recovery finishes when a committed forget's scrub was interrupted. */
  scrubLog(): void {
    const db = this.requireWritable()
    flushedCommits(db, () => { scrub(db) })
  }

  /** Runs `work` with its commits waiting for the disk (`flushedCommits`), for a caller outside the store. */
  flushed<T>(work: () => T): T { return flushedCommits(this.requireWritable(), work) }

  /** Rebuilds every projection from the log; the log is the record, the projection only reads faster. */
  rebuild(): void { rebuildProjection(this.requireWritable()) }

  private requireWritable(): DatabaseSync {
    const db = this.requireOpen()
    if (this.mainWritePending) this.ensureMainWritable()
    return db
  }

  private requireOpen(): DatabaseSync {
    if (this.db === undefined) throw new Error('Thread store is not open')
    return this.db
  }
}

function applyEvent(db: DatabaseSync, threadId: string, event: ThreadEvent,
  prepare: (sql: string) => StatementSync = sql => db.prepare(sql)): void {
  switch (event.kind) {
    case 'message-added': {
      const row = prepare('SELECT MAX(position) AS last FROM messages WHERE thread_id = ?').get(threadId)
      const position = row?.last === null || row?.last === undefined ? 0 : Number(row.last) + 1
      const { message } = event
      prepare('INSERT INTO messages (thread_id, position, message_id, role, text, created_at, command_id, attachments, watcher_own_change, watcher_observed_changes, turn_message_id, provider_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(threadId, position, message.id, message.role, message.text, message.createdAt,
          message.commandId ?? null, message.attachments === undefined ? null : JSON.stringify(message.attachments),
          message.watcherOwnChange === undefined ? null : JSON.stringify(message.watcherOwnChange),
          message.watcherObservedChanges === undefined ? null : JSON.stringify(message.watcherObservedChanges), message.turnMessageId ?? null,
          message.providerError === true ? 1 : null)
      return
    }
    case 'message-text-appended':
      prepare('UPDATE messages SET text = text || ? WHERE thread_id = ? AND message_id = ?')
        .run(event.appendText, threadId, event.messageId)
      return
    case 'message-replaced': {
      const { message } = event
      // Native history has no Sotto mark. An omitted field must not erase history-owned observation.
      prepare('UPDATE messages SET role = ?, text = ?, created_at = ?, command_id = ?, attachments = ?, watcher_own_change = COALESCE(?, watcher_own_change), watcher_observed_changes = COALESCE(?, watcher_observed_changes), turn_message_id = COALESCE(turn_message_id, ?), provider_error = COALESCE(?, provider_error) WHERE thread_id = ? AND message_id = ?')
        .run(message.role, message.text, message.createdAt, message.commandId ?? null,
          message.attachments === undefined ? null : JSON.stringify(message.attachments),
          message.watcherOwnChange === undefined ? null : JSON.stringify(message.watcherOwnChange),
          message.watcherObservedChanges === undefined ? null : JSON.stringify(message.watcherObservedChanges), message.turnMessageId ?? null,
          message.providerError === true ? 1 : null, threadId, message.id)
      return
    }
    case 'message-aliased': {
      const read = (id: string) => prepare('SELECT * FROM messages WHERE thread_id = ? AND message_id = ?').get(threadId, id)
      const duplicate = read(event.messageId), canonical = read(event.canonicalId)
      if (event.messageId !== event.canonicalId && duplicate && canonical && sameMessageContent(messageOf(duplicate), messageOf(canonical))) {
        prepare('DELETE FROM messages WHERE thread_id = ? AND message_id = ?').run(threadId, event.messageId)
      }
      return
    }
    case 'messages-reset':
      prepare('DELETE FROM messages WHERE thread_id = ?').run(threadId)
      return
    case 'answer-given':
      return
  }
}

/** What is left of a message event once its words are taken out: that it happened, and to which message. */
function redactedPayload(payload: string): string | undefined {
  let event: ThreadEvent
  try { event = JSON.parse(payload) as ThreadEvent } catch { return undefined }
  switch (event.kind) {
    case 'message-added':
    case 'message-replaced':
      return JSON.stringify({ kind: event.kind, at: event.at, redacted: true,
        message: { id: event.message.id, role: event.message.role, createdAt: event.message.createdAt, text: '' } })
    case 'message-text-appended':
      return JSON.stringify({ kind: event.kind, at: event.at, redacted: true, messageId: event.messageId, appendText: '' })
    case 'answer-given':
      // Option IDs can be the provider's labels, so they are words too.
      return JSON.stringify({ ...event, questionOptionIds: undefined, answer: '' })
    default:
      return undefined
  }
}

/**
 * Redaction is not finished while the words are still in a freed page or in the write-ahead log. The
 * checkpoint folds the log into the file and the vacuum rewrites it, so what was taken out is gone.
 */
function scrub(db: DatabaseSync): void {
  // A checkpoint that found the log busy folded none of it: the redaction has not finished, and is retried as a failure.
  if (Number(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy ?? 0) !== 0) throw new Error('The history log could not be cleared')
  db.exec('VACUUM')
}

function redactEvents(db: DatabaseSync, threadId?: string): void {
  const rows = threadId === undefined
    ? db.prepare('SELECT seq, payload FROM events').all()
    : db.prepare('SELECT seq, payload FROM events WHERE thread_id = ?').all(threadId)
  const update = db.prepare('UPDATE events SET payload = ? WHERE seq = ?')
  for (const row of rows) {
    const payload = redactedPayload(String(row.payload))
    if (payload !== undefined) update.run(payload, Number(row.seq))
  }
}

function rebuildProjection(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DELETE FROM messages')
    for (const row of db.prepare('SELECT thread_id, payload FROM events ORDER BY seq').all()) {
      let event: ThreadEvent
      try { event = JSON.parse(String(row.payload)) as ThreadEvent } catch { continue }
      // Words that were taken out stay out: a redacted event is history's shape, not a message to draw.
      if ('redacted' in event && event.redacted) continue
      applyEvent(db, String(row.thread_id), event)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** One activity row as a record, checked against the identity it was stored under. */
function storedActivity(row: Record<string, unknown>): AgentActivity {
  const activity = agentActivitySchema.parse(JSON.parse(String(row.payload)))
  if (activity.id !== row.activity_id) throw new Error('Stored activity identity does not match its record')
  return activity
}

function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row === undefined ? undefined : String(row.value)
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

/** Whether a batch resets a thread's messages, which takes out what came before. */
function resets(events: readonly ThreadEvent[]): boolean { return events.some(event => event.kind === 'messages-reset') }

/** The memory store's pattern: each pending migration in its own transaction, checked inside it. */
export function prepareThreadDatabase(db: DatabaseSync): void {
  // A save does not wait for the disk (`SAVE_SYNCHRONOUS`); what the user takes out does (`flushedCommits`).
  // `secure_delete` overwrites a deleted row rather than leaving its text in a freed page.
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=${SAVE_SYNCHRONOUS}; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;`)
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, appliedAt TEXT NOT NULL)')
  for (const migration of migrations) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (!db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(migration.version)) {
        db.exec(migration.sql)
        db.prepare('INSERT INTO schema_migrations(version, appliedAt) VALUES (?, ?)').run(migration.version, new Date().toISOString())
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
