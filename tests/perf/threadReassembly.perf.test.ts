// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/shared/threadReassembly.ts`.
 *
 * Default CI runs only the deterministic work-count and equivalence checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/threadReassembly.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentThread } from '../../src/shared/agents'
import { createThreadReassembly } from '../../src/shared/threadReassembly'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeThreads(count: number): AgentThread[] {
  return Array.from({ length: count }, (_, i): AgentThread => ({
    id: `thread-${i}`,
    projectId: `proj-${i % 10}`,
    title: `Thread ${i}`,
    modelId: 'model-0',
    status: i === 0 ? 'running' : 'idle',
    updatedAt: '2026-12-09T12:00:00.000Z',
    messages: [],
    requests: [],
  }))
}

describe('threadReassembly work-count guards', () => {
  it('updates in-place streaming broadcasts and command-reply peeks in O(k) without rebuilding full thread Maps or Sets', () => {
    const THREADS = 500
    const TICKS = 50
    const seed = makeThreads(THREADS)
    const reassemble = createThreadReassembly()
    const initial = reassemble({ revision: 1, base: null, changed: seed })
    expect(initial).toHaveLength(THREADS)

    const mapSetSpy = vi.spyOn(Map.prototype, 'set')
    const setAddSpy = vi.spyOn(Set.prototype, 'add')
    try {
      let revision = 1
      let lastApplied: AgentThread[] | undefined
      let lastPeeked: AgentThread[] | undefined
      for (let tick = 0; tick < TICKS; tick++) {
        const target = tick % THREADS
        const updated: AgentThread = { ...seed[target]!, title: `Streaming ${tick}` }
        lastApplied = reassemble({ revision: revision + 1, base: revision, changed: [updated] })
        revision += 1
        const replyThread: AgentThread = { ...updated, title: `Reply ${tick}` }
        lastPeeked = reassemble.peek({ revision: revision + 1, base: revision, changed: [replyThread] })
      }
      const mapSets = mapSetSpy.mock.calls.length
      const setAdds = setAddSpy.mock.calls.length

      // Positive control: prove the spies record both constructor-driven and direct Map.set / Set.add calls.
      const probeMap = new Map([['probe', 1]])
      const probeSet = new Set(['probe'])
      const mapSetsAfterProbe = mapSetSpy.mock.calls.length
      const setAddsAfterProbe = setAddSpy.mock.calls.length

      expect(mapSets).toBe(TICKS)
      expect(setAdds).toBe(0)
      expect(mapSetsAfterProbe - mapSets).toBe(1)
      expect(setAddsAfterProbe - setAdds).toBe(1)
      expect(probeMap.get('probe')).toBe(1)
      expect(probeSet.has('probe')).toBe(true)

      expect(lastApplied).toHaveLength(THREADS)
      expect(lastApplied![TICKS - 1]!.title).toBe(`Streaming ${TICKS - 1}`)
      expect(lastApplied![THREADS - 1]).toBe(seed[THREADS - 1])
      expect(reassemble.lastReplaced()).toEqual([TICKS - 1])
      expect(lastPeeked).toHaveLength(THREADS)
      expect(lastPeeked![TICKS - 1]!.title).toBe(`Reply ${TICKS - 1}`)
      expect(lastPeeked![THREADS - 1]).toBe(seed[THREADS - 1])
      expect(reassemble.current()![TICKS - 1]!.title).toBe(`Streaming ${TICKS - 1}`)
    } finally {
      mapSetSpy.mockRestore()
      setAddSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks threadReassembly apply and peek hot paths', () => {
    const RUNS = 7
    const THREADS = 500
    const seed = makeThreads(THREADS)
    const singleUpdates = Array.from({ length: 200 }, (_, i): AgentThread => ({
      ...seed[i % THREADS]!,
      title: `Tick ${i}`,
    }))
    const batchUpdates = Array.from({ length: 200 }, (_, i): AgentThread[] => [
      { ...seed[(i * 3) % THREADS]!, title: `BatchA ${i}` },
      { ...seed[(i * 3 + 1) % THREADS]!, title: `BatchB ${i}` },
      { ...seed[(i * 3 + 2) % THREADS]!, title: `BatchC ${i}` },
    ])
    const baseOrder = seed.map(t => t.id)
    const rotatedOrder = [...baseOrder.slice(1), baseOrder[0]!]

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

    const applySingle500x200Ms = measure(() => {
      const reassemble = createThreadReassembly()
      reassemble({ revision: 1, base: null, changed: seed })
      for (let i = 0; i < singleUpdates.length; i++) {
        const out = reassemble({ revision: i + 2, base: i + 1, changed: [singleUpdates[i]!] })
        if (!out || out.length !== THREADS) throw new Error('expected 500 threads')
      }
    })

    const applyBatch3of500x200Ms = measure(() => {
      const reassemble = createThreadReassembly()
      reassemble({ revision: 1, base: null, changed: seed })
      for (let i = 0; i < batchUpdates.length; i++) {
        const out = reassemble({ revision: i + 2, base: i + 1, changed: batchUpdates[i]! })
        if (!out || out.length !== THREADS) throw new Error('expected 500 threads')
      }
    })

    const applyNoop500x200Ms = measure(() => {
      const reassemble = createThreadReassembly()
      reassemble({ revision: 1, base: null, changed: seed })
      for (let i = 0; i < 200; i++) {
        const out = reassemble({ revision: i + 2, base: i + 1, changed: [] })
        if (!out || out.length !== THREADS) throw new Error('expected 500 threads')
      }
    })

    const peekSingle500x200Ms = measure(() => {
      const reassemble = createThreadReassembly()
      reassemble({ revision: 1, base: null, changed: seed })
      for (let i = 0; i < singleUpdates.length; i++) {
        const out = reassemble.peek({ revision: 2, base: 1, changed: [singleUpdates[i]!] })
        if (!out || out.length !== THREADS) throw new Error('expected 500 threads')
      }
    })

    const applyReorder500x50Ms = measure(() => {
      const reassemble = createThreadReassembly()
      reassemble({ revision: 1, base: null, changed: seed })
      for (let i = 0; i < 50; i++) {
        const order = i % 2 === 0 ? rotatedOrder : baseOrder
        const out = reassemble({ revision: i + 2, base: i + 1, changed: [singleUpdates[i]!], order })
        if (!out || out.length !== THREADS) throw new Error('expected 500 threads')
      }
    })

    console.info(`THREAD-REASSEMBLY-BENCH ${JSON.stringify({
      runs: RUNS,
      applySingle500x200Ms,
      applyBatch3of500x200Ms,
      applyNoop500x200Ms,
      peekSingle500x200Ms,
      applyReorder500x50Ms,
    })}`)
  })
})
