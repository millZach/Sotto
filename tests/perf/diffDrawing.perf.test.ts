// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/renderer/src/tools/diffDrawing.ts`.
 *
 * Default CI runs only the deterministic work-count and decoration sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/diffDrawing.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import type { DiffLine } from '../../src/renderer/src/tools/changesStore'
import { changedWords, decorateDiff, editWeight, markdownPaint, paintedParts, wordSegments, type LinePaint } from '../../src/renderer/src/tools/diffDrawing'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeDocumentDiffLines(pairs: number): DiffLine[] {
  const lines: DiffLine[] = [{ kind: 'hunk', text: '@@ -1,60 +1,60 @@ # Guide', oldLine: null, newLine: null }]
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < pairs; i += 4) {
    lines.push({ kind: 'context', text: `## Section ${i / 4 + 1}`, oldLine: oldLine++, newLine: newLine++ })
    const group = Math.min(4, pairs - i)
    for (let j = 0; j < group; j++) {
      const idx = i + j
      lines.push({
        kind: 'remove',
        text: `The **older** worker ${idx} reads \`config_${idx}.json\` and waits for the previous reply before saving changes.`,
        oldLine: oldLine++,
        newLine: null,
      })
    }
    for (let j = 0; j < group; j++) {
      const idx = i + j
      lines.push({
        kind: 'add',
        text: `The **newer** worker ${idx} reads \`config_${idx}.json\` and flushes the current reply before saving changes.`,
        oldLine: null,
        newLine: newLine++,
      })
    }
  }
  return lines
}

function makeCodeDiffLines(pairs: number): DiffLine[] {
  const lines: DiffLine[] = [{ kind: 'hunk', text: '@@ -1,100 +1,100 @@ export function run', oldLine: null, newLine: null }]
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < pairs; i += 5) {
    lines.push({ kind: 'context', text: `  // block ${i / 5}`, oldLine: oldLine++, newLine: newLine++ })
    const group = Math.min(5, pairs - i)
    for (let j = 0; j < group; j++) {
      const idx = i + j
      lines.push({
        kind: 'remove',
        text: `  const item${idx} = computeLegacyStep(records[${idx}], previousState, ${idx});`,
        oldLine: oldLine++,
        newLine: null,
      })
    }
    for (let j = 0; j < group; j++) {
      const idx = i + j
      lines.push({
        kind: 'add',
        text: `  const item${idx} = computeFastStep(records[${idx}], currentState, ${idx + 1});`,
        oldLine: null,
        newLine: newLine++,
      })
    }
  }
  return lines
}

function makePaintedLines(count: number): { readonly text: string; readonly paint: Pick<LinePaint, 'tokens' | 'marks'> }[] {
  return Array.from({ length: count }, (_, i) => {
    const text = `  const result${i} = buildValue(input_${i}, 'label-${i}', true) // note ${i}`
    const tokens = [
      { start: 2, end: 7, className: 'hljs-keyword' },
      { start: 20, end: 30, className: 'hljs-title function_' },
      { start: 41, end: 50 + String(i).length, className: 'hljs-string' },
      { start: text.indexOf('//'), end: text.length, className: 'hljs-comment' },
    ]
    const marks = i % 2 === 0
      ? [{ start: 20, end: 30 }, { start: text.length - 6, end: text.length }]
      : []
    return { text, paint: { tokens, marks } }
  })
}

describe('diffDrawing work-count guards', () => {
  // Run before the prototype-spying guard so V8's String/RegExp fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks decorateDiff, paintedParts, changedWords, and wordSegments', () => {
    const RUNS = 7
    const docLines = makeDocumentDiffLines(60)
    const codeLines = makeCodeDiffLines(100)
    const painted = makePaintedLines(500)
    const prosePairs = Array.from({ length: 100 }, (_, i) => [
      `The older **service** ${i} reads \`item_${i}.json\` and waits for the prior answer before writing the summary.`,
      `The newer **service** ${i} reads \`item_${i}.json\` and flushes the latest answer before writing the summary.`,
    ] as const)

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

    const decorateDocDiff60x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        const out = decorateDiff(docLines, { reading: 'document' })
        if (out.pairs.size !== 60 || out.inline.size !== 60) throw new Error('expected 60 document pairs')
      }
    })

    const decorateCodeDiff100x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        const out = decorateDiff(codeLines, { reading: 'code' })
        if (out.pairs.size !== 100) throw new Error('expected 100 code pairs')
      }
    })

    const paintedParts500x40Ms = measure(() => {
      let sum = 0
      for (let i = 0; i < 40; i++) {
        for (let j = 0; j < painted.length; j++) {
          const entry = painted[j]!
          sum += paintedParts(entry.text, entry.paint).length
        }
      }
      if (sum === 0) throw new Error('expected parts')
    })

    const wordSegments100x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        for (let j = 0; j < prosePairs.length; j++) {
          const [before, after] = prosePairs[j]!
          const segs = wordSegments(before, after)
          if (!segs || editWeight(before, after, segs) !== 'edited') throw new Error('expected edited')
          const cw = changedWords(before, after, true)
          if (!cw || cw.before.length === 0) throw new Error('expected changedWords')
        }
      }
    })

    const mixedMarkdownLines = Array.from({ length: 200 }, (_, i) => {
      if (i % 6 === 0) return `## Section ${i}`
      if (i % 6 === 1) return `- Item ${i} with **bold** and \`code_${i}\` details.`
      if (i % 6 === 2) return `The **older** worker ${i} reads \`config_${i}.json\` and waits for the reply.`
      return `Plain prose sentence ${i} describing how the diff viewer draws unchanged context lines.`
    })

    const markdownPaint200x20Ms = measure(() => {
      let count = 0
      for (let i = 0; i < 20; i++) {
        for (let j = 0; j < mixedMarkdownLines.length; j++) {
          const paintedLine = markdownPaint(mixedMarkdownLines[j]!)
          if (paintedLine.tokens) count += paintedLine.tokens.length
        }
      }
      if (count === 0) throw new Error('expected markdown tokens')
    })

    console.info(`DIFF-DRAWING-BENCH ${JSON.stringify({
      runs: RUNS,
      decorateDocDiff60x20Ms,
      decorateCodeDiff100x20Ms,
      paintedParts500x40Ms,
      wordSegments100x20Ms,
      markdownPaint200x20Ms,
    })}`)
  })

  it('avoids Set allocations in paintedParts, regex work on plain markdown lines, and String.replace / duplicate tokenization in decorateDiff', () => {
    const docLines = makeDocumentDiffLines(40)
    const painted = makePaintedLines(200)

    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    const matchSpy = vi.spyOn(String.prototype, 'match')
    try {
      const decorated = decorateDiff(docLines, { reading: 'document' })
      const replaceCalls = replaceSpy.mock.calls.length
      const matchCalls = matchSpy.mock.calls.length

      // Positive controls: prove both spies fire on direct replace/match calls.
      const probeReplace = 'a b'.replace(/\s+/gu, '')
      const probeMatch = 'hello world'.match(/\w+/gu)
      const replaceAfterProbe = replaceSpy.mock.calls.length
      const matchAfterProbe = matchSpy.mock.calls.length

      expect(replaceCalls).toBe(0)
      expect(matchCalls).toBe(160)
      expect(replaceAfterProbe - replaceCalls).toBe(1)
      expect(matchAfterProbe - matchCalls).toBe(1)
      expect(probeReplace).toBe('ab')
      expect(probeMatch).toEqual(['hello', 'world'])

      expect(decorated.pairs.size).toBe(40)
      expect(decorated.inline.size).toBe(40)
      expect(decorated.reworked.size).toBe(0)
    } finally {
      replaceSpy.mockRestore()
      matchSpy.mockRestore()
    }

    const setAddSpy = vi.spyOn(Set.prototype, 'add')
    try {
      let totalParts = 0
      for (let i = 0; i < painted.length; i++) {
        const entry = painted[i]!
        const parts = paintedParts(entry.text, entry.paint)
        totalParts += parts.length
      }
      const setAddCalls = setAddSpy.mock.calls.length

      // Positive control: prove Set.prototype.add spy fires on direct Set construction.
      const probeSet = new Set([1])
      const setAddAfterProbe = setAddSpy.mock.calls.length

      expect(setAddCalls).toBe(0)
      expect(setAddAfterProbe - setAddCalls).toBe(1)
      expect(probeSet.has(1)).toBe(true)
      expect(totalParts).toBeGreaterThan(painted.length)
    } finally {
      setAddSpy.mockRestore()
    }

    const plainProse = Array.from({ length: 100 }, (_, i) => `Plain prose sentence number ${i} with no markdown syntax on this line.`)
    const plainResults: ReturnType<typeof markdownPaint>[] = []
    const execSpy = vi.spyOn(RegExp.prototype, 'exec')
    const testSpy = vi.spyOn(RegExp.prototype, 'test')
    try {
      for (let i = 0; i < plainProse.length; i++) {
        plainResults.push(markdownPaint(plainProse[i]!))
      }
      const execCalls = execSpy.mock.calls.length
      const testCalls = testSpy.mock.calls.length

      // Positive controls: measure exec before test (RegExp.prototype.test delegates to exec).
      const probeExec = /^## /.exec('## Heading')
      const execAfterProbe = execSpy.mock.calls.length
      const probeTest = /^\|.*\|$/.test('| a |')
      const testAfterProbe = testSpy.mock.calls.length

      expect(execCalls).toBe(0)
      expect(testCalls).toBe(0)
      expect(execAfterProbe - execCalls).toBe(1)
      expect(testAfterProbe - testCalls).toBe(1)
      expect(probeExec?.[0]).toBe('## ')
      expect(probeTest).toBe(true)
    } finally {
      execSpy.mockRestore()
      testSpy.mockRestore()
    }
    for (let i = 0; i < plainResults.length; i++) {
      expect(plainResults[i]).toEqual({})
    }
  })
})
