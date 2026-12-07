import { describe, expect, it } from 'vitest'

import { shortestEdits, turnPatch, type Edit } from '../../../src/shared/turnDiff'
import { assertProperty, pickCoveringAll, shrinkArray, type SeededRng } from './seededProperty'

/**
 * Property tests for Myers line diffing and unified turn patch generation
 * (src/shared/turnDiff.ts, ADR-0027, a1502ce5e).
 *
 * Historical bug classes covered:
 * - Empty hunk side numbering off-by-one when `context === 0` or pure insertions/deletions
 *   occur mid-file (a1502ce5e: must number by the line before the hunk, or 0 at start).
 * - Myers edit scripts failing to reconstruct `after`, violating shortest-edit minimality,
 *   or failing to return `null` cleanly when true edit distance exceeds `limit`.
 * - Missing or misplaced `\ No newline at end of file` markers breaking byte-exact round-trips.
 * - `ignoreWhitespace` emitting spurious hunks for whitespace-only edits or dropping real edits.
 * - Fallback past the 1,000-edit limit failing to keep shared prefix/suffix intact or failing
 *   to reconstruct `after` byte-for-byte.
 */

interface FileLine {
  readonly text: string
  readonly newline: boolean
}

function splitFileLines(text: string): FileLine[] {
  if (text === '') return []
  const parts = text.split('\n')
  const tail = parts.pop()!
  const out: FileLine[] = parts.map(part => ({ text: part, newline: true }))
  if (tail !== '') out.push({ text: tail, newline: false })
  return out
}

function joinFileLines(fileLines: readonly FileLine[]): string {
  return fileLines.map(line => (line.newline ? `${line.text}\n` : line.text)).join('')
}

/** Independent DP edit distance (insert + delete cost 1) for verifying Myers minimality. */
function minInsertDeleteDistance(a: readonly string[], b: readonly string[]): number {
  const n = a.length
  const m = b.length
  let prev = Array.from({ length: m + 1 }, (_, j) => j)
  for (let i = 1; i <= n; i++) {
    const curr = new Array<number>(m + 1)
    curr[0] = i
    for (let j = 1; j <= m; j++) {
      curr[j] = a[i - 1] === b[j - 1]
        ? prev[j - 1]!
        : 1 + Math.min(prev[j]!, curr[j - 1]!)
    }
    prev = curr
  }
  return prev[m]!
}

interface AppliedHunk {
  readonly leadingContext: readonly string[]
  readonly trailingContext: readonly string[]
}

interface AppliedPatch {
  readonly text: string
  readonly lines: readonly FileLine[]
  readonly additions: number
  readonly deletions: number
  readonly hunks: readonly AppliedHunk[]
}

/**
 * Independent unified-diff parser and applier that validates Git headers, hunk range arithmetic
 * (including empty-side line-before numbering), `\ No newline at end of file` markers, and
 * reconstructs the target text byte-for-byte from `before`.
 */
function applyUnifiedPatch(path: string, before: string | null, after: string | null, patch: string): AppliedPatch {
  const srcLines = splitFileLines(before ?? '')
  if (patch === '') {
    return { text: before ?? '', lines: srcLines, additions: 0, deletions: 0, hunks: [] }
  }
  expect(patch.endsWith('\n')).toBe(true)
  const rawLines = patch.slice(0, -1).split('\n')

  let cursor = 0
  expect(rawLines[cursor++]).toBe(`diff --git a/${path} b/${path}`)
  if (before === null) {
    expect(rawLines[cursor++]).toBe('new file mode 100644')
  } else if (after === null) {
    expect(rawLines[cursor++]).toBe('deleted file mode 100644')
  }
  expect(rawLines[cursor++]).toBe(before === null ? '--- /dev/null' : `--- a/${path}`)
  expect(rawLines[cursor++]).toBe(after === null ? '+++ /dev/null' : `+++ b/${path}`)

  const out: FileLine[] = []
  const hunks: AppliedHunk[] = []
  let srcIndex = 0
  let additions = 0
  let deletions = 0

  while (cursor < rawLines.length) {
    const header = rawLines[cursor++]!
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/u.exec(header)
    expect(match, `Invalid hunk header: ${header}`).not.toBeNull()
    const oldStart = Number(match![1])
    const oldCount = match![2] === undefined ? 1 : Number(match![2])
    const newStart = Number(match![3])
    const newCount = match![4] === undefined ? 1 : Number(match![4])

    // Git numbering: a 0-count side starts at the 1-based line BEFORE the hunk (0 at start of file).
    const copyUntil = oldCount === 0 ? oldStart : oldStart - 1
    expect(copyUntil).toBeGreaterThanOrEqual(srcIndex)
    expect(copyUntil).toBeLessThanOrEqual(srcLines.length)
    while (srcIndex < copyUntil) out.push(srcLines[srcIndex++]!)

    const expectedNewStart = newCount === 0 ? out.length : out.length + 1
    expect(newStart).toBe(expectedNewStart)

    let seenOld = 0
    let seenNew = 0
    const hunkLines: { readonly prefix: string; readonly body: string }[] = []
    while (seenOld < oldCount || seenNew < newCount) {
      expect(cursor).toBeLessThan(rawLines.length)
      const line = rawLines[cursor++]!
      const prefix = line[0]!
      const body = line.slice(1)
      hunkLines.push({ prefix, body })
      let hasNewline = true
      if (cursor < rawLines.length && rawLines[cursor] === '\\ No newline at end of file') {
        hasNewline = false
        cursor++
      }

      if (prefix === ' ' || prefix === '-') {
        const expected = srcLines[srcIndex++]!
        expect(expected.text).toBe(body)
        expect(expected.newline).toBe(hasNewline)
        seenOld++
        if (prefix === ' ') {
          out.push(expected)
          seenNew++
        } else {
          deletions++
        }
      } else if (prefix === '+') {
        out.push({ text: body, newline: hasNewline })
        seenNew++
        additions++
      } else {
        throw new Error(`Unexpected hunk line prefix in "${line}"`)
      }
    }
    expect(seenOld).toBe(oldCount)
    expect(seenNew).toBe(newCount)
    const leadingContext: string[] = []
    for (const entry of hunkLines) {
      if (entry.prefix !== ' ') break
      leadingContext.push(entry.body)
    }
    const trailingContext: string[] = []
    for (let idx = hunkLines.length - 1; idx >= 0; idx--) {
      const entry = hunkLines[idx]!
      if (entry.prefix !== ' ') break
      trailingContext.unshift(entry.body)
    }
    hunks.push({ leadingContext, trailingContext })
  }

  while (srcIndex < srcLines.length) out.push(srcLines[srcIndex++]!)
  // Compare line records before joining so misplaced `\ No newline at end of file` markers on non-final lines fail.
  expect(out).toEqual(splitFileLines(after ?? ''))
  return { text: joinFileLines(out), lines: out, additions, deletions, hunks }
}

const LINE_ALPHABET = ['alpha', 'beta', 'gamma', 'delta', 'epsilon\r', 'café', '東京', '🦉 owl', '🧪 test', ''] as const

function buildText(lines: readonly string[], trailingNewline: boolean): string {
  if (lines.length === 0) return ''
  return `${lines.join('\n')}${trailingNewline ? '\n' : ''}`
}

function generateLines(rng: SeededRng, minLen: number, maxLen: number): string[] {
  const count = rng.int(minLen, maxLen)
  return Array.from({ length: count }, () => rng.pick(LINE_ALPHABET))
}

describe('turnDiff properties', () => {
  it('computes exact minimal edit scripts with shortestEdits and enforces the edit limit', () => {
    interface ScriptCase {
      readonly a: readonly string[]
      readonly b: readonly string[]
      readonly limitOffset: number
    }

    assertProperty<ScriptCase>({
      name: 'shortestEdits reconstruction, monotonicity, minimality, and limit enforcement',
      seed: 0x708a1101,
      trials: 140,
      generate: rng => ({
        a: generateLines(rng, 0, 14),
        b: generateLines(rng, 0, 14),
        limitOffset: rng.int(-3, 5),
      }),
      shrink: sample => [
        ...shrinkArray(sample.a).map(a => ({ ...sample, a })),
        ...shrinkArray(sample.b).map(b => ({ ...sample, b })),
      ],
      check: ({ a, b, limitOffset }) => {
        const trueDist = minInsertDeleteDistance(a, b)
        const limit = Math.max(0, trueDist + limitOffset)
        const edits = shortestEdits(a, b, limit)

        if (trueDist > limit) {
          expect(edits).toBeNull()
          return
        }

        expect(edits).not.toBeNull()
        const script: readonly Edit[] = edits!
        let nextOld = 0
        let nextNew = 0
        let changes = 0
        const rebuilt: string[] = []

        for (const edit of script) {
          if (edit.kind === 'same') {
            expect(edit.old).toBe(nextOld)
            expect(edit.new).toBe(nextNew)
            expect(a[edit.old]).toBe(b[edit.new])
            rebuilt.push(a[edit.old]!)
            nextOld++
            nextNew++
          } else if (edit.kind === 'remove') {
            expect(edit.old).toBe(nextOld)
            nextOld++
            changes++
          } else {
            expect(edit.new).toBe(nextNew)
            rebuilt.push(b[edit.new]!)
            nextNew++
            changes++
          }
        }

        expect(nextOld).toBe(a.length)
        expect(nextNew).toBe(b.length)
        expect(rebuilt).toEqual(b)
        expect(changes).toBe(trueDist)
      },
    })
  })

  it('produces valid unified patches that round-trip byte-for-byte across context sizes, empty-side hunks, touching-hunk merges, and EOF newline changes', () => {
    const modes = ['modify', 'pure-insert-mid', 'pure-delete-mid', 'added-file', 'deleted-file', 'empty-add-delete', 'eof-newline-flip', 'multi-hunk', 'touching-hunks', 'default-context', 'identical'] as const
    type PatchMode = (typeof modes)[number]
    const seen = new Set<PatchMode>()

    interface PatchCase {
      readonly mode: PatchMode
      readonly path: string
      readonly before: string | null
      readonly after: string | null
      readonly context: number | undefined
      readonly expectedHunks?: readonly { readonly leading: readonly string[]; readonly trailing: readonly string[] }[]
    }

    assertProperty<PatchCase>({
      name: 'turnPatch unified diff round-trip, header numbering, context bounds, EOF newline markers, and counts',
      seed: 0x708a1102,
      trials: 160,
      generate: rng => {
        const mode = pickCoveringAll(rng, modes, seen)
        const path = rng.pick(['src/app.ts', 'docs/notes.md', 'a/b/c.txt'])
        const context = rng.pick([0, 1, 2, 3])

        if (mode === 'identical') {
          const text = buildText(generateLines(rng, 0, 10), rng.bool())
          return { mode, path, before: text, after: text, context }
        }
        if (mode === 'empty-add-delete') {
          // Adding or deleting a zero-byte file has zero line edits, so turnPatch emits an empty patch.
          return rng.bool()
            ? { mode, path, before: null, after: '', context }
            : { mode, path, before: '', after: null, context }
        }
        if (mode === 'added-file') {
          const content = generateLines(rng, 1, 10)
          const text = buildText(content, rng.bool()) || `${rng.pick(['alpha', 'café', '🦉 owl'])}\n`
          return { mode, path, before: null, after: text, context }
        }
        if (mode === 'deleted-file') {
          const content = generateLines(rng, 1, 10)
          const text = buildText(content, rng.bool()) || `${rng.pick(['beta', '東京', '🧪 test'])}\n`
          return { mode, path, before: text, after: null, context }
        }
        if (mode === 'pure-insert-mid') {
          const base = Array.from({ length: rng.int(3, 10) }, (_, i) => `line-${i}`)
          const at = rng.int(0, base.length)
          const inserted = Array.from({ length: rng.int(1, 3) }, (_, i) => `added-${i}`)
          const next = [...base.slice(0, at), ...inserted, ...base.slice(at)]
          return { mode, path, before: buildText(base, true), after: buildText(next, true), context: 0 }
        }
        if (mode === 'pure-delete-mid') {
          const base = Array.from({ length: rng.int(4, 10) }, (_, i) => `line-${i}`)
          const at = rng.int(0, base.length - 2)
          const count = rng.int(1, 2)
          const next = [...base.slice(0, at), ...base.slice(at + count)]
          return { mode, path, before: buildText(base, true), after: buildText(next, true), context: 0 }
        }
        if (mode === 'eof-newline-flip') {
          const base = Array.from({ length: rng.int(1, 8) }, (_, i) => `row-${i}`)
          const beforeNl = rng.bool()
          return { mode, path, before: buildText(base, beforeNl), after: buildText(base, !beforeNl), context }
        }
        if (mode === 'default-context') {
          // Omit `context` to exercise the default 3-line context around a mid-file change.
          const base = Array.from({ length: 10 }, (_, i) => `def-${i}`)
          const next = [...base]
          next[5] = 'def-5-edited'
          return {
            mode,
            path,
            before: buildText(base, true),
            after: buildText(next, true),
            context: undefined,
            expectedHunks: [{ leading: ['def-2', 'def-3', 'def-4'], trailing: ['def-6', 'def-7', 'def-8'] }],
          }
        }
        if (mode === 'touching-hunks') {
          // Two changes separated by exactly `context * 2` unchanged lines (edit-index distance `context * 2 + 1` after the 1-line edit):
          // their contexts meet cleanly and must merge into a single hunk.
          const lead = context + 1
          const unchangedBetween = context * 2
          const tail = context + 1
          const base = Array.from({ length: lead + 1 + unchangedBetween + 1 + tail }, (_, i) => `meet-${i}`)
          const next = [...base]
          next[lead] = 'meet-top-edited'
          next[lead + 1 + unchangedBetween] = 'meet-bot-edited'
          return {
            mode,
            path,
            before: buildText(base, true),
            after: buildText(next, true),
            context,
            expectedHunks: [{
              leading: Array.from({ length: context }, (_, i) => `meet-${lead - context + i}`),
              trailing: Array.from({ length: context }, (_, i) => `meet-${lead + 1 + unchangedBetween + 1 + i}`),
            }],
          }
        }
        if (mode === 'multi-hunk') {
          // Two changes separated by exactly `context * 2 + 1` unchanged lines (edit-index gap `context * 2 + 2`)
          // must emit two distinct hunks with exact context — pinning the exact merge cutoff at `<= context * 2 + 1`.
          const lead = context + 1
          const gap = context * 2 + 1
          const tail = context + 1
          const total = lead + 1 + gap + 1 + tail
          const base = Array.from({ length: total }, (_, i) => `stable-${i}`)
          const next = [...base]
          const secondChange = lead + 1 + gap
          next[lead] = 'changed-top'
          next[secondChange] = 'changed-bottom'
          return {
            mode,
            path,
            before: buildText(base, true),
            after: buildText(next, true),
            context,
            expectedHunks: [
              {
                leading: Array.from({ length: context }, (_, i) => `stable-${lead - context + i}`),
                trailing: Array.from({ length: context }, (_, i) => `stable-${lead + 1 + i}`),
              },
              {
                leading: Array.from({ length: context }, (_, i) => `stable-${secondChange - context + i}`),
                trailing: Array.from({ length: context }, (_, i) => `stable-${secondChange + 1 + i}`),
              },
            ],
          }
        }
        const beforeLines = generateLines(rng, 0, 14)
        const afterLines = generateLines(rng, 0, 14)
        return {
          mode,
          path,
          before: buildText(beforeLines, rng.bool()),
          after: buildText(afterLines, rng.bool()),
          context,
        }
      },
      check: ({ mode, path, before, after, context, expectedHunks }) => {
        const result = context === undefined
          ? turnPatch(path, before, after, false)
          : turnPatch(path, before, after, false, context)

        if ((before ?? '') === (after ?? '')) {
          expect(result).toEqual({ patch: '', additions: 0, deletions: 0 })
          return
        }

        expect(result.patch.length).toBeGreaterThan(0)
        const applied = applyUnifiedPatch(path, before, after, result.patch)
        expect(applied.text).toBe(after ?? '')
        expect(result.additions).toBe(applied.additions)
        expect(result.deletions).toBe(applied.deletions)

        if (expectedHunks !== undefined) {
          expect(applied.hunks).toHaveLength(expectedHunks.length)
          for (let idx = 0; idx < expectedHunks.length; idx++) {
            expect(applied.hunks[idx]!.leadingContext).toEqual(expectedHunks[idx]!.leading)
            expect(applied.hunks[idx]!.trailingContext).toEqual(expectedHunks[idx]!.trailing)
          }
        }
        if (mode === 'eof-newline-flip') {
          expect(result.patch).toContain('\\ No newline at end of file')
        }
      },
    })
    expect(seen.size).toBe(modes.length)
  })

  it('ignores both edge and interior whitespace-only changes when ignoreWhitespace is true', () => {
    interface WhitespaceLine {
      readonly core: string
      readonly edgeBefore: string
      readonly edgeAfter: string
      readonly innerBefore: string
      readonly innerAfter: string
    }

    interface WhitespaceCase {
      readonly entries: readonly WhitespaceLine[]
      readonly mutateIndex: number
      readonly mutateReal: boolean
    }

    assertProperty<WhitespaceCase>({
      name: 'turnPatch ignoreWhitespace invariance across edge and interior whitespace',
      seed: 0x708a1103,
      trials: 90,
      generate: rng => {
        const count = rng.int(3, 12)
        const padChoices = ['', ' ', '  ', '\t', ' \t '] as const
        const entries: WhitespaceLine[] = Array.from({ length: count }, (_, i) => ({
          core: `token_${i}`,
          edgeBefore: rng.pick(padChoices),
          edgeAfter: rng.pick(padChoices),
          innerBefore: rng.pick(padChoices),
          innerAfter: rng.pick(padChoices),
        }))
        return {
          entries,
          mutateIndex: rng.int(0, count - 1),
          mutateReal: rng.bool(),
        }
      },
      check: ({ entries, mutateIndex, mutateReal }) => {
        const beforeLines = entries.map(e => `${e.edgeBefore}${e.core}${e.innerBefore}part${e.edgeBefore}`)
        const afterLines = entries.map((e, i) => {
          const core = mutateReal && i === mutateIndex ? `${e.core}_changed` : e.core
          return `${e.edgeAfter}${core}${e.innerAfter}part${e.edgeAfter}`
        })
        const beforeText = buildText(beforeLines, true)
        const afterText = buildText(afterLines, true)

        const ignored = turnPatch('ws.ts', beforeText, afterText, true)
        if (!mutateReal) {
          expect(ignored).toEqual({ patch: '', additions: 0, deletions: 0 })
        } else {
          expect(ignored.additions).toBe(1)
          expect(ignored.deletions).toBe(1)
          expect(ignored.patch).toContain(`-${beforeLines[mutateIndex]}`)
          expect(ignored.patch).toContain(`+${afterLines[mutateIndex]}`)
        }

        const exact = turnPatch('ws.ts', beforeText, afterText, false)
        expect(applyUnifiedPatch('ws.ts', beforeText, afterText, exact.patch).text).toBe(afterText)
      },
    })
  })

  it('switches to wholesale block replacement at 1,001 edits while still aligning at 1,000 edits and round-tripping', () => {
    const boundaryModes = ['at-1000-aligns', 'at-1001-fallback'] as const
    type BoundaryMode = (typeof boundaryModes)[number]
    const seen = new Set<BoundaryMode>()

    interface FallbackCase {
      readonly sharedPrefix: number
      readonly sharedSuffix: number
      readonly mode: BoundaryMode
    }

    assertProperty<FallbackCase>({
      name: 'turnPatch exact 1,000 vs 1,001 edit fallback boundary with interior anchor',
      seed: 0x708a1104,
      trials: 6,
      generate: rng => ({
        sharedPrefix: rng.int(0, 3),
        sharedSuffix: rng.int(0, 3),
        mode: pickCoveringAll(rng, boundaryModes, seen),
      }),
      check: ({ sharedPrefix, sharedSuffix, mode }) => {
        const prefix = Array.from({ length: sharedPrefix }, (_, i) => `head-${i}`)
        const suffix = Array.from({ length: sharedSuffix }, (_, i) => `tail-${i}`)
        // 250 + 250 removed and 250 + 250 added around one shared anchor = exactly 1,000 edits (aligns anchor).
        // Adding 1 extra line to the new bottom half yields 1,001 edits (> MAX_EDITS = 1,000 -> wholesale fallback).
        const extraNew = mode === 'at-1001-fallback' ? 1 : 0
        const oldBlock = [
          ...Array.from({ length: 250 }, (_, i) => `old-top-${i}`),
          'shared-interior-anchor',
          ...Array.from({ length: 250 }, (_, i) => `old-bot-${i}`),
        ]
        const newBlock = [
          ...Array.from({ length: 250 }, (_, i) => `new-top-${i}`),
          'shared-interior-anchor',
          ...Array.from({ length: 250 + extraNew }, (_, i) => `new-bot-${i}`),
        ]
        const beforeText = buildText([...prefix, ...oldBlock, ...suffix], true)
        const afterText = buildText([...prefix, ...newBlock, ...suffix], true)

        const result = turnPatch('big.ts', beforeText, afterText, false, 1)
        const applied = applyUnifiedPatch('big.ts', beforeText, afterText, result.patch)
        expect(applied.text).toBe(afterText)

        if (mode === 'at-1001-fallback') {
          expect(result.deletions).toBe(501)
          expect(result.additions).toBe(502)
          expect(result.patch).toContain('-shared-interior-anchor\n')
          expect(result.patch).toContain('+shared-interior-anchor\n')
        } else {
          expect(result.deletions).toBe(500)
          expect(result.additions).toBe(500)
          expect(result.patch).toContain(' shared-interior-anchor\n')
        }
      },
    })
    expect(seen.size).toBe(boundaryModes.length)
  })
})
