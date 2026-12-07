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

interface AppliedPatch {
  readonly text: string
  readonly additions: number
  readonly deletions: number
  readonly hunkHeaders: readonly string[]
}

/**
 * Independent unified-diff parser and applier that validates Git headers, hunk range arithmetic
 * (including empty-side line-before numbering), `\ No newline at end of file` markers, and
 * reconstructs the target text byte-for-byte from `before`.
 */
function applyUnifiedPatch(path: string, before: string | null, after: string | null, patch: string): AppliedPatch {
  const srcLines = splitFileLines(before ?? '')
  if (patch === '') {
    return { text: before ?? '', additions: 0, deletions: 0, hunkHeaders: [] }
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
  const hunkHeaders: string[] = []
  let srcIndex = 0
  let additions = 0
  let deletions = 0

  while (cursor < rawLines.length) {
    const header = rawLines[cursor++]!
    hunkHeaders.push(header)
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
    while (seenOld < oldCount || seenNew < newCount) {
      expect(cursor).toBeLessThan(rawLines.length)
      const line = rawLines[cursor++]!
      const prefix = line[0]
      const body = line.slice(1)
      let hasNewline = true
      if (cursor < rawLines.length && rawLines[cursor] === '\\ No newline at end of file') {
        hasNewline = false
        cursor++
      }

      if (prefix === ' ') {
        const expected = srcLines[srcIndex++]!
        expect(expected.text).toBe(body)
        expect(expected.newline).toBe(hasNewline)
        out.push(expected)
        seenOld++
        seenNew++
      } else if (prefix === '-') {
        const expected = srcLines[srcIndex++]!
        expect(expected.text).toBe(body)
        expect(expected.newline).toBe(hasNewline)
        seenOld++
        deletions++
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
  }

  while (srcIndex < srcLines.length) out.push(srcLines[srcIndex++]!)
  return { text: joinFileLines(out), additions, deletions, hunkHeaders }
}

const LINE_ALPHABET = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', ''] as const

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

  it('produces valid unified patches that round-trip byte-for-byte across context sizes, empty-side hunks, and EOF newline changes', () => {
    const modes = ['modify', 'pure-insert-mid', 'pure-delete-mid', 'added-file', 'deleted-file', 'eof-newline-flip', 'multi-hunk', 'identical'] as const
    type PatchMode = (typeof modes)[number]
    const seen = new Set<PatchMode>()

    interface PatchCase {
      readonly mode: PatchMode
      readonly path: string
      readonly before: string | null
      readonly after: string | null
      readonly context: number
    }

    assertProperty<PatchCase>({
      name: 'turnPatch unified diff round-trip, header numbering, EOF newline markers, and counts',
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
        if (mode === 'added-file') {
          return { mode, path, before: null, after: buildText(generateLines(rng, 1, 10), rng.bool()), context }
        }
        if (mode === 'deleted-file') {
          return { mode, path, before: buildText(generateLines(rng, 1, 10), rng.bool()), after: null, context }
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
        if (mode === 'multi-hunk') {
          // Two changes separated by > 2 * context + 1 unchanged lines must produce two distinct hunks.
          const gap = context * 2 + 3
          const base = Array.from({ length: gap + 6 }, (_, i) => `stable-${i}`)
          const next = [...base]
          next[1] = 'changed-top'
          next[1 + gap + 1] = 'changed-bottom'
          return { mode, path, before: buildText(base, true), after: buildText(next, true), context }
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
      check: ({ mode, path, before, after, context }) => {
        const result = turnPatch(path, before, after, false, context)

        if ((before ?? '') === (after ?? '')) {
          expect(result).toEqual({ patch: '', additions: 0, deletions: 0 })
          return
        }

        expect(result.patch.length).toBeGreaterThan(0)
        const applied = applyUnifiedPatch(path, before, after, result.patch)
        expect(applied.text).toBe(after ?? '')
        expect(result.additions).toBe(applied.additions)
        expect(result.deletions).toBe(applied.deletions)

        if (mode === 'multi-hunk') {
          expect(applied.hunkHeaders).toHaveLength(2)
        }
        if (mode === 'eof-newline-flip') {
          expect(result.patch).toContain('\\ No newline at end of file')
        }
      },
    })
    expect(seen.size).toBe(modes.length)
  })

  it('ignores whitespace-only changes when ignoreWhitespace is true and stays byte-exact past the 1,000-edit fallback', () => {
    interface ExtraCase {
      readonly lines: readonly string[]
      readonly spacesBefore: readonly string[]
      readonly spacesAfter: readonly string[]
      readonly mutateIndex: number
      readonly mutateReal: boolean
      readonly sharedPrefix: number
      readonly sharedSuffix: number
    }

    assertProperty<ExtraCase>({
      name: 'turnPatch ignoreWhitespace invariance and MAX_EDITS fallback round-trip',
      seed: 0x708a1103,
      trials: 50,
      generate: rng => {
        const count = rng.int(3, 12)
        const padChoices = ['', ' ', '  ', '\t', ' \t '] as const
        return {
          lines: Array.from({ length: count }, (_, i) => `token_${i}`),
          spacesBefore: Array.from({ length: count }, () => rng.pick(padChoices)),
          spacesAfter: Array.from({ length: count }, () => rng.pick(padChoices)),
          mutateIndex: rng.int(0, count - 1),
          mutateReal: rng.bool(),
          sharedPrefix: rng.int(0, 4),
          sharedSuffix: rng.int(0, 4),
        }
      },
      check: ({ lines, spacesBefore, spacesAfter, mutateIndex, mutateReal, sharedPrefix, sharedSuffix }) => {
        const beforeLines = lines.map((line, i) => `${spacesBefore[i]}${line}${spacesBefore[i]}`)
        const afterLines = lines.map((line, i) => {
          const core = mutateReal && i === mutateIndex ? `${line}_changed` : line
          return `${spacesAfter[i]}${core}${spacesAfter[i]}`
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

        // Exact-mode patch still round-trips even when whitespace changed.
        const exact = turnPatch('ws.ts', beforeText, afterText, false)
        expect(applyUnifiedPatch('ws.ts', beforeText, afterText, exact.patch).text).toBe(afterText)

        // Fallback past MAX_EDITS (1000): 520 distinct removed + 520 distinct added = 1040 > 1000.
        // Shared prefix and suffix must remain unchanged while the middle replaces cleanly and round-trips.
        if (sharedPrefix + sharedSuffix <= 2) {
          const prefix = Array.from({ length: sharedPrefix }, (_, i) => `head-${i}`)
          const suffix = Array.from({ length: sharedSuffix }, (_, i) => `tail-${i}`)
          const midOld = Array.from({ length: 520 }, (_, i) => `old-${i}`)
          const midNew = Array.from({ length: 520 }, (_, i) => `new-${i}`)
          const bigBefore = buildText([...prefix, ...midOld, ...suffix], true)
          const bigAfter = buildText([...prefix, ...midNew, ...suffix], true)
          const big = turnPatch('big.ts', bigBefore, bigAfter, false, 1)
          expect(big.additions).toBe(520)
          expect(big.deletions).toBe(520)
          expect(applyUnifiedPatch('big.ts', bigBefore, bigAfter, big.patch).text).toBe(bigAfter)
        }
      },
    })
  })
})
