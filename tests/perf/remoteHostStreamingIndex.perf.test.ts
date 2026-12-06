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
import { WatcherHosts } from '../../src/main/agents/watcherHosts'
import { WatcherWakeUp } from '../../src/main/agents/watcherWakeUp'
import type { HostThreadsView } from '../../src/main/agents/control'
import { DesktopHostRouter, type DesktopHostConnection } from '../../src/main/hosts/desktopHostRouter'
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
  setAvailable(value: boolean): void
}

function createMockHost(hostId: string, kind: 'local' | 'remote', threadCount: number): MockHost {
  const initial = emptyDesktopState(hostId)
  initial.connection = 'connected'
  initial.host.connected = true
  initial.host.projects = [{ hostId, id: 'codex:project-0', providerId: 'codex', title: 'Project 0', path: '/repo' }]
  initial.host.providers = [{ id: 'codex', name: 'Codex', connection: 'connected' }] as AgentState['host']['providers']
  initial.host.threads = Array.from({ length: threadCount }, (_, index) => makeThread(hostId, index))

  let current = initial
  let available = true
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
    setAvailable(value) {
      available = value
    },
  }
}

/** Counts property reads on all unchanged remote thread records (`index >= 1`) during a streaming burst. */
function instrumentUnchangedThreads(threads: AgentThread[]): { reads: () => number; reset: () => void } {
  let count = 0
  for (let index = 1; index < threads.length; index++) {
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

function setupWatcherStack(remoteThreadCount: number, options: { heldProviders?: ReadonlySet<ProviderId>; subscribeWindow?: boolean } = {}) {
  const local = createMockHost(LOCAL_ID, 'local', 10)
  const remote = createMockHost(REMOTE_ID, 'remote', remoteThreadCount)
  const router = new DesktopHostRouter(emptyDesktopState, {
    watcherEnabled: true,
    owletsEnabled: true,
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
function freshSnapshotAndIndex(local: MockHost, remote: MockHost, options: { heldProviders?: ReadonlySet<ProviderId> } = {}) {
  const router = new DesktopHostRouter(emptyDesktopState, {
    watcherEnabled: true,
    owletsEnabled: true,
    crossMachineWork: true,
    ...(options.heldProviders ? { heldProviders: options.heldProviders } : {}),
  })
  try {
    router.add(local.connection)
    router.add(remote.connection)
    router.select(LOCAL_ID)
    const watcherRemote = router.watcherHosts()
    const hosts = new WatcherHosts({
      local: () => local.state().host,
      localThreads: snapshot => snapshot === local.state().host ? local.view() : undefined,
      remote: () => watcherRemote,
    })
    const snapshot = hosts.snapshot()
    const index = hosts.index(snapshot)
    const remoteSnap = watcherRemote.snapshot(REMOTE_ID)!
    return { snapshot, index, remoteSnap, mergedThreads: snapshot.threads }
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

    // 5. Unpatched addition & removal: falls back cleanly while preserving === on unchanged raw threads.
    const beforeAdd = watcherRemote.snapshot(REMOTE_ID)!
    remote.pushWhole(next => {
      next.host.threads.unshift(makeThread(REMOTE_ID, 999))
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
