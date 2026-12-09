// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/shared/activityBodies.ts` and `src/main/agents/windowActivityBodies.ts`.
 *
 * Default CI runs only the deterministic work-count and reference-identity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/activityBodies.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import { WindowActivityBodies } from '../../src/main/agents/windowActivityBodies'
import { CutBodies, cutActivityBodies, utf8Bytes } from '../../src/shared/activityBodies'
import type { AgentActivity } from '../../src/shared/agentActivity'
import * as detailMath from '../../src/shared/agentThreadDetail'
import type { AgentThreadDetail, AgentThreadDetailDelta } from '../../src/shared/agents'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeShortRecord(index: number): AgentActivity {
  return {
    id: `short-${index}`,
    turnId: `t-${Math.floor(index / 4)}`,
    sequence: index,
    kind: 'command',
    status: 'completed',
    title: `Step ${index}`,
    output: `ok line ${index}\n`,
  }
}

function makeLargeOutput(bytesApprox: number, index: number): string {
  const line = `line ${index} output payload with realistic test log output text here\n`
  return line.repeat(Math.max(1, Math.ceil(bytesApprox / line.length)))
}

function makeMixedHistory(shortCount: number, largeCount: number, largeBytes: number): AgentThreadDetail {
  const activities: AgentActivity[] = []
  for (let i = 0; i < shortCount; i++) activities.push(makeShortRecord(i))
  for (let i = 0; i < largeCount; i++) {
    activities.push({
      id: `large-${i}`,
      turnId: `t-large-${i}`,
      sequence: shortCount + i,
      kind: 'command',
      status: 'completed',
      title: `Large command ${i}`,
      output: makeLargeOutput(largeBytes, i),
    })
  }
  return { threadId: 'thread-1', revision: 1, messages: [], activities }
}

describe('activityBodies and WindowActivityBodies work-count guards', () => {
  it('skips agentActivitySignature for short under-limit records in WindowActivityBodies.detail and preserves === on all-short histories', () => {
    const shortHistory: AgentThreadDetail = {
      threadId: 'short-thread',
      revision: 1,
      messages: [],
      activities: Array.from({ length: 1_000 }, (_, i) => makeShortRecord(i)),
    }
    const mixedHistory = makeMixedHistory(950, 50, 8_192)
    const bodies = new WindowActivityBodies(() => null)
    const sigSpy = vi.spyOn(detailMath, 'agentActivitySignature')
    try {
      const shortSent = bodies.detail(shortHistory)
      const shortSigCalls = sigSpy.mock.calls.length

      sigSpy.mockClear()
      const mixedSent = bodies.detail(mixedHistory)
      const mixedSigCalls = sigSpy.mock.calls.length

      expect(shortSigCalls).toBe(0)
      expect(shortSent).toBe(shortHistory)
      expect(mixedSigCalls).toBe(50)
      expect(mixedSent).not.toBe(mixedHistory)
      expect(mixedSent!.activities![0]).toBe(mixedHistory.activities![0])
      expect(mixedSent!.activities![950]!.cut?.output).toBeGreaterThan(2_048)
    } finally {
      sigSpy.mockRestore()
    }
  })

  it('skips agentActivitySignature and array/wrapper copies for short records in CutBodies.detail and CutBodies.delta', () => {
    const shortActivities = Array.from({ length: 1_000 }, (_, i) => makeShortRecord(i))
    const shortDetail: AgentThreadDetail = { threadId: 'short-host', revision: 1, messages: [], activities: shortActivities }
    const shortDelta: AgentThreadDetailDelta = {
      threadId: 'short-host',
      baseRevision: 1,
      revision: 2,
      messageDeltas: [],
      activityDeltas: shortActivities.slice(0, 20).map(record => ({ record })),
    }
    const cutBodies = new CutBodies()
    const sigSpy = vi.spyOn(detailMath, 'agentActivitySignature')
    try {
      const sentDetail = cutBodies.detail(shortDetail)
      const sentDelta = cutBodies.delta(shortDelta)
      const sigCalls = sigSpy.mock.calls.length

      expect(sigCalls).toBe(0)
      expect(sentDetail).toBe(shortDetail)
      expect(sentDelta).toBe(shortDelta)
    } finally {
      sigSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks WindowActivityBodies, CutBodies, utf8Bytes, and cutActivityBodies JSON cutting', () => {
    const RUNS = 7
    const mixedDetail = makeMixedHistory(1_850, 50, 100_000)
    const shortDetail: AgentThreadDetail = {
      threadId: 'short-bench',
      revision: 1,
      messages: [],
      activities: Array.from({ length: 2_000 }, (_, i) => makeShortRecord(i)),
    }
    const hostMixedDetail = makeMixedHistory(1_900, 100, 50_000)
    const oneMbString = `${'ASCII line 0123456789 with café and 🚀\n'.repeat(25_000)}`
    const jsonRecord: AgentActivity = {
      id: 'tool-json',
      turnId: 't-json',
      sequence: 1,
      kind: 'tool',
      status: 'completed',
      title: 'write_file',
      text: JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field_${i}`, `line ${i} `.repeat(80)]))),
    }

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

    const windowDetailMixed2000x3Ms = measure(() => {
      for (let i = 0; i < 3; i++) {
        const bodies = new WindowActivityBodies(() => null)
        const out = bodies.detail(mixedDetail)
        if (!out) throw new Error('expected detail')
      }
    })

    const windowDetailShort2000x20Ms = measure(() => {
      const bodies = new WindowActivityBodies(() => null)
      for (let i = 0; i < 20; i++) {
        const out = bodies.detail(shortDetail)
        if (!out) throw new Error('expected detail')
      }
    })

    const cutBodiesDetail2000x3Ms = measure(() => {
      for (let i = 0; i < 3; i++) {
        const cutBodies = new CutBodies()
        const out = cutBodies.detail(hostMixedDetail)
        if (!out.activities) throw new Error('expected activities')
      }
    })

    const utf8Bytes1MbX20Ms = measure(() => {
      let total = 0
      for (let i = 0; i < 20; i++) total += utf8Bytes(oneMbString)
      if (total === 0) throw new Error('unreachable')
    })

    const cutJsonX200Ms = measure(() => {
      let count = 0
      for (let i = 0; i < 200; i++) {
        const cut = cutActivityBodies(jsonRecord)
        if (cut.cut?.text) count++
      }
      if (count !== 200) throw new Error('expected cut')
    })

    console.info(`ACTIVITY-BODIES-BENCH ${JSON.stringify({
      runs: RUNS,
      windowDetailMixed2000x3Ms,
      windowDetailShort2000x20Ms,
      cutBodiesDetail2000x3Ms,
      utf8Bytes1MbX20Ms,
      cutJsonX200Ms,
    })}`)
  })
})
