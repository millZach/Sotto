// @vitest-environment node
/**
 * Work-count regression guards, behavioral parity tests, and opt-in wall-clock benchmark for remote-host streaming
 * indexing (`src/main/hosts/desktopHostRouter.ts` + `src/main/agents/watcherHosts.ts`).
 *
 * When a paired remote host (e.g. forge with 200-400 threads) streams 1 thread at 20 Hz, `SocketHostService`
 * already tags the pushed `host` with `noteThreadsReplaced`. Previously:
 * - `DesktopHostRouter.visibleState` rebuilt `host` via `catalogWithoutHeld` on every push (because retired `pi` is
 *   always in `held`), breaking `threadsReplacedSince` and `providers ===` for `projectClientAgentState` and
 *   `windowThreads` while scanning all N threads in `rememberDormantProviderThreads`.
 * - `DesktopHostRouter.watcherHosts().snapshot(id)` mapped all N threads on every push, allocating N new thread
 *   objects, breaking `===` identity on unchanged threads, and omitting `noteThreadsReplaced`.
 * - `WatcherHosts` rebuilt `listIndex(threads)` across all N threads on every push.
 * - `WatcherHosts.follow()` / `compare()` walked 2*N threads on every push and marked all N remote threads in
 *   `touched.keys`, defeating Watcher's `touchedSince()` O(K) cache for remote watched threads.
 *
 * To run the opt-in wall-clock benchmark:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/remoteHostStreamingIndex.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { desktopWindowClient } from '../../src/main/agents/hostService'
import { WatcherHosts, threadsById } from '../../src/main/agents/watcherHosts'
import { WatcherWakeUp } from '../../src/main/agents/watcherWakeUp'
import type { HostThreadsView } from '../../src/main/agents/control'
import { DesktopHostRouter, type DesktopHostConnection } from '../../src/main/hosts/desktopHostRouter'
import { hostEntityKey } from '../../src/shared/clientIdentity'
import { emptyDesktopState } from '../../src/main/hosts/inactiveLocalHost'
import type { AgentCommand, AgentHostSnapshot, AgentState, AgentThread, ProviderId } from '../../src/shared/agents'
import { noteThreadsReplaced } from '../../src/shared/threadListPatches'
import { emptyWatcherRecord, type WatcherRecord } from '../../src/shared/watcher'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const LOCAL_ID = '11111111-1111-4111-8111-111111111111'
const REMOTE_ID = '22222222-2222-4222-8222-222222222222'
const BASE_TIME = '2026-12-06T12:00:00.000Z'
const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

function makeThread(hostId: string, index: number, extra: Partial<AgentThread> = {}): AgentThread {
  return {
    hostId,
    id: `codex:thread-${index}`,
    projectId: 'codex:project-0',
    providerId: 'codex',
    title: `Synthetic thread ${index}`,
    status: index === 0 ? 'running' : 'idle',
    modelId: 'codex:model-0',
    updatedAt: BASE_TIME,
    summary: {
      messageCount: 12,
      activityCount: 8,
      lastUser: { id: `u-${index}`, text: 'Run benchmark', createdAt: BASE_TIME },
      lastAssistant: { id: `a-${index}`, text: `Reply ${index}`, createdAt: BASE_TIME },
    },
    messages: [],
    requests: [],
    ...extra,
  }
}

interface MockHost {
  readonly connection: DesktopHostConnection
  readonly state: () => AgentState
  readonly view: () => HostThreadsView
  pushPatched(indices: readonly number[], mutate: (thread: AgentThread, index: number) => AgentThread, hostFields?: Partial<AgentHostSnapshot>, stateFields?: Partial<AgentState>): void
  pushWhole(mutate: (next: AgentState) => void): void
  /** Mirrors `SocketHostService.notifyState()` re-broadcasting a fresh outer `{ ...cached }` with unchanged `host`. */
  pushSameHostWrapper(stateFields?: Partial<AgentState>): void
  setAvailable(value: boolean): void
  setSupportsOwlets(value: boolean): void
}

function createMockHost(hostId: string, kind: 'local' | 'remote', threadCount: number, options: { supportsOwlets?: boolean | undefined } = {}): MockHost {
  const initial = emptyDesktopState(hostId)
  initial.connection = 'connected'
  initial.host.connected = true
  initial.host.projects = [{ hostId, id: 'codex:project-0', providerId: 'codex', title: 'Project 0', path: '/repo' }]
  initial.host.providers = [{ id: 'codex', name: 'Codex', connection: 'connected' }] as AgentState['host']['providers']
  initial.host.threads = Array.from({ length: threadCount }, (_, index) => makeThread(hostId, index))

  let current = initial
  let available = true
  let supportsOwlets = options.supportsOwlets === true
  const listeners = new Set<(state: AgentState) => void>()

  const buildLocalView = (): HostThreadsView => {
    const byId = new Map<string, AgentThread>()
    const at = new Map<string, number>()
    const watchers = new Set<string>()
    const children = new Map<string, Set<string>>()
    current.host.threads.forEach((thread, index) => {
      if (byId.has(thread.id)) return
      byId.set(thread.id, thread)
      at.set(thread.id, index)
      if (thread.kind === 'watcher' || thread.kind === 'watcher-history') watchers.add(thread.id)
      if (thread.delegatedBy) {
        const list = children.get(thread.delegatedBy)
        if (list) list.add(thread.id)
        else children.set(thread.delegatedBy, new Set([thread.id]))
      }
    })
    return {
      thread: id => byId.get(id),
      position: id => at.get(id),
      delegatedFrom: id => children.get(id),
      watcherKinds: watchers,
      foreign: false,
    }
  }
  let localView = buildLocalView()

  const connection: DesktopHostConnection = {
    hostId,
    name: kind === 'local' ? 'This computer' : 'Forge',
    kind,
    service: {
      get supportsOwlets() { return supportsOwlets },
      shell: () => JSON.parse(JSON.stringify(current)) as AgentState,
      view: () => current,
      replyView: () => current,
      subscribe: (listener: (state: AgentState) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      command: vi.fn(async (_command: AgentCommand) => { void _command; return structuredClone(current) }),
    } as unknown as DesktopHostConnection['service'],
    detail: async () => null,
    preview: () => null as never,
    available: () => available,
  }

  return {
    connection,
    state: () => current,
    view: () => localView,
    pushPatched(indices, mutate, hostFields, stateFields) {
      const prev = current
      const nextThreads = indices.length > 0 ? prev.host.threads.slice() : prev.host.threads
      for (const index of indices) {
        nextThreads[index] = mutate(prev.host.threads[index]!, index)
      }
      const nextHost: AgentHostSnapshot = { ...prev.host, ...hostFields, threads: nextThreads }
      noteThreadsReplaced(nextHost, prev.host, indices)
      current = { ...prev, ...stateFields, host: nextHost }
      if (kind === 'local') localView = buildLocalView()
      for (const listener of listeners) listener(current)
    },
    pushWhole(mutate) {
      const next: AgentState = {
        ...current,
        host: { ...current.host, threads: current.host.threads.slice() },
      }
      mutate(next)
      current = next
      if (kind === 'local') localView = buildLocalView()
      for (const listener of listeners) listener(current)
    },
    pushSameHostWrapper(stateFields) {
      current = { ...current, ...stateFields }
      for (const listener of listeners) listener(current)
    },
    setAvailable(value) {
      available = value
    },
    setSupportsOwlets(value) {
      supportsOwlets = value
    },
  }
}

/** Counts property reads on all unchanged remote thread records (`index >= startIndex`) during a streaming burst. */
function instrumentUnchangedThreads(threads: AgentThread[], startIndex = 1): { reads: () => number; reset: () => void } {
  let count = 0
  for (let index = startIndex; index < threads.length; index++) {
    const raw = threads[index]!
    const proxy = new Proxy(raw, {
      get(target, prop, receiver) {
        count++
        return Reflect.get(target, prop, receiver)
      },
      ownKeys(target) {
        count++
        return Reflect.ownKeys(target)
      },
    })
    threads[index] = proxy
  }
  return {
    reads: () => count,
    reset: () => { count = 0 },
  }
}

const routers: DesktopHostRouter[] = []
afterEach(() => {
  for (const router of routers.splice(0)) router.dispose()
})

function setupWatcherStack(
  remoteThreadCount: number,
  options: { heldProviders?: ReadonlySet<ProviderId>; subscribeWindow?: boolean; owletsEnabled?: boolean; supportsOwlets?: boolean } = {},
) {
  const local = createMockHost(LOCAL_ID, 'local', 10)
  const remote = createMockHost(REMOTE_ID, 'remote', remoteThreadCount, { supportsOwlets: options.supportsOwlets })
  const router = new DesktopHostRouter(emptyDesktopState, {
    watcherEnabled: true,
    owletsEnabled: options.owletsEnabled ?? true,
    crossMachineWork: true,
    ...(options.heldProviders ? { heldProviders: options.heldProviders } : {}),
  })
  routers.push(router)
  const windowStates: AgentState[] = []
  if (options.subscribeWindow !== false) router.subscribe(state => windowStates.push(state))
  router.add(local.connection)
  router.add(remote.connection)
  router.select(LOCAL_ID)
  const watcherRemote = router.watcherHosts()
  const hosts = new WatcherHosts({
    local: () => local.state().host,
    localThreads: snapshot => snapshot === local.state().host ? local.view() : undefined,
    remote: () => watcherRemote,
  })
  return { local, remote, router, watcherRemote, hosts, windowStates }
}

/** Builds a fresh uncached WatcherHosts + DesktopHostRouter over the current mock hosts to assert exact parity. */
function freshSnapshotAndIndex(
  local: MockHost,
  remote: MockHost,
  options: { heldProviders?: ReadonlySet<ProviderId>; owletsEnabled?: boolean; selectedHostId?: string } = {},
) {
  const router = new DesktopHostRouter(emptyDesktopState, {
    watcherEnabled: true,
    owletsEnabled: options.owletsEnabled ?? true,
    crossMachineWork: true,
    ...(options.heldProviders ? { heldProviders: options.heldProviders } : {}),
  })
  try {
    router.add(local.connection)
    router.add(remote.connection)
    router.select(options.selectedHostId ?? LOCAL_ID)
    const watcherRemote = router.watcherHosts()
    const hosts = new WatcherHosts({
      local: () => local.state().host,
      localThreads: snapshot => snapshot === local.state().host ? local.view() : undefined,
      remote: () => watcherRemote,
    })
    const snapshot = hosts.snapshot()
    const index = hosts.index(snapshot)
    const remoteSnap = watcherRemote.snapshot(REMOTE_ID)!
    return { snapshot, index, remoteSnap, mergedThreads: snapshot.threads, routerShell: router.shell() }
  } finally {
    router.dispose()
  }
}

describe('remote-host streaming incremental index (O(N) -> O(K))', () => {
  it('bounds remote streaming router, snapshot, listIndex, and compare work to O(K) independent of N', () => {
    const counts: Record<number, { reads: number; preserved: number; touchedSize: number }> = {}
    for (const n of [40, 400]) {
      const { remote, router, watcherRemote, hosts } = setupWatcherStack(n)
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      // Prime initial live push + WatcherHosts baseline so steady-state streaming is measured.
      remote.pushPatched([0], thread => ({
        ...thread,
        summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: 'Prime chunk', createdAt: BASE_TIME } },
      }))
      const baseSnap = hosts.snapshot()
      expect(hosts.index(baseSnap)).toBeDefined()
      expect(hosts.takeChanges(baseSnap)).toBeUndefined()
      const baseRemote = watcherRemote.snapshot(REMOTE_ID)!

      // An intervening shell() copy read must not pollute live caches or break the patch chain.
      void router.shell()

      tracker.reset()
      let lastRemote = baseRemote
      let lastTouchedSize = -1
      const PUSHES = 10
      for (let i = 0; i < PUSHES; i++) {
        remote.pushPatched([0], thread => ({
          ...thread,
          summary: {
            ...thread.summary!,
            lastAssistant: { id: 'a-0', text: `Streaming chunk ${i}`, createdAt: BASE_TIME },
          },
        }))
        const nextSnap = hosts.snapshot()
        const idx = hosts.index(nextSnap)
        expect(idx).toBeDefined()
        const touched = hosts.touchedSince(nextSnap)
        expect(touched).toBeDefined()
        lastTouchedSize = touched!.keys.size
        expect(touched!.delegations).toBe(false)
        const changes = hosts.takeChanges(nextSnap)
        expect(changes?.size).toBe(0)
        // Verify lookup returns the updated streaming thread and unchanged thread accurately.
        expect(idx!.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })?.summary?.lastAssistant?.text).toBe(`Streaming chunk ${i}`)
        expect(idx!.thread({ hostId: REMOTE_ID, threadId: `codex:thread-${n - 1}` })?.id).toBe(`codex:thread-${n - 1}`)
        lastRemote = watcherRemote.snapshot(REMOTE_ID)!
      }

      let preserved = 0
      for (let i = 1; i < n; i++) {
        if (lastRemote.threads[i] === baseRemote.threads[i]) preserved++
      }
      counts[n] = { reads: tracker.reads(), preserved, touchedSize: lastTouchedSize }
    }

    if (PERF_BENCH) {
      console.log('REMOTE-STREAM-COUNTS', JSON.stringify(counts))
    }

    // All N - 1 unchanged remote threads preserve === identity across streaming pushes.
    expect(counts[40]!.preserved).toBe(39)
    expect(counts[400]!.preserved).toBe(399)
    // Only the 1 streaming thread is marked in touchedSince().keys, not all N remote threads.
    expect(counts[40]!.touchedSize).toBe(1)
    expect(counts[400]!.touchedSize).toBe(1)
    // Strictly zero property reads on all N - 1 unchanged remote threads across DesktopHostRouter + WatcherHosts!
    expect(counts[40]!.reads).toBe(0)
    expect(counts[400]!.reads).toBe(0)
  })

  it('maintains exact parity across override folds, non-thread pushes, structural edits, duplicates, reconnects, and multi-push batches', () => {
    const { local, remote, watcherRemote, hosts } = setupWatcherStack(50)
    const primeSnap = hosts.snapshot()
    expect(hosts.takeChanges(primeSnap)).toBeUndefined()

    // 1. Non-thread push (only notice changes): reuses frozen threads array verbatim with 0 touched keys.
    const beforeNonThread = watcherRemote.snapshot(REMOTE_ID)!
    remote.pushPatched([], thread => thread, undefined, { notice: 'Status note' })
    const nonThreadRemote = watcherRemote.snapshot(REMOTE_ID)!
    expect(nonThreadRemote.threads).toBe(beforeNonThread.threads)
    const nonThreadSnap = hosts.snapshot()
    expect(hosts.touchedSince(nonThreadSnap)?.keys.size).toBe(0)
    expect(hosts.takeChanges(nonThreadSnap)?.size).toBe(0)

    // 2. Patch > 32 distinct threads sequentially to exercise the MAX_LIST_OVERRIDES fold boundary.
    for (let index = 0; index < 40; index++) {
      remote.pushPatched([index], thread => ({ ...thread, title: `Folded title ${index}` }))
      const snap = hosts.snapshot()
      const touched = hosts.touchedSince(snap)
      expect(touched?.keys.size).toBe(1)
      expect(hosts.takeChanges(snap)?.size).toBe(0)
    }
    const afterFoldSnap = hosts.snapshot()
    const freshAfterFold = freshSnapshotAndIndex(local, remote)
    expect(afterFoldSnap.threads).toStrictEqual(freshAfterFold.mergedThreads)
    for (let index = 0; index < 40; index++) {
      expect(hosts.index(afterFoldSnap)?.thread({ hostId: REMOTE_ID, threadId: `codex:thread-${index}` })?.title).toBe(`Folded title ${index}`)
      expect(hosts.index(afterFoldSnap)?.place({ hostId: REMOTE_ID, threadId: `codex:thread-${index}` })).toEqual([1, index])
    }

    // 3. Multiple remote pushes between two takeChanges() calls (chained noteThreadsReplaced steps).
    remote.pushPatched([1], thread => ({ ...thread, title: 'Batch 1' }))
    remote.pushPatched([2], thread => ({ ...thread, title: 'Batch 2' }))
    remote.pushPatched([3], thread => ({ ...thread, title: 'Batch 3' }))
    const batchSnap = hosts.snapshot()
    const batchTouched = hosts.touchedSince(batchSnap)
    expect(batchTouched).toBeDefined()
    expect(batchTouched!.keys.size).toBe(3)
    expect(hosts.takeChanges(batchSnap)?.size).toBe(0)

    // 4. Structural in-place edits: kind -> 'watcher' and delegatedBy added.
    remote.pushPatched([4], thread => ({ ...thread, kind: 'watcher' }))
    const watcherKindSnap = hosts.snapshot()
    const watcherKindChanges = hosts.takeChanges(watcherKindSnap)
    expect(watcherKindChanges?.size).toBe(1)
    expect(hosts.index(watcherKindSnap)?.watchers().map(t => t.id)).toContain('codex:thread-4')
    expect(hosts.index(watcherKindSnap)?.holds({ hostId: REMOTE_ID, threadId: 'codex:thread-4' })).toBe(false)

    remote.pushPatched([5], thread => ({ ...thread, delegatedBy: 'codex:thread-0' }))
    const delSnap = hosts.snapshot()
    const delTouched = hosts.touchedSince(delSnap)
    expect(delTouched?.delegations).toBe(true)
    expect([...hosts.index(delSnap)!.delegatedFrom({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })]).toEqual(['codex:thread-5'])
    expect(hosts.takeChanges(delSnap)?.size).toBe(0)

    // 5. Unpatched addition & removal: falls back cleanly while preserving === on frozen unchanged raw threads.
    remote.pushWhole(next => {
      next.host.threads = Object.freeze(next.host.threads.map(thread => Object.freeze({ ...thread }))) as AgentThread[]
    })
    const beforeAdd = watcherRemote.snapshot(REMOTE_ID)!
    remote.pushWhole(next => {
      next.host.threads.unshift(Object.freeze(makeThread(REMOTE_ID, 999)))
    })
    const afterAddRemote = watcherRemote.snapshot(REMOTE_ID)!
    expect(afterAddRemote.threads[1]).toBe(beforeAdd.threads[0])
    const afterAddSnap = hosts.snapshot()
    expect(afterAddSnap.threads).toStrictEqual(freshSnapshotAndIndex(local, remote).mergedThreads)
    expect(hosts.takeChanges(afterAddSnap)?.size).toBe(1)

    remote.pushWhole(next => {
      next.host.threads.shift()
    })
    const afterRemoveSnap = hosts.snapshot()
    expect(afterRemoveSnap.threads).toStrictEqual(freshSnapshotAndIndex(local, remote).mergedThreads)
    expect(hosts.takeChanges(afterRemoveSnap)?.size).toBe(1)

    // 6. Duplicate thread IDs preserve first-match precedence and disable incremental patching cleanly.
    remote.pushWhole(next => {
      next.host.threads[10] = { ...next.host.threads[10]!, id: 'codex:dup', title: 'First dup' }
      next.host.threads[11] = { ...next.host.threads[11]!, id: 'codex:dup', title: 'Second dup' }
    })
    const dupSnap = hosts.snapshot()
    expect(hosts.index(dupSnap)?.thread({ hostId: REMOTE_ID, threadId: 'codex:dup' })?.title).toBe('First dup')
    expect(hosts.index(dupSnap)?.place({ hostId: REMOTE_ID, threadId: 'codex:dup' })).toEqual([1, 10])
    expect(hosts.takeChanges(dupSnap)).toBeDefined()

    // Patching over a list with duplicates falls back safely and keeps exact parity.
    remote.pushPatched([10], thread => ({ ...thread, title: 'Updated first dup' }))
    const dupAfterSnap = hosts.snapshot()
    expect(hosts.index(dupAfterSnap)?.thread({ hostId: REMOTE_ID, threadId: 'codex:dup' })?.title).toBe('Updated first dup')
    expect(dupAfterSnap.threads).toStrictEqual(freshSnapshotAndIndex(local, remote).mergedThreads)
    expect(hosts.takeChanges(dupAfterSnap)?.size).toBe(0)

    // 7. Disconnect / reconnect marks clientConnected and invalidates touchedSince (whole).
    remote.setAvailable(false)
    const discSnap = hosts.snapshot()
    expect(watcherRemote.snapshot(REMOTE_ID)!.threads[0]!.clientConnected).toBe(false)
    expect(hosts.touchedSince(discSnap)).toBeUndefined()
    expect(hosts.takeChanges(discSnap)?.size).toBe(0)

    remote.setAvailable(true)
    const reconnSnap = hosts.snapshot()
    expect(hosts.touchedSince(reconnSnap)).toBeUndefined()
    expect(hosts.takeChanges(reconnSnap)?.size).toBe(0)

    // 8. Provider disconnect on remote host (sameMarks === false) invalidates touchedSince (whole).
    remote.pushPatched([0], thread => thread, {
      providers: [{ id: 'codex', name: 'Codex', connection: 'disconnected' }] as AgentState['host']['providers'],
    })
    const provDiscSnap = hosts.snapshot()
    expect(hosts.touchedSince(provDiscSnap)).toBeUndefined()
    expect(hosts.takeChanges(provDiscSnap)?.size).toBe(0)
  })

  it('keeps O(K) streaming with held providers and hides dormant threads when one arrives', () => {
    const held = new Set<ProviderId>(['muse', 'pi'])
    const { local, remote, hosts } = setupWatcherStack(80, { heldProviders: held })
    const tracker = instrumentUnchangedThreads(remote.state().host.threads)
    remote.pushPatched([0], thread => ({ ...thread, title: 'Prime held' }))
    const baseSnap = hosts.snapshot()
    expect(hosts.takeChanges(baseSnap)).toBeUndefined()

    tracker.reset()
    remote.pushPatched([0], thread => ({ ...thread, title: 'Stream held 1' }))
    const s1 = hosts.snapshot()
    expect(hosts.touchedSince(s1)?.keys.size).toBe(1)
    expect(hosts.takeChanges(s1)?.size).toBe(0)
    expect(tracker.reads()).toBe(0)

    // Introducing a held provider thread hides it cleanly with full parity.
    remote.pushPatched([2], thread => ({ ...thread, providerId: 'muse', title: 'Hidden muse' }))
    const s2 = hosts.snapshot()
    expect(hosts.index(s2)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-2' })).toBeUndefined()
    expect(s2.threads).toStrictEqual(freshSnapshotAndIndex(local, remote, { heldProviders: held }).mergedThreads)

    // Once that dormant thread disappears, its ID stays remembered, yet subsequent streaming pushes still make 0 idle reads.
    remote.pushWhole(next => {
      next.host.threads = next.host.threads.filter(thread => thread.id !== 'codex:thread-2')
    })
    const trackerAfterDrop = instrumentUnchangedThreads(remote.state().host.threads)
    remote.pushPatched([0], thread => ({ ...thread, title: 'Prime after drop' }))
    void hosts.takeChanges(hosts.snapshot())
    trackerAfterDrop.reset()
    remote.pushPatched([0], thread => ({ ...thread, title: 'Stream after drop' }))
    const s3 = hosts.snapshot()
    expect(hosts.touchedSince(s3)?.keys.size).toBe(1)
    expect(hosts.takeChanges(s3)?.size).toBe(0)
    expect(trackerAfterDrop.reads()).toBe(0)
  })

  it('handles Stable owlets-off, dynamic supportsOwlets, restored owlet projects, duplicate dormant IDs, mutable inputs, direct lookups, and draft owners', () => {
    // 1. Owlets disabled on an owlet-capable host with 0 owlets: 0 unchanged-thread reads on streaming pushes.
    for (const n of [40, 400]) {
      const { remote, hosts } = setupWatcherStack(n, { owletsEnabled: false, supportsOwlets: true })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime stable' }))
      const baseSnap = hosts.snapshot()
      expect(hosts.takeChanges(baseSnap)).toBeUndefined()
      tracker.reset()
      remote.pushPatched([0], thread => ({ ...thread, title: 'Stream stable' }))
      const nextSnap = hosts.snapshot()
      expect(hosts.touchedSince(nextSnap)?.keys.size).toBe(1)
      expect(hosts.takeChanges(nextSnap)?.size).toBe(0)
      expect(tracker.reads()).toBe(0)
    }

    // 2. Ordinary thread joining an owlet-only project makes that project visible again (exact parity with fresh router).
    {
      const { local, remote, router } = setupWatcherStack(4, { owletsEnabled: false, supportsOwlets: true })
      const owletProject = { hostId: REMOTE_ID, id: 'codex:owlet-project', providerId: 'codex' as const, title: 'Owlet Project', path: '/owlet' }
      remote.pushWhole(next => {
        next.host.projects = [...next.host.projects, owletProject]
        next.host.threads[1] = { ...next.host.threads[1]!, projectId: owletProject.id, owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
      })
      const beforeJoin = router.view()
      expect(beforeJoin.host.projects.some(p => p.id.endsWith('codex:owlet-project'))).toBe(false)

      // Add an ordinary thread to the owlet-only project without changing raw `host.projects`.
      remote.pushWhole(next => {
        next.host.threads.push(makeThread(REMOTE_ID, 50, { projectId: owletProject.id }))
      })
      const afterJoin = router.view()
      const freshAfterJoin = freshSnapshotAndIndex(local, remote, { owletsEnabled: false }).routerShell
      expect(afterJoin.host.projects.some(p => p.id.endsWith('codex:owlet-project'))).toBe(true)
      expect(afterJoin.host.projects).toStrictEqual(freshAfterJoin.host.projects)
    }

    // 3. Host starts advertising `supportsOwlets: true` on the same thread array -> held owlet is hidden immediately.
    {
      const { remote, router, hosts } = setupWatcherStack(4, { owletsEnabled: false, supportsOwlets: false })
      remote.pushWhole(next => {
        next.host.threads[1] = { ...next.host.threads[1]!, owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
      })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeDefined()

      remote.setSupportsOwlets(true)
      remote.pushPatched([], thread => thread, undefined, { notice: 'Capability arrived' })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeUndefined()
      expect(router.view().host.threads.some(t => t.hostId === REMOTE_ID && t.id.endsWith('codex:thread-1'))).toBe(false)
    }

    // 4. Duplicate dormant IDs (Muse + Pi sharing an ID): editing the earlier Muse row keeps the later Pi row's ownership.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { remote, router } = setupWatcherStack(4, { heldProviders: held })
      remote.pushWhole(next => {
        next.host.threads[1] = { ...next.host.threads[1]!, id: 'dup-dormant', providerId: 'muse', projectId: 'proj-muse' }
        next.host.threads[2] = { ...next.host.threads[2]!, id: 'dup-dormant', providerId: 'pi', projectId: 'proj-pi' }
      })
      const dormantMap = (router as unknown as { dormantProviderIds: Map<string, Map<string, { projectId: string; provider: ProviderId }>> }).dormantProviderIds
      expect(dormantMap.get(REMOTE_ID)?.get('dup-dormant')).toEqual({ projectId: 'proj-pi', provider: 'pi' })

      remote.pushPatched([1], thread => ({ ...thread, title: 'Edited muse title' }))
      expect(dormantMap.get(REMOTE_ID)?.get('dup-dormant')).toEqual({ projectId: 'proj-pi', provider: 'pi' })
    }

    // 5. Unpatched mutable inputs: in-place mutation of a non-frozen thread or array never returns stale Watcher/dormant/draft-owner state.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { remote, router, hosts } = setupWatcherStack(4, { heldProviders: held })
      const baseSnap = hosts.snapshot()
      expect(hosts.takeChanges(baseSnap)).toBeUndefined()
      expect(router.requestDraftWatcherOwnerIds()).toEqual([])

      // Mutate a non-frozen thread in place and emit a new host around the same non-frozen array without noteThreadsReplaced.
      const mutableThreads = remote.state().host.threads
      mutableThreads[1]!.title = 'Mutated in place'
      mutableThreads[2] = { ...mutableThreads[2]!, providerId: 'muse' }
      remote.pushWhole(next => {
        next.host.threads = mutableThreads
      })
      const afterMutateSnap = hosts.snapshot()
      expect(hosts.index(afterMutateSnap)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })?.title).toBe('Mutated in place')
      expect(router.requestDraftWatcherOwnerIds().some(id => id.endsWith('codex:thread-2'))).toBe(true)
    }

    // 6. Direct WatcherHosts wrapper-read proxy: proves WatcherHosts itself (`build`, `listIndexFor`, `comparePatched`,
    //    `threadsById`, and successive `owning()` calls without intervening `snapshot()`) performs 0 reads on unchanged wrappers.
    {
      const N = 200
      const local = createMockHost(LOCAL_ID, 'local', 4)
      const wrappedThreads: AgentThread[] = Array.from({ length: N }, (_, index) => makeThread(REMOTE_ID, index))
      const wrapperTracker = instrumentUnchangedThreads(wrappedThreads)
      let remoteSnap: AgentHostSnapshot = {
        ...local.state().host,
        hostId: REMOTE_ID,
        threads: Object.freeze(wrappedThreads.slice()) as AgentThread[],
      }
      const hosts = new WatcherHosts({
        local: () => local.state().host,
        localThreads: snapshot => snapshot === local.state().host ? local.view() : undefined,
        remote: () => ({
          hosts: () => [{ hostId: REMOTE_ID, name: 'Forge', connected: true, facts: false, origins: false, setUp: false, gitInit: false, control: false, reads: false, standingWatch: false, workSettled: false, outcomes: false, checks: false, swarms: false, checkStop: false, newOwner: false, muse: false, cursor: false, antigravity: false, permissionCeiling: 'full-access' as const }],
          snapshot: id => id === REMOTE_ID ? remoteSnap : undefined,
          projection: () => undefined,
          read: async () => { throw new Error('unused') },
          control: async () => { throw new Error('unused') },
          subscribe: () => () => undefined,
          answering: () => () => undefined,
          machineFacts: async () => undefined,
          projectOrigins: async () => undefined,
          setUpProject: async () => undefined,
          addProject: async () => [],
          branchMoves: () => undefined,
          threadMoves: () => undefined,
        }),
      })
      const stepRemote = (chunk: number) => {
        const prev = remoteSnap
        const nextThreads = prev.threads.slice()
        nextThreads[0] = makeThread(REMOTE_ID, 0, { title: `Wrapped chunk ${chunk}` })
        const next: AgentHostSnapshot = { ...prev, threads: Object.freeze(nextThreads) as AgentThread[] }
        noteThreadsReplaced(next, prev, [0])
        remoteSnap = next
      }

      // Prime index + baseline.
      const base = hosts.snapshot()
      expect(hosts.takeChanges(base)).toBeUndefined()
      wrapperTracker.reset()

      // A. Direct `threadsById()` without calling `hosts.snapshot()`: 0 reads on unchanged wrapped threads.
      stepRemote(1)
      expect(threadsById(remoteSnap).get('codex:thread-0')?.title).toBe('Wrapped chunk 1')
      expect(threadsById(remoteSnap).get('codex:thread-199')?.id).toBe('codex:thread-199')
      expect(wrapperTracker.reads()).toBe(1) // 1 read for `.id` assertion above on thread-199; 0 inside WatcherHosts!

      // B. Successive `owning()` calls without calling `hosts.snapshot()`: 0 reads on unchanged wrapped threads.
      wrapperTracker.reset()
      stepRemote(2)
      expect(hosts.owning(REMOTE_ID, 'codex:thread-0', LOCAL_ID)?.title).toBe('Wrapped chunk 2')
      stepRemote(3)
      expect(hosts.owning(REMOTE_ID, 'codex:thread-0', LOCAL_ID)?.title).toBe('Wrapped chunk 3')
      expect(wrapperTracker.reads()).toBe(0)

      // C. Merged `snapshot()` + `index()` + `touchedSince()` + `takeChanges()`: 0 reads on unchanged wrapped threads.
      wrapperTracker.reset()
      stepRemote(4)
      const next = hosts.snapshot()
      expect(hosts.index(next)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })?.title).toBe('Wrapped chunk 4')
      expect(hosts.touchedSince(next)?.keys.size).toBe(1)
      expect(hosts.takeChanges(next)?.size).toBe(0)
      expect(wrapperTracker.reads()).toBe(0)
    }

    // 7. `requestDraftWatcherOwnerIds()` stays O(K) across streaming pushes (0 reads on unchanged remote threads).
    {
      const { remote, router } = setupWatcherStack(100)
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime owner ids' }))
      expect(router.requestDraftWatcherOwnerIds()).toEqual([])

      tracker.reset()
      for (let i = 0; i < 5; i++) {
        remote.pushPatched([0], thread => ({ ...thread, title: `Stream owner ids ${i}` }))
        expect(router.requestDraftWatcherOwnerIds()).toEqual([])
      }
      expect(tracker.reads()).toBe(0)
    }
  })

  it('guards against in-place mutable array/row/project edits, owlet-support flips, duplicate-ID owlets, persistent hidden threads, alternating streams, and removed-host retention', () => {
    // 1. In-place insertion / reversal on a previously published mutable array never crashes or misaligns wrappers.
    {
      const { remote, hosts } = setupWatcherStack(4)
      expect(hosts.snapshot().threads.length).toBe(14)
      const mutable = remote.state().host.threads
      mutable.unshift(Object.freeze(makeThread(REMOTE_ID, 900)))
      remote.pushWhole(next => { next.host.threads = mutable })
      const afterPrepend = hosts.snapshot()
      expect(afterPrepend.threads.every(t => t !== undefined && typeof t.hostId === 'string')).toBe(true)
      expect(hosts.index(afterPrepend)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-900' })).toBeDefined()

      mutable.reverse()
      remote.pushWhole(next => { next.host.threads = mutable })
      const afterReverse = hosts.snapshot()
      expect(hosts.index(afterReverse)?.place({ hostId: REMOTE_ID, threadId: 'codex:thread-900' })).toEqual([1, mutable.length - 1])
    }

    // 2. Enabling `supportsOwlets` without replacing the pushed host hides the owlet; disabling `supportsOwlets` on an
    //    empty patch still hides a Pi owlet via dormant-provider filtering.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { remote, router, hosts } = setupWatcherStack(4, { owletsEnabled: false, supportsOwlets: false, heldProviders: held })
      remote.pushWhole(next => {
        next.host.threads[1] = { ...next.host.threads[1]!, providerId: 'codex', owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'pi', owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
      })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeDefined()
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-2' })).toBeUndefined()

      // Enable supportsOwlets WITHOUT pushing a new host: cached watcherSnapshot must invalidate and hide thread-1.
      remote.setSupportsOwlets(true)
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeUndefined()
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-2' })).toBeUndefined()

      // Disable supportsOwlets with an empty patch: Pi owlet (thread-2) must STAY hidden in both Watcher and window!
      remote.setSupportsOwlets(false)
      remote.pushPatched([], thread => thread, undefined, { notice: 'Drop owlets support' })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-2' })).toBeUndefined()
      expect(router.view().host.threads.some(t => t.hostId === REMOTE_ID && t.id.endsWith('codex:thread-2'))).toBe(false)
    }

    // 3. Duplicate thread IDs with Watcher & owlets disabled: turning a Watcher row ordinary still hides an unchanged owlet sharing its ID.
    {
      const local = createMockHost(LOCAL_ID, 'local', 2)
      const remote = createMockHost(REMOTE_ID, 'remote', 4, { supportsOwlets: true })
      const router = new DesktopHostRouter(emptyDesktopState, { watcherEnabled: false, owletsEnabled: false, crossMachineWork: true })
      routers.push(router)
      router.add(local.connection)
      router.add(remote.connection)
      router.select(LOCAL_ID)

      remote.pushWhole(next => {
        next.host.threads[1] = { ...next.host.threads[1]!, id: 'shared-id', kind: 'watcher' }
        next.host.threads[2] = { ...next.host.threads[2]!, id: 'shared-id', owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
      })
      expect(router.view().host.threads.some(t => t.hostId === REMOTE_ID && t.id.endsWith('shared-id'))).toBe(false)

      remote.pushPatched([1], thread => ({ ...thread, kind: undefined }))
      expect(router.view().host.threads.some(t => t.hostId === REMOTE_ID && t.id.endsWith('shared-id'))).toBe(false)
    }

    // 4. Shallow-frozen array with mutated row field + in-place mutated projects array: never returns stale results.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { remote, router, hosts } = setupWatcherStack(4, { heldProviders: held })
      const frozenArrayWithMutableRows = Object.freeze(remote.state().host.threads.map(t => ({ ...t }))) as AgentThread[]
      remote.pushWhole(next => { next.host.threads = frozenArrayWithMutableRows })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeDefined()
      expect(router.requestDraftWatcherOwnerIds()).toEqual([])

      // Mutate a row inside the shallow-frozen array and mutate projects in place, then publish a new unpatched host.
      frozenArrayWithMutableRows[1]!.providerId = 'muse'
      const projects = remote.state().host.projects
      projects.push({ hostId: REMOTE_ID, id: 'codex:project-1', providerId: 'codex', title: 'Added Project', path: '/added' })
      remote.pushWhole(next => {
        next.host.threads = frozenArrayWithMutableRows
        next.host.projects = projects
      })
      expect(hosts.index(hosts.snapshot())?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-1' })).toBeUndefined()
      expect(router.requestDraftWatcherOwnerIds().some(id => id.endsWith('codex:thread-1'))).toBe(true)
      expect(router.watcherHosts().snapshot(REMOTE_ID)?.projects).toHaveLength(2)
    }

    // 5. Persistent hidden owlet AND persistent hidden dormant thread: unrelated streaming pushes still do 0 idle reads!
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      for (const n of [40, 400]) {
        const { local, remote, hosts } = setupWatcherStack(n, { owletsEnabled: false, supportsOwlets: true, heldProviders: held })
        remote.pushWhole(next => {
          next.host.threads[1] = { ...next.host.threads[1]!, owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }
          next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse' }
        })
        const tracker = instrumentUnchangedThreads(remote.state().host.threads)
        remote.pushPatched([0], thread => ({ ...thread, title: 'Prime persistent hidden' }))
        void hosts.takeChanges(hosts.snapshot())

        tracker.reset()
        remote.pushPatched([0], thread => ({ ...thread, title: 'Stream with persistent hidden' }))
        const nextSnap = hosts.snapshot()
        expect(hosts.touchedSince(nextSnap)?.keys.size).toBe(1)
        expect(hosts.takeChanges(nextSnap)?.size).toBe(0)
        expect(tracker.reads()).toBe(0)
        expect(nextSnap.threads).toStrictEqual(freshSnapshotAndIndex(local, remote, { heldProviders: held, owletsEnabled: false }).mergedThreads)
      }
    }

    // 6. Alternating two snapshot streams sharing a hostId in standalone `threadsById()`: 0 idle reads on both streams.
    {
      const N = 80
      const makeStream = () => {
        const raw = Array.from({ length: N }, (_, i) => makeThread(REMOTE_ID, i))
        const tracker = instrumentUnchangedThreads(raw)
        let snap: AgentHostSnapshot = {
          ...emptyDesktopState(REMOTE_ID).host,
          hostId: REMOTE_ID,
          connected: true,
          threads: Object.freeze(raw.slice()) as AgentThread[],
        }
        return {
          tracker,
          current: () => snap,
          step(chunk: number) {
            const prev = snap
            const nextThreads = prev.threads.slice()
            nextThreads[0] = makeThread(REMOTE_ID, 0, { title: `Alt ${chunk}` })
            const next: AgentHostSnapshot = { ...prev, threads: Object.freeze(nextThreads) as AgentThread[] }
            noteThreadsReplaced(next, prev, [0])
            snap = next
          },
        }
      }
      const streamA = makeStream(), streamB = makeStream()
      expect(threadsById(streamA.current()).get('codex:thread-0')?.id).toBe('codex:thread-0')
      expect(threadsById(streamB.current()).get('codex:thread-0')?.id).toBe('codex:thread-0')
      streamA.tracker.reset(); streamB.tracker.reset()

      for (let i = 1; i <= 4; i++) {
        streamA.step(i)
        expect(threadsById(streamA.current()).get('codex:thread-0')?.title).toBe(`Alt ${i}`)
        streamB.step(i)
        expect(threadsById(streamB.current()).get('codex:thread-0')?.title).toBe(`Alt ${i}`)
      }
      expect(streamA.tracker.reads()).toBe(0)
      expect(streamB.tracker.reads()).toBe(0)
    }

    // 7. Calling `owning()` before the first baseline and then removing that host evicts it from `lastIndexedRemote`.
    {
      const { router, hosts } = setupWatcherStack(10)
      expect(hosts.owning(REMOTE_ID, 'codex:thread-0', LOCAL_ID)).toBeDefined()
      router.remove(REMOTE_ID)
      const afterRemove = hosts.snapshot()
      expect(hosts.takeChanges(afterRemove)).toBeUndefined()
      const indexedMap = (hosts as unknown as { lastIndexedRemote: Map<string, AgentHostSnapshot> }).lastIndexedRemote
      expect(indexedMap.has(REMOTE_ID)).toBe(false)
    }

    // 8. Persistent hidden dormant row with Owlets on: composer updates (visible vs hidden draftThreadId) and
    //    `host.projects` changes stay 100% identical to a fresh uncached build while preserving 0 idle-thread reads.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, router } = setupWatcherStack(40, { heldProviders: held, owletsEnabled: true, supportsOwlets: true })
      router.select(REMOTE_ID)
      // Add a persistent hidden dormant `muse` thread at index 2 and start with visible draftThreadId at index 0.
      remote.pushWhole(next => {
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse', title: 'Hidden muse' }
        next.draftThreadId = 'codex:thread-0'
        next.draft = 'Initial'
        next.draftRequestId = null
        next.draftAttachments = []
        next.composing = true
      })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime composer parity' }))

      // A. Visible `draftThreadId`: changing `draft`, `draftRequestId`, `draftAttachments`, and `composing` passes through from `state` with 0 idle reads.
      tracker.reset()
      const attachment = { id: 'att-1', name: 'clip.png', mimeType: 'image/png', sizeBytes: 128, digest: 'a'.repeat(64) }
      remote.pushPatched([], thread => thread, undefined, {
        draft: 'Updated composer words',
        draftRequestId: 'req-42',
        draftAttachments: [attachment],
        composing: false,
      })
      const visibleView = router.view()
      expect(tracker.reads()).toBe(0)
      const freshVisible = freshSnapshotAndIndex(local, remote, { heldProviders: held, owletsEnabled: true, selectedHostId: REMOTE_ID }).routerShell
      expect(visibleView.draft).toBe('Updated composer words')
      expect(visibleView.draftRequestId).toBe('req-42')
      expect(visibleView.draftAttachments).toEqual([attachment])
      expect(visibleView.composing).toBe(false)
      expect(visibleView.draft).toBe(freshVisible.draft)
      expect(visibleView.draftRequestId).toBe(freshVisible.draftRequestId)
      expect(visibleView.draftAttachments).toEqual(freshVisible.draftAttachments)
      expect(visibleView.composing).toBe(freshVisible.composing)

      // B. `host.projects` update with Owlets on and persistent hidden dormant row: new project appears immediately.
      const newProject = { hostId: REMOTE_ID, id: 'codex:project-new', providerId: 'codex' as const, title: 'New Project', path: '/new' }
      remote.pushPatched([0], thread => ({ ...thread, title: 'Stream with new project' }), {
        projects: [...remote.state().host.projects, newProject],
      })
      const projectsView = router.view()
      const freshProjects = freshSnapshotAndIndex(local, remote, { heldProviders: held, owletsEnabled: true, selectedHostId: REMOTE_ID }).routerShell
      expect(projectsView.host.projects.some(p => p.id.endsWith('codex:project-new'))).toBe(true)
      expect(projectsView.host.projects).toStrictEqual(freshProjects.host.projects)

      // C. Hidden `draftThreadId` (targeting the dormant `muse` thread): composer updates remain cleared just like `withoutThreads()`.
      remote.pushPatched([], thread => thread, undefined, {
        draftThreadId: 'codex:thread-2',
        draft: 'Hidden draft 1',
        draftRequestId: 'req-hidden-1',
        draftAttachments: [attachment],
        composing: true,
      })
      tracker.reset()
      remote.pushPatched([], thread => thread, undefined, {
        draft: 'Hidden draft 2',
        draftRequestId: 'req-hidden-2',
        draftAttachments: [attachment],
        composing: true,
      })
      const hiddenView = router.view()
      expect(tracker.reads()).toBe(0)
      const freshHidden = freshSnapshotAndIndex(local, remote, { heldProviders: held, owletsEnabled: true, selectedHostId: REMOTE_ID }).routerShell
      expect(hiddenView.draft).toBe('')
      expect(hiddenView.draftThreadId).toBeNull()
      expect(hiddenView.draftRequestId).toBeNull()
      expect(hiddenView.draftAttachments).toEqual([])
      expect(hiddenView.composing).toBe(false)
      expect({
        draft: hiddenView.draft,
        draftThreadId: hiddenView.draftThreadId,
        draftRequestId: hiddenView.draftRequestId,
        draftAttachments: hiddenView.draftAttachments,
        composing: hiddenView.composing,
      }).toEqual({
        draft: freshHidden.draft,
        draftThreadId: freshHidden.draftThreadId,
        draftRequestId: freshHidden.draftRequestId,
        draftAttachments: freshHidden.draftAttachments,
        composing: freshHidden.composing,
      })
    }

    // 9. Rotating single-thread updates across 60 distinct threads (>32): strictly O(K) with zero map copies and 0 idle reads.
    {
      const N = 120
      const { remote, hosts } = setupWatcherStack(N)
      const tracker = instrumentUnchangedThreads(remote.state().host.threads, 60)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime rotate' }))
      const baseline = hosts.snapshot()
      void hosts.takeChanges(baseline)
      const remoteIndexStructure = (): unknown => {
        const built = (hosts as unknown as { built?: { parts: { hostId?: string; list?: { structure?: unknown } }[] } }).built
        return built?.parts.find(part => part.hostId === REMOTE_ID)?.list?.structure
      }
      const initialStructure = remoteIndexStructure()
      expect(initialStructure).toBeDefined()

      tracker.reset()
      for (let i = 0; i < 60; i++) {
        remote.pushPatched([i], thread => ({ ...thread, title: `Rotate ${i}` }))
        const nextSnap = hosts.snapshot()
        expect(hosts.index(nextSnap)?.thread({ hostId: REMOTE_ID, threadId: `codex:thread-${i}` })?.title).toBe(`Rotate ${i}`)
        expect(hosts.touchedSince(nextSnap)?.keys.size).toBe(1)
        expect(hosts.takeChanges(nextSnap)?.size).toBe(0)
        expect(remoteIndexStructure()).toBe(initialStructure)
      }
      expect(tracker.reads()).toBe(0)
    }

    // 10. Unrelated duplicate thread IDs beside a streaming unique thread: stays O(K) with 0 unchanged-row reads.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, router, hosts } = setupWatcherStack(80, { heldProviders: held })
      remote.pushWhole(next => {
        next.host.threads[10] = { ...next.host.threads[10]!, id: 'dup-idle', title: 'Dup A' }
        next.host.threads[11] = { ...next.host.threads[11]!, id: 'dup-idle', title: 'Dup B' }
      })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime dup' }))
      void hosts.takeChanges(hosts.snapshot())
      expect(router.requestDraftWatcherOwnerIds()).toEqual([])

      tracker.reset()
      remote.pushPatched([0], thread => ({ ...thread, title: 'Stream beside dup' }))
      const nextSnap = hosts.snapshot()
      expect(hosts.index(nextSnap)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })?.title).toBe('Stream beside dup')
      expect(hosts.touchedSince(nextSnap)?.keys.size).toBe(1)
      expect(hosts.takeChanges(nextSnap)?.size).toBe(0)
      expect(router.requestDraftWatcherOwnerIds()).toEqual([])
      expect(tracker.reads()).toBe(0)
      expect(nextSnap.threads).toStrictEqual(freshSnapshotAndIndex(local, remote, { heldProviders: held }).mergedThreads)
    }

    // 11. Retained drafts (`threadDrafts` new array reference on every push) with a persistent hidden dormant row:
    //     0 unchanged-row reads while filtering hidden drafts and keeping visible drafts in exact parity.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, router } = setupWatcherStack(80, { heldProviders: held })
      router.select(REMOTE_ID)
      remote.pushWhole(next => {
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse', title: 'Hidden muse' }
      })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      const draft = (threadId: string, text: string) => ({ draftId: `d-${threadId}`, threadId, requestId: null, text, attachments: [], updatedAt: '2026-12-06T00:00:00.000Z' })
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime retained draft' }), undefined, {
        threadDrafts: [draft('codex:thread-0', 'visible 1'), draft('codex:thread-2', 'hidden 1')],
      })

      tracker.reset()
      for (let i = 2; i <= 5; i++) {
        remote.pushPatched([0], thread => ({ ...thread, title: `Stream retained draft ${i}` }), undefined, {
          threadDrafts: [draft('codex:thread-0', `visible ${i}`), draft('codex:thread-2', `hidden ${i}`)],
        })
      }
      const view = router.view()
      expect(tracker.reads()).toBe(0)
      const fresh = freshSnapshotAndIndex(local, remote, { heldProviders: held, selectedHostId: REMOTE_ID }).routerShell
      expect(view.threadDrafts?.map(item => item.text)).toEqual(['visible 5'])
      expect(view.threadDrafts).toStrictEqual(fresh.threadDrafts)
    }

    // 12. Dormant thread gaining an owlet marker with Owlets off removes the now-owlet-only project.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, router } = setupWatcherStack(10, { heldProviders: held, owletsEnabled: false, supportsOwlets: true })
      const soleProject = { hostId: REMOTE_ID, id: 'codex:project-sole', providerId: 'codex' as const, title: 'Sole Project', path: '/sole' }
      remote.pushWhole(next => {
        next.host.projects = [...next.host.projects, soleProject]
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse', projectId: soleProject.id }
      })
      expect(router.view().host.projects.some(p => p.id.endsWith(soleProject.id))).toBe(true)

      remote.pushPatched([2], thread => ({ ...thread, owlet: { kind: 'briefing' } as unknown as AgentThread['owlet'] }))
      const after = router.view()
      const fresh = freshSnapshotAndIndex(local, remote, { heldProviders: held, owletsEnabled: false }).routerShell
      expect(after.host.projects.some(p => p.id.endsWith(soleProject.id))).toBe(false)
      expect(after.host.projects).toStrictEqual(fresh.host.projects)
    }

    // 13. Shallow-frozen `projects` array with in-place mutated `providerId` to a held provider is hidden on the next push.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, hosts } = setupWatcherStack(10, { heldProviders: held })
      const mutableProject = { hostId: REMOTE_ID, id: 'codex:project-mutable', providerId: 'codex' as ProviderId, title: 'Mutable Project', path: '/mut' }
      const frozenProjects = Object.freeze([...remote.state().host.projects, mutableProject]) as AgentState['host']['projects']
      remote.pushWhole(next => { next.host.projects = frozenProjects })
      expect(hosts.snapshot().projects.some(p => p.id === mutableProject.id)).toBe(true)

      mutableProject.providerId = 'muse'
      remote.pushPatched([0], thread => ({ ...thread, title: 'Stream after project provider mutation' }))
      const after = hosts.snapshot()
      const fresh = freshSnapshotAndIndex(local, remote, { heldProviders: held })
      expect(after.projects.some(p => p.id === mutableProject.id)).toBe(false)
      expect(after.projects).toStrictEqual(fresh.snapshot.projects)
    }

    // 14. Twelve (>8 patch hops) socket-style `watcher-progress` re-broadcasts followed by a real 1-thread push
    //     keep caches warm AND never exhaust the 8-hop patch chain: 0 idle-thread reads and 1 touched key.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { remote, router, hosts } = setupWatcherStack(80, { heldProviders: held })
      remote.pushWhole(next => {
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse', title: 'Dormant muse' }
      })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime progress' }))
      void hosts.takeChanges(hosts.snapshot())

      tracker.reset()
      for (let i = 0; i < 12; i++) {
        remote.pushSameHostWrapper({ notice: `Progress tick ${i}` })
        void hosts.snapshot()
        void router.view()
      }
      remote.pushPatched([0], thread => ({ ...thread, title: 'After 12 progress ticks' }))
      const afterProgress = hosts.snapshot()
      expect(hosts.index(afterProgress)?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })?.title).toBe('After 12 progress ticks')
      expect(hosts.touchedSince(afterProgress)?.keys.size).toBe(1)
      expect(hosts.takeChanges(afterProgress)?.size).toBe(0)
      expect(tracker.reads()).toBe(0)
    }

    // 15. In-place `threadDrafts` mutations (appending a visible draft or retargeting a draft to a dormant thread)
    //     stay exact beside persistent hidden rows without walking host threads.
    {
      const held = new Set<ProviderId>(['muse', 'pi'])
      const { local, remote, router } = setupWatcherStack(40, { heldProviders: held })
      router.select(REMOTE_ID)
      const drafts: NonNullable<AgentState['threadDrafts']> = []
      remote.pushWhole(next => {
        next.host.threads[2] = { ...next.host.threads[2]!, providerId: 'muse', title: 'Dormant muse' }
        next.threadDrafts = drafts
      })
      const tracker = instrumentUnchangedThreads(remote.state().host.threads)
      remote.pushPatched([0], thread => ({ ...thread, title: 'Prime mutable drafts' }))

      tracker.reset()
      const mutableDraft = { draftId: 'd-mut', threadId: 'codex:thread-0', requestId: null, text: 'Appended visible', attachments: [], updatedAt: '2026-12-06T00:00:00.000Z' }
      drafts.push(mutableDraft)
      remote.pushPatched([0], thread => ({ ...thread, title: 'After draft push' }))
      expect(router.view().threadDrafts?.map(d => d.text)).toEqual(['Appended visible'])

      mutableDraft.threadId = 'codex:thread-2'
      remote.pushPatched([0], thread => ({ ...thread, title: 'After draft retarget to dormant' }))
      const retargeted = router.view()
      expect(tracker.reads()).toBe(0)
      const freshRetargeted = freshSnapshotAndIndex(local, remote, { heldProviders: held, selectedHostId: REMOTE_ID }).routerShell
      expect(retargeted.threadDrafts).toEqual([])
      expect(retargeted.threadDrafts).toStrictEqual(freshRetargeted.threadDrafts)
    }
  })

  it('never rolls back a newer host publication when observe-threads waits on a slower peer host', async () => {
    const local = createMockHost(LOCAL_ID, 'local', 2)
    let releaseRemoteObserve: (() => void) | undefined
    const remote = createMockHost(REMOTE_ID, 'remote', 2)
    const remoteWithDelayedObserve: DesktopHostConnection = {
      ...remote.connection,
      observe: () => new Promise<void>(resolve => { releaseRemoteObserve = resolve }),
    }
    const router = new DesktopHostRouter(emptyDesktopState, { watcherEnabled: false })
    routers.push(router)
    router.add(local.connection)
    router.add(remoteWithDelayedObserve)
    router.select(LOCAL_ID)
    router.subscribe(() => undefined)

    const observePromise = router.command({
      type: 'observe-threads',
      threadIds: [hostEntityKey(LOCAL_ID, 'codex:thread-0'), hostEntityKey(REMOTE_ID, 'codex:thread-0')],
    }, desktopWindowClient())

    // Wait a tick so `local.service.command('observe-threads')` finishes while `remote.observe` is still pending.
    await Promise.resolve()
    await Promise.resolve()
    local.pushPatched([0], thread => ({ ...thread, title: 'Newer published title' }))
    releaseRemoteObserve?.()

    const reply = await observePromise
    const localThread = reply.host.threads.find(item => item.id === hostEntityKey(LOCAL_ID, 'codex:thread-0'))
    expect(localThread?.title).toBe('Newer published title')
  })

  it('keeps WatcherWakeUp.observe() O(K) on remote watched threads beside many idle remote threads', () => {
    const N = 400
    const { remote, hosts } = setupWatcherStack(N)
    const tracker = instrumentUnchangedThreads(remote.state().host.threads)

    const record: WatcherRecord = {
      ...emptyWatcherRecord(),
      current: { target: { hostId: LOCAL_ID, threadId: 'codex:thread-0' }, projectId: 'codex:project-0', provider: 'codex', creationOperationId: uuid(1), createdAt: BASE_TIME },
      watches: Array.from({ length: 20 }, (_, index) => ({
        id: uuid(100 + index),
        target: { hostId: REMOTE_ID, threadId: `codex:thread-${index}` },
        createdAt: BASE_TIME,
        generation: 0,
        pausedByUserMessageId: null,
        lastUserMessageId: null,
      })),
    }
    let clock = Date.parse(BASE_TIME)
    const wakes = new WatcherWakeUp({
      snapshot: () => hosts.snapshot(),
      hosts,
      record: () => record,
      canDeliver: () => false,
      deliver: async () => undefined,
      prune: async () => undefined,
      remember: async () => undefined,
      now: () => clock,
      schedule: () => () => undefined,
    })
    wakes.start()
    remote.pushPatched([0], thread => ({ ...thread, title: 'Prime wake' }))
    wakes.observe()
    wakes.observe()

    tracker.reset()
    for (let i = 0; i < 10; i++) {
      clock += 250
      remote.pushPatched([0], thread => ({
        ...thread,
        summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: `Wake chunk ${i}`, createdAt: BASE_TIME } },
      }))
      wakes.observe()
    }

    // All 19 idle watched remote threads + 380 unwatched remote threads experience 0 property reads!
    expect(tracker.reads()).toBe(0)
  })

  it.skipIf(!PERF_BENCH)('benchmarks 20 Hz remote-host streaming snapshot + index + compare at N = 400', () => {
    const N = 400
    const PUSHES = 100
    const ROUNDS = 7
    const measure = (subscribeWindow: boolean) => {
      const { remote, hosts } = setupWatcherStack(N, { subscribeWindow })
      const prime = hosts.snapshot()
      hosts.takeChanges(prime)
      for (let i = 0; i < 20; i++) {
        remote.pushPatched([0], thread => ({
          ...thread,
          summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: `Warm ${i}`, createdAt: BASE_TIME } },
        }))
        const snap = hosts.snapshot()
        hosts.index(snap)
        hosts.touchedSince(snap)
        hosts.takeChanges(snap)
      }
      const roundMs: number[] = []
      let seq = 0
      for (let r = 0; r < ROUNDS; r++) {
        const start = performance.now()
        for (let i = 0; i < PUSHES; i++) {
          remote.pushPatched([0], thread => ({
            ...thread,
            summary: { ...thread.summary!, lastAssistant: { id: 'a-0', text: `Bench ${seq++}`, createdAt: BASE_TIME } },
          }))
          const snap = hosts.snapshot()
          const idx = hosts.index(snap)
          idx?.thread({ hostId: REMOTE_ID, threadId: 'codex:thread-0' })
          hosts.touchedSince(snap)
          hosts.takeChanges(snap)
        }
        roundMs.push(performance.now() - start)
      }
      const med = median(roundMs)
      return { medianMsPer100Pushes: round(med, 2), medianMsPerPush: round(med / PUSHES, 4) }
    }

    console.log('REMOTE-STREAM-BENCH', JSON.stringify({
      remoteThreads: N,
      pushesPerRound: PUSHES,
      rounds: ROUNDS,
      watcherOnly: measure(false),
      withWindowSubscriber: measure(true),
    }))
  })
})
