// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/main/agents/cloneHostSnapshot.ts`.
 *
 * Default CI runs only the deterministic work-count and identity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/cloneHostSnapshot.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import {
  cloneHostSnapshot,
  clonePlainData,
  copyOver,
  copyUnshared,
  freezePlainData,
  isFrozenPlainData,
} from '../../src/main/agents/cloneHostSnapshot'
import type { AgentActivity } from '../../src/shared/agentActivity'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentThread } from '../../src/shared/agents'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeActivities(count: number, prefix = 'a'): AgentActivity[] {
  return Array.from({ length: count }, (_, i): AgentActivity => ({
    id: `${prefix}-${i}`,
    turnId: `t-${Math.floor(i / 4)}`,
    sequence: i,
    kind: i % 5 === 0 ? 'file-change' : 'command',
    status: 'completed',
    title: `Command ${i}`,
    output: `line ${i} output\n`,
    exitCode: 0,
    ...(i % 5 === 0 ? { changes: [{ path: `src/file-${i}.ts`, kind: 'edit', diff: '@@ -1 +1 @@\n-a\n+b' }] } : {}),
  }))
}

function makeThreads(count: number, activitiesPerThread: number): AgentThread[] {
  return Array.from({ length: count }, (_, i): AgentThread => ({
    id: `thread-${i}`,
    projectId: `proj-${i % 10}`,
    title: `Thread ${i}`,
    modelId: 'model-0',
    status: i === 0 ? 'running' : 'idle',
    updatedAt: '2026-12-09T12:00:00.000Z',
    messages: [
      { id: `u-${i}`, role: 'user', text: `Prompt ${i}`, createdAt: '2026-12-09T12:00:00.000Z' },
      { id: `r-${i}`, role: 'assistant', text: `Reply ${i}`, createdAt: '2026-12-09T12:00:01.000Z' },
    ],
    requests: [],
    activities: makeActivities(activitiesPerThread, `a-${i}`),
  }))
}

function makeSnapshot(threadCount: number, activitiesPerThread: number): AgentHostSnapshot {
  return {
    ...EMPTY_AGENT_HOST,
    connected: true,
    models: Array.from({ length: 40 }, (_, i) => ({
      id: `model-${i}`,
      provider: 'claude',
      providerId: 'claude',
      name: `Model ${i}`,
      ready: true,
      reasoningEfforts: ['low', 'medium', 'high'],
    })),
    projects: Array.from({ length: 10 }, (_, i) => ({
      id: `proj-${i}`,
      title: `Project ${i}`,
      path: `/workspace/proj-${i}`,
      workspaceSettledAt: null,
    })),
    threads: makeThreads(threadCount, activitiesPerThread),
  }
}

describe('cloneHostSnapshot work-count guards', () => {
  it('makes zero Object.keys calls across cloneHostSnapshot, clonePlainData, copyUnshared, copyOver, and freezePlainData', () => {
    const snapshot = makeSnapshot(20, 20)
    const kept = new WeakSet<object>()
    const seal = (item: object): void => { Object.freeze(item); kept.add(item) }
    const shared = (item: object): boolean => kept.has(item)

    const keysSpy = vi.spyOn(Object, 'keys')
    try {
      const clonedSnap = cloneHostSnapshot(snapshot)
      const clonedActs = clonePlainData(snapshot.threads[0]!.activities!)
      const unshared = copyUnshared(snapshot, shared, seal)
      const firstOver = copyOver(snapshot.threads, new Array<AgentThread | undefined>(snapshot.threads.length), shared, seal)
      const mutatedThreads = snapshot.threads.map((t, idx) => (idx === 0 ? { ...t, title: 'Updated 0' } : { ...t }))
      const secondOver = copyOver(mutatedThreads, firstOver, shared, seal)
      freezePlainData(clonedSnap)
      const keysCalls = keysSpy.mock.calls.length

      // Positive control: prove the spy records direct Object.keys calls.
      const probeKeys = Object.keys({ probe: 1 })
      const probeCalls = keysSpy.mock.calls.length

      expect(keysCalls).toBe(0)
      expect(probeCalls).toBe(1)
      expect(probeKeys).toEqual(['probe'])
      expect(clonedActs).toStrictEqual(snapshot.threads[0]!.activities)
      expect(unshared).toStrictEqual(snapshot)
      expect(secondOver[0]!.title).toBe('Updated 0')
      expect(secondOver[1]).toBe(firstOver[1])
      expect(isFrozenPlainData(clonedSnap)).toBe(true)
    } finally {
      keysSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks cloneHostSnapshot, clonePlainData, copyOver, copyUnshared, and freezePlainData', () => {
    const RUNS = 7
    const snapshot = makeSnapshot(50, 40)
    const largeActivities = makeActivities(2_000, 'large')
    const streamThreads = makeThreads(200, 4)

    const kept = new WeakSet<object>()
    const seal = (item: object): void => { Object.freeze(item); kept.add(item) }
    const shared = (item: object): boolean => kept.has(item)
    const sealedThreads = copyOver(streamThreads, new Array<AgentThread | undefined>(streamThreads.length), shared, seal)
    const nextStreamThreads = streamThreads.map((t, i) => (i === 0 ? { ...t, title: 'Streaming title' } : { ...t }))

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

    const cloneSnapshot50x40x5Ms = measure(() => {
      for (let i = 0; i < 5; i++) {
        const copy = cloneHostSnapshot(snapshot)
        if (copy.threads.length !== 50) throw new Error('expected 50 threads')
      }
    })

    const cloneActivities2000x5Ms = measure(() => {
      for (let i = 0; i < 5; i++) {
        const copy = clonePlainData(largeActivities)
        if (copy.length !== 2_000) throw new Error('expected 2000 activities')
      }
    })

    const copyOver200x10Ms = measure(() => {
      for (let i = 0; i < 10; i++) {
        const out = copyOver(nextStreamThreads, sealedThreads, shared, seal)
        if (out[1] !== sealedThreads[1]) throw new Error('expected shared thread')
      }
    })

    const copyUnshared2000x5Ms = measure(() => {
      for (let i = 0; i < 5; i++) {
        const localKept = new WeakSet<object>()
        const out = copyUnshared(largeActivities, item => localKept.has(item), item => { Object.freeze(item); localKept.add(item) })
        if (out.length !== 2_000) throw new Error('expected 2000 unshared')
      }
    })

    const freezeBatches = Array.from({ length: RUNS + 1 }, () => Array.from({ length: 5 }, () => clonePlainData(largeActivities)))
    let freezeBatchIndex = 0
    const freezePlainData2000x5Ms = measure(() => {
      const batch = freezeBatches[freezeBatchIndex++]!
      for (let i = 0; i < batch.length; i++) freezePlainData(batch[i])
    })

    console.info(`CLONE-HOST-SNAPSHOT-BENCH ${JSON.stringify({
      runs: RUNS,
      cloneSnapshot50x40x5Ms,
      cloneActivities2000x5Ms,
      copyOver200x10Ms,
      copyUnshared2000x5Ms,
      freezePlainData2000x5Ms,
    })}`)
  })
})
