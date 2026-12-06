import { isThreadProviderConnected, type AgentHostSnapshot, type AgentThread } from '../../shared/agents'
import { threadsReplacedSince } from '../../shared/threadListPatches'
import type { WatcherThreadTarget } from '../../shared/watcher'
import type { WatcherRemoteHosts } from '../../shared/watcherHost'
import type { HostThreadsChange, HostThreadsView } from './control'
import { targetKey } from './watcherEvidence'

/**
 * Every host's threads as Watcher reads them, without a walk of every thread on every update (ADR-0016, #925 step 5).
 *
 * Watcher's passes read one snapshot of every host: this computer's host snapshot, then each paired host's in the order
 * the hosts are listed, each thread marked with whether its host and provider are connected. Building that list made a
 * new record of every thread of every host on every update. Here the list is built only when something reads it whole,
 * and a pass that reads only some threads looks them up instead: this computer's by the coordinator's index of its host
 * snapshot, a paired host's by an index of the list it pushed, made once for each push. Each thread's marked record is
 * made once for its record and its connection, so a look-up and the list hand out the same record.
 *
 * It also keeps which threads the list held at Watcher's last wake-up pass (`takeChanges`): this computer's from each
 * change the coordinator takes in, a paired host's from each push, so a pass can tell a thread that has just appeared
 * without reading every thread. From the same changes it keeps which threads a look-up may now find otherwise
 * (`touchedSince`), so a pass keeps what it looked up the pass before and looks up only the threads that changed (#1248).
 */

/** One thread's first entry in a frozen list, with its position. */
interface IndexedThread {
  readonly thread: AgentThread
  readonly at: number
}
/** Immutable structural metadata of a frozen thread list shared across in-place patched snapshots with zero map copies. */
interface ListIndexStructure {
  /** Base map of thread ID -> first index in the frozen list. */
  readonly positionById: ReadonlyMap<string, number>
  /** Watcher's current conversations (kind `watcher`), in list order. */
  readonly watchers: readonly string[]
  /** The threads each thread delegated to (ADR-0081), by its ID, in list order. */
  readonly children: ReadonlyMap<string, readonly string[]>
  /** The host IDs the threads name, `undefined` for a thread that names none. */
  readonly hostIds: ReadonlySet<string | undefined>
  /** Thread IDs appearing more than once in this list, so O(K) patching falls back only when a duplicate ID is touched. */
  readonly duplicateIds: ReadonlySet<string>
}
/** A thread list's threads by ID, the first a search finds, with where each is and what Watcher looks up among them. */
interface ListIndex {
  readonly structure: ListIndexStructure
  /** Look up the first entry for `id` in O(1). */
  get(id: string): IndexedThread | undefined
  readonly watchers: readonly string[]
  readonly children: ReadonlyMap<string, readonly string[]>
  readonly hostIds: ReadonlySet<string | undefined>
  readonly duplicateIds: ReadonlySet<string>
}
const EMPTY_DUPLICATE_IDS: ReadonlySet<string> = new Set()
function makeListIndex(threads: readonly AgentThread[], structure: ListIndexStructure): ListIndex {
  const { positionById, watchers, children, hostIds, duplicateIds } = structure
  return {
    structure,
    get: id => {
      const at = positionById.get(id)
      return at === undefined ? undefined : { thread: threads[at]!, at }
    },
    watchers,
    children,
    hostIds,
    duplicateIds,
  }
}
/**
 * Indexes of frozen thread lists only: a frozen list can never change, so its index stays true. A paired host's list as
 * the router hands it to Watcher is frozen for each push; any other list is searched as it always was.
 */
const listIndexes = new WeakMap<readonly AgentThread[], ListIndex>()
/**
 * Weakly remembers up to `LAST_INDEXED_PER_HOST_MAX` recent frozen snapshots per `hostId` so standalone `threadsById()`
 * stays O(K) even when multiple snapshot streams share a `hostId` without retaining collected snapshots.
 */
const lastIndexedSnapshotByHost = new Map<string, WeakRef<AgentHostSnapshot>[]>()
const LAST_INDEXED_HOSTS_MAX = 64
const LAST_INDEXED_PER_HOST_MAX = 4
function rememberIndexedSnapshot(snapshot: AgentHostSnapshot): void {
  const hostId = snapshot.hostId
  if (!hostId) return
  let refs = lastIndexedSnapshotByHost.get(hostId)
  if (!refs) {
    if (lastIndexedSnapshotByHost.size >= LAST_INDEXED_HOSTS_MAX) {
      const oldest = lastIndexedSnapshotByHost.keys().next().value
      if (oldest !== undefined) lastIndexedSnapshotByHost.delete(oldest)
    }
    refs = []
    lastIndexedSnapshotByHost.set(hostId, refs)
  }
  const live: WeakRef<AgentHostSnapshot>[] = [new WeakRef(snapshot)]
  for (const ref of refs) {
    const held = ref.deref()
    if (held && held !== snapshot) {
      live.push(ref)
      if (live.length >= LAST_INDEXED_PER_HOST_MAX) break
    }
  }
  lastIndexedSnapshotByHost.set(hostId, live)
}
function findPatchedListIndex(snapshot: AgentHostSnapshot, previous?: AgentHostSnapshot): ListIndex | undefined {
  const tryPrior = (prior: AgentHostSnapshot | undefined): ListIndex | undefined => {
    if (!prior || !Object.isFrozen(prior.threads)) return undefined
    const prevIndex = listIndexes.get(prior.threads)
    const replaced = prevIndex ? threadsReplacedSince(snapshot, prior) : undefined
    return prevIndex && replaced !== undefined ? patchListIndex(prior.threads, prevIndex, snapshot.threads, replaced) : undefined
  }
  const fromPrevious = tryPrior(previous)
  if (fromPrevious) return fromPrevious
  const hostId = snapshot.hostId
  if (!hostId) return undefined
  const refs = lastIndexedSnapshotByHost.get(hostId)
  if (!refs) return undefined
  for (const ref of refs) {
    const candidate = ref.deref()
    if (!candidate || candidate === previous) continue
    const patched = tryPrior(candidate)
    if (patched) return patched
  }
  return undefined
}
function listIndex(threads: readonly AgentThread[]): ListIndex | undefined {
  if (!Object.isFrozen(threads)) return undefined
  let index = listIndexes.get(threads)
  if (index) return index
  const positionById = new Map<string, number>(), watchers: string[] = [], children = new Map<string, string[]>(), hostIds = new Set<string | undefined>()
  let duplicateIds: Set<string> | undefined
  threads.forEach((thread, at) => {
    hostIds.add(thread.hostId)
    if (positionById.has(thread.id)) { (duplicateIds ??= new Set()).add(thread.id); return }
    positionById.set(thread.id, at)
    if (thread.kind === 'watcher') watchers.push(thread.id)
    if (thread.delegatedBy !== undefined) { const siblings = children.get(thread.delegatedBy); if (siblings) siblings.push(thread.id); else children.set(thread.delegatedBy, [thread.id]) }
  })
  index = makeListIndex(threads, { positionById, watchers, children, hostIds, duplicateIds: duplicateIds ?? EMPTY_DUPLICATE_IDS })
  listIndexes.set(threads, index)
  return index
}
/**
 * Builds an O(K) patched `ListIndex` from `prevIndex` when `nextThreads` was made from `prevThreads` in place
 * (`replaced`) and every replaced position preserves `id`, Watcher kind, delegator, and `hostId` (and does not touch
 * a duplicated ID). Shares `prevIndex.structure` directly with zero map copies regardless of how many distinct
 * threads rotate through updates.
 */
function patchListIndex(
  prevThreads: readonly AgentThread[],
  prevIndex: ListIndex,
  nextThreads: readonly AgentThread[],
  replaced: ReadonlySet<number>,
): ListIndex | undefined {
  if (nextThreads.length !== prevThreads.length) return undefined
  if (replaced.size === 0) return prevIndex
  let anyChanged = false
  for (const at of replaced) {
    if (at < 0 || at >= nextThreads.length) return undefined
    const before = prevThreads[at], after = nextThreads[at]
    if (!before || !after) return undefined
    if (before === after) continue
    anyChanged = true
    if (before.id !== after.id
      || prevIndex.duplicateIds.has(before.id)
      || (before.kind === 'watcher') !== (after.kind === 'watcher')
      || before.delegatedBy !== after.delegatedBy
      || before.hostId !== after.hostId) return undefined
  }
  if (!anyChanged) return prevIndex
  return makeListIndex(nextThreads, prevIndex.structure)
}
/** Returns the `ListIndex` of `snapshot.threads`, deriving it in O(K) from `previous` (or a recent weak predecessor) when patched in place. */
function listIndexFor(snapshot: AgentHostSnapshot, previous?: AgentHostSnapshot): ListIndex | undefined {
  const threads = snapshot.threads
  if (!Object.isFrozen(threads)) return undefined
  const cached = listIndexes.get(threads)
  if (cached) { rememberIndexedSnapshot(snapshot); return cached }
  const patched = findPatchedListIndex(snapshot, previous)
  if (patched) {
    listIndexes.set(threads, patched)
    rememberIndexedSnapshot(snapshot)
    return patched
  }
  const built = listIndex(threads)
  if (built) rememberIndexedSnapshot(snapshot)
  return built
}
function hasForeignHost(hostIds: ReadonlySet<string | undefined>, expectedHostId: string, localId: string | undefined): boolean {
  for (const id of hostIds) if ((id ?? localId) !== expectedHostId) return true
  return false
}

/**
 * A host snapshot's threads by ID, the first a search finds for each: by the index of its list when the list is frozen,
 * otherwise by a map made once here, for a reader that looks up several threads of one snapshot.
 */
export function threadsById(snapshot: AgentHostSnapshot): Pick<ReadonlyMap<string, AgentThread>, 'get'> {
  const list = listIndexFor(snapshot)
  if (list) return { get: id => list.get(id)?.thread }
  const threads = new Map<string, AgentThread>()
  for (const thread of snapshot.threads) if (!threads.has(thread.id)) threads.set(thread.id, thread)
  return threads
}
/** Whether Watcher's passes count a thread among the threads they look at: every thread but Watcher's own conversations. */
const listed = (thread: AgentThread | undefined): boolean => thread !== undefined && thread.kind !== 'watcher' && thread.kind !== 'watcher-history'

/**
 * Whether two snapshots of one host mark every thread connected or not alike (`markedThread`): the host's connection,
 * and which providers are connected, which a new list of providers often says again unchanged.
 */
function sameMarks(before: AgentHostSnapshot, after: AgentHostSnapshot): boolean {
  if (before.connected !== after.connected) return false
  if (before.providers === after.providers) return true
  if (!before.providers || !after.providers) return false
  const connected = (host: AgentHostSnapshot) => [...new Set(host.providers!.flatMap(provider => provider.connection === 'connected' ? [provider.id] : []))].sort().join('\n')
  return connected(before) === connected(after)
}
/** Each thread's record as the merged list carries it, made once for its record and its connection. */
const marked = new WeakMap<AgentThread, { readonly connected: boolean; readonly thread: AgentThread }>()
function markedThread(host: AgentHostSnapshot, thread: AgentThread): AgentThread {
  const connected = host.connected && isThreadProviderConnected(host, thread)
  const known = marked.get(thread)
  if (known?.connected === connected) return known.thread
  const made = { ...thread, clientConnected: connected }
  marked.set(thread, { connected, thread: made })
  return made
}

/** One host's part of the merged list. */
interface Part {
  readonly snapshot: AgentHostSnapshot
  /** The host's ID as its threads are keyed: this computer's host snapshot's own, or the paired host's. */
  readonly hostId: string | undefined
  /** This computer's threads by the coordinator's index, when the snapshot is the coordinator's. */
  readonly view?: HostThreadsView | undefined
  /** A paired host's threads by an index of its frozen list. */
  readonly list?: ListIndex | undefined
}

/** Look-ups into the merged snapshot, which find what a search of its list finds (`WatcherHosts.index`). */
export interface WatcherHostsIndex {
  /** A target's thread as the merged list carries it: the first whose ID and host, its own or the list's, are the target's. */
  thread(target: WatcherThreadTarget): AgentThread | undefined
  /** Where a target's thread is in the merged list, as a pair to compare: the host's place, then the thread's. */
  place(target: WatcherThreadTarget): readonly [number, number] | undefined
  /** Whether the merged list holds this target's thread and counts it among the threads it looks at. */
  holds(target: WatcherThreadTarget): boolean
  /** Watcher's current conversations on every host, as the merged list carries them, in its order. */
  watchers(): AgentThread[]
  /**
   * The IDs of the threads a target's thread delegated to, on its host, in no order: by the coordinator's index of who
   * delegated what on this computer and by the index of a paired host's frozen list, so finding the threads under the
   * watched threads reads no thread outside them (#925 step 5).
   */
  delegatedFrom(target: WatcherThreadTarget): Iterable<string>
}

export interface WatcherHostsReader {
  /** Look-ups into `snapshot`, the merged snapshot last handed out, or undefined when a look-up might not find what a search does. */
  index(snapshot: AgentHostSnapshot): WatcherHostsIndex | undefined
  /**
   * Each thread key whose place among the threads the merged list holds moved since the last call, with whether the list
   * held it then; undefined on the first call, when there is nothing to compare with.
   */
  takeChanges(snapshot: AgentHostSnapshot): ReadonlyMap<string, boolean> | undefined
  /**
   * What a look-up into `snapshot` may find otherwise than the same look-up found in the merged snapshot of the last
   * `takeChanges` (#1248), without moving what that measures from; undefined when any look-up may, as before the first.
   */
  touchedSince?(snapshot: AgentHostSnapshot): WatcherHostsTouched | undefined
}

/**
 * The look-ups that may have changed since Watcher's last wake-up pass. A look-up of any other thread finds the very record
 * and place it found then, so a pass keeps what it found and looks up only the threads that changed.
 */
export interface WatcherHostsTouched {
  /** The keys of the threads whose record or place in the merged list may differ. */
  readonly keys: ReadonlySet<string>
  /** Whether a thread may have come to name another as the thread that delegated it, or stopped (`delegatedFrom`). */
  readonly delegations: boolean
}

/** Compares two places in the merged list (`WatcherHostsIndex.place`). */
export const byPlace = (left: readonly [number, number], right: readonly [number, number]): number => left[0] - right[0] || left[1] - right[1]

export interface WatcherHostsSource {
  /** This computer's host snapshot, never copied. */
  local(): AgentHostSnapshot
  /** The coordinator's index of its host snapshot, or undefined for another snapshot. */
  localThreads(snapshot: AgentHostSnapshot): HostThreadsView | undefined
  remote(): WatcherRemoteHosts | undefined
}

export class WatcherHosts implements WatcherHostsReader {
  private built: { readonly key: readonly unknown[]; readonly parts: readonly Part[]; readonly snapshot: AgentHostSnapshot; readonly index: WatcherHostsIndex | undefined } | undefined
  /** The keys whose place in the merged list moved since the last `takeChanges`, with whether it held them then. */
  private readonly journal = new Map<string, boolean>()
  /** Whether `takeChanges` has been called, so there is a list to compare with. */
  private baseline = false
  /** This computer's host snapshot as the journal last followed it. */
  private local: AgentHostSnapshot | undefined
  /**
   * The earliest of this computer's host snapshots since the last `takeChanges` that a new one replaced without saying
   * what changed, compared with the one then held when `takeChanges` comes: once a pass, however many came between.
   */
  private unfollowed: AgentHostSnapshot | undefined
  /** Each paired host's snapshot as the journal last followed it. */
  private remotes = new Map<string, AgentHostSnapshot | undefined>()
  /** Most recently indexed snapshot per remote host so direct `owning()` calls stay O(K) without a merged `build()` pass. */
  private readonly lastIndexedRemote = new Map<string, AgentHostSnapshot>()
  /**
   * What look-ups may have changed since the last `takeChanges` (`touchedSince`): `whole` once every one may, as when a
   * thread moved in the list, which moves the places of the threads after it, or a host's connection or its providers,
   * which mark each of its threads, changed. Before the first `takeChanges` every look-up may.
   */
  private touched = { keys: new Set<string>(), delegations: false, whole: true }
  /** The coordinator's index of `local`, whose positions an accept of thread changes keeps while it is the same index. */
  private localView: HostThreadsView | undefined
  /** The paired hosts in the merged list's order at the last `takeChanges`: their places in it. */
  private hostOrder = ''

  constructor(private readonly source: WatcherHostsSource) {}

  /**
   * Every host's threads as one snapshot, as Watcher always read them. The same snapshot while nothing it is made from
   * changed. Its threads and projects are put together only when something reads them.
   */
  snapshot(): AgentHostSnapshot { return this.build().snapshot }

  index(snapshot: AgentHostSnapshot): WatcherHostsIndex | undefined {
    return this.built?.snapshot === snapshot ? this.built.index : undefined
  }

  /**
   * Like `index()`, except returns `undefined` when any host part has duplicate thread IDs so callers whose
   * legacy map semantics select the last duplicate row fall back to a scan while unique-ID snapshots stay O(1).
   */
  phoneIndex(snapshot: AgentHostSnapshot): WatcherHostsIndex | undefined {
    const built = this.built
    if (!built || built.snapshot !== snapshot || !built.index) return undefined
    for (let i = 0; i < built.parts.length; i++) {
      const part = built.parts[i]!
      if (i === 0 ? part.view?.duplicates === true : (part.list?.duplicateIds.size ?? 0) > 0) return undefined
    }
    return built.index
  }

  /**
   * A thread of the host that owns it, by its ID, as a search of that host's own snapshot finds it: the first with that
   * ID, whatever host it names. Undefined when the host is not known here.
   */
  owning(hostId: string, threadId: string, localId: string): AgentThread | undefined {
    if (hostId === localId) {
      const local = this.source.local(), view = this.source.localThreads(local)
      return view ? view.thread(threadId) : local.threads.find(thread => thread.id === threadId)
    }
    const snapshot = this.source.remote()?.snapshot(hostId)
    if (!snapshot) return undefined
    const previous = this.lastIndexedRemote.get(hostId)
      ?? this.built?.parts.find((part, index) => index > 0 && part.hostId === hostId)?.snapshot
      ?? this.remotes.get(hostId)
    const list = listIndexFor(snapshot, previous)
    if (list) this.lastIndexedRemote.set(hostId, snapshot)
    return list ? list.get(threadId)?.thread : snapshot.threads.find(thread => thread.id === threadId)
  }

  /**
   * This computer's host snapshot after the coordinator took something in: `changed` names what an accept of thread changes
   * changed, so the journal follows it without a walk; any other new snapshot is compared with the last thread by thread.
   */
  localChanged(snapshot: AgentHostSnapshot, changed: HostThreadsChange | undefined): void {
    if (!this.baseline || snapshot === this.local) { this.local = snapshot; this.localView = this.source.localThreads(snapshot); return }
    const from = this.local, fromView = this.localView
    this.local = snapshot
    const view = this.localView = this.source.localThreads(snapshot)
    if (!changed || changed.from !== from || !view || from.hostId !== snapshot.hostId) { this.unfollowed ??= from; return }
    const hostId = snapshot.hostId
    // The index the coordinator patched in place keeps every thread's position; one it built again may have moved them.
    if (view !== fromView || !sameMarks(from, snapshot)) this.touched.whole = true
    const follow = (id: string) => {
      const before = changed.previous.get(id), after = view.thread(id)
      // A thread shown again as the very record it was is found as it was.
      if (before !== after) for (const thread of [before, after]) if (thread) this.touched.keys.add(targetKey({ hostId: thread.hostId ?? hostId ?? '', threadId: id }))
      if (before?.delegatedBy !== after?.delegatedBy) this.touched.delegations = true
      if (listed(before) === listed(after)) return
      const keyed = (before && listed(before) ? before : after)!
      this.note(targetKey({ hostId: keyed.hostId ?? hostId ?? '', threadId: id }), listed(before))
    }
    for (const id of changed.previous.keys()) follow(id)
    for (const thread of changed.threads) if (!changed.previous.has(thread.id)) follow(thread.id)
  }

  takeChanges(snapshot: AgentHostSnapshot): ReadonlyMap<string, boolean> | undefined {
    const built = this.built
    if (built?.snapshot !== snapshot) return undefined
    const local = built.parts[0]!.snapshot
    const seen = new Set(built.parts.slice(1).map(part => part.hostId!))
    for (const hostId of [...this.lastIndexedRemote.keys()]) if (!seen.has(hostId)) this.lastIndexedRemote.delete(hostId)
    if (!this.baseline) {
      this.baseline = true
      this.local = local; this.unfollowed = undefined; this.localView = built.parts[0]!.view
      this.remotes = new Map(built.parts.slice(1).map(part => [part.hostId!, part.snapshot]))
      this.journal.clear(); this.untouched(built)
      return undefined
    }
    this.follow(built)
    for (const [hostId, before] of [...this.remotes]) if (!seen.has(hostId)) { this.compare(before, undefined, local.hostId); this.remotes.delete(hostId) }
    const changes = new Map(this.journal)
    this.journal.clear(); this.untouched(built)
    return changes
  }

  touchedSince(snapshot: AgentHostSnapshot): WatcherHostsTouched | undefined {
    const built = this.built
    if (!this.baseline || built?.snapshot !== snapshot) return undefined
    if (built.parts.slice(1).map(part => part.hostId).join('\n') !== this.hostOrder) return undefined
    this.follow(built)
    return this.touched.whole ? undefined : this.touched
  }

  /**
   * Brings the journal up to `built`: a snapshot of this computer's the coordinator did not hand over with what changed
   * (`localChanged`) is compared with the last followed, and each paired host's with its last, once each, whether a pass
   * or the edge check before it asks first.
   */
  private follow(built: NonNullable<WatcherHosts['built']>): void {
    const local = built.parts[0]!.snapshot
    if (local !== this.local) { this.unfollowed ??= this.local; this.local = local; this.localView = built.parts[0]!.view }
    if (this.unfollowed) { this.compare(this.unfollowed, local); this.unfollowed = undefined }
    for (let index = 1; index < built.parts.length; index++) {
      const part = built.parts[index]!
      const before = this.remotes.get(part.hostId!)
      if (before === part.snapshot) continue
      this.compare(before, part.snapshot, local.hostId)
      this.remotes.set(part.hostId!, part.snapshot)
    }
  }

  /** Every look-up stands as `built` has it: what `takeChanges` measures from. */
  private untouched(built: NonNullable<WatcherHosts['built']>): void {
    this.touched = { keys: new Set(), delegations: false, whole: false }
    this.hostOrder = built.parts.slice(1).map(part => part.hostId).join('\n')
  }

  /** Notes a key's place moving, keeping whether the list held it at the last pass if it already moved since. */
  private note(key: string, before: boolean): void { if (!this.journal.has(key)) this.journal.set(key, before) }

  /**
   * Notes every key whose place differs between two snapshots of one host, read thread by thread. `localId` keys a thread
   * that names no host by this computer's host snapshot's own, as the merged list does; this computer's own snapshots use
   * their own host ID.
   */
  private compare(before: AgentHostSnapshot | undefined, after: AgentHostSnapshot | undefined, localId?: string): void {
    if (before && after && this.comparePatched(before, after, localId)) return
    // Read once each: the keys the list holds, and each ID's first thread and its position, as a look-up finds them.
    const read = (snapshot: AgentHostSnapshot | undefined) => {
      const held = new Set<string>(), firsts = new Map<string, { readonly thread: AgentThread; readonly at: number }>()
      const hostId = localId ?? snapshot?.hostId
      let at = 0
      for (const thread of snapshot?.threads ?? []) {
        if (listed(thread)) held.add(targetKey({ hostId: thread.hostId ?? hostId ?? '', threadId: thread.id }))
        if (thread && !firsts.has(thread.id)) firsts.set(thread.id, { thread, at })
        at++
      }
      return { held, firsts, hostId }
    }
    const was = read(before), is = read(after)
    for (const key of was.held) if (!is.held.has(key)) this.note(key, true)
    for (const key of is.held) if (!was.held.has(key)) this.note(key, false)
    // What a look-up may find otherwise (`touchedSince`): a thread whose record, position or delegator differs, by its key.
    // A host's connection or providers mark each of its threads, and a thread that moved moves the places of others.
    if (!before || !after || before.hostId !== after.hostId || !sameMarks(before, after)) { this.touched.whole = true; return }
    const differ = (id: string, then: { thread: AgentThread; at: number } | undefined, now: { thread: AgentThread; at: number } | undefined) => {
      if (then?.thread === now?.thread && then?.at === now?.at) return
      if (then && now && then.at !== now.at) this.touched.whole = true
      if (then?.thread.delegatedBy !== now?.thread.delegatedBy) this.touched.delegations = true
      if (then) this.touched.keys.add(targetKey({ hostId: then.thread.hostId ?? was.hostId ?? '', threadId: id }))
      if (now) this.touched.keys.add(targetKey({ hostId: now.thread.hostId ?? is.hostId ?? '', threadId: id }))
    }
    for (const [id, then] of was.firsts) differ(id, then, is.firsts.get(id))
    for (const [id, now] of is.firsts) if (!was.firsts.has(id)) differ(id, undefined, now)
  }

  /**
   * O(K) fast path for `compare()` when `after` was built by replacing threads in place from `before`
   * (`threadsReplacedSince`) and both snapshots have unique IDs and matching fallback host ID.
   * Returns true if handled incrementally, or false to fall back to the full walk.
   */
  private comparePatched(before: AgentHostSnapshot, after: AgentHostSnapshot, localId?: string): boolean {
    const beforeHostId = localId ?? before.hostId
    const afterHostId = localId ?? after.hostId
    if (beforeHostId !== afterHostId || before.threads.length !== after.threads.length) return false
    const replaced = threadsReplacedSince(after, before)
    if (replaced === undefined) return false
    const beforeIndex = listIndex(before.threads)
    const afterIndex = listIndexFor(after, before)
    if (!beforeIndex || !afterIndex) return false
    for (const at of replaced) {
      if (at < 0 || at >= after.threads.length) return false
      const thenThread = before.threads[at], nowThread = after.threads[at]
      if (!thenThread || !nowThread || thenThread.id !== nowThread.id || beforeIndex.duplicateIds.has(thenThread.id)) return false
    }
    const hostId = beforeHostId ?? ''
    for (const at of replaced) {
      const thenThread = before.threads[at]!, nowThread = after.threads[at]!
      if (thenThread === nowThread) continue
      const wasKey = targetKey({ hostId: thenThread.hostId ?? hostId, threadId: thenThread.id })
      const isKey = targetKey({ hostId: nowThread.hostId ?? hostId, threadId: nowThread.id })
      const wasListed = listed(thenThread), isListed = listed(nowThread)
      if (wasKey === isKey) {
        if (wasListed !== isListed) this.note(wasKey, wasListed)
      } else {
        if (wasListed) this.note(wasKey, true)
        if (isListed) this.note(isKey, false)
      }
    }
    if (before.hostId !== after.hostId || !sameMarks(before, after)) { this.touched.whole = true; return true }
    for (const at of replaced) {
      const thenThread = before.threads[at]!, nowThread = after.threads[at]!
      if (thenThread === nowThread) continue
      if (thenThread.delegatedBy !== nowThread.delegatedBy) this.touched.delegations = true
      const wasKey = targetKey({ hostId: thenThread.hostId ?? hostId, threadId: thenThread.id })
      const isKey = targetKey({ hostId: nowThread.hostId ?? hostId, threadId: nowThread.id })
      this.touched.keys.add(wasKey)
      if (isKey !== wasKey) this.touched.keys.add(isKey)
    }
    return true
  }

  private build(): NonNullable<WatcherHosts['built']> {
    const local = this.source.local(), remote = this.source.remote(), localId = local.hostId
    const hosts = remote?.hosts() ?? []
    const others = hosts.map(host => ({ host, snapshot: localId !== undefined && host.hostId === localId ? local : remote!.snapshot(host.hostId) }))
    const key: unknown[] = [local, localId, this.source.localThreads(local)]
    for (const { host, snapshot } of others) key.push(host.hostId, snapshot)
    const built = this.built
    if (built && built.key.length === key.length && built.key.every((item, at) => item === key[at])) return built
    const parts: Part[] = [{ snapshot: local, hostId: localId, view: this.source.localThreads(local) }]
    let exact = parts[0]!.view !== undefined && !parts[0]!.view.foreign
    let prevParts: Map<string, AgentHostSnapshot> | undefined
    if (built && built.parts.length > 1) {
      prevParts = new Map()
      for (let index = 1; index < built.parts.length; index++) {
        const part = built.parts[index]!
        if (part.hostId !== undefined) prevParts.set(part.hostId, part.snapshot)
      }
    }
    const activeHosts = new Set<string>()
    for (const { host, snapshot } of others) {
      if (!snapshot) continue
      activeHosts.add(host.hostId)
      const previous = prevParts?.get(host.hostId) ?? this.lastIndexedRemote.get(host.hostId) ?? this.remotes.get(host.hostId)
      const list = snapshot === local ? undefined : listIndexFor(snapshot, previous)
      if (list) this.lastIndexedRemote.set(host.hostId, snapshot)
      // A paired host listed under this computer's ID, or whose threads name another host, is searched, never looked up.
      if (!list || hasForeignHost(list.hostIds, host.hostId, localId)) exact = false
      parts.push({ snapshot, hostId: host.hostId, list })
    }
    for (const hostId of [...this.lastIndexedRemote.keys()]) if (!activeHosts.has(hostId)) this.lastIndexedRemote.delete(hostId)
    const snapshot = this.merged(parts, local, localId)
    const index = exact ? this.indexOf(parts, localId) : undefined
    return this.built = { key, parts, snapshot, index }
  }

  /** The merged snapshot over `parts`, as Watcher always made it; its threads and projects are made when first read. */
  private merged(parts: readonly Part[], local: AgentHostSnapshot, localId: string | undefined): AgentHostSnapshot {
    const others = parts.slice(1).map(part => part.snapshot)
    const snapshot: AgentHostSnapshot = { ...local, connected: local.connected || others.some(host => host.connected),
      clientHosts: [local, ...others].flatMap(host => { const hostId = host.hostId ?? localId
        return hostId ? [{ hostId, connected: host.connected, models: host.models, capabilities: host.capabilities, providers: host.providers }] : [] }) }
    let threads: AgentThread[] | undefined, projects: AgentHostSnapshot['projects'] | undefined
    Object.defineProperty(snapshot, 'threads', { enumerable: true, configurable: true,
      get: () => threads ??= [local, ...others].flatMap(host => host.threads.map(thread => markedThread(host, thread))) })
    Object.defineProperty(snapshot, 'projects', { enumerable: true, configurable: true,
      get: () => projects ??= [...local.projects, ...others.flatMap(host => host.projects.map(project => ({ ...project, hostId: host.hostId })))] })
    return snapshot
  }

  private indexOf(parts: readonly Part[], localId: string | undefined): WatcherHostsIndex {
    const [local, ...others] = parts as [Part, ...Part[]]
    const view = local.view!
    const partOf = (hostId: string): [number, Part] | undefined => {
      if (hostId === localId) return [0, local]
      const at = others.findIndex(part => part.hostId === hostId)
      return at === -1 ? undefined : [at + 1, others[at]!]
    }
    const raw = (target: WatcherThreadTarget): AgentThread | undefined => {
      const found = partOf(target.hostId)
      if (!found) return undefined
      const [, part] = found
      const thread = part === local ? view.thread(target.threadId) : part.list!.get(target.threadId)?.thread
      return thread && (thread.hostId ?? localId) === target.hostId ? thread : undefined
    }
    return {
      thread: target => { const thread = raw(target); return thread && markedThread(partOf(target.hostId)![1].snapshot, thread) },
      place: target => {
        const found = partOf(target.hostId)
        if (!found || !raw(target)) return undefined
        const [rank, part] = found
        return [rank, part === local ? view.position(target.threadId)! : part.list!.get(target.threadId)!.at]
      },
      holds: target => listed(raw(target)),
      watchers: () => [local, ...others].flatMap(part => {
        const ids = part === local ? [...view.watcherKinds].filter(id => view.thread(id)?.kind === 'watcher').sort((a, b) => view.position(a)! - view.position(b)!) : part.list!.watchers
        return ids.map(id => markedThread(part.snapshot, part === local ? view.thread(id)! : part.list!.get(id)!.thread))
      }),
      delegatedFrom: target => {
        const found = partOf(target.hostId)
        if (!found) return []
        const [, part] = found
        return (part === local ? view.delegatedFrom(target.threadId) : part.list!.children.get(target.threadId)) ?? []
      },
    }
  }
}
