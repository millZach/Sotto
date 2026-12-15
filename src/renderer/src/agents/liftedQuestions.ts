import type { Nodes, PhrasingContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

/**
 * The questions a reply asked on the way (#1019). A finished turn folds every reply but its last, and a question a
 * model wrote into an earlier reply before it kept working would fold away with it, so the fold quotes these under
 * its line instead. They are picked by punctuation: a sentence ending in a question mark, in the reply's paragraphs
 * and list items as the transcript draws them, never in its code, headings, tables or quotes. A lifted question is
 * something for the user to read; it is not a request and answers nothing.
 */

/** The most questions quoted from one reply; Show where it asked reaches the rest. */
export const MOST_LIFTED = 4
const LONGEST = 400
/** Fewer words than this is an aside ("Why?") more often than a question for the user. */
const FEWEST_WORDS = 3

/** The transcript's own reading of Markdown, so a paragraph here is the paragraph the user sees. */
const markdown = unified().use(remarkParse).use(remarkGfm)
/** Blocks whose words are not the reply talking to the user: code, headings, tables, quotes and raw HTML. */
const NOT_PROSE = new Set<Nodes['type']>(['code', 'heading', 'table', 'blockquote', 'html'])
/** Where a span of inline code was set aside, marked with private-use characters no reply writes. */
const CODE_MARK = /\uE000(\d+)\uE000/gu
/** A sentence ends at its mark and any closing quote or bracket, unless what follows goes on in lower case, as after an aside ("(should I?) and then"). */
const SENTENCE_END = /(?<=[.!?…]["'”’)\]]*)\s+(?!\p{Ll})/u
const ABBREVIATION = /(?:^|\s)(?:e\.g|i\.e|etc|vs|cf|approx)\.$/iu
const ASKS = /\?["'”’)\]]*$/u
/** The only HTML character references CommonMark decodes to `?` (checked only when `&` is present). */
const HTML_QUESTION_ENTITY = /&(?:#(?:0*63|[xX]0*3[fF])|quest);/

/**
 * Characters that, immediately following a literal `?` in Markdown source, keep that `?` mid-token (such as URL query
 * parameters `?page=1` or TypeScript `?.` / `?:`) and can never start a Markdown construct that drops them before `ASKS`.
 */
function isNonQuestionFollower(code: number): boolean {
  return (code >= 97 && code <= 122) // a-z
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 48 && code <= 57) // 0-9
    || code === 46 // .
    || code === 47 // /
    || code === 61 // =
    || code === 58 // :
    || code === 44 // ,
    || code === 59 // ;
}

/** Fast O(N) precheck before invoking the full Remark + GFM parser: false proves `questionsIn` must return `[]`. */
function mayContainQuestion(text: string): boolean {
  if (text.includes('&') && HTML_QUESTION_ENTITY.test(text)) return true
  const len = text.length
  let at = text.indexOf('?')
  while (at !== -1) {
    if (at + 1 >= len || !isNonQuestionFollower(text.charCodeAt(at + 1))) return true
    at = text.indexOf('?', at + 1)
  }
  return false
}

/** Whether a parsed paragraph contains a `?` outside inline code (so `prose()` can possibly match `ASKS`). */
function hasProseQuestion(nodes: readonly PhrasingContent[]): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (node.type === 'text') {
      if (node.value.includes('?')) return true
    } else if (node.type === 'image') {
      if (node.alt && node.alt.includes('?')) return true
    } else if (node.type !== 'inlineCode' && 'children' in node) {
      if (hasProseQuestion(node.children as PhrasingContent[])) return true
    }
  }
  return false
}

/** A paragraph as it reads: links as their words, emphasis gone, line breaks as spaces, and code set aside. */
function appendProse(nodes: readonly PhrasingContent[], code: string[], out: string[]): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    switch (node.type) {
      case 'text': out.push(node.value); break
      case 'inlineCode': out.push(`\uE000${code.push(node.value.trim()) - 1}\uE000`); break
      case 'break': out.push(' '); break
      case 'image': if (node.alt) out.push(node.alt); break
      default: if ('children' in node) appendProse(node.children as PhrasingContent[], code, out); break
    }
  }
}

function collectParagraphQuestions(paragraph: readonly PhrasingContent[], found: string[]): void {
  if (!hasProseQuestion(paragraph)) return
  const code: string[] = []
  const parts: string[] = []
  appendProse(paragraph, code, parts)
  const pieces = parts.join('').replace(/\s+/gu, ' ').trim().split(SENTENCE_END)
  const sentences: string[] = []
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!
    // "e.g." and its kind end a word, not a sentence.
    if (sentences.length > 0 && ABBREVIATION.test(sentences[sentences.length - 1]!)) sentences[sentences.length - 1] += ` ${piece}`
    else sentences.push(piece)
  }
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i]!
    // A question mark inside code is the code's, so the sentence is judged before its code is put back.
    if (!ASKS.test(sentence)) continue
    // Code goes back between backticks, so the fold can draw it as code.
    const words = sentence.includes('\uE000')
      ? sentence.replace(CODE_MARK, (_, index: string) => code[Number(index)] ? `\`${code[Number(index)]}\`` : '').trim()
      : sentence.trim()
    if (words.split(' ').length < FEWEST_WORDS) continue
    const quoted = words.length > LONGEST ? `${words.slice(0, LONGEST - 1).trimEnd()}…` : words
    if (!found.includes(quoted)) found.push(quoted)
  }
}

function visitProse(node: Nodes, found: string[]): void {
  if (node.type === 'paragraph') {
    collectParagraphQuestions(node.children, found)
    return
  }
  if (NOT_PROSE.has(node.type) || !('children' in node)) return
  const children = node.children
  for (let i = 0; i < children.length; i++) visitProse(children[i]!, found)
}

/** The sentences in `text` that ask something, in the order they were written, each once. */
export function questionsIn(text: string): string[] {
  if (!mayContainQuestion(text)) return []
  const found: string[] = []
  visitProse(markdown.parse(text), found)
  return found
}
