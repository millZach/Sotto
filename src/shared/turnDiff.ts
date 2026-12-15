/**
 * A turn's changes as unified patches, built from the before and after text Sotto's checkpoint kept for each
 * file (ADR-0027: turn diffs come from Sotto's own blobs, not Git refs). The line diff is Myers' over the part of
 * the file between the common start and end; past a thousand edits it gives up on alignment and shows that part
 * as removed then added, which is still the true change.
 */

const CONTEXT = 3
const MAX_EDITS = 1000
const INITIAL_V_CAP = 32
const INITIAL_TRACE_CAP = 256
const WHITESPACE_RE = /\s+/gu

interface SplitLines { readonly lines: readonly string[]; readonly trailingNewline: boolean }
const EMPTY_LINES: SplitLines = { lines: [], trailingNewline: true }
export type Edit = { readonly kind: 'same'; readonly old: number; readonly new: number } | { readonly kind: 'remove'; readonly old: number } | { readonly kind: 'add'; readonly new: number }

function splitLines(text: string): SplitLines {
  if (text === '') return EMPTY_LINES
  const parts = text.split('\n')
  if (parts[parts.length - 1] === '') {
    parts.pop()
    return { lines: parts, trailingNewline: true }
  }
  return { lines: parts, trailingNewline: false }
}

/** A last line without a newline differs from the same text with one, as Git counts it. */
function lineKey(side: SplitLines, index: number, ignoreWhitespace: boolean): string {
  const raw = side.lines[index]!
  const text = ignoreWhitespace ? raw.replace(WHITESPACE_RE, '') : raw
  return !side.trailingNewline && index === side.lines.length - 1 ? `${text}\0` : text
}

function linesEqual(a: SplitLines, b: SplitLines, i: number, j: number, ignoreWhitespace: boolean): boolean {
  const aNoNl = !a.trailingNewline && i === a.lines.length - 1
  const bNoNl = !b.trailingNewline && j === b.lines.length - 1
  if (aNoNl === bNoNl && a.lines[i] === b.lines[j]) return true
  return lineKey(a, i, ignoreWhitespace) === lineKey(b, j, ignoreWhitespace)
}

function buildKeys(side: SplitLines, start: number, end: number, ignoreWhitespace: boolean): string[] {
  const len = end - start
  const keys = new Array<string>(len)
  for (let i = 0; i < len; i++) keys[i] = lineKey(side, start + i, ignoreWhitespace)
  return keys
}

/** The shortest edit script from `a[aStart..aStart + n)` to `b[bStart..bStart + m)` by key, or null past `limit` edits. */
function myers(a: readonly string[], aStart: number, n: number, b: readonly string[], bStart: number, m: number, limit: number): Edit[] | null {
  const max = Math.min(n + m, limit)
  if (max < 0) return null
  // d = 0 snake: identical sequences finish without allocating `v` or trace buffers.
  let x0 = 0
  while (x0 < n && x0 < m && a[aStart + x0] === b[bStart + x0]) x0++
  if (x0 >= n && x0 >= m) {
    const edits = new Array<Edit>(n)
    for (let i = 0; i < n; i++) edits[i] = { kind: 'same', old: i, new: i }
    return edits
  }
  if (max === 0) return null

  // Grow `v` and the packed diagonal trace slab on demand so small diffs allocate a few hundred bytes rather than
  // copying the full `2 * max + 3` frontier on every edit step.
  let vCap = Math.min(max, INITIAL_V_CAP)
  let offset = vCap + 1
  let v = new Int32Array(2 * vCap + 3)
  v[offset] = x0

  // Row `back` (`back >= 1`) stores the `back` active diagonals written at step `d = back - 1`
  // at `slab[base + ((k + back - 1) >> 1)]` where `base = back * (back - 1) / 2`.
  const maxTraceInts = (max * (max + 1)) / 2
  let slab = new Int32Array(Math.min(maxTraceInts, INITIAL_TRACE_CAP))
  slab[0] = x0
  let traceBase = 1

  for (let d = 1; d <= max; d++) {
    if (d > vCap) {
      const nextCap = Math.min(max, vCap * 4)
      const nextOffset = nextCap + 1
      const nextV = new Int32Array(2 * nextCap + 3)
      nextV.set(v.subarray(offset - (d - 1), offset + d), nextOffset - (d - 1))
      v = nextV
      vCap = nextCap
      offset = nextOffset
    }
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) { x++; y++ }
      v[offset + k] = x
      if (x >= n && y >= m) {
        const edits: Edit[] = []
        let cx = n, cy = m
        let backBase = traceBase
        for (let back = d; back > 0; back--) {
          backBase -= back
          const ck = cx - cy
          const slotLeft = (ck + back - 2) >> 1
          const down = ck === -back || (ck !== back && slab[backBase + slotLeft]! < slab[backBase + slotLeft + 1]!)
          const pk = down ? ck + 1 : ck - 1
          const px = slab[backBase + (down ? slotLeft + 1 : slotLeft)]!, py = px - pk
          while (cx > px && cy > py) { cx--; cy--; edits.push({ kind: 'same', old: cx, new: cy }) }
          if (down) { cy--; edits.push({ kind: 'add', new: cy }) } else { cx--; edits.push({ kind: 'remove', old: cx }) }
        }
        while (cx > 0 && cy > 0) { cx--; cy--; edits.push({ kind: 'same', old: cx, new: cy }) }
        return edits.reverse()
      }
    }
    if (d < max) {
      const need = traceBase + d + 1
      if (need > slab.length) {
        const nextSlab = new Int32Array(Math.min(maxTraceInts, Math.max(need, slab.length * 4)))
        nextSlab.set(slab)
        slab = nextSlab
      }
      for (let k = -d, slot = traceBase; k <= d; k += 2, slot++) slab[slot] = v[offset + k]!
      traceBase = need
    }
  }
  return null
}

/** The shortest edit script between two lists of strings, for drawing one change; null past `limit` edits. */
export const shortestEdits = (a: readonly string[], b: readonly string[], limit: number): Edit[] | null => myers(a, 0, a.length, b, 0, b.length, limit)

export interface TurnPatch { readonly patch: string; readonly additions: number; readonly deletions: number }

function pushLine(out: string[], prefix: string, side: SplitLines, index: number): void {
  out.push(`${prefix}${side.lines[index]!}`)
  if (!side.trailingNewline && index === side.lines.length - 1) out.push('\\ No newline at end of file')
}

/**
 * One file's change in a turn as a unified patch with three lines of context, the way `git diff` prints it, so
 * Changes reads a turn the way it reads Git. `null` before is a file the turn added; `null` after, one it deleted.
 * With `ignoreWhitespace`, lines that differ only in whitespace count as the same, as `git diff -w` does; a file
 * whose only change was whitespace then has no hunks. `context` is how many unchanged lines each hunk keeps around its
 * change: Git's three by default, none for an edit row that shows only what changed.
 */
export function turnPatch(path: string, before: string | null, after: string | null, ignoreWhitespace = false, context = CONTEXT): TurnPatch {
  const beforeText = before ?? '', afterText = after ?? ''
  if (beforeText === afterText) return { patch: '', additions: 0, deletions: 0 }
  const a = splitLines(beforeText), b = splitLines(afterText)
  const lenA = a.lines.length, lenB = b.lines.length

  let start = 0
  while (start < lenA && start < lenB && linesEqual(a, b, start, start, ignoreWhitespace)) start++
  let endA = lenA, endB = lenB
  while (endA > start && endB > start && linesEqual(a, b, endA - 1, endB - 1, ignoreWhitespace)) { endA--; endB-- }
  if (start === endA && start === endB) return { patch: '', additions: 0, deletions: 0 }

  const midLenA = endA - start, midLenB = endB - start
  const midA = !ignoreWhitespace && (a.trailingNewline || endA < lenA)
    ? a.lines
    : buildKeys(a, start, endA, ignoreWhitespace)
  const midAStart = midA === a.lines ? start : 0
  const midB = !ignoreWhitespace && (b.trailingNewline || endB < lenB)
    ? b.lines
    : buildKeys(b, start, endB, ignoreWhitespace)
  const midBStart = midB === b.lines ? start : 0
  const middle = myers(midA, midAStart, midLenA, midB, midBStart, midLenB, MAX_EDITS)

  const out: string[] = [
    `diff --git a/${path} b/${path}`,
    ...before === null ? ['new file mode 100644'] : after === null ? ['deleted file mode 100644'] : [],
    `--- ${before === null ? '/dev/null' : `a/${path}`}`,
    `+++ ${after === null ? '/dev/null' : `b/${path}`}`,
  ]

  const suffixLen = lenA - endA
  if (middle === null) {
    const prefixCtx = Math.min(start, context)
    const suffixCtx = Math.min(suffixLen, context)
    const oldCount = prefixCtx + midLenA + suffixCtx
    const newCount = prefixCtx + midLenB + suffixCtx
    const oldStart = oldCount > 0 ? start - prefixCtx + 1 : start
    const newStart = newCount > 0 ? start - prefixCtx + 1 : start
    out.push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@`)
    for (let i = start - prefixCtx; i < start; i++) pushLine(out, ' ', b, i)
    for (let i = start; i < endA; i++) pushLine(out, '-', a, i)
    for (let i = start; i < endB; i++) pushLine(out, '+', b, i)
    for (let i = 0; i < suffixCtx; i++) pushLine(out, ' ', b, endB + i)
    return { patch: `${out.join('\n')}\n`, additions: midLenB, deletions: midLenA }
  }

  const changed: number[] = []
  for (let i = 0; i < middle.length; i++) {
    if (middle[i]!.kind !== 'same') changed.push(i)
  }
  if (changed.length === 0) return { patch: '', additions: 0, deletions: 0 }

  const totalLen = start + middle.length + suffixLen
  let additions = 0, deletions = 0
  let cursor = 0
  let midScanned = 0, oldBeforeMid = start, newBeforeMid = start
  while (cursor < changed.length) {
    const first = changed[cursor]!
    let last = first
    while (cursor + 1 < changed.length && changed[cursor + 1]! - last <= context * 2 + 1) last = changed[++cursor]!
    cursor++
    const from = Math.max(0, start + first - context)
    const to = Math.min(totalLen - 1, start + last + context)

    const pFrom = from, pTo = Math.min(to, start - 1)
    const pCount = pFrom <= pTo ? pTo - pFrom + 1 : 0
    const mFrom = Math.max(0, from - start), mTo = Math.min(middle.length - 1, to - start)
    const sFrom = Math.max(0, from - start - middle.length), sTo = to - start - middle.length
    const sCount = sFrom <= sTo ? sTo - sFrom + 1 : 0

    while (midScanned < mFrom) {
      const edit = middle[midScanned++]!
      if (edit.kind !== 'add') oldBeforeMid++
      if (edit.kind !== 'remove') newBeforeMid++
    }

    let oldCount = pCount + sCount, newCount = pCount + sCount
    let oldStart = pCount > 0 ? pFrom + 1 : 0
    let newStart = pCount > 0 ? pFrom + 1 : 0
    for (let m = mFrom; m <= mTo; m++) {
      const edit = middle[m]!
      if (edit.kind !== 'add') {
        oldCount++
        if (oldStart === 0) oldStart = start + edit.old + 1
      }
      if (edit.kind !== 'remove') {
        newCount++
        if (newStart === 0) newStart = start + edit.new + 1
      }
    }
    if (oldStart === 0) oldStart = sCount > 0 ? endA + sFrom + 1 : oldBeforeMid
    if (newStart === 0) newStart = sCount > 0 ? endB + sFrom + 1 : newBeforeMid

    out.push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@`)
    for (let i = pFrom; i <= pTo; i++) pushLine(out, ' ', b, i)
    for (let m = mFrom; m <= mTo; m++) {
      const edit = middle[m]!
      if (edit.kind === 'remove') {
        deletions++
        pushLine(out, '-', a, start + edit.old)
      } else if (edit.kind === 'add') {
        additions++
        pushLine(out, '+', b, start + edit.new)
      } else {
        pushLine(out, ' ', b, start + edit.new)
      }
    }
    for (let i = sFrom; i <= sTo; i++) pushLine(out, ' ', b, endB + i)
  }
  return { patch: `${out.join('\n')}\n`, additions, deletions }
}

function range(start: number, count: number): string {
  if (count === 0) return `${start},0`
  return count === 1 ? `${start}` : `${start},${count}`
}
