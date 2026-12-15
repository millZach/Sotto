// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `placeActivities` in `src/renderer/src/agents/threadActivityView.ts`.
 *
 * Default CI runs only the deterministic work-count and placement sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/placeActivities.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentMessage } from '../../src/shared/agents'
import { placeActivities } from '../../src/renderer/src/agents/threadActivityView'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function iso(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 14, 12, 0, seconds)).toISOString()
}

function makeThreadFixture(turns: number, stepsPerTurn: number, options: { unshownTurns?: number; unanchoredSubagents?: number } = {}): {
  messages: AgentMessage[]
  activities: AgentActivity[]
} {
  const messages: AgentMessage[] = []
  const activities: AgentActivity[] = []
  const unshownTurns = options.unshownTurns ?? 0
  const unanchoredSubagents = options.unanchoredSubagents ?? 0
  let seq = 0
  for (let t = 0; t < turns; t++) {
    const baseSec = t * 60
    const userId = `u-${t}`
    const replyId = `r-${t}`
    const turnId = `turn-${t}`
    const isUnshown = t >= turns - unshownTurns
    if (!isUnshown) {
      messages.push({ id: userId, role: 'user', text: `Prompt ${t}`, createdAt: iso(baseSec) })
    }
    const anchor = isUnshown ? undefined : userId
    activities.push({
      id: `life-${t}`,
      turnId,
      sequence: seq++,
      kind: 'turn',
      status: t === turns - 1 ? 'running' : 'completed',
      title: 'Turn',
      startedAt: iso(baseSec + 1),
      ...(t === turns - 1 ? {} : { completedAt: iso(baseSec + 45) }),
      ...(anchor ? { afterMessageId: anchor } : {}),
    })
    for (let s = 0; s < stepsPerTurn; s++) {
      const id = `step-${t}-${s}`
      activities.push({
        id,
        turnId,
        sequence: seq++,
        kind: s % 4 === 0 ? 'file-change' : 'command',
        status: 'completed',
        title: `Step ${s}`,
        startedAt: iso(baseSec + 2 + s),
        completedAt: iso(baseSec + 3 + s),
        ...(anchor ? { afterMessageId: anchor } : {}),
      })
    }
    if (!isUnshown && unanchoredSubagents > 0 && t < unanchoredSubagents) {
      activities.push({
        id: `sub-${t}`,
        turnId: `child-turn-${t}`,
        parentId: `step-${t}-0`,
        sequence: seq++,
        kind: 'subagent',
        status: 'completed',
        title: `Subagent ${t}`,
        startedAt: iso(baseSec + 10),
        completedAt: iso(baseSec + 20),
      })
    }
    messages.push({ id: replyId, role: 'assistant', text: `Reply ${t}`, createdAt: iso(baseSec + 46) })
  }
  return { messages, activities }
}

describe('placeActivities work-count guards', () => {
  it('avoids Date.parse and per-activity Map rebuilds on anchored threads', () => {
    const { messages, activities } = makeThreadFixture(40, 24) // 40 turns × 25 records = 1,000 activities
    expect(activities).toHaveLength(1_000)

    const dateParseSpy = vi.spyOn(Date, 'parse')
    const mapSetSpy = vi.spyOn(Map.prototype, 'set')
    try {
      const placed = placeActivities(messages, messages, activities)
      const dateParseCalls = dateParseSpy.mock.calls.length
      const mapSetCalls = mapSetSpy.mock.calls.length

      // Positive controls: prove both spies record direct calls.
      const probeMs = Date.parse('2026-12-14T12:00:00.000Z')
      const probeMap = new Map([['probe', 1]])
      const dateParseAfterProbe = dateParseSpy.mock.calls.length
      const mapSetAfterProbe = mapSetSpy.mock.calls.length

      expect(dateParseCalls).toBe(0)
      expect(mapSetCalls).toBeLessThanOrEqual(320)
      expect(dateParseAfterProbe - dateParseCalls).toBe(1)
      expect(mapSetAfterProbe - mapSetCalls).toBe(1)
      expect(Number.isFinite(probeMs)).toBe(true)
      expect(probeMap.get('probe')).toBe(1)

      expect(placed.after.size).toBe(40)
      expect(placed.unshown.size).toBe(0)
      expect(placed.before.size).toBe(0)
      expect(placed.leading).toHaveLength(0)
      expect(placed.trailing).toHaveLength(0)
      expect(placed.after.get('u-0')![0]!.records).toHaveLength(24)
      expect(placed.after.get('u-39')![0]!.turn?.status).toBe('running')
    } finally {
      dateParseSpy.mockRestore()
      mapSetSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks placeActivities across anchored, windowed, unshown-turn, and child-subagent threads', () => {
    const RUNS = 7
    const anchored = makeThreadFixture(40, 24)
    const windowedRendered = anchored.messages.slice(-40)
    const withUnshown = makeThreadFixture(40, 24, { unshownTurns: 5 })
    const withSubagents = makeThreadFixture(40, 24, { unanchoredSubagents: 10 })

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

    const anchored1000x50Ms = measure(() => {
      for (let i = 0; i < 50; i++) {
        const res = placeActivities(anchored.messages, anchored.messages, anchored.activities)
        if (res.after.size !== 40) throw new Error('expected 40 groups')
      }
    })

    const anchored1000Windowed40x50Ms = measure(() => {
      for (let i = 0; i < 50; i++) {
        const res = placeActivities(anchored.messages, windowedRendered, anchored.activities)
        if (res.after.size !== 20) throw new Error('expected 20 visible groups')
      }
    })

    const unshownTurns1000x25Ms = measure(() => {
      for (let i = 0; i < 25; i++) {
        const res = placeActivities(withUnshown.messages, withUnshown.messages, withUnshown.activities)
        if (res.after.size !== 35 || res.unshown.size !== 5) throw new Error('expected 35 anchored + 5 unshown')
      }
    })

    const childSubagents1000x25Ms = measure(() => {
      for (let i = 0; i < 25; i++) {
        const res = placeActivities(withSubagents.messages, withSubagents.messages, withSubagents.activities)
        if (res.after.size !== 40) throw new Error('expected 40 anchored groups')
      }
    })

    console.info(`PLACE-ACTIVITIES-BENCH ${JSON.stringify({
      runs: RUNS,
      anchored1000x50Ms,
      anchored1000Windowed40x50Ms,
      unshownTurns1000x25Ms,
      childSubagents1000x25Ms,
    })}`)
  })
})
