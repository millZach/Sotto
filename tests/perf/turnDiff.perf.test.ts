// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/shared/turnDiff.ts`.
 *
 * Default CI runs only the deterministic work-count and output-parity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/turnDiff.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import { shortestEdits, turnPatch } from '../../src/shared/turnDiff'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeSourceLines(count: number, prefix = 'const value'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${i} = computeStep(${i}, 'item-${i % 17}')`)
}

function makeWordTokens(count: number, salt = ''): string[] {
  return Array.from({ length: count }, (_, i) => `tok${salt}_${i % 29}_${i}`)
}

describe('turnDiff work-count guards', () => {
  it('avoids Int32Array.prototype.slice trace copies in shortestEdits and Array.prototype.filter passes in turnPatch', () => {
    const baseLines = makeSourceLines(3_000)
    const editedLines = baseLines.slice()
    for (let i = 0; i < 15; i++) {
      const idx = 200 + i * 170
      editedLines[idx] = `const updated${idx} = computeStep(${idx}, 'changed-${i}')`
    }
    const beforeSmall = `${baseLines.join('\n')}\n`
    const afterSmall = `${editedLines.join('\n')}\n`

    const bigBefore = `${makeSourceLines(1_100, 'old').join('\n')}\n`
    const bigAfter = `${makeSourceLines(1_100, 'new').join('\n')}\n`

    const wordsA = makeWordTokens(200)
    const wordsB = wordsA.slice()
    for (let i = 0; i < 20; i++) wordsB[i * 9] = `changed_${i}`

    const sliceSpy = vi.spyOn(Int32Array.prototype, 'slice')
    const filterSpy = vi.spyOn(Array.prototype, 'filter')
    try {
      const smallPatch = turnPatch('src/example.ts', beforeSmall, afterSmall)
      const fallbackPatch = turnPatch('src/rewritten.ts', bigBefore, bigAfter)
      const wordEdits = shortestEdits(wordsA, wordsB, 256)
      const sliceCalls = sliceSpy.mock.calls.length
      const filterCalls = filterSpy.mock.calls.length

      // Positive controls: prove both spies fire on direct Int32Array.slice and Array.filter calls.
      const probeSlice = new Int32Array(2).slice()
      const probeFilter = [1, 2, 3].filter(n => n > 1)
      const sliceCallsAfterProbe = sliceSpy.mock.calls.length
      const filterCallsAfterProbe = filterSpy.mock.calls.length

      expect(sliceCalls).toBe(0)
      expect(filterCalls).toBe(0)
      expect(sliceCallsAfterProbe - sliceCalls).toBe(1)
      expect(filterCallsAfterProbe - filterCalls).toBe(1)
      expect(probeSlice).toHaveLength(2)
      expect(probeFilter).toEqual([2, 3])

      expect(smallPatch.additions).toBe(15)
      expect(smallPatch.deletions).toBe(15)
      expect(fallbackPatch.additions).toBe(1_100)
      expect(fallbackPatch.deletions).toBe(1_100)
      expect(wordEdits).not.toBeNull()
      expect(wordEdits!.filter(e => e.kind !== 'same')).toHaveLength(40)
    } finally {
      sliceSpy.mockRestore()
      filterSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks turnPatch and shortestEdits hot paths', () => {
    const RUNS = 7
    const base5000 = makeSourceLines(5_000)
    const edited5000 = base5000.slice()
    edited5000[1_200] = 'const changedA = true'
    edited5000[2_500] = 'const changedB = true'
    edited5000[3_800] = 'const changedC = true'
    edited5000.splice(4_200, 0, 'const insertedD = true')
    const before5000 = `${base5000.join('\n')}\n`
    const after5000 = `${edited5000.join('\n')}\n`

    const wsAfter5000 = `${edited5000.map((line, i) => (i % 25 === 0 ? `  ${line}  ` : line)).join('\n')}\n`

    const bigBefore = `${makeSourceLines(1_200, 'old').join('\n')}\n`
    const bigAfter = `${makeSourceLines(1_200, 'new').join('\n')}\n`

    const wordPairs = Array.from({ length: 200 }, (_, pair) => {
      const a = makeWordTokens(36, `p${pair}`)
      const b = a.slice()
      b[4] = `editA_${pair}`
      b[17] = `editB_${pair}`
      b.splice(28, 0, `insertC_${pair}`)
      return [a, b] as const
    })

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

    const turnPatchSmallEdit5000x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        const res = turnPatch('src/large.ts', before5000, after5000)
        if (res.additions !== 4 || res.deletions !== 3) throw new Error('unexpected counts')
      }
    })

    const turnPatchIdentical5000x50Ms = measure(() => {
      for (let i = 0; i < 50; i++) {
        const res = turnPatch('src/large.ts', before5000, before5000)
        if (res.patch !== '') throw new Error('expected empty patch')
      }
    })

    const turnPatchIgnoreWs5000x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        const res = turnPatch('src/large.ts', before5000, wsAfter5000, true)
        if (res.additions !== 4 || res.deletions !== 3) throw new Error('unexpected ws counts')
      }
    })

    const turnPatchFallback1200x5Ms = measure(() => {
      for (let i = 0; i < 5; i++) {
        const res = turnPatch('src/rewritten.ts', bigBefore, bigAfter)
        if (res.additions !== 1_200 || res.deletions !== 1_200) throw new Error('unexpected fallback counts')
      }
    })

    const shortestEditsWordPairs200x20Ms = measure(() => {
      for (let i = 0; i < 20; i++) {
        for (let p = 0; p < wordPairs.length; p++) {
          const [a, b] = wordPairs[p]!
          const edits = shortestEdits(a, b, 256)
          if (!edits) throw new Error('expected word edits')
        }
      }
    })

    console.info(`TURN-DIFF-BENCH ${JSON.stringify({
      runs: RUNS,
      turnPatchSmallEdit5000x20Ms,
      turnPatchIdentical5000x50Ms,
      turnPatchIgnoreWs5000x20Ms,
      turnPatchFallback1200x5Ms,
      shortestEditsWordPairs200x20Ms,
    })}`)
  })
})
