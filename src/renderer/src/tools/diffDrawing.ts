import type { ElementContent, Root } from 'hast'
import type { Highlighter } from '../agents/codeHighlighter'
import { parseUnifiedDiff, type DiffLine } from './changesStore'
import { shortestEdits } from '../../../shared/turnDiff'

/**
 * What Changes and the transcript both draw on top of a diff's lines: which removed line became which added line, the
 * words that changed between them, syntax colour for code and Markdown's own shape for a document. All of it runs when
 * a diff is about to be seen, never on an update, and all of it is capped per file: past a cap a line simply draws plain.
 */

/** A file past this many characters of changed lines gets no more word marks or similarity pairing. */
const MAX_WORD_CHARS = 200_000
/** A line longer than this is not worth comparing word by word. */
const MAX_LINE_CHARS = 12_000
/** How many word edits one line pair may take before it counts as rewritten. */
const MAX_WORD_EDITS = 256
/** A run of changed lines bigger than this pairs in order rather than by likeness (cells of the comparison table). */
const MAX_PAIR_CELLS = 2_500
/** A file's lines past this many characters draw without syntax colour. */
const MAX_SYNTAX_CHARS = 120_000
/** Below this likeness two lines are different lines, not one line edited. */
const MIN_LIKENESS = 0.34
/** When more than this share of both lines changed, the line was rewritten; marking its words would only be noise. */
const REWRITTEN_SHARE = 0.68
/**
 * A prose line is a light edit, read once with what went struck through before what came, only while it changed in
 * this many places at most and no change on either side runs past LIGHT_EDIT_RUN letters, about eight words. Any more
 * and it was reworked: it reads as two paragraphs, the old one whole with what went struck through, then the new one
 * whole with what came underlined (DiffDecoration.reworked).
 */
const LIGHT_EDIT_CHANGES = 2
const LIGHT_EDIT_RUN = 48
/** A line rewritten whole that runs past this many letters on either side reads as it is now; a shorter one stands above what it became. */
const LONG_REWRITE = 160
/** The most of a diff read to guess its language when nothing names the file. */
const GUESS_SAMPLE_CHARS = 1_600
const GUESSED_LANGUAGES = ['typescript', 'javascript', 'python', 'css', 'scss', 'json', 'bash', 'go', 'rust', 'java', 'cpp', 'csharp', 'xml', 'yaml', 'sql', 'ruby', 'php', 'swift', 'kotlin']

export interface TextRange { readonly start: number; readonly end: number }
export interface TextToken extends TextRange {
  readonly className: string
  /** For a Markdown mark, the whole of what it dresses: the bold run, the code span, the link, or the line for a heading's or a list's mark. */
  readonly of?: TextRange
}
/** What a line of a document is, which sets its shape. */
export type DocumentLine = 'heading-1' | 'heading-2' | 'heading-3' | 'quote' | 'list' | 'fence' | 'table'
export interface LinePaint {
  readonly marks?: readonly TextRange[]
  readonly tokens?: readonly TextToken[]
  readonly shape?: DocumentLine
  /**
   * A document's line whose change goes through one of its Markdown marks without taking all it dresses, as a change
   * that only makes words bold does. It shows its marks, faint, where every other line of a document hides them.
   */
  readonly source?: true
  /** A document's line drawn one above the other with the line it became or came from, rather than read once. */
  readonly paired?: true
}

export type Reading = 'document' | 'code'

export interface DiffDecoration {
  readonly reading: Reading
  /** Which added line (by index) each removed line became. */
  readonly pairs: ReadonlyMap<number, number>
  readonly paint: ReadonlyMap<DiffLine, LinePaint>
  /**
   * A document's edited lines read once: each removed line that was edited rather than rewritten, with the stretches
   * of it and the added line it became. Stacked, the pair draws as one line; split, each side keeps its own.
   */
  readonly inline: ReadonlyMap<DiffLine, readonly WordSegment[]>
  /**
   * The removed lines among `inline` that were reworked rather than edited: they read as two paragraphs, the old one
   * whole with what went struck through, then the new one whole with what came underlined.
   */
  readonly reworked: ReadonlySet<DiffLine>
  /**
   * The removed lines among `reworked` rewritten whole and long, with no words kept to read a change against: they read
   * as they are now with no word marks, only the margin beside them, and what they said is the press's.
   */
  readonly rewritten: ReadonlySet<DiffLine>
}

const DOCUMENT_EXTENSIONS = new Set(['md', 'mdx', 'markdown', 'mdown', 'txt', 'text', 'rst', 'adoc', 'asciidoc'])

function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? name : name.slice(dot + 1)
}

/** Whether a file is words to read rather than code. */
export const isDocumentPath = (path: string): boolean => DOCUMENT_EXTENSIONS.has(extension(path))

/** The grammar for a file's name. The highlighter knows every grammar's common file endings as aliases. */
export function languageOfPath(path: string, highlighter: Highlighter): string | null {
  const ending = extension(path)
  return highlighter.registered(ending) ? ending : null
}

const CODE_LINE = /[;{}]\s*$|^\s*(?:\/\/|\/\*|\*\s|#include|import\s.+from\s|from\s+\S+\s+import\s|def\s|class\s\w+|function\s|const\s|let\s|return\b|if\s*\()|=>|\(\)|===|!==|<\/\w+>/u
const MARKDOWN_LINE = /^(?:#{1,6}\s|>\s|\s*[-*+]\s|\s*\d+\.\s)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)/u
const SENTENCE_LINE = /^[^<>{}=;]*\p{L}+(?:\s+\S+){5,}/u

/**
 * Whether a diff with no file name to go on reads as words. Lines of code are a strong sign against, so a commented
 * code change stays code; Markdown's shapes and whole sentences are the signs for.
 */
export function looksLikeDocument(lines: readonly DiffLine[]): boolean {
  let code = 0, words = 0, total = 0
  for (const line of lines) {
    if (line.kind !== 'add' && line.kind !== 'remove' && line.kind !== 'context') continue
    const text = line.text.trim()
    if (!text) continue
    if (++total > 80) break
    if (CODE_LINE.test(text)) code++
    else if (MARKDOWN_LINE.test(text) || SENTENCE_LINE.test(text)) words++
  }
  return total > 0 && code <= total * 0.1 && words >= total * 0.4
}

const HEADER_LINE = /^(?:diff --git |index [\da-f]+\.\.[\da-f]+(?: \d+)?$|--- |\+\+\+ |(?:new|deleted) file mode \d+$|rename (?:from|to) |similarity index )/u

/** A file's meaningful lines: Git's substantive metadata (mode, rename, similarity) stays; raw patch paths go. */
export function fileLines(patch: string): DiffLine[] {
  return parseUnifiedDiff(patch).filter(line => line.kind !== 'meta' || !HEADER_LINE.test(line.text))
}

/**
 * Lines that were replaced whole, removed then added (a provider's before and after text), with the lines both sides
 * share drawn back as unchanged. A run past the edit cap stays as it came, which is still the true change.
 */
function withSharedLines(lines: readonly DiffLine[]): DiffLine[] {
  const out: DiffLine[] = []
  for (let index = 0; index < lines.length;) {
    if (lines[index]!.kind === 'context') { out.push(lines[index]!); index++; continue }
    const removed: DiffLine[] = [], added: DiffLine[] = []
    for (; index < lines.length && lines[index]!.kind !== 'context'; index++) (lines[index]!.kind === 'remove' ? removed : added).push(lines[index]!)
    const edits = removed.length > 0 && added.length > 0 && removed.length + added.length <= 800
      ? shortestEdits(removed.map(line => line.text), added.map(line => line.text), 400) : null
    if (!edits) { out.push(...removed, ...added); continue }
    for (const edit of edits) out.push(edit.kind === 'same' ? { kind: 'context', text: added[edit.new]!.text, oldLine: null, newLine: null } : edit.kind === 'remove' ? removed[edit.old]! : added[edit.new]!)
  }
  return out
}

/** A line of Git's own header for a file, between its `diff --git` line and its paths. */
const FILE_HEADER_LINE = /^(?:index [\da-f]+\.\.[\da-f]+(?: \d+)?$|(?:old|new|deleted) (?:file )?mode \d+$|rename (?:from|to) |similarity index |dissimilarity index |copy (?:from|to) |Binary files )/u
/** The two lines naming a patch's paths, as Git and `diff -u` write them: `--- a/x` then `+++ b/x`, or /dev/null for either. */
const PATHS_FROM = /^--- (?:a\/|\/dev\/null)/u, PATHS_TO = /^\+\+\+ (?:b\/|\/dev\/null)/u

/**
 * Lines without hunks less the headers a patch really has: each `diff --git` line with the header lines and paths after
 * it, and a pair of paths that opens the text. Anything else that only looks like a header is a changed line: a removed
 * SQL comment, `-- Retire the old table`, comes as `--- Retire the old table`, and a provider's own before and after
 * text carries no headers at all.
 */
function withoutPatchHeaders(lines: readonly string[]): string[] {
  const out: string[] = []
  const pathsAt = (index: number): boolean => PATHS_FROM.test(lines[index] ?? '') && PATHS_TO.test(lines[index + 1] ?? '')
  let index = pathsAt(0) ? 2 : 0
  while (index < lines.length) {
    const line = lines[index]!
    if (!line.startsWith('diff --git ')) { out.push(line); index++; continue }
    index++
    while (index < lines.length && FILE_HEADER_LINE.test(lines[index]!)) index++
    if (/^--- /u.test(lines[index] ?? '') && /^\+\+\+ /u.test(lines[index + 1] ?? '')) index += 2
  }
  return out
}

/**
 * A diff as the transcript or a reply carries it: a Git patch with hunks, a provider's bare hunks, or lines that only
 * carry `+` and `-`. Without hunks there are no line numbers to draw.
 */
export function parseDiffText(text: string): DiffLine[] {
  if (/^@@ -\d/mu.test(text)) {
    const several = (text.match(/^diff --git /gmu)?.length ?? 0) > 1
    return several ? parseUnifiedDiff(text).filter(line => line.kind !== 'meta' || line.text.startsWith('diff --git ') || !HEADER_LINE.test(line.text)) : fileLines(text)
  }
  const source = text.endsWith('\n') ? text.slice(0, -1) : text
  if (source === '') return []
  const lines = withoutPatchHeaders(source.split('\n')).map((line): DiffLine => {
    if (line.startsWith('+')) return { kind: 'add', text: line.slice(1), oldLine: null, newLine: null }
    if (line.startsWith('-')) return { kind: 'remove', text: line.slice(1), oldLine: null, newLine: null }
    if (line.startsWith('\\')) return { kind: 'note', text: line.slice(1).trim(), oldLine: null, newLine: null }
    return { kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line, oldLine: null, newLine: null }
  })
  return withSharedLines(lines)
}

/** The side a diff is all on, when a whole file came or went: nothing to compare, so nothing to wash. */
export function wholeSide(lines: readonly DiffLine[]): 'add' | 'remove' | undefined {
  let side: 'add' | 'remove' | undefined
  for (const line of lines) {
    if (line.kind === 'context') return undefined
    if (line.kind !== 'add' && line.kind !== 'remove') continue
    if (side && side !== line.kind) return undefined
    side = line.kind
  }
  return side
}

/** How a line of a C-family, CSS or HTML comment starts, for a comment a hunk opens partway through, which the highlighter reads as code. */
const COMMENT_START = /^\s*(?:\/\/|\/\*|\*(?:\s|\/|$)|<!--)/u

/**
 * Whether a line of code is only a comment: prose, which can wrap where the code around it runs on in one row. Its own
 * shape says so, or its colours do when every letter of it is in a comment.
 */
export function isCommentLine(text: string, paint: Pick<LinePaint, 'tokens'> | undefined): boolean {
  if (!/\S/u.test(text)) return false
  if (COMMENT_START.test(text)) return true
  const tokens = paint?.tokens
  if (!tokens?.length) return false
  let at = 0
  for (const token of tokens) {
    if (/\S/u.test(text.slice(at, token.start))) return false
    if (!token.className.includes('hljs-comment') && /\S/u.test(text.slice(token.start, token.end))) return false
    at = Math.max(at, token.end)
  }
  return !/\S/u.test(text.slice(at))
}

/** Git keeps this many bytes of the line it names a hunk by, and cuts the rest without a mark (xdiff's `func_line`). */
const GIT_SECTION_BYTES = 80
const utf8 = new TextEncoder()

/**
 * What a hunk head says: the line it starts on, and the section Git found above it. `cut` says Git cut the section
 * short, so the drawing can say so rather than leave a word ending mid-way as if something hid the rest.
 */
export function hunkHeading(text: string): { readonly line: number; readonly section: string; readonly cut?: true } | null {
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/u.exec(text)
  if (!match) return null
  const section = match[2]!.trim()
  return { line: Number(match[1]), section, ...(section && utf8.encode(match[2]!).length >= GIT_SECTION_BYTES ? { cut: true as const } : {}) }
}

/** A line Git names a hunk by that says nothing of where the hunk is: an import or a re-export near a file's top. */
const NAMES_NOTHING = /^(?:import|from|export\s*[{*]|#\s*(?:include|import)|using|use|require|package)\b/u
/** A Markdown heading, the one section a document's hunk can usefully name. */
const DOCUMENT_HEADING = /^#{1,6}\s+(.*?)(?:\s+#+)?$/u

/**
 * What a hunk's divider shows of the section Git found above it, or nothing. A document shows only a heading, by its
 * words: Git otherwise names a hunk by the last paragraph that starts with a letter, a fragment cut mid-sentence. Code
 * leaves out an import, which names no place in the file. A section Git cut short ends on its last whole word, so the
 * ellipsis after it never follows half a word.
 */
export function hunkSection(heading: { readonly section: string; readonly cut?: true }, reading: 'code' | 'document'): string {
  let { section } = heading
  if (reading === 'document') {
    const title = DOCUMENT_HEADING.exec(section)
    if (!title) return ''
    section = title[1]!.trim()
  } else if (NAMES_NOTHING.test(section)) return ''
  if (!heading.cut) return section
  const whole = section.replace(/\S+$/u, '').trimEnd()
  return whole.length >= section.length / 2 ? whole : section
}

const WORD = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu
const WORD_NON_WS = /[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]/gu
const WORDS_IN = /[\p{L}\p{N}_]+/gu
const HEADING_LINE = /^(#{1,6})\s+/u
const LIST_LINE = /^\s*(?:([-*+])|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u
const QUOTE_LINE = /^(?:>\s?)+/u
const TABLE_LINE = /^\s*\|.*\|\s*$/u

/** Exact UTF-16 code-unit match for `/^\s$/u` across the full BMP (no astral code points match `\s`). */
function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d)
  if (code < 0xa0) return false
  return code === 0x00a0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f
    || code === 0x3000 || code === 0xfeff
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiWord(code: number): boolean {
  return isAsciiAlphaNum(code) || code === 95
}

/** Counts non-whitespace UTF-16 code units in `text[start..end)` without slicing or running a regex. */
function inkLengthRange(text: string, start: number, end: number): number {
  let count = 0
  for (let i = start; i < end; i++) {
    if (!isWhitespaceCode(text.charCodeAt(i))) count++
  }
  return count
}

const inkLength = (text: string): number => inkLengthRange(text, 0, text.length)

/** Whether `text[start..end)` contains any Unicode letter or digit (`/[\p{L}\p{N}]/u`), fast-pathed for ASCII. */
function hasAlphaNumRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code >= 128) return /[\p{L}\p{N}]/u.test(text.slice(start, end))
    if (isAsciiAlphaNum(code)) return true
  }
  return false
}

/** Whether `text[start..end)` contains at most two `/[\p{L}\p{N}_]+/gu` runs, fast-pathed for ASCII. */
function atMostTwoWordsRange(text: string, start: number, end: number): boolean {
  let words = 0
  let inWord = false
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code >= 128) return (text.slice(start, end).match(WORDS_IN)?.length ?? 0) <= 2
    if (isAsciiWord(code)) {
      if (!inWord) {
        if (++words > 2) return false
        inWord = true
      }
    } else {
      inWord = false
    }
  }
  return true
}

function tokenizeWords(text: string): string[] {
  return text.match(WORD) ?? []
}

function tokenOffsets(tokens: readonly string[]): number[] {
  const at = new Array<number>(tokens.length + 1)
  at[0] = 0
  let pos = 0
  for (let i = 0; i < tokens.length; i++) {
    pos += tokens[i]!.length
    at[i + 1] = pos
  }
  return at
}

interface TokenizedDiff {
  readonly a: readonly string[]
  readonly b: readonly string[]
  readonly atA: readonly number[]
  readonly atB: readonly number[]
  readonly start: number
  readonly endA: number
  readonly endB: number
  readonly edits: ReturnType<typeof shortestEdits>
  readonly inkA: number
  readonly inkB: number
}

function tokenizeDiff(before: string, after: string): TokenizedDiff | null {
  if (before === after || before.length > MAX_LINE_CHARS || after.length > MAX_LINE_CHARS) return null
  const a = tokenizeWords(before), b = tokenizeWords(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length, endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const edits = shortestEdits(a.slice(start, endA), b.slice(start, endB), MAX_WORD_EDITS)
  return {
    a,
    b,
    atA: tokenOffsets(a),
    atB: tokenOffsets(b),
    start,
    endA,
    endB,
    edits,
    inkA: inkLength(before),
    inkB: inkLength(after),
  }
}

function joined(ranges: readonly TextRange[], text: string, prose: boolean): TextRange[] {
  const out: TextRange[] = []
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!
    const last = out.length > 0 ? out[out.length - 1] : undefined
    // A space or a stray mark between two changes reads as one phrase, not two. In prose so does a word or two kept
    // between longer changes, or a rewritten sentence reads as confetti.
    const phrase = last !== undefined && (
      (range.start - last.end <= 2 && !hasAlphaNumRange(text, last.end, range.start))
      || (prose
        && atMostTwoWordsRange(text, last.end, range.start)
        && inkLengthRange(text, last.end, range.start) <= Math.max(inkLengthRange(text, last.start, last.end), inkLengthRange(text, range.start, range.end)))
    )
    if (phrase) out[out.length - 1] = { start: last.start, end: range.end }
    else out.push(range)
  }
  for (let i = 0; i < out.length; i++) out[i] = withoutEdgeSpace(out[i]!, text)
  return out
}

/** A mark starts and ends on a word, so no wash hangs off the end of a wrapped line. A change that is only whitespace stays as it is: that is what changed. */
function withoutEdgeSpace(range: TextRange, text: string): TextRange {
  let { start, end } = range
  while (start < end && isWhitespaceCode(text.charCodeAt(start))) start++
  while (end > start && isWhitespaceCode(text.charCodeAt(end - 1))) end--
  return start === end ? range : { start, end }
}

function markedInk(ranges: readonly TextRange[], text: string): number {
  let sum = 0
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!
    sum += inkLengthRange(text, range.start, range.end)
  }
  return sum
}

function changedWordsFrom(before: string, after: string, prose: boolean, diff: TokenizedDiff): { readonly before: TextRange[]; readonly after: TextRange[] } | null {
  const { atA, atB, start, endA, endB, edits, inkA, inkB } = diff
  const removed: TextRange[] = [], added: TextRange[] = []
  if (edits) {
    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i]!
      if (edit.kind === 'remove') removed.push({ start: atA[start + edit.old]!, end: atA[start + edit.old + 1]! })
      else if (edit.kind === 'add') added.push({ start: atB[start + edit.new]!, end: atB[start + edit.new + 1]! })
    }
  } else {
    if (endA > start) removed.push({ start: atA[start]!, end: atA[endA]! })
    if (endB > start) added.push({ start: atB[start]!, end: atB[endB]! })
  }
  const marksA = joined(removed, before, prose), marksB = joined(added, after, prose)
  if (inkA > 0 && inkB > 0 && markedInk(marksA, before) / inkA > REWRITTEN_SHARE && markedInk(marksB, after) / inkB > REWRITTEN_SHARE) return null
  return { before: marksA, after: marksB }
}

/** The words that differ between a line and what it became, on each side. Null when the line was rewritten rather than edited. */
export function changedWords(before: string, after: string, prose = false): { readonly before: TextRange[]; readonly after: TextRange[] } | null {
  const diff = tokenizeDiff(before, after)
  return diff ? changedWordsFrom(before, after, prose, diff) : null
}

/**
 * One stretch of an edited line read once, as a sentence reads after an edit: words both sides keep, then at each
 * change the words it took out and the words it put in. Ranges are into the line they come from, `kept` into the
 * line after, which has the same words there.
 */
export type WordSegment =
  | { readonly kind: 'kept'; readonly after: TextRange }
  | { readonly kind: 'changed'; readonly before: TextRange; readonly after: TextRange }

function wordSegmentsFrom(before: string, after: string, diff: TokenizedDiff): WordSegment[] | null {
  const { a, atA, atB, start, endA, edits, inkA, inkB } = diff
  if (!edits) return null
  // Runs of kept tokens and of changes, by token index on each side.
  interface Run { kept: boolean; a0: number; a1: number; b0: number; b1: number }
  const runs: Run[] = []
  const step = (kept: boolean, da: number, db: number): void => {
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined
    if (last && last.kept === kept) { last.a1 += da; last.b1 += db; return }
    const a0 = last?.a1 ?? 0, b0 = last?.b1 ?? 0
    runs.push({ kept, a0, a1: a0 + da, b0, b1: b0 + db })
  }
  if (start > 0) step(true, start, start)
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!
    step(edit.kind === 'same', edit.kind === 'add' ? 0 : 1, edit.kind === 'remove' ? 0 : 1)
  }
  if (endA < a.length) step(true, a.length - endA, a.length - endA)
  // Between two changes, a space or a stray mark, or in prose a word or two kept between longer changes, reads as
  // part of one phrase, as changedWords joins them: the kept words then show in both what went and what came.
  const ink = (run: Run): number => Math.max(inkLengthRange(before, atA[run.a0]!, atA[run.a1]!), inkLengthRange(after, atB[run.b0]!, atB[run.b1]!))
  const joinedRuns: Run[] = []
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!, previous = joinedRuns.length > 0 ? joinedRuns[joinedRuns.length - 1] : undefined, next = runs[index + 1]
    if (run.kept && previous && !previous.kept && next && !next.kept) {
      const gapStart = atB[run.b0]!, gapEnd = atB[run.b1]!
      const short = gapEnd - gapStart <= 2 && !hasAlphaNumRange(after, gapStart, gapEnd)
      if (short || (atMostTwoWordsRange(after, gapStart, gapEnd) && inkLengthRange(after, gapStart, gapEnd) <= Math.max(ink(previous), ink(next)))) {
        previous.a1 = next.a1; previous.b1 = next.b1
        index++
        continue
      }
    }
    joinedRuns.push(run)
  }
  let changedA = 0, changedB = 0
  const segments: WordSegment[] = []
  const keep = (from: number, to: number): void => {
    if (to <= from) return
    const last = segments.length > 0 ? segments[segments.length - 1] : undefined
    if (last?.kind === 'kept' && last.after.end === from) segments[segments.length - 1] = { kind: 'kept', after: { start: last.after.start, end: to } }
    else segments.push({ kind: 'kept', after: { start: from, end: to } })
  }
  for (let i = 0; i < joinedRuns.length; i++) {
    const run = joinedRuns[i]!
    const remStart = atA[run.a0]!, remEnd = atA[run.a1]!, addStart = atB[run.b0]!, addEnd = atB[run.b1]!
    if (run.kept) { keep(addStart, addEnd); continue }
    // A change starts and ends on a word: space at its edges that both sides share, or that the side with nothing
    // has no use for, reads as kept.
    const minLen = Math.min(remEnd - remStart, addEnd - addStart)
    let lead = 0
    while (lead < minLen) {
      const c = after.charCodeAt(addStart + lead)
      if (before.charCodeAt(remStart + lead) !== c || !isWhitespaceCode(c)) break
      lead++
    }
    let trail = 0
    const maxTrail = minLen - lead
    while (trail < maxTrail) {
      const c = after.charCodeAt(addEnd - 1 - trail)
      if (before.charCodeAt(remEnd - 1 - trail) !== c || !isWhitespaceCode(c)) break
      trail++
    }
    keep(addStart, addStart + lead)
    const change = { kind: 'changed' as const, before: { start: remStart + lead, end: remEnd - trail }, after: { start: addStart + lead, end: addEnd - trail } }
    segments.push(change)
    changedA += inkLengthRange(before, change.before.start, change.before.end)
    changedB += inkLengthRange(after, change.after.start, change.after.end)
    keep(addEnd - trail, addEnd)
  }
  if (inkA > 0 && inkB > 0 && changedA / inkA > REWRITTEN_SHARE && changedB / inkB > REWRITTEN_SHARE) return null
  return segments
}

/**
 * A prose line and what it became as one line: what both keep once, and at each change the removed words then the
 * added ones. Every character of both lines is in it exactly once, in order. Null when the line was rewritten rather
 * than edited, or is too long to compare: then the two stand one above the other. A line reworked all through still
 * has its segments; isReworked says so.
 */
export function wordSegments(before: string, after: string): WordSegment[] | null {
  const diff = tokenizeDiff(before, after)
  return diff ? wordSegmentsFrom(before, after, diff) : null
}

/**
 * How a line read once (wordSegments) reads: `edited`, a light edit, whose struck and new words a reader takes in at
 * once; `reworked`, changed in more places or at more length, which reads as two paragraphs, as it was and as it is
 * now.
 */
export function editWeight(before: string, after: string, segments: readonly WordSegment[]): 'edited' | 'reworked' {
  let changes = 0, longest = 0
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (segment.kind !== 'changed') continue
    changes++
    longest = Math.max(longest, inkLengthRange(before, segment.before.start, segment.before.end), inkLengthRange(after, segment.after.start, segment.after.end))
  }
  return changes <= LIGHT_EDIT_CHANGES && longest <= LIGHT_EDIT_RUN ? 'edited' : 'reworked'
}

function wordSet(text: string): ReadonlySet<string> {
  const words = new Set<string>()
  const matches = text.toLowerCase().match(WORD_NON_WS)
  if (!matches) return words
  for (let i = 0; i < matches.length; i++) {
    words.add(matches[i]!)
    if (words.size >= 200) break
  }
  return words
}

function likeness(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const small = a.size < b.size ? a : b
  const large = a.size < b.size ? b : a
  for (const word of small) if (large.has(word)) shared++
  return 2 * shared / (a.size + b.size)
}

/** Pairs a run of removed lines with the added lines they became, keeping both in order, the likeliest pairing overall. */
function pairRun(lines: readonly DiffLine[], removed: readonly number[], added: readonly number[], pairs: Map<number, number>, alike: boolean): void {
  const rows = removed.length, columns = added.length
  if (rows === 0 || columns === 0) return
  if (rows === 1 && columns === 1) { pairs.set(removed[0]!, added[0]!); return }
  if (!alike || rows * columns > MAX_PAIR_CELLS) {
    for (let index = 0; index < Math.min(rows, columns); index++) pairs.set(removed[index]!, added[index]!)
    return
  }
  const setsA = removed.map(index => wordSet(lines[index]!.text)), setsB = added.map(index => wordSet(lines[index]!.text))
  const width = columns + 1
  const score = new Float32Array((rows + 1) * width), step = new Uint8Array((rows + 1) * width)
  for (let row = 1; row <= rows; row++) {
    for (let column = 1; column <= columns; column++) {
      const like = likeness(setsA[row - 1]!, setsB[column - 1]!)
      const diagonal = like >= MIN_LIKENESS ? score[(row - 1) * width + column - 1]! + like : -1
      const up = score[(row - 1) * width + column]!, left = score[row * width + column - 1]!
      const best = Math.max(diagonal, up, left)
      score[row * width + column] = best
      step[row * width + column] = best === diagonal ? 2 : best === up ? 1 : 0
    }
  }
  for (let row = rows, column = columns; row > 0 && column > 0;) {
    const taken = step[row * width + column]
    if (taken === 2) { pairs.set(removed[row - 1]!, added[column - 1]!); row--; column-- } else if (taken === 1) row--
    else column--
  }
}

/** Which added line each removed line became, across the file. */
export function pairChangedLines(lines: readonly DiffLine[]): Map<number, number> {
  const pairs = new Map<number, number>()
  let budget = MAX_WORD_CHARS
  for (let index = 0; index < lines.length;) {
    const kind = lines[index]!.kind
    if (kind !== 'remove' && kind !== 'add') { index++; continue }
    const removed: number[] = [], added: number[] = []
    for (; index < lines.length && (lines[index]!.kind === 'remove' || lines[index]!.kind === 'add'); index++) {
      (lines[index]!.kind === 'remove' ? removed : added).push(index)
      budget -= lines[index]!.text.length
    }
    pairRun(lines, removed, added, pairs, budget > 0)
  }
  return pairs
}

/**
 * The order a document's lines read best in: each removed line straight above what it became, so an edited sentence
 * sits under the sentence it replaced. Every line stays once; only a run of changes moves, never past unchanged lines.
 */
export function readingOrder(lines: readonly DiffLine[], pairs: ReadonlyMap<number, number>): number[] {
  const order: number[] = []
  const partner = new Map<number, number>()
  for (const [removed, added] of pairs) partner.set(added, removed)
  for (let index = 0; index < lines.length;) {
    if (lines[index]!.kind !== 'remove' && lines[index]!.kind !== 'add') { order.push(index++); continue }
    const removed: number[] = [], added: number[] = []
    for (; index < lines.length && (lines[index]!.kind === 'remove' || lines[index]!.kind === 'add'); index++) (lines[index]!.kind === 'remove' ? removed : added).push(index)
    let r = 0, a = 0
    while (r < removed.length || a < added.length) {
      const old = removed[r], next = added[a]
      if (old !== undefined && next !== undefined && pairs.get(old) === next) { order.push(old, next); r++; a++ }
      else if (old !== undefined && !pairs.has(old)) { order.push(old); r++ }
      else if (next !== undefined && !partner.has(next)) { order.push(next); a++ }
      else if (old !== undefined) { order.push(old); r++ }
      else { order.push(next!); a++ }
    }
  }
  return order
}

const INLINE = /(\*\*|__)(?=\S)(.+?)(?<=\S)\1|(?<![\p{L}\p{N}*_])([*_])(?=\S)([^*_\n]+?)(?<=\S)\3(?![\p{L}\p{N}*_])|(`+)(.+?)\5|!?\[([^\]\n]*)\]\(([^)\n]*)\)/gu

/** Index of the first non-whitespace UTF-16 code unit in `text`, or `text.length`. */
function firstNonWhitespace(text: string): number {
  let i = 0
  while (i < text.length && isWhitespaceCode(text.charCodeAt(i))) i++
  return i
}

/** Whether `text` opens or closes a Markdown fence (`/^\s*(?:```|~~~)/u`). */
function isFenceLine(text: string, first = firstNonWhitespace(text)): boolean {
  if (first + 2 >= text.length) return false
  const c = text.charCodeAt(first)
  return (c === 96 || c === 126) && text.charCodeAt(first + 1) === c && text.charCodeAt(first + 2) === c
}

/** Whether `text[from..)` contains any character that can start a match of `INLINE` (`*`, `_`, `` ` ``, `[`). */
function hasInlineMarkHint(text: string, from: number): boolean {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 42 || c === 95 || c === 96 || c === 91) return true
  }
  return false
}

/**
 * The shape of a line of Markdown, its marks and what they dress. A document draws as its page: the marks go, and the
 * words they dress read bold, slanted, as code or as a link. Each mark carries the run it dresses (`of`), so a change
 * that goes through a mark without taking the whole run brings that line's marks back (LinePaint.source).
 */
export function markdownPaint(text: string): Pick<LinePaint, 'shape' | 'tokens'> {
  const len = text.length
  const first = firstNonWhitespace(text)
  const c0 = first < len ? text.charCodeAt(first) : -1
  // A fence's backticks and a table's pipes are the page's own shape: they stay, faint.
  if (isFenceLine(text, first)) return { shape: 'fence', tokens: [{ start: 0, end: len, className: 'diff-md-mark diff-md-kept' }] }
  if (c0 === 124 /* '|' */ && TABLE_LINE.test(text)) return { shape: 'table' }
  const tokens: TextToken[] = []
  let shape: DocumentLine | undefined
  let from = 0
  if (first === 0 && c0 === 35 /* '#' */) {
    const heading = HEADING_LINE.exec(text)
    if (heading) {
      shape = heading[1]!.length === 1 ? 'heading-1' : heading[1]!.length === 2 ? 'heading-2' : 'heading-3'
      tokens.push({ start: 0, end: heading[0].length, className: 'diff-md-mark', of: { start: 0, end: len } })
      from = heading[0].length
    }
  } else if (first === 0 && c0 === 62 /* '>' */) {
    const quote = QUOTE_LINE.exec(text)
    if (quote) {
      shape = 'quote'
      tokens.push({ start: 0, end: quote[0].length, className: 'diff-md-mark', of: { start: 0, end: len } })
      from = quote[0].length
    }
  } else if (c0 === 45 /* '-' */ || c0 === 42 /* '*' */ || c0 === 43 /* '+' */ || (c0 >= 48 && c0 <= 57 /* '0'-'9' */)) {
    const list = LIST_LINE.exec(text)
    if (list) {
      shape = 'list'
      // A bullet is drawn as one, and a number stays, as a page shows them.
      tokens.push({ start: 0, end: list[0].length, className: list[1] ? 'diff-md-mark diff-md-bullet' : 'diff-md-mark diff-md-number', of: { start: 0, end: len } })
      from = list[0].length
    }
  }
  if (hasInlineMarkHint(text, from)) {
    INLINE.lastIndex = from
    for (let match = INLINE.exec(text); match; match = INLINE.exec(text)) {
      const start = match.index, end = start + match[0].length, of = { start, end }
      if (match[1]) {
        tokens.push({ start, end: start + 2, className: 'diff-md-mark', of })
        if (end - 2 > start + 2) tokens.push({ start: start + 2, end: end - 2, className: 'diff-md-strong' })
        tokens.push({ start: end - 2, end, className: 'diff-md-mark', of })
      } else if (match[3]) {
        tokens.push({ start, end: start + 1, className: 'diff-md-mark', of })
        if (end - 1 > start + 1) tokens.push({ start: start + 1, end: end - 1, className: 'diff-md-em' })
        tokens.push({ start: end - 1, end, className: 'diff-md-mark', of })
      } else if (match[5]) {
        const size = match[5].length
        tokens.push({ start, end: start + size, className: 'diff-md-mark', of })
        if (end - size > start + size) tokens.push({ start: start + size, end: end - size, className: 'diff-md-code' })
        tokens.push({ start: end - size, end, className: 'diff-md-mark', of })
      } else {
        const open = match[0].indexOf('[') + 1, label = match[7]!.length
        tokens.push({ start, end: start + open, className: 'diff-md-mark', of })
        if (label > 0) tokens.push({ start: start + open, end: start + open + label, className: 'diff-md-link' })
        tokens.push({ start: start + open + label, end, className: 'diff-md-mark', of })
      }
    }
  }
  if (shape) return tokens.length ? { shape, tokens } : { shape }
  return tokens.length ? { tokens } : {}
}

/**
 * Whether a change on a document's line goes through one of its marks without taking all the mark dresses. The page
 * would then hide what changed (a word made bold, a backtick added), so the line shows its marks. Words that came or
 * went with their marks, or a change inside what the marks dress, leave the page as it is.
 */
export function changeCutsMarks(tokens: readonly TextToken[] | undefined, changes: readonly TextRange[]): boolean {
  if (!tokens?.length || changes.length === 0) return false
  for (const token of tokens) {
    if (!token.of) continue
    for (const change of changes) {
      if (change.start >= token.end || change.end <= token.start) continue
      if (change.start > token.of.start || change.end < token.of.end) return true
    }
  }
  return false
}

/** Same rule as `changeCutsMarks`, reading `before`/`after` ranges directly from `WordSegment[]` without intermediate arrays. */
function segmentsCutMarks(tokens: readonly TextToken[] | undefined, segments: readonly WordSegment[], side: 'before' | 'after'): boolean {
  if (!tokens?.length) return false
  for (let ti = 0; ti < tokens.length; ti++) {
    const token = tokens[ti]!
    if (!token.of) continue
    for (let si = 0; si < segments.length; si++) {
      const segment = segments[si]!
      if (segment.kind !== 'changed') continue
      const change = side === 'before' ? segment.before : segment.after
      if (change.start >= token.end || change.end <= token.start) continue
      if (change.start > token.of.start || change.end < token.of.end) return true
    }
  }
  return false
}

/** A highlighted text's coloured stretches, by line. Nested spans flatten to one stretch carrying every class around it. */
function tokensByLine(tree: Root): TextToken[][] {
  const out: TextToken[][] = [[]]
  let column = 0
  const walk = (nodes: readonly ElementContent[], classes: string): void => {
    for (const node of nodes) {
      if (node.type === 'text') {
        const parts = node.value.split('\n')
        parts.forEach((part, index) => {
          if (index > 0) { out.push([]); column = 0 }
          if (part && classes) out.at(-1)!.push({ start: column, end: column + part.length, className: classes })
          column += part.length
        })
      } else if (node.type === 'element') {
        const own = Array.isArray(node.properties.className) ? node.properties.className.join(' ') : ''
        walk(node.children, own ? classes ? `${classes} ${own}` : own : classes)
      }
    }
  }
  walk(tree.children as ElementContent[], '')
  return out
}

/** Colours each hunk's two sides as text of their own, so a string or comment that spans lines stays one. */
function syntaxPaint(lines: readonly DiffLine[], language: string, highlighter: Highlighter, into: Map<DiffLine, LinePaint>): void {
  if (lines.reduce((sum, line) => sum + line.text.length, 0) > MAX_SYNTAX_CHARS) return
  const color = (side: readonly DiffLine[]): void => {
    if (side.length === 0) return
    let byLine: TextToken[][]
    try { byLine = tokensByLine(highlighter.highlight(language, side.map(line => line.text).join('\n'))) } catch { return }
    side.forEach((line, index) => {
      const tokens = byLine[index]
      if (tokens?.length) into.set(line, { ...into.get(line), tokens })
    })
  }
  let hunk: DiffLine[] = []
  const flush = (): void => {
    if (hunk.some(line => line.kind === 'remove')) color(hunk.filter(line => line.kind === 'remove' || line.kind === 'context'))
    color(hunk.filter(line => line.kind === 'add' || line.kind === 'context'))
    hunk = []
  }
  for (const line of lines) {
    if (line.kind === 'add' || line.kind === 'remove' || line.kind === 'context') hunk.push(line)
    else flush()
  }
  flush()
}

/** The language of a diff with no file name, guessed from a sample of its text among the common ones. */
export function guessLanguage(lines: readonly DiffLine[], highlighter: Highlighter): string | null {
  let sample = ''
  for (const line of lines) {
    if (line.kind !== 'add' && line.kind !== 'remove' && line.kind !== 'context') continue
    sample += `${line.text}\n`
    if (sample.length > GUESS_SAMPLE_CHARS) break
  }
  if (sample.trim() === '') return null
  try { return highlighter.highlightAuto(sample, { subset: GUESSED_LANGUAGES }).data?.language ?? null } catch { return null }
}

export interface DecorateOptions {
  readonly reading: Reading
  /** The grammar for code, if the file has one and the highlighter has loaded. */
  readonly language?: string | null | undefined
  readonly highlighter?: Highlighter | null | undefined
}

/** Everything a diff's lines draw with. Pure, and bounded by the caps at the top of this file. */
export function decorateDiff(lines: readonly DiffLine[], { reading, language, highlighter }: DecorateOptions): DiffDecoration {
  const pairs = pairChangedLines(lines)
  const paint = new Map<DiffLine, LinePaint>()
  if (reading === 'document') {
    let fenced = false
    for (const line of lines) {
      if (line.kind === 'hunk') fenced = false
      if (line.kind !== 'add' && line.kind !== 'remove' && line.kind !== 'context') continue
      const fence = isFenceLine(line.text)
      // Code inside a fence keeps its letters alone: it is not Markdown.
      if (fenced && !fence) { paint.set(line, { shape: 'fence' }); continue }
      if (fence && line.kind !== 'remove') fenced = !fenced
      const shaped = markdownPaint(line.text)
      if (shaped.shape || shaped.tokens) paint.set(line, shaped)
    }
  } else if (language && highlighter) syntaxPaint(lines, language, highlighter, paint)
  const inline = new Map<DiffLine, readonly WordSegment[]>()
  const reworked = new Set<DiffLine>(), rewritten = new Set<DiffLine>()
  const document = reading === 'document'
  // A document's pair drawn one above the other says so, and a line whose change cuts through a mark shows its marks.
  const stacked = (line: DiffLine, changes: readonly TextRange[]): void => {
    const source = changeCutsMarks(paint.get(line)?.tokens, changes)
    paint.set(line, { ...paint.get(line), paired: true, ...(source ? { source: true as const } : {}) })
  }
  let budget = MAX_WORD_CHARS
  for (const [removed, added] of pairs) {
    const before = lines[removed]!, after = lines[added]!
    budget -= before.text.length + after.text.length
    if (budget < 0) {
      if (!document) break
      stacked(before, [{ start: 0, end: before.text.length }])
      stacked(after, [{ start: 0, end: after.text.length }])
      continue
    }
    const diff = tokenizeDiff(before.text, after.text)
    const words = diff ? changedWordsFrom(before.text, after.text, document, diff) : null
    if (words?.before.length) paint.set(before, { ...paint.get(before), marks: words.before })
    if (words?.after.length) paint.set(after, { ...paint.get(after), marks: words.after })
    if (!document) continue
    const segments = words && diff ? wordSegmentsFrom(before.text, after.text, diff) : null
    if (!segments && Math.max(diff ? diff.inkA : inkLength(before.text), diff ? diff.inkB : inkLength(after.text)) > LONG_REWRITE) {
      // A long line rewritten whole reads as two paragraphs, as it was and as it is now, with no word marks on either,
      // rather than as one paragraph struck through above the other.
      inline.set(before, [{ kind: 'changed', before: { start: 0, end: before.text.length }, after: { start: 0, end: after.text.length } }])
      reworked.add(before); rewritten.add(before)
    } else if (segments) {
      inline.set(before, segments)
      if (editWeight(before.text, after.text, segments) === 'reworked') reworked.add(before)
      // Read once, the pair is one line, so a cut on either side shows the marks of both.
      if (segmentsCutMarks(paint.get(before)?.tokens, segments, 'before') || segmentsCutMarks(paint.get(after)?.tokens, segments, 'after')) {
        paint.set(before, { ...paint.get(before), source: true })
        paint.set(after, { ...paint.get(after), source: true })
      }
    } else {
      // A rewritten line has no marked words: all of it changed, so its marks change with it.
      stacked(before, words?.before ?? [{ start: 0, end: before.text.length }])
      stacked(after, words?.after ?? [{ start: 0, end: after.text.length }])
    }
  }
  return { reading, pairs, paint, inline, reworked, rewritten }
}

/** A stretch of a painted line as a line of its own: the colours that fall inside it, counted from its start. */
export function paintWithin(paint: LinePaint | undefined, range: TextRange): Pick<LinePaint, 'tokens'> {
  const tokens: TextToken[] = []
  for (const token of paint?.tokens ?? []) {
    const start = Math.max(token.start, range.start), end = Math.min(token.end, range.end)
    if (end > start) tokens.push({ start: start - range.start, end: end - range.start, className: token.className })
  }
  return tokens.length ? { tokens } : {}
}

/** One stretch of a painted line: its text, its classes and whether its words changed. */
export interface PaintedPart { readonly text: string; readonly className?: string | undefined; readonly marked: boolean }

function isOrderedNonOverlapping(ranges: readonly TextRange[], max: number): boolean {
  let prevEnd = 0
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!
    // Negated comparisons also reject NaN boundaries so they fall back to the exact Set path.
    if (!(range.start >= prevEnd) || !(range.end > range.start) || !(range.end <= max)) return false
    prevEnd = range.end
  }
  return true
}

/** A line cut where its colours and its changed words begin and end. */
export function paintedParts(text: string, { tokens = [], marks = [] }: Pick<LinePaint, 'tokens' | 'marks'>): PaintedPart[] {
  if (tokens.length === 0 && marks.length === 0) return [{ text, marked: false }]
  const len = text.length
  // Fast two-pointer sweep when tokens and marks are sorted, non-empty, and non-overlapping (all highlighter & diff outputs).
  if (isOrderedNonOverlapping(tokens, len) && isOrderedNonOverlapping(marks, len)) {
    const parts: PaintedPart[] = []
    if (marks.length === 0) {
      let pos = 0
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!
        if (tok.start > pos) parts.push({ text: text.slice(pos, tok.start), className: undefined, marked: false })
        parts.push({ text: text.slice(tok.start, tok.end), className: tok.className, marked: false })
        pos = tok.end
      }
      if (pos < len) parts.push({ text: text.slice(pos, len), className: undefined, marked: false })
      return parts
    }
    let pos = 0, ti = 0, mi = 0
    while (pos < len) {
      while (ti < tokens.length && tokens[ti]!.end <= pos) ti++
      while (mi < marks.length && marks[mi]!.end <= pos) mi++
      const tok = ti < tokens.length ? tokens[ti] : undefined
      const mk = mi < marks.length ? marks[mi] : undefined
      const inTok = tok !== undefined && tok.start <= pos
      const inMk = mk !== undefined && mk.start <= pos
      let next = len
      if (tok !== undefined) {
        const edge = inTok ? tok.end : tok.start
        if (edge < next) next = edge
      }
      if (mk !== undefined) {
        const edge = inMk ? mk.end : mk.start
        if (edge < next) next = edge
      }
      parts.push({ text: text.slice(pos, next), className: inTok ? tok!.className : undefined, marked: inMk })
      pos = next
    }
    return parts
  }
  const cuts = new Set<number>([0, len])
  for (const range of tokens) { cuts.add(Math.min(range.start, len)); cuts.add(Math.min(range.end, len)) }
  for (const range of marks) { cuts.add(Math.min(range.start, len)); cuts.add(Math.min(range.end, len)) }
  const points = [...cuts].sort((a, b) => a - b)
  const parts: PaintedPart[] = []
  let token = 0, mark = 0
  const ordered = tokens.length > 1 ? [...tokens].sort((a, b) => a.start - b.start) : tokens
  for (let index = 0; index + 1 < points.length; index++) {
    const start = points[index]!, end = points[index + 1]!
    while (token < ordered.length && ordered[token]!.end <= start) token++
    while (mark < marks.length && marks[mark]!.end <= start) mark++
    const over = ordered[token]
    const className = over && over.start <= start ? over.className : undefined
    parts.push({ text: text.slice(start, end), className, marked: mark < marks.length && marks[mark]!.start <= start })
  }
  return parts
}
