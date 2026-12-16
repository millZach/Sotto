// What a Mermaid fence holds before anything draws it: its kind, whether Sotto draws that kind,
// and the source with every configuration override removed. No Mermaid code is loaded here.

export type DiagramKind = 'sequence' | 'flowchart' | 'state' | 'class' | 'er'

/** Bounds parser input. Parsed layout complexity is separately checked in diagramSafety. */
export const MAX_DIAGRAM_SOURCE_LENGTH = 12_000
/** Coarse parser-work budget, in addition to (never instead of) parsed graph limits. */
const MAX_DIAGRAM_SOURCE_UNITS = 600
/** Mermaid stops a flowchart with more edges than this. */
export const MAX_DIAGRAM_EDGES = 300
/** Async stall / elapsed-time reporting only; a same-thread timer cannot interrupt layout. */
export const DIAGRAM_RENDER_TIMEOUT_MS = 8_000

export interface DiagramSourceInspection {
  readonly kind: DiagramKind | null
  /** The kind in words, for the block label and the image's accessible name. */
  readonly label: string
  /** The source Mermaid receives: directives and front-matter configuration removed. */
  readonly code: string
  /** Front-matter title, when the source names one. */
  readonly title: string | null
  /** Why the source is shown instead of a drawing, or null when it can be drawn. */
  readonly problem: string | null
  /**
   * The bound the source is over, when that is the problem: its length, or the parser work it would take. The problem
   * is the card's wording, which says the source is shown; a caller with nothing to show words it its own way.
   */
  readonly exceeds: 'length' | 'work' | null
}

const KINDS: readonly { kind: DiagramKind; label: string; pattern: RegExp }[] = [
  { kind: 'sequence', label: 'Sequence diagram', pattern: /^sequenceDiagram\b/u },
  { kind: 'flowchart', label: 'Flowchart', pattern: /^(?:flowchart|graph)(?:\s|$)/u },
  { kind: 'state', label: 'State diagram', pattern: /^stateDiagram(?:-v2)?\b/u },
  { kind: 'class', label: 'Class diagram', pattern: /^classDiagram(?:-v2)?\b/u },
  { kind: 'er', label: 'Entity relationship diagram', pattern: /^erDiagram\b/u },
]

// `%%{init: …}%%` and `%%{config: …}%%` can appear anywhere and span lines.
const DIRECTIVE = /%%\{[\s\S]*?\}%%/gu
const FRONT_MATTER = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/u
const CONTROL_CHARACTERS = /[\p{Cc}\p{Bidi_Control}]/gu

function frontMatterTitle(block: string): string | null {
  const line = /^title:[ \t]*(.+)$/mu.exec(block)?.[1]?.trim()
  if (!line) return null
  let unquoted = /^(["'])(.*)\1$/u.exec(line)?.[2] ?? line
  // Our own serialized title is JSON quoted. Keep inspection idempotent when the renderer
  // independently rechecks an already inspected source (including quotes/backslashes).
  if (line.startsWith('"')) {
    try { const parsed: unknown = JSON.parse(line); if (typeof parsed === 'string') unquoted = parsed } catch { /* Non-JSON YAML title. */ }
  }
  const title = unquoted.replace(CONTROL_CHARACTERS, '').trim().slice(0, 120)
  return title || null
}

/**
 * Removes every way a diagram can reconfigure Mermaid. A front-matter title survives as a plain
 * quoted title so the drawing still names itself; theme, CSS, fonts, labels and limits come only
 * from Sotto.
 */
export function stripDiagramConfiguration(source: string): { code: string; title: string | null } {
  let code = source.replace(/^\uFEFF/u, '')
  let title: string | null = null
  const frontMatter = FRONT_MATTER.exec(code)
  if (frontMatter) {
    title = frontMatterTitle(frontMatter[1] ?? '')
    code = code.slice(frontMatter[0].length)
  }
  code = code.replace(DIRECTIVE, '')
  return { code: title ? `---\ntitle: ${JSON.stringify(title)}\n---\n${code}` : code, title }
}

function firstStatement(code: string): string {
  for (const raw of code.replace(FRONT_MATTER, '').split(/\r?\n/u)) {
    const line = raw.trim()
    if (line && !line.startsWith('%%')) return line
  }
  return ''
}

export function inspectDiagramSource(source: string): DiagramSourceInspection {
  if (source.length > MAX_DIAGRAM_SOURCE_LENGTH) {
    return { kind: null, label: 'Diagram', code: '', title: null, problem: `Too long to draw. Diagrams over ${MAX_DIAGRAM_SOURCE_LENGTH.toLocaleString('en-US')} characters are shown as source.`, exceeds: 'length' }
  }
  const { code, title } = stripDiagramConfiguration(source)
  // Mermaid's state parser builds/expands its database before returning it. Bound that work too.
  // Count word runs and individual punctuation even inside labels; this is deliberately a
  // conservative source budget, not a claimed Mermaid tokenizer or an edge/node counter.
  if ([...code.matchAll(/[\p{L}\p{N}_]+|[^\s]/gu)].length > MAX_DIAGRAM_SOURCE_UNITS) {
    return { kind: null, label: 'Diagram', code, title, problem: 'Too complex to draw safely. The source exceeds the parser work limit; it is shown as source.', exceeds: 'work' }
  }
  const statement = firstStatement(code)
  if (!statement) return { kind: null, label: 'Diagram', code, title, problem: 'This diagram is empty.', exceeds: null }
  const match = KINDS.find(entry => entry.pattern.test(statement))
  if (!match) {
    const keyword = statement.split(/[\s:;{]/u)[0]!.replace(CONTROL_CHARACTERS, '').slice(0, 32)
    return { kind: null, label: 'Diagram', code, title, problem: `Sotto doesn't draw “${keyword}” diagrams. Sequence, flow, state, class and entity diagrams are drawn.`, exceeds: null }
  }
  return { kind: match.kind, label: match.label, code, title, problem: null, exceeds: null }
}

function isJsWhitespaceCode(code: number): boolean {
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c) return true
  if (code < 0x80) return false
  return code === 0xa0
    || code === 0xfeff
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
}

/** Skips `(?:[ \t]*>)*[ \t]*` from `start` within `[start, end)`. */
function skipQuotePrefix(text: string, start: number, end: number): number {
  let p = start
  while (p < end) {
    let q = p
    while (q < end && (text.charCodeAt(q) === 0x20 || text.charCodeAt(q) === 0x09)) q++
    if (q < end && text.charCodeAt(q) === 0x3e) {
      p = q + 1
      continue
    }
    return q
  }
  return p
}

/** Matches `^(?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})` on `[start, end)`. */
function parseOpeningFence(text: string, start: number, end: number): { char: number; length: number } | null {
  let p = skipQuotePrefix(text, start, end)
  if (p >= end) return null
  const c = text.charCodeAt(p)
  if (c === 0x2d || c === 0x2a || c === 0x2b) {
    let q = p + 1
    while (q < end && (text.charCodeAt(q) === 0x20 || text.charCodeAt(q) === 0x09)) q++
    if (q > p + 1) p = q
  } else if (c >= 0x30 && c <= 0x39) {
    let q = p + 1
    const maxDigits = p + 9 < end ? p + 9 : end
    while (q < maxDigits) {
      const d = text.charCodeAt(q)
      if (d < 0x30 || d > 0x39) break
      q++
    }
    if (q < end) {
      const delim = text.charCodeAt(q)
      if (delim === 0x2e || delim === 0x29) {
        let r = q + 1
        while (r < end && (text.charCodeAt(r) === 0x20 || text.charCodeAt(r) === 0x09)) r++
        if (r > q + 1) p = r
      }
    }
  }
  if (p >= end) return null
  const fenceChar = text.charCodeAt(p)
  if (fenceChar !== 0x60 && fenceChar !== 0x7e) return null
  let q = p + 1
  while (q < end && text.charCodeAt(q) === fenceChar) q++
  return q - p >= 3 ? { char: fenceChar, length: q - p } : null
}

/** Matches `^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})[ \t]*$` on `[start, end)` against the opening fence. */
function isMatchingClosingFence(text: string, start: number, end: number, fenceChar: number, minLength: number): boolean {
  const p = skipQuotePrefix(text, start, end)
  if (p >= end || text.charCodeAt(p) !== fenceChar) return false
  let q = p + 1
  while (q < end && text.charCodeAt(q) === fenceChar) q++
  if (q - p < minLength) return false
  while (q < end) {
    const c = text.charCodeAt(q)
    if (c !== 0x20 && c !== 0x09) return false
    q++
  }
  return true
}

/**
 * True when the Markdown that produced a fenced block ends with its closing fence. While a provider
 * streams, the block before the fence arrives is incomplete and is not handed to the renderer.
 */
export function isFenceClosed(markdown: string): boolean {
  let end = markdown.length
  while (end > 0 && isJsWhitespaceCode(markdown.charCodeAt(end - 1))) end--
  const firstNl = markdown.indexOf('\n')
  if (firstNl < 0 || firstNl >= end) return false
  const firstEnd = firstNl > 0 && markdown.charCodeAt(firstNl - 1) === 0x0d ? firstNl - 1 : firstNl
  const open = parseOpeningFence(markdown, 0, firstEnd)
  if (open === null) return false
  const lastNl = markdown.lastIndexOf('\n', end - 1)
  return isMatchingClosingFence(markdown, lastNl + 1, end, open.char, open.length)
}
