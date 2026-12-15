// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/renderer/src/agents/liftedQuestions.ts`
 * and `src/renderer/src/agents/messageScrubberMarks.ts`.
 *
 * Default CI runs only the deterministic work-count and output sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/liftedQuestionsAndScrubber.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { AgentMessage } from '../../src/shared/agents'
import type { AgentThreadPrompt } from '../../src/shared/threadPrompts'
import { questionsIn } from '../../src/renderer/src/agents/liftedQuestions'
import { aboveWindow, joinedMarks, nearestTick, plainOpening, scrubberMarks, storedMarks, tickPlaces } from '../../src/renderer/src/agents/messageScrubberMarks'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

const AT = '2026-12-15T14:00:00.000Z'

function makeNonQuestionReplies(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    if (i % 3 === 0) {
      return `## Step ${i} complete\n\nChecked [PR #${3100 + i}](https://github.com/millZach/Sotto/pull/${3100 + i}?tab=checks&page=1) and confirmed all 14 checks passed.\n\n- Built \`out/main/index.js\` and \`out/host/index.js\` cleanly.\n- Ran \`npm run typecheck\` and \`npx eslint\` with zero warnings.`
    }
    if (i % 3 === 1) {
      return `Updated \`parseHeader(input?: string)\` to read \`record?.payload?.id\` safely.\n\n\`\`\`ts\nexport function pick(row?: { id?: string }): string {\n  return row?.id || 'none'\n}\n\`\`\`\n\nAll targeted tests passed on Windows and Linux.`
    }
    return `Verified the build on commit \`06fcbfd1e\` with zero console errors, zero page exceptions, and clean exit code 0. Temporary profiles were removed.`
  })
}

function makeMixedThreadReplies(count: number): string[] {
  const base = makeNonQuestionReplies(count)
  for (let i = 0; i < count; i += 8) {
    base[i] = `## Progress on slice ${i}\n\nI updated \`src/renderer/src/tools/diffDrawing.ts\` and ran the targeted suite.\n\nShould we merge this pull request now, or run one more pass on Linux first?`
  }
  return base
}

function makeLongReplyWithOneQuestion(index: number): string {
  const paras = Array.from({ length: 14 }, (_, p) =>
    `Paragraph ${index}.${p}: verified module \`step_${p}.ts\` against [the spec](https://example.test/docs?section=${p}) and confirmed all unit assertions stay green without regressions.`,
  )
  paras.push(`Paragraph ${index}.14: should we keep \`legacy_${index}\` behind the feature switch or remove it now?`)
  return paras.join('\n\n')
}

function makeStoredMarks(count: number) {
  const prompts: AgentThreadPrompt[] = Array.from({ length: count }, (_, i) => ({
    id: `s${i}`,
    createdAt: AT,
    text: `Stored prompt ${i}: check the diff output on line ${i}`,
    reply: { id: `sr${i}`, text: `Finished step ${i} and verified all checks cleanly.` },
  }))
  return storedMarks(prompts)
}

function makeWindowMessages(turns: number): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < turns; i++) {
    out.push({ id: `u${i}`, role: 'user', text: `Check turn ${i}`, createdAt: AT })
    out.push({ id: `r${i}a`, role: 'assistant', text: '   ', createdAt: AT })
    out.push({ id: `r${i}b`, role: 'assistant', text: `Completed turn ${i} with clean results.`, createdAt: AT })
  }
  return out
}

describe('liftedQuestions and messageScrubberMarks work-count guards', () => {
  // Run before prototype spies so V8's String/Array/RegExp fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks questionsIn, plainOpening, joinedMarks, scrubberMarks, and nearestTick', () => {
    const RUNS = 7
    const nonQuestions80 = makeNonQuestionReplies(80)
    const threadReplies = makeMixedThreadReplies(80)
    const openingInputs = Array.from({ length: 200 }, (_, i) => {
      if (i % 4 === 0) return `**Finished** step ${i} with \`build_${i}.mjs\` and [report](https://example.test/r/${i}).`
      if (i % 4 === 1) return `## Heading ${i}\n\n- Verified output ${i}`
      return `Completed step ${i} on Windows and Linux with zero errors and clean exit.`
    })
    const stored5000 = makeStoredMarks(5_000)
    const windowMsgs = makeWindowMessages(10)
    const places5000 = tickPlaces(5_000, 800).places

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

    const questionsInThread80x10Ms = measure(() => {
      let found = 0
      for (let r = 0; r < 10; r++) {
        for (let i = 0; i < threadReplies.length; i++) found += questionsIn(threadReplies[i]!).length
      }
      if (found !== 100) throw new Error(`expected 100 questions, got ${found}`)
    })

    const questionsInNonQuestion80x10Ms = measure(() => {
      let found = 0
      for (let r = 0; r < 10; r++) {
        for (let i = 0; i < nonQuestions80.length; i++) found += questionsIn(nonQuestions80[i]!).length
      }
      if (found !== 0) throw new Error(`expected 0 questions, got ${found}`)
    })

    const plainOpening200x40Ms = measure(() => {
      let chars = 0
      for (let r = 0; r < 40; r++) {
        for (let i = 0; i < openingInputs.length; i++) chars += plainOpening(openingInputs[i]!).length
      }
      if (chars === 0) throw new Error('expected opening text')
    })

    const scrubberStream5000x40Ms = measure(() => {
      let total = 0
      for (let r = 0; r < 40; r++) {
        total += joinedMarks(stored5000, scrubberMarks(windowMsgs)).length
      }
      if (total !== 40 * 5_010) throw new Error('expected 5010 joined marks')
    })

    const nearestTick5000x500Ms = measure(() => {
      let sum = 0
      for (let r = 0; r < 500; r++) {
        sum += nearestTick(places5000, 200 + (r % 400), 14)
      }
      if (sum < 0) throw new Error('expected tick hits')
    })

    console.info(`LIFTED-SCRUBBER-BENCH ${JSON.stringify({
      runs: RUNS,
      questionsInThread80x10Ms,
      questionsInNonQuestion80x10Ms,
      plainOpening200x40Ms,
      scrubberStream5000x40Ms,
      nearestTick5000x500Ms,
    })}`)
  })

  it('skips remark parsing on non-question replies and avoids redundant regex/array allocations in scrubber helpers', () => {
    const nonQuestions = makeNonQuestionReplies(60)
    const questionOutputs: string[][] = []
    const splitSpy = vi.spyOn(String.prototype, 'split')
    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    try {
      for (let i = 0; i < nonQuestions.length; i++) {
        questionOutputs.push(questionsIn(nonQuestions[i]!))
      }
      const splitCalls = splitSpy.mock.calls.length
      const replaceCalls = replaceSpy.mock.calls.length

      // Positive controls: prove both spies fire on direct calls.
      const probeSplit = 'a b'.split(' ')
      const probeReplace = 'a  b'.replace(/\s+/gu, ' ')
      const splitAfterProbe = splitSpy.mock.calls.length
      const replaceAfterProbe = replaceSpy.mock.calls.length

      expect(splitCalls).toBe(0)
      expect(replaceCalls).toBe(0)
      expect(splitAfterProbe - splitCalls).toBe(1)
      expect(replaceAfterProbe - replaceCalls).toBe(1)
      expect(probeSplit).toEqual(['a', 'b'])
      expect(probeReplace).toBe('a b')
    } finally {
      splitSpy.mockRestore()
      replaceSpy.mockRestore()
    }
    for (let i = 0; i < questionOutputs.length; i++) {
      expect(questionOutputs[i]).toEqual([])
    }

    const longReply = makeLongReplyWithOneQuestion(0)
    let longQuestions: string[]
    const longSplitSpy = vi.spyOn(String.prototype, 'split')
    try {
      longQuestions = questionsIn(longReply)
      const longSplitCalls = longSplitSpy.mock.calls.length

      const probeSplit = 'a b'.split(' ')
      const splitAfterProbe = longSplitSpy.mock.calls.length

      expect(longSplitCalls).toBe(2)
      expect(splitAfterProbe - longSplitCalls).toBe(1)
      expect(probeSplit).toEqual(['a', 'b'])
    } finally {
      longSplitSpy.mockRestore()
    }
    expect(longQuestions).toEqual(['Paragraph 0.14: should we keep `legacy_0` behind the feature switch or remove it now?'])

    const plainInputs = Array.from({ length: 200 }, (_, i) => `Completed step ${i} on Windows and Linux with clean exit code 0.`)
    const plainOutputs: string[] = []
    const plainReplaceSpy = vi.spyOn(String.prototype, 'replace')
    const plainTrimSpy = vi.spyOn(String.prototype, 'trim')
    try {
      for (let i = 0; i < plainInputs.length; i++) {
        plainOutputs.push(plainOpening(plainInputs[i]!))
      }
      const plainReplaceCalls = plainReplaceSpy.mock.calls.length
      const plainTrimCalls = plainTrimSpy.mock.calls.length

      const probeReplace = 'a  b'.replace(/\s+/gu, ' ')
      const probeTrim = ' x '.trim()
      const replaceAfterProbe = plainReplaceSpy.mock.calls.length
      const trimAfterProbe = plainTrimSpy.mock.calls.length

      expect(plainReplaceCalls).toBe(0)
      expect(plainTrimCalls).toBe(0)
      expect(replaceAfterProbe - plainReplaceCalls).toBe(1)
      expect(trimAfterProbe - plainTrimCalls).toBe(1)
      expect(probeReplace).toBe('a b')
      expect(probeTrim).toBe('x')
    } finally {
      plainReplaceSpy.mockRestore()
      plainTrimSpy.mockRestore()
    }
    expect(plainOutputs[0]).toBe(plainInputs[0])

    const stored = makeStoredMarks(1_000)
    const windowMsgs = makeWindowMessages(10)
    const windowMarks = scrubberMarks(windowMsgs)
    const slid = storedMarks([{ id: 'slid-1', createdAt: AT, text: 'Slid turn' }])
    let rebuiltWindow: ReturnType<typeof scrubberMarks>
    let joined: ReturnType<typeof joinedMarks>
    let above: ReturnType<typeof aboveWindow>
    const mapSpy = vi.spyOn(Array.prototype, 'map')
    const filterSpy = vi.spyOn(Array.prototype, 'filter')
    const trimSpy = vi.spyOn(String.prototype, 'trim')
    try {
      rebuiltWindow = scrubberMarks(windowMsgs)
      joined = joinedMarks(stored, windowMarks)
      above = aboveWindow(stored, slid)
      const mapCalls = mapSpy.mock.calls.length
      const filterCalls = filterSpy.mock.calls.length
      const trimCalls = trimSpy.mock.calls.length

      const probeMap = [1].map(x => x + 1)
      const probeFilter = [1, 2].filter(x => x > 1)
      const probeTrim = ' y '.trim()
      const mapAfterProbe = mapSpy.mock.calls.length
      const filterAfterProbe = filterSpy.mock.calls.length
      const trimAfterProbe = trimSpy.mock.calls.length

      expect(mapCalls).toBe(0)
      expect(filterCalls).toBe(0)
      expect(trimCalls).toBe(0)
      expect(mapAfterProbe - mapCalls).toBe(1)
      expect(filterAfterProbe - filterCalls).toBe(1)
      expect(trimAfterProbe - trimCalls).toBe(1)
      expect(probeMap).toEqual([2])
      expect(probeFilter).toEqual([2])
      expect(probeTrim).toBe('y')
    } finally {
      mapSpy.mockRestore()
      filterSpy.mockRestore()
      trimSpy.mockRestore()
    }
    expect(rebuiltWindow).toHaveLength(10)
    expect(joined).toHaveLength(1_010)
    expect(above).toHaveLength(1_001)
  })
})
