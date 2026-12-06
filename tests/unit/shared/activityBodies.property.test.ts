// @vitest-environment node
/**
 * Deterministic property tests for `src/shared/activityBodies.ts`.
 *
 * Targets historical bug classes in UTF-8 byte counting, line-bounded text
 * cutting, surrogate-pair preservation (`4c531a8d0`), JSON tool-input
 * shortening, agent step stripping (`6b26552a0`), and cut-body signature /
 * delta interaction (`d8f629ea1`).
 */
import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_BODY_LIMIT,
  CutBodies,
  activityBodySize,
  cutActivityBodies,
  cutText,
  utf8Bytes,
} from '../../../src/shared/activityBodies'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import {
  agentActivitySignature,
  applyAgentThreadDetailDelta,
  diffAgentThreadDetail,
} from '../../../src/shared/agentThreadDetail'
import type { AgentThreadDetail } from '../../../src/shared/agents'
import {
  ACTIVITY_KINDS,
  BROKEN_SURROGATE_RE,
  UNICODE_TOKENS,
  makeSubagentStep,
} from './activityGenerators'
import { assertProperty, shrinkString } from './seededProperty'

const LONE_SURROGATE_TOKENS = [...UNICODE_TOKENS, '\ud800', '\udc00', '\udbff', '\udfff'] as const

/**
 * Recursively verifies that a cut JSON value preserves the original structure,
 * keeps every string as a prefix of its original value, and introduces no split
 * UTF-16 surrogate pairs.
 */
function expectCutJsonPreservesShape(original: unknown, cut: unknown): void {
  if (typeof original === 'string') {
    expect(typeof cut).toBe('string')
    const decoded = cut as string
    expect(decoded).not.toMatch(BROKEN_SURROGATE_RE)
    expect(original.startsWith(decoded)).toBe(true)
    return
  }
  if (Array.isArray(original)) {
    expect(Array.isArray(cut)).toBe(true)
    expect(cut as unknown[]).toHaveLength(original.length)
    for (let index = 0; index < original.length; index++) {
      expectCutJsonPreservesShape(original[index], (cut as unknown[])[index])
    }
    return
  }
  if (original !== null && typeof original === 'object') {
    expect(cut !== null && typeof cut === 'object' && !Array.isArray(cut)).toBe(true)
    const originalEntries = Object.entries(original)
    const cutRecord = cut as Record<string, unknown>
    expect(Object.keys(cutRecord).sort()).toEqual(originalEntries.map(([key]) => key).sort())
    for (const [key, value] of originalEntries) {
      expect(key).not.toMatch(BROKEN_SURROGATE_RE)
      expectCutJsonPreservesShape(value, cutRecord[key])
    }
    return
  }
  expect(cut).toEqual(original)
}

describe('activityBodies property tests', () => {
  it('matches Buffer.byteLength for arbitrary Unicode and lone-surrogate strings', () => {
    assertProperty<string>({
      name: 'utf8Bytes matches Buffer.byteLength',
      seed: 0x00f8_b17e,
      trials: 250,
      generate: (rng) => rng.stringFrom(LONE_SURROGATE_TOKENS, 0, 80),
      shrink: shrinkString,
      check: (value) => {
        expect(utf8Bytes(value)).toBe(Buffer.byteLength(value, 'utf8'))
      },
    })
  })

  it('enforces byte cap, line boundary, surrogate safety, maximality, and idempotency in cutText', () => {
    interface CutTextCase {
      readonly value: string
      readonly keep: 'start' | 'end'
      readonly limit: number
    }
    assertProperty<CutTextCase>({
      name: 'cutText byte bound, surrogate safety, maximality, and idempotency',
      seed: 0x0c07_7e87,
      trials: 250,
      generate: (rng) => {
        const lineCount = rng.int(1, 14)
        const value = Array.from({ length: lineCount }, () => rng.stringFrom(UNICODE_TOKENS, 0, 28)).join(
          rng.bool(0.85) ? '\n' : '',
        )
        return {
          value,
          keep: rng.bool() ? 'start' : 'end',
          limit: rng.int(0, Math.max(4, utf8Bytes(value) + 8)),
        }
      },
      shrink: ({ value, keep, limit }) => shrinkString(value).map(next => ({ value: next, keep, limit })),
      check: ({ value, keep, limit }) => {
        const result = cutText(value, keep, limit)
        expect(utf8Bytes(result)).toBeLessThanOrEqual(limit)
        expect(result).not.toMatch(BROKEN_SURROGATE_RE)
        if (utf8Bytes(value) <= limit) {
          expect(result).toBe(value)
          return
        }
        if (keep === 'start') {
          expect(value.startsWith(result)).toBe(true)
          if (result.length > 0 || value[0] === '\n') {
            expect(value[result.length]).toBe('\n')
            const nextBreak = value.indexOf('\n', result.length + 1)
            const oneMoreLine = nextBreak < 0 ? value : value.slice(0, nextBreak)
            expect(utf8Bytes(oneMoreLine)).toBeGreaterThan(limit)
          } else {
            const firstBreak = value.indexOf('\n')
            if (firstBreak >= 0) expect(utf8Bytes(value.slice(0, firstBreak))).toBeGreaterThan(limit)
          }
        } else {
          expect(value.endsWith(result)).toBe(true)
          if (result.length > 0 || value.at(-1) === '\n') {
            expect(value[value.length - result.length - 1]).toBe('\n')
            const cutIndex = value.length - result.length - 1
            const prevBreak = cutIndex > 0 ? value.lastIndexOf('\n', cutIndex - 1) : -1
            const oneMoreLine = prevBreak < 0 ? value : value.slice(prevBreak + 1)
            expect(utf8Bytes(oneMoreLine)).toBeGreaterThan(limit)
          } else {
            const lastBreak = value.lastIndexOf('\n')
            if (lastBreak >= 0) expect(utf8Bytes(value.slice(lastBreak + 1))).toBeGreaterThan(limit)
          }
        }
        expect(cutText(result, keep, limit)).toBe(result)
      },
    })
  })

  it('bounds bodies, keeps output suffix and cut.text metadata, preserves decoded JSON surrogates, and strips only agent steps', () => {
    interface CutRecordCase {
      readonly record: AgentActivity
      readonly limit: number
      readonly structuredJson: boolean
      readonly tailGrowth: string
    }
    assertProperty<CutRecordCase>({
      name: 'cutActivityBodies bounds, JSON preservation, step stripping, and delta safety',
      seed: 0x0c07_b0d1,
      trials: 160,
      generate: (rng) => {
        const limit = rng.pick([96, 160, 256, 512, ACTIVITY_BODY_LIMIT] as const)
        const kind = rng.pick(ACTIVITY_KINDS)
        const structuredJson = !['reasoning', 'plan', 'status', 'turn'].includes(kind) && rng.bool(0.6)
        const longLines = (count: number) =>
          Array.from({ length: count }, () => rng.stringFrom(UNICODE_TOKENS, 4, 24)).join('\n')
        const text = structuredJson
          ? JSON.stringify(
            rng.bool()
              ? { file_path: 'src/a.ts', body: longLines(rng.int(4, 24)), note: longLines(rng.int(1, 10)) }
              : [longLines(rng.int(4, 20)), { key: 'keep', detail: longLines(rng.int(2, 12)) }],
            null,
            rng.bool() ? 2 : 0,
          )
          : longLines(rng.int(1, 24))
        const output = rng.bool(0.8) ? longLines(rng.int(1, 24)) : undefined
        const changes = rng.bool(0.6)
          ? Array.from({ length: rng.int(1, 3) }, (_, index) => ({
            path: `src/f${index}.ts`,
            kind: 'edit',
            diff: longLines(rng.int(1, 18)),
          }))
          : undefined
        const hasAgentSteps = rng.bool(0.5)
        const record: AgentActivity = {
          id: 'cut-prop',
          turnId: 't-1',
          sequence: 1,
          kind,
          status: 'running',
          title: 'Work',
          ...(output !== undefined ? { output } : {}),
          text,
          ...(changes ? { changes } : {}),
          ...(hasAgentSteps
            ? {
              agents: [{
                id: 'sub-1',
                status: 'running',
                title: 'Investigator',
                steps: [makeSubagentStep(rng, 'step-1')],
                stepsTotal: 1,
              }],
            }
            : {}),
        }
        return { record, limit, structuredJson, tailGrowth: rng.stringFrom(UNICODE_TOKENS, 2, 14) }
      },
      check: ({ record, limit, structuredJson, tailGrowth }) => {
        const snapshot = structuredClone(record)
        const cut = cutActivityBodies(record, limit)

        expect(record).toEqual(snapshot)

        // Independently derive expected agents (never calling production `stripAgentSteps`).
        const expectedAgents = record.agents?.map((agent) => {
          const { steps: _steps, ...rest } = agent
          void _steps
          return rest
        })
        expect(cut.agents).toEqual(expectedAgents)

        if (cut.output !== undefined) {
          expect(utf8Bytes(cut.output)).toBeLessThanOrEqual(limit)
          expect(cut.output).not.toMatch(BROKEN_SURROGATE_RE)
        }
        if (cut.text !== undefined) {
          expect(utf8Bytes(cut.text)).toBeLessThanOrEqual(limit)
          expect(cut.text).not.toMatch(BROKEN_SURROGATE_RE)
        }
        for (const change of cut.changes ?? []) {
          if (change.diff !== undefined) {
            expect(utf8Bytes(change.diff)).toBeLessThanOrEqual(limit)
            expect(change.diff).not.toMatch(BROKEN_SURROGATE_RE)
          }
        }

        if (record.output !== undefined && utf8Bytes(record.output) > limit) {
          expect(record.output.endsWith(cut.output!)).toBe(true)
          expect(cut.cut?.output).toBe(utf8Bytes(record.output))
          expect(activityBodySize(cut, 'output')).toBe(utf8Bytes(record.output))
        } else {
          expect(cut.output).toBe(record.output)
          expect(cut.cut?.output).toBeUndefined()
        }

        if (record.text !== undefined && utf8Bytes(record.text) > limit) {
          const originalTextBytes = utf8Bytes(record.text)
          if (structuredJson) {
            const originalParsed = JSON.parse(record.text) as unknown
            const parsed = JSON.parse(cut.text!) as unknown
            expect(parsed !== null && typeof parsed === 'object').toBe(true)
            expectCutJsonPreservesShape(originalParsed, parsed)
            // Short metadata fields stay whole, and when budget permits, every long string leaf retains a non-empty prefix.
            if (Array.isArray(parsed)) {
              const entry = parsed[1] as { key: string; detail: string }
              expect(entry.key).toBe('keep')
              if (limit >= 256) {
                expect((parsed[0] as string).length).toBeGreaterThan(0)
                expect(entry.detail.length).toBeGreaterThan(0)
              }
            } else {
              const obj = parsed as { file_path: string; body: string; note: string }
              expect(obj.file_path).toBe('src/a.ts')
              if (limit >= 256) {
                expect(obj.body.length).toBeGreaterThan(0)
                expect(obj.note.length).toBeGreaterThan(0)
              }
            }
            const compactBytes = utf8Bytes(JSON.stringify(originalParsed))
            if (compactBytes > limit) {
              expect(cut.cut?.text).toBe(originalTextBytes)
              expect(activityBodySize(cut, 'text')).toBe(originalTextBytes)
            } else {
              expect(cut.cut?.text).toBeUndefined()
            }
          } else {
            expect(record.text.startsWith(cut.text!)).toBe(true)
            expect(cut.cut?.text).toBe(originalTextBytes)
            expect(activityBodySize(cut, 'text')).toBe(originalTextBytes)
          }
        } else {
          expect(cut.text).toBe(record.text)
          expect(cut.cut?.text).toBeUndefined()
        }

        const expectedCutDiffs = (record.changes ?? [])
          .map((change, index) => (change.diff !== undefined && utf8Bytes(change.diff) > limit ? { index, bytes: utf8Bytes(change.diff) } : null))
          .filter((item): item is { index: number; bytes: number } => item !== null)
        for (const { index } of expectedCutDiffs) {
          expect(record.changes![index]!.diff!.startsWith(cut.changes![index]!.diff!)).toBe(true)
        }
        if (expectedCutDiffs.length > 0) {
          expect(cut.cut?.diffs).toEqual(expectedCutDiffs)
        } else {
          expect(cut.cut?.diffs).toBeUndefined()
        }

        // Idempotency: cutting an already-cut record returns the exact same reference.
        expect(cutActivityBodies(cut, limit)).toBe(cut)

        // Once a record is cut, growing its output must change its signature and diff whole.
        if (record.output !== undefined && utf8Bytes(record.output) > limit) {
          for (const grownOutput of [`prefix-growth\n${record.output}`, `${record.output}\n${tailGrowth}`]) {
            const cutGrown = cutActivityBodies({ ...record, output: grownOutput }, limit)
            expect(agentActivitySignature(cutGrown)).not.toBe(agentActivitySignature(cut))
            const baseDetail: AgentThreadDetail = { threadId: 't-cut', revision: 1, messages: [], activities: [cut] }
            const delta = diffAgentThreadDetail(baseDetail, { messages: [], activities: [cutGrown] }, 2)
            expect(delta).not.toBeNull()
            expect(delta!.activityDeltas).toEqual([{ record: cutGrown }])
            expect(applyAgentThreadDetailDelta(baseDetail, delta!)?.activities).toEqual([cutGrown])
          }
        }
      },
    })

    const cache = new CutBodies()
    const big: AgentActivity = {
      id: 'cache-1',
      turnId: 't-1',
      sequence: 0,
      kind: 'command',
      status: 'running',
      title: 'build',
      output: Array.from({ length: 120 }, (_, i) => `line-${i} ${'x'.repeat(30)}`).join('\n'),
    }
    const first = cache.record(big)
    expect(cache.record(big)).toBe(first)
    big.output = `prepended\n${big.output}`
    const second = cache.record(big)
    expect(second).not.toBe(first)
    expect(second.cut?.output).toBe(utf8Bytes(big.output))
  })
})
