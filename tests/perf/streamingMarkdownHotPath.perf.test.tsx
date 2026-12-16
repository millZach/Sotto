// @vitest-environment jsdom
/**
 * Work-count guards and opt-in paired benchmark for streaming Markdown boundary scanning:
 * `splitStreamingMarkdown` (`src/renderer/src/agents/MessageContent.tsx`) and
 * `isFenceClosed` (`src/shared/diagramSource.ts`).
 *
 * Default CI runs only the deterministic work-count and output sanity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/streamingMarkdownHotPath.perf.test.tsx --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import { splitStreamingMarkdown } from '../../src/renderer/src/agents/MessageContent'
import { isFenceClosed } from '../../src/shared/diagramSource'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeLongStreamingReply(): string {
  const lines: string[] = ['## Architecture review', '']
  for (let section = 0; section < 8; section++) {
    lines.push(`### Section ${section + 1}: streaming pipeline`, '')
    lines.push(`The worker flushes chunks in section ${section + 1} without rebuilding settled segments, keeping typing responsive while long answers arrive.`, '')
    lines.push('```ts')
    for (let i = 0; i < 30; i++) {
      lines.push(`export function stage_${section}_${i}(input: string): number { return input.length + ${i} }`)
    }
    lines.push('```', '')
    lines.push(`- item one in section ${section + 1}`, `- item two in section ${section + 1}`, '', `Summary paragraph ${section + 1} closes the section cleanly.`, '')
  }
  return lines.join('\n')
}

function makeLargeFencedBlock(closed: boolean): string {
  const lines: string[] = ['```ts']
  for (let i = 0; i < 400; i++) {
    lines.push(`export const line_${i} = "streaming code payload line ${i} with realistic width";`)
  }
  if (closed) lines.push('```', '')
  return lines.join('\n')
}

describe('streaming Markdown hot-path work-count guards', () => {
  // Run before prototype spies so V8's String/RegExp fast-path protector cells stay intact during timing.
  it.skipIf(!PERF_BENCH)('benchmarks splitStreamingMarkdown and isFenceClosed', () => {
    const RUNS = 7
    const reply = makeLongStreamingReply()
    const chunks = 80
    const step = Math.ceil(reply.length / chunks)
    const prefixes = Array.from({ length: chunks }, (_, i) => reply.slice(0, Math.min(reply.length, (i + 1) * step)))
    const openFence = makeLargeFencedBlock(false)
    const closedFence = makeLargeFencedBlock(true)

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

    const splitStreamingStream80x20Ms = measure(() => {
      let segmentCount = 0
      for (let repeat = 0; repeat < 20; repeat++) {
        for (let i = 0; i < prefixes.length; i++) {
          segmentCount += splitStreamingMarkdown(prefixes[i]!).length
        }
      }
      if (segmentCount === 0) throw new Error('expected segments')
    })

    const splitStreamingWhole2000Ms = measure(() => {
      let segmentCount = 0
      for (let i = 0; i < 2_000; i++) {
        segmentCount += splitStreamingMarkdown(reply).length
      }
      if (segmentCount === 0) throw new Error('expected segments')
    })

    const isFenceClosedOpen400x2000Ms = measure(() => {
      let closedCount = 0
      for (let i = 0; i < 2_000; i++) {
        if (isFenceClosed(openFence)) closedCount++
      }
      if (closedCount !== 0) throw new Error('expected open fence')
    })

    const isFenceClosedDone400x2000Ms = measure(() => {
      let closedCount = 0
      for (let i = 0; i < 2_000; i++) {
        if (isFenceClosed(closedFence)) closedCount++
      }
      if (closedCount !== 2_000) throw new Error('expected closed fence')
    })

    console.info(`STREAMING-MARKDOWN-HOT-PATH-BENCH ${JSON.stringify({
      runs: RUNS,
      replyBytes: reply.length,
      fenceBytes: closedFence.length,
      splitStreamingStream80x20Ms,
      splitStreamingWhole2000Ms,
      isFenceClosedOpen400x2000Ms,
      isFenceClosedDone400x2000Ms,
    })}`)
  })

  it('splits streaming Markdown with zero String.split, String.trim, and RegExp exec/test calls', () => {
    const reply = makeLongStreamingReply()
    let segments: string[]
    let splitCalls: number
    let trimCalls: number
    let execCalls: number
    let testCalls: number
    let splitAfterProbe: number
    let trimAfterProbe: number
    let execAfterProbe: number
    let testAfterProbe: number
    let probeSplit: string[]
    let probeTrim: string
    let probeExec: RegExpExecArray | null
    let probeTest: boolean

    const splitSpy = vi.spyOn(String.prototype, 'split')
    const trimSpy = vi.spyOn(String.prototype, 'trim')
    const execSpy = vi.spyOn(RegExp.prototype, 'exec')
    const testSpy = vi.spyOn(RegExp.prototype, 'test')
    try {
      segments = splitStreamingMarkdown(reply)
      splitCalls = splitSpy.mock.calls.length
      trimCalls = trimSpy.mock.calls.length
      execCalls = execSpy.mock.calls.length
      testCalls = testSpy.mock.calls.length

      probeSplit = 'a\nb'.split('\n')
      probeTrim = ' a '.trim()
      probeExec = /a/.exec('a')
      probeTest = /a/.test('a')
      splitAfterProbe = splitSpy.mock.calls.length
      trimAfterProbe = trimSpy.mock.calls.length
      execAfterProbe = execSpy.mock.calls.length
      testAfterProbe = testSpy.mock.calls.length
    } finally {
      splitSpy.mockRestore()
      trimSpy.mockRestore()
      execSpy.mockRestore()
      testSpy.mockRestore()
    }

    expect(splitCalls).toBe(0)
    expect(trimCalls).toBe(0)
    expect(execCalls).toBe(0)
    expect(testCalls).toBe(0)
    expect(splitAfterProbe - splitCalls).toBe(1)
    expect(trimAfterProbe - trimCalls).toBe(1)
    expect(execAfterProbe - execCalls).toBeGreaterThanOrEqual(1)
    expect(testAfterProbe - testCalls).toBe(1)
    expect(probeSplit).toEqual(['a', 'b'])
    expect(probeTrim).toBe('a')
    expect(probeExec?.[0]).toBe('a')
    expect(probeTest).toBe(true)
    expect(segments.length).toBeGreaterThan(10)
    expect(segments.join('')).toBe(reply)
  })

  it('checks isFenceClosed in O(first + last line) with zero String.replace, String.split, and RegExp.exec calls', () => {
    const openFence = makeLargeFencedBlock(false)
    const closedFence = makeLargeFencedBlock(true)
    let openResult: boolean
    let closedResult: boolean
    let replaceCalls: number
    let splitCalls: number
    let execCalls: number
    let replaceAfterProbe: number
    let splitAfterProbe: number
    let execAfterProbe: number
    let probeReplace: string
    let probeSplit: string[]
    let probeExec: RegExpExecArray | null

    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    const splitSpy = vi.spyOn(String.prototype, 'split')
    const execSpy = vi.spyOn(RegExp.prototype, 'exec')
    try {
      openResult = isFenceClosed(openFence)
      closedResult = isFenceClosed(closedFence)
      replaceCalls = replaceSpy.mock.calls.length
      splitCalls = splitSpy.mock.calls.length
      execCalls = execSpy.mock.calls.length

      probeReplace = 'a '.replace(' ', '')
      probeSplit = 'a\nb'.split('\n')
      probeExec = /a/.exec('a')
      replaceAfterProbe = replaceSpy.mock.calls.length
      splitAfterProbe = splitSpy.mock.calls.length
      execAfterProbe = execSpy.mock.calls.length
    } finally {
      replaceSpy.mockRestore()
      splitSpy.mockRestore()
      execSpy.mockRestore()
    }

    expect(replaceCalls).toBe(0)
    expect(splitCalls).toBe(0)
    expect(execCalls).toBe(0)
    expect(replaceAfterProbe - replaceCalls).toBe(1)
    expect(splitAfterProbe - splitCalls).toBe(1)
    expect(execAfterProbe - execCalls).toBe(1)
    expect(probeReplace).toBe('a')
    expect(probeSplit).toEqual(['a', 'b'])
    expect(probeExec?.[0]).toBe('a')
    expect(openResult).toBe(false)
    expect(closedResult).toBe(true)
  })
})
