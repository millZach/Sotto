// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/main/agents/agentStateBroadcast.ts`
 * (`AgentStateBroadcaster.send`, `ThreadRecordsBroadcast.encode`, `withKeptParts`, and `withWatcherPhoneParts`).
 *
 * Default CI runs only the deterministic work-count and output sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/agentStateBroadcastHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentModel, AgentState, AgentThread, CompleteAgentStateBroadcast } from '../../src/shared/agents'
import { noteThreadsReplaced } from '../../src/shared/threadListPatches'
import {
  AgentStateBroadcaster,
  ThreadRecordsBroadcast,
  withKeptParts,
  withWatcherPhoneParts,
} from '../../src/main/agents/agentStateBroadcast'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const AT = '2026-12-15T18:10:00.000Z'

function makeModels(count: number): AgentModel[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `model-${i}`,
    provider: 'claude',
    label: `Model ${i}`,
    ready: true,
    capabilities: { images: true, reasoning: true },
  })) as unknown as AgentModel[]
}

function makeThread(index: number, revision = 0): AgentThread {
  return {
    id: `thread-${index}`,
    provider: 'claude',
    title: `Thread ${index}`,
    projectId: `proj-${index % 5}`,
    status: index === 0 ? 'running' : 'idle',
    updatedAt: AT,
    createdAt: AT,
    messages: [{ id: `m-${index}-0`, role: 'assistant', text: `Reply ${index} rev ${revision}`, createdAt: AT }],
    activities: [],
    requests: [],
  } as unknown as AgentThread
}

function makeState(threads: AgentThread[], models: AgentModel[]): AgentState {
  return {
    selectedHostId: 'local-host',
    hosts: [{ id: 'local-host', name: 'This computer', kind: 'local', status: 'connected' }],
    projects: Array.from({ length: 5 }, (_, i) => ({ id: `proj-${i}`, name: `Project ${i}`, path: `/work/p${i}` })),
    drafts: {},
    deliveries: [],
    receipts: [],
    settings: { theme: 'dark', streamText: true },
    host: {
      hostId: 'local-host',
      models,
      clientHosts: [
        { hostId: 'local-host', models, projects: [], providers: [] },
        { hostId: 'remote-forge', models, projects: [], providers: [] },
      ],
      providers: [{ id: 'claude', connected: true, status: 'ready' }],
      threads,
      activeThreadId: threads[0]?.id ?? null,
      watcherEnabled: true,
    },
  } as unknown as AgentState
}

function makeReceiptGroup(index: number, status = 'completed') {
  return {
    requestId: `req-${index}`,
    replyMessageId: `reply-${index}`,
    status,
    operations: [{ id: `op-${index}`, action: 'steer', state: status }],
  }
}

function makeWatcherPhonePage(groups: readonly ReturnType<typeof makeReceiptGroup>[], revision: number) {
  return {
    observedAt: AT,
    watchedThreads: [{ id: 't-1', title: 'Worker 1', status: 'running' }],
    standingWatches: [{ id: 'sw-1', threadId: 't-1' }],
    pendingRequests: [],
    conversation: {
      messages: [
        { id: 'w-1', role: 'user', text: 'Watch PR #3144', createdAt: AT },
        { id: 'w-2', role: 'assistant', text: `Checked run rev ${revision}`, createdAt: AT },
      ],
      earlierAvailable: false,
      revision,
    },
    receiptGroups: groups,
  }
}

describe('agentStateBroadcast hot-path work-count guards', () => {
  // Run before prototype spies so V8's Object/Array fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks AgentStateBroadcaster.send, ThreadRecordsBroadcast.encode, withKeptParts, and withWatcherPhoneParts', () => {
    const RUNS = 7
    const models = makeModels(40)
    const baseThreads = Array.from({ length: 300 }, (_, i) => makeThread(i, 0))
    const baseState = makeState(baseThreads, models)

    const measure = (fn: () => void): { median: number; min: number; max: number } => {
      fn()
      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        const start = performance.now()
        fn()
        samples.push(performance.now() - start)
      }
      return {
        median: round(median(samples), 2),
        min: round(Math.min(...samples), 2),
        max: round(Math.max(...samples), 2),
      }
    }

    const sendPatched300x1000Ms = measure(() => {
      const broadcaster = new AgentStateBroadcaster()
      let prevState = baseState
      broadcaster.send(prevState, () => true)
      for (let i = 1; i <= 1_000; i++) {
        const nextThreads = prevState.host.threads.slice()
        nextThreads[0] = makeThread(0, i)
        const nextState: AgentState = { ...prevState, host: { ...prevState.host, threads: nextThreads } }
        noteThreadsReplaced(nextState.host, prevState.host, [0])
        broadcaster.send(nextState, () => true)
        prevState = nextState
      }
      if (broadcaster.threadEncodes.patched !== 1_000) throw new Error('expected 1000 patched encodes')
    })

    const walkUnchangedOrder300x500Ms = measure(() => {
      const broadcast = new ThreadRecordsBroadcast()
      const seeded = broadcast.encode(baseThreads)
      seeded.commit()
      for (let i = 1; i <= 500; i++) {
        const nextThreads = baseThreads.slice()
        nextThreads[0] = makeThread(0, i)
        const encoded = broadcast.encode(nextThreads)
        encoded.commit()
        if (encoded.payload.changed.length !== 1) throw new Error('expected 1 changed thread')
      }
    })

    const wholeA = { ...baseState, host: { ...baseState.host, threads: { revision: 1, base: null, changed: baseThreads } } } as unknown as CompleteAgentStateBroadcast
    const wholeB = { ...baseState, host: { ...baseState.host, threads: { revision: 2, base: 1, changed: [makeThread(0, 1)] } } } as unknown as CompleteAgentStateBroadcast
    const partsBase = { top: wholeA as unknown as Readonly<Record<string, unknown>>, host: wholeA.host as unknown as Readonly<Record<string, unknown>> }

    const withKeptParts5000Ms = measure(() => {
      let keptCount = 0
      for (let i = 0; i < 5_000; i++) {
        const out = withKeptParts(wholeB, partsBase) as { kept?: string[] }
        keptCount += out.kept?.length ?? 0
      }
      if (keptCount === 0) throw new Error('expected kept parts')
    })

    const baseGroups = Array.from({ length: 200 }, (_, i) => makeReceiptGroup(i))
    const prevPage = makeWatcherPhonePage(baseGroups, 1)
    const nextGroups = [...baseGroups, makeReceiptGroup(200)]
    const nextPage = makeWatcherPhonePage(nextGroups, 2)

    const withWatcherPhoneParts200x200Ms = measure(() => {
      let tailLen = 0
      for (let i = 0; i < 200; i++) {
        const out = withWatcherPhoneParts(nextPage, prevPage, { receiptDeltas: true })
        tailLen += out.receiptGroupsDelta?.tail.length ?? 0
      }
      if (tailLen !== 200) throw new Error('expected 1 tail group per delta')
    })

    console.info(`BROADCAST-HOT-PATH-BENCH ${JSON.stringify({
      runs: RUNS,
      sendPatched300x1000Ms,
      walkUnchangedOrder300x500Ms,
      withKeptParts5000Ms,
      withWatcherPhoneParts200x200Ms,
    })}`)
  })

  it('avoids Object.entries, sort, and map on single-thread streaming broadcasts, skips removed-filter on unchanged walk order, and avoids reading unchanged receipt groups', () => {
    const models = makeModels(10)
    const baseThreads = Array.from({ length: 60 }, (_, i) => makeThread(i, 0))
    const baseState = makeState(baseThreads, models)
    const broadcaster = new AgentStateBroadcaster()
    broadcaster.send(baseState, () => true)

    let prevState = baseState
    let deliveredCount = 0
    let entriesCalls: number
    let sortCalls: number
    let mapCalls: number
    let entriesAfterProbe: number
    let sortAfterProbe: number
    let mapAfterProbe: number
    let probeEntries: [string, unknown][]
    let probeSort: number[]
    let probeMap: number[]
    const entriesSpy = vi.spyOn(Object, 'entries')
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    const mapSpy = vi.spyOn(Array.prototype, 'map')
    try {
      for (let i = 1; i <= 20; i++) {
        const nextThreads = prevState.host.threads.slice()
        nextThreads[0] = makeThread(0, i)
        const nextState: AgentState = { ...prevState, host: { ...prevState.host, threads: nextThreads } }
        noteThreadsReplaced(nextState.host, prevState.host, [0])
        if (broadcaster.send(nextState, () => true)) deliveredCount++
        prevState = nextState
      }
      entriesCalls = entriesSpy.mock.calls.length
      sortCalls = sortSpy.mock.calls.length
      mapCalls = mapSpy.mock.calls.length

      probeEntries = Object.entries({ a: 1 })
      probeSort = [2, 1].sort((a, b) => a - b)
      probeMap = [1].map(x => x + 1)
      entriesAfterProbe = entriesSpy.mock.calls.length
      sortAfterProbe = sortSpy.mock.calls.length
      mapAfterProbe = mapSpy.mock.calls.length
    } finally {
      entriesSpy.mockRestore()
      sortSpy.mockRestore()
      mapSpy.mockRestore()
    }
    expect(entriesCalls).toBe(0)
    expect(sortCalls).toBe(0)
    expect(mapCalls).toBe(0)
    expect(entriesAfterProbe - entriesCalls).toBe(1)
    expect(sortAfterProbe - sortCalls).toBe(1)
    expect(mapAfterProbe - mapCalls).toBe(1)
    expect(probeEntries).toEqual([['a', 1]])
    expect(probeSort).toEqual([1, 2])
    expect(probeMap).toEqual([2])
    expect(deliveredCount).toBe(20)
    expect(broadcaster.threadEncodes.patched).toBe(20)

    // Full walk with unchanged thread order skips base.order.filter and order.some.
    const threadBroadcast = new ThreadRecordsBroadcast()
    threadBroadcast.encode(baseThreads).commit()
    const nextWalkThreads = baseThreads.slice()
    nextWalkThreads[0] = makeThread(0, 99)
    let walkedChanged: number
    let filterCalls: number
    let someCalls: number
    let filterAfterProbe: number
    let someAfterProbe: number
    let probeFilter: number[]
    let probeSome: boolean
    const filterSpy = vi.spyOn(Array.prototype, 'filter')
    const someSpy = vi.spyOn(Array.prototype, 'some')
    try {
      const encoded = threadBroadcast.encode(nextWalkThreads)
      walkedChanged = encoded.payload.changed.length
      filterCalls = filterSpy.mock.calls.length
      someCalls = someSpy.mock.calls.length

      probeFilter = [1, 2].filter(x => x > 1)
      probeSome = [1, 2].some(x => x === 2)
      filterAfterProbe = filterSpy.mock.calls.length
      someAfterProbe = someSpy.mock.calls.length
    } finally {
      filterSpy.mockRestore()
      someSpy.mockRestore()
    }
    expect(filterCalls).toBe(0)
    expect(someCalls).toBe(0)
    expect(filterAfterProbe - filterCalls).toBe(1)
    expect(someAfterProbe - someCalls).toBe(1)
    expect(probeFilter).toEqual([2])
    expect(probeSome).toBe(true)
    expect(walkedChanged).toBe(1)

    // withWatcherPhoneParts avoids Object.entries and never reads properties on identity-identical receipt groups.
    let unchangedReads = 0
    const groups = Array.from({ length: 100 }, (_, i) => {
      const group = makeReceiptGroup(i)
      const tracked = { status: group.status, operations: group.operations }
      Object.defineProperty(tracked, 'requestId', {
        enumerable: true,
        get() { unchangedReads++; return group.requestId },
      })
      Object.defineProperty(tracked, 'replyMessageId', {
        enumerable: true,
        get() { unchangedReads++; return group.replyMessageId },
      })
      return tracked as unknown as ReturnType<typeof makeReceiptGroup>
    })
    const prevPage = makeWatcherPhonePage(groups, 1)
    const nextPage = makeWatcherPhonePage([...groups, makeReceiptGroup(100)], 2)
    let phoneWire: ReturnType<typeof withWatcherPhoneParts>
    let phoneEntriesCalls: number
    let phoneEntriesAfterProbe: number
    let probePhoneEntries: [string, unknown][]
    const phoneEntriesSpy = vi.spyOn(Object, 'entries')
    try {
      phoneWire = withWatcherPhoneParts(nextPage, prevPage, { receiptDeltas: true })
      phoneEntriesCalls = phoneEntriesSpy.mock.calls.length
      probePhoneEntries = Object.entries({ x: 1 })
      phoneEntriesAfterProbe = phoneEntriesSpy.mock.calls.length
    } finally {
      phoneEntriesSpy.mockRestore()
    }
    expect(phoneEntriesCalls).toBe(0)
    expect(phoneEntriesAfterProbe - phoneEntriesCalls).toBe(1)
    expect(probePhoneEntries).toEqual([['x', 1]])
    // Positive control: prove getter fires when read directly.
    const readsBeforeProbe = unchangedReads
    expect(groups[0]!.requestId).toBe('req-0')
    expect(unchangedReads - readsBeforeProbe).toBe(1)
    expect(readsBeforeProbe).toBe(0)
    expect(phoneWire.receiptGroupsDelta?.keep).toBe(100)
    expect(phoneWire.receiptGroupsDelta?.tail).toHaveLength(1)
  })
})
