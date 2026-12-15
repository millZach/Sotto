// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { shortestEdits, turnPatch } from '../../../src/shared/turnDiff'
describe('a turn’s file as a unified patch', () => {

  it('writes added and deleted files with their counts and headers', () => {
    const added = turnPatch('src/new.ts', null, 'one\ntwo\n')
    expect(added).toEqual({ patch: 'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n', additions: 2, deletions: 0 })
    const deleted = turnPatch('gone.md', 'bye\n', null)
    expect(deleted).toMatchObject({ additions: 0, deletions: 1 })
    expect(deleted.patch).toContain('deleted file mode 100644\n--- a/gone.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n')
    expect(turnPatch('same.txt', 'x\n', 'x\n')).toEqual({ patch: '', additions: 0, deletions: 0 })
  })

  it('treats whitespace-only differences as the same line when asked', () => {
    expect(turnPatch('f.txt', 'a\n  b\nc\n', 'a\nb   \nc\n', true)).toEqual({ patch: '', additions: 0, deletions: 0 })
    const mixed = turnPatch('f.txt', 'a\n  b\nc\n', 'a\nb\nC\n', true)
    expect(mixed).toMatchObject({ additions: 1, deletions: 1 })
    expect(mixed.patch).toContain('-c\n+C')
  })

  it('shows a wholesale rewrite past the edit limit as the whole block removed then added', () => {
    const before = Array.from({ length: 1500 }, (_v, i) => `old ${i}`).join('\n') + '\n'
    const after = Array.from({ length: 1500 }, (_v, i) => `new ${i}`).join('\n') + '\n'
    expect(turnPatch('big.txt', before, after)).toMatchObject({ additions: 1500, deletions: 1500 })
  })

  it('numbers an empty side of a hunk with no context by the line before it, as Git does', () => {
    const hunk = (before: string, after: string) => turnPatch('f.txt', before, after, false, 0).patch.split('\n').find(line => line.startsWith('@@'))
    expect(hunk('a\nb\n', 'a\nx\nb\n')).toBe('@@ -1,0 +2 @@')
    expect(hunk('a\nx\nb\n', 'a\nb\n')).toBe('@@ -2 +1,0 @@')
  })

  it('grows Myers frontier and trace buffers cleanly across capacity boundaries and handles zero/negative limits', () => {
    expect(shortestEdits(['a', 'b'], ['a', 'b'], -1)).toBeNull()
    expect(shortestEdits(['a', 'b'], ['a', 'b'], 0)).toEqual([
      { kind: 'same', old: 0, new: 0 },
      { kind: 'same', old: 1, new: 1 },
    ])
    expect(shortestEdits(['a', 'b'], ['a', 'c'], 0)).toBeNull()

    // 40 edits exceeds both INITIAL_V_CAP (32) and INITIAL_TRACE_CAP (256 ints).
    const base = Array.from({ length: 120 }, (_, i) => `l${i}`)
    const edited = base.slice()
    for (let i = 0; i < 20; i++) edited[i * 5] = `changed${i}`
    const edits = shortestEdits(base, edited, 100)!
    expect(edits).not.toBeNull()
    expect(edits.filter(e => e.kind !== 'same')).toHaveLength(40)
    expect(shortestEdits(base, edited, 39)).toBeNull()
  })

  it('numbers fallback (>1000-edit) pure insertions and deletions accurately with and without context', () => {
    const prefix = Array.from({ length: 5 }, (_, i) => `pre ${i}`)
    const suffix = Array.from({ length: 5 }, (_, i) => `suf ${i}`)
    const inserted = Array.from({ length: 1_050 }, (_, i) => `ins ${i}`)
    const before = `${[...prefix, ...suffix].join('\n')}\n`
    const after = `${[...prefix, ...inserted, ...suffix].join('\n')}\n`

    const insertNoCtx = turnPatch('big.ts', before, after, false, 0)
    expect(insertNoCtx).toMatchObject({ additions: 1_050, deletions: 0 })
    expect(insertNoCtx.patch).toContain('@@ -5,0 +6,1050 @@')

    const insertWithCtx = turnPatch('big.ts', before, after, false, 3)
    expect(insertWithCtx.patch).toContain('@@ -3,6 +3,1056 @@')

    const deleteNoCtx = turnPatch('big.ts', after, before, false, 0)
    expect(deleteNoCtx).toMatchObject({ additions: 0, deletions: 1_050 })
    expect(deleteNoCtx.patch).toContain('@@ -6,1050 +5,0 @@')
  })
})
