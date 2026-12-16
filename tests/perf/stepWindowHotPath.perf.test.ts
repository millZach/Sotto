// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/shared/stepWindow.ts`
 * (`stepWindowStart`, `detailInStepWindow`, and `deltaInStepWindow`).
 *
 * Default CI runs only the deterministic work-count and output sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/stepWindowHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentThreadDetail, AgentThreadDetailDelta } from '../../src/shared/agents'
import {
  STEP_WINDOW_STEPS,
  deltaInStepWindow,
  detailInStepWindow,
  stepWindowStart,
} from '../../src/shared/stepWindow'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const BASE_MS = Date.UTC(2026, 11, 15, 19, 0, 0)
const at = (second: number): string => new Date(BASE_MS + second * 1_000).toISOString()

function makeAnchoredDetail(turns: number, stepsPerTurn: number): AgentThreadDetail {
  const messages: AgentThreadDetail['messages'] = []
  const activities: AgentActivity[] = []
  let clock = 0
  let sequence = 0
  for (let turn = 0; turn < turns; turn++) {
    const askId = `ask-${turn}`
    messages.push({ id: askId, role: 'user', text: `Prompt ${turn}`, createdAt: at(clock++) })
    activities.push({
      id: `turn-${turn}`,
      turnId: askId,
      sequence: ++sequence,
      kind: 'turn',
      status: 'completed',
      title: 'Turn',
    } as AgentActivity)
    for (let step = 0; step < stepsPerTurn; step++) {
      activities.push({
        id: `step-${turn}-${step}`,
        turnId: askId,
        sequence: ++sequence,
        afterMessageId: askId,
        kind: 'command',
        status: 'completed',
        title: `Command ${step}`,
        startedAt: at(clock++),
      } as AgentActivity)
    }
    messages.push({ id: `answer-${turn}`, role: 'assistant', text: `Answer ${turn}`, createdAt: at(clock++) })
  }
  return { threadId: 'thread-perf', revision: 1, messages, activities }
}

describe('stepWindow hot-path work-count guards', () => {
  // Run before prototype spies so V8's Array/Date fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks stepWindowStart, detailInStepWindow, and deltaInStepWindow', () => {
    const RUNS = 7
    const longDetail = makeAnchoredDetail(100, 20)
    const longStart = stepWindowStart(longDetail, STEP_WINDOW_STEPS)!
    const shortDetail = makeAnchoredDetail(15, 10)
    const { cut: longCut } = detailInStepWindow(longDetail, longStart)
    const lastMessageId = longDetail.messages[longDetail.messages.length - 1]!.id
    const lastAskId = longDetail.messages[longDetail.messages.length - 2]!.id
    const streamingDelta: AgentThreadDetailDelta = {
      threadId: 'thread-perf',
      baseRevision: 1,
      revision: 2,
      messageDeltas: [{ id: lastMessageId, appendText: ' chunk' }],
      activityDeltas: [{
        record: {
          id: 'step-live',
          turnId: lastAskId,
          sequence: 9_999,
          afterMessageId: lastAskId,
          kind: 'command',
          status: 'running',
          title: 'Running tests',
        } as AgentActivity,
      }],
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

    const stepWindowStartAnchored2000x50Ms = measure(() => {
      let minSeqSum = 0
      for (let i = 0; i < 50; i++) {
        const s = stepWindowStart(longDetail, STEP_WINDOW_STEPS)
        if (!s) throw new Error('expected step window start')
        minSeqSum += s.minSequence
      }
      if (minSeqSum <= 0) throw new Error('unexpected minSequence sum')
    })

    const detailInStepWindowAnchored2000x50Ms = measure(() => {
      let keptSum = 0
      for (let i = 0; i < 50; i++) {
        const { cut } = detailInStepWindow(longDetail, longStart)
        keptSum += cut.steps
      }
      if (keptSum !== 50 * STEP_WINDOW_STEPS) throw new Error('unexpected kept step count')
    })

    const detailInStepWindowFull150x500Ms = measure(() => {
      let stepsSum = 0
      for (let i = 0; i < 500; i++) {
        const s = stepWindowStart(shortDetail, STEP_WINDOW_STEPS)
        const { cut } = detailInStepWindow(shortDetail, s)
        stepsSum += cut.steps
      }
      if (stepsSum !== 500 * 150) throw new Error('unexpected full step count')
    })

    const deltaInStepWindow100000Ms = measure(() => {
      let sameCount = 0
      for (let i = 0; i < 100_000; i++) {
        if (deltaInStepWindow(streamingDelta, longCut) === streamingDelta) sameCount++
      }
      if (sameCount !== 100_000) throw new Error('expected untouched streaming delta')
    })

    console.info(`STEP-WINDOW-HOT-PATH-BENCH ${JSON.stringify({
      runs: RUNS,
      stepWindowStartAnchored2000x50Ms,
      detailInStepWindowAnchored2000x50Ms,
      detailInStepWindowFull150x500Ms,
      deltaInStepWindow100000Ms,
    })}`)
  })

  it('skips Date.parse, sort, and map on ordered anchored stepWindowStart and detailInStepWindow', () => {
    const detail = makeAnchoredDetail(40, 10)
    let start: ReturnType<typeof stepWindowStart>
    let windowed: ReturnType<typeof detailInStepWindow>
    let dateParseCalls: number
    let sortCalls: number
    let mapCalls: number
    let dateParseAfterProbe: number
    let sortAfterProbe: number
    let mapAfterProbe: number
    let probeDate: number
    let probeSort: number[]
    let probeMap: number[]

    const dateParseSpy = vi.spyOn(Date, 'parse')
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    const mapSpy = vi.spyOn(Array.prototype, 'map')
    try {
      start = stepWindowStart(detail, STEP_WINDOW_STEPS)
      windowed = detailInStepWindow(detail, start)
      dateParseCalls = dateParseSpy.mock.calls.length
      sortCalls = sortSpy.mock.calls.length
      mapCalls = mapSpy.mock.calls.length

      probeDate = Date.parse('2026-12-15T19:00:00.000Z')
      probeSort = [2, 1].sort((a, b) => a - b)
      probeMap = [1, 2].map(x => x + 1)
      dateParseAfterProbe = dateParseSpy.mock.calls.length
      sortAfterProbe = sortSpy.mock.calls.length
      mapAfterProbe = mapSpy.mock.calls.length
    } finally {
      dateParseSpy.mockRestore()
      sortSpy.mockRestore()
      mapSpy.mockRestore()
    }

    expect(dateParseCalls).toBe(0)
    expect(sortCalls).toBe(0)
    expect(mapCalls).toBe(0)
    expect(dateParseAfterProbe - dateParseCalls).toBe(1)
    expect(sortAfterProbe - sortCalls).toBe(1)
    expect(mapAfterProbe - mapCalls).toBe(1)
    expect(probeDate).toBe(BASE_MS)
    expect(probeSort).toEqual([1, 2])
    expect(probeMap).toEqual([2, 3])
    expect(start).toEqual({ from: 'ask-20', minSequence: 222 })
    expect(windowed.cut.steps).toBe(STEP_WINDOW_STEPS)
    expect(windowed.detail.earlierSteps).toBe(200)
  })

  it('skips filter and sort on full-thread stepWindowStart/detailInStepWindow and skips some and filter on inside-window deltas', () => {
    const shortDetail = makeAnchoredDetail(15, 10)
    const longDetail = makeAnchoredDetail(40, 10)
    const longStart = stepWindowStart(longDetail, STEP_WINDOW_STEPS)!
    const { cut: longCut } = detailInStepWindow(longDetail, longStart)
    const lastMessageId = longDetail.messages[longDetail.messages.length - 1]!.id
    const lastAskId = longDetail.messages[longDetail.messages.length - 2]!.id
    const insideDelta: AgentThreadDetailDelta = {
      threadId: 'thread-perf',
      baseRevision: 1,
      revision: 2,
      messageDeltas: [{ id: lastMessageId, appendText: ' more' }],
      activityDeltas: [{
        record: {
          id: 'step-new',
          turnId: lastAskId,
          sequence: 9_999,
          afterMessageId: lastAskId,
          kind: 'command',
          status: 'running',
          title: 'Running',
        } as AgentActivity,
      }],
    }

    let shortStart: ReturnType<typeof stepWindowStart>
    let fullResult: ReturnType<typeof detailInStepWindow>
    let deltaOut: AgentThreadDetailDelta
    let filterCalls: number
    let sortCalls: number
    let someCalls: number
    let filterAfterProbe: number
    let sortAfterProbe: number
    let someAfterProbe: number
    let probeFilter: number[]
    let probeSort: number[]
    let probeSome: boolean

    const filterSpy = vi.spyOn(Array.prototype, 'filter')
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    const someSpy = vi.spyOn(Array.prototype, 'some')
    try {
      shortStart = stepWindowStart(shortDetail, STEP_WINDOW_STEPS)
      fullResult = detailInStepWindow(shortDetail, shortStart)
      deltaOut = deltaInStepWindow(insideDelta, longCut)
      filterCalls = filterSpy.mock.calls.length
      sortCalls = sortSpy.mock.calls.length
      someCalls = someSpy.mock.calls.length

      probeFilter = [1, 2].filter(x => x > 1)
      probeSort = [2, 1].sort((a, b) => a - b)
      probeSome = [1, 2].some(x => x === 2)
      filterAfterProbe = filterSpy.mock.calls.length
      sortAfterProbe = sortSpy.mock.calls.length
      someAfterProbe = someSpy.mock.calls.length
    } finally {
      filterSpy.mockRestore()
      sortSpy.mockRestore()
      someSpy.mockRestore()
    }

    expect(filterCalls).toBe(0)
    expect(sortCalls).toBe(0)
    expect(someCalls).toBe(0)
    expect(filterAfterProbe - filterCalls).toBe(1)
    expect(sortAfterProbe - sortCalls).toBe(1)
    expect(someAfterProbe - someCalls).toBe(1)
    expect(probeFilter).toEqual([2])
    expect(probeSort).toEqual([1, 2])
    expect(probeSome).toBe(true)
    expect(shortStart).toBeNull()
    expect(fullResult.detail).toBe(shortDetail)
    expect(fullResult.cut.steps).toBe(150)
    expect(deltaOut).toBe(insideDelta)
  })
})
