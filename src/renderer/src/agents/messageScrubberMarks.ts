import { isVisualMessage, type AgentMessage, type AgentRequest } from '../../../shared/agents'
import type { AgentThreadPrompt } from '../../../shared/threadPrompts'
import { isWakeUpMessage } from './babysitting'
import { questionsIn } from './liftedQuestions'

/**
 * The message scrubber (ADR-0109; Owl only): a column of ticks at the transcript's left edge, one for each message the
 * user sent, with a card that shows the message and the start of what came back. The ticks come from the messages the
 * window holds and, above them, the prompts the thread's store holds (`AgentThreadPrompt`), read once as the pane opens or
 * its window moves; nothing is fetched to fill a card.
 */

/** What a card shows of a message sent: its words and when. */
export interface ScrubberMessage { readonly text: string; readonly createdAt: string }
/** What a card shows of a reply: its words, whole or, from the store, their start and end. */
export interface ScrubberReply { readonly id: string; readonly text: string }

/** One tick: a message the user sent, where it sits in the thread's messages, and the turn's last written reply. */
export interface ScrubberMark {
  readonly messageId: string
  /** Where it sits in the window's messages, or -1 for a message only the thread's store holds. */
  readonly index: number
  readonly message: ScrubberMessage
  /** How many files were attached. */
  readonly attachments: number
  /** The turn's last reply with words, so far. A turn still being written may have none yet. */
  readonly reply: ScrubberReply | undefined
  /** No message comes after this one's turn: an open question in the thread is the one this message led to. */
  readonly newest: boolean
}

/** What the card shows under the message: the start of the reply, the question it asked, or nothing yet. */
export type ScrubberAfter =
  | { readonly kind: 'reply'; readonly text: string }
  | { readonly kind: 'asked'; readonly question: string; readonly choices: readonly string[]; readonly more: number }
  | { readonly kind: 'none' }

/** The conversation is long once it is this many screens tall. */
export const SCRUBBER_SCREENS = 2
/** Fewer sent messages than this is a conversation the eye takes in without help. */
export const SCRUBBER_FEWEST = 3
/**
 * The widest the scrubber's lane gets, beside the column's left edge. Watcher's night scene keeps the same strip of its
 * left margin clear (Zach's pick, October 22, 2026), so the owls and the ticks never meet.
 */
export const SCRUBBER_LANE_PX = 44
/** A margin narrower than this has no room for ticks a pointer can reach. */
export const SCRUBBER_NARROWEST_LANE_PX = 14
/** The most choices a card lists; the rest are counted. */
export const SCRUBBER_CHOICES = 3

const OPENING = 220
const EMPTY_IDS: ReadonlySet<string> = new Set()

const CODE_FENCE_RE = /```[^\n]*\n?([\s\S]*?)(?:```|$)/gu
const IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/gu
const LINK_RE = /\[([^\]]+)\]\([^)]*\)/gu
const INLINE_CODE_RE = /`([^`]*)`/gu
const BLOCK_PREFIX_RE = /^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gmu
const EMPHASIS_RE = /(\*\*|__|\*|_|~~)(?=\S)([^\n]*?\S)\1/gu
const WHITESPACE_RE = /\s+/gu

/** Exact UTF-16 code-unit match for `/^\s$/u` across the full BMP (no astral code points match `\s`). */
function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d)
  if (code < 0xa0) return false
  return code === 0x00a0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f
    || code === 0x3000 || code === 0xfeff
}

function isLineTerminatorCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029
}

function hasNonWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isWhitespaceCode(text.charCodeAt(i))) return true
  }
  return false
}

/** Whether any line in `text` begins with 0–3 whitespace chars followed by a Markdown block prefix start (`#`, `>`, `-`, `*`, `+`, or digit). */
function hasBlockPrefixHint(text: string): boolean {
  const len = text.length
  let i = 0
  while (i < len) {
    let ws = 0
    while (i < len && ws < 3) {
      const code = text.charCodeAt(i)
      if (!isWhitespaceCode(code) || isLineTerminatorCode(code)) break
      ws++
      i++
    }
    if (i < len) {
      const code = text.charCodeAt(i)
      if (code === 35 /* '#' */ || code === 62 /* '>' */ || code === 45 /* '-' */ || code === 42 /* '*' */ || code === 43 /* '+' */ || (code >= 48 && code <= 57 /* '0'-'9' */)) {
        return true
      }
    }
    while (i < len && !isLineTerminatorCode(text.charCodeAt(i))) i++
    while (i < len && isLineTerminatorCode(text.charCodeAt(i))) i++
  }
  return false
}

/** Whether `text` contains any emphasis delimiter (`*`, `_`, or `~`) that `EMPHASIS_RE` can match. */
function hasEmphasisHint(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 42 /* '*' */ || code === 95 /* '_' */ || code === 126 /* '~' */) return true
  }
  return false
}

/** Whether `text.replace(/\s+/gu, ' ').trim()` would change `text`. */
function needsWhitespaceNormalize(text: string): boolean {
  const len = text.length
  if (len === 0) return false
  if (isWhitespaceCode(text.charCodeAt(0)) || isWhitespaceCode(text.charCodeAt(len - 1))) return true
  let prevSpace = false
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i)
    if (code === 32) {
      if (prevSpace) return true
      prevSpace = true
    } else if (isWhitespaceCode(code)) {
      return true
    } else {
      prevSpace = false
    }
  }
  return false
}

/**
 * The ticks, in order. A wake-up is Sotto's and a brief another thread delegated is that thread's (ADR-0061, ADR-0081),
 * so neither is a message the user sent. Each mark carries the last reply with words before the next message the user
 * sent, which is the reply a finished turn shows unfolded. What answers a wake-up or a brief belongs to neither tick.
 */
export function scrubberMarks(messages: readonly AgentMessage[], notTheUsers: ReadonlySet<string> = EMPTY_IDS): ScrubberMark[] {
  const marks: { messageId: string; index: number; message: AgentMessage; attachments: number; reply: AgentMessage | undefined; newest: boolean }[] = []
  let current: typeof marks[number] | undefined
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'user') {
      current = isWakeUpMessage(message) || notTheUsers.has(message.id) ? undefined
        : { messageId: message.id, index, message, attachments: message.attachments?.length ?? 0, reply: undefined, newest: false }
      if (current) marks.push(current)
    } else if (current && message.role === 'assistant' && !isVisualMessage(message) && hasNonWhitespace(message.text)) current.reply = message
  }
  // A wake-up or a brief after the last message sent starts a turn of its own, and what it asks is not this message's.
  if (current) current.newest = true
  return marks
}

/**
 * The ticks for the prompts the thread's store holds above the window. Wake-ups never reach here; a brief another thread
 * delegated is left out as it is in the window, and the reply that answered it with it.
 */
export function storedMarks(prompts: readonly AgentThreadPrompt[], notTheUsers: ReadonlySet<string> = EMPTY_IDS): ScrubberMark[] {
  const marks: ScrubberMark[] = []
  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i]!
    if (!notTheUsers.has(prompt.id)) marks.push({ messageId: prompt.id, index: -1, message: prompt, attachments: prompt.attachments ?? 0, reply: prompt.reply, newest: false })
  }
  return marks
}

/**
 * The ticks above the window: the store's, then those of the turns the window let go since the store was read. A turn the
 * store was read past is the store's.
 */
export function aboveWindow(stored: readonly ScrubberMark[], slid: readonly ScrubberMark[]): readonly ScrubberMark[] {
  if (slid.length === 0) return stored
  if (stored.length === 0) return slid.slice()
  const read = new Set<string>()
  for (let i = 0; i < stored.length; i++) read.add(stored[i]!.messageId)
  let out: ScrubberMark[] | undefined
  for (let i = 0; i < slid.length; i++) {
    const mark = slid[i]!
    if (!read.has(mark.messageId)) {
      if (!out) out = stored.slice()
      out.push(mark)
    }
  }
  return out ?? stored
}

/** The store's ticks, then the window's: a message the window has loaded since the store was read is the window's tick. */
export function joinedMarks(stored: readonly ScrubberMark[], window: readonly ScrubberMark[]): readonly ScrubberMark[] {
  if (stored.length === 0) return window
  if (window.length === 0) return stored
  const drawn = new Set<string>()
  for (let i = 0; i < window.length; i++) drawn.add(window[i]!.messageId)
  const out: ScrubberMark[] = []
  for (let i = 0; i < stored.length; i++) {
    const mark = stored[i]!
    if (!drawn.has(mark.messageId)) out.push(mark)
  }
  for (let i = 0; i < window.length; i++) out.push(window[i]!)
  return out
}

/** Whether the scrubber shows: enough messages sent, and a conversation taller than a screen or two, or with more above. */
export function scrubberShown(marks: number, contentHeight: number, viewHeight: number, moreAbove: boolean): boolean {
  if (marks < SCRUBBER_FEWEST || viewHeight <= 0) return false
  return moreAbove || contentHeight >= SCRUBBER_SCREENS * viewHeight
}

/** Markdown read as the words it shows, on one line: code kept as its text, links as their words, emphasis, headings and list marks set aside. */
export function plainOpening(text: string, most = OPENING): string {
  let words = text
  if (words.includes('```')) words = words.replace(CODE_FENCE_RE, ' $1 ')
  if (words.includes('![')) words = words.replace(IMAGE_RE, '$1')
  if (words.includes('](')) words = words.replace(LINK_RE, '$1')
  if (words.includes('`')) words = words.replace(INLINE_CODE_RE, '$1')
  if (hasBlockPrefixHint(words)) words = words.replace(BLOCK_PREFIX_RE, '')
  if (hasEmphasisHint(words)) words = words.replace(EMPHASIS_RE, '$2')
  if (needsWhitespaceNormalize(words)) words = words.replace(WHITESPACE_RE, ' ').trim()
  return words.length > most ? `${words.slice(0, most - 1).trimEnd()}…` : words
}

/** A reply's questions are found once; replies are shared across updates. */
const asked = new WeakMap<ScrubberReply, readonly string[]>()
function questionsOf(message: ScrubberReply): readonly string[] {
  let found = asked.get(message)
  if (!found) asked.set(message, found = questionsIn(message.text))
  return found
}

/**
 * What came back for a mark. The newest message's open question is the card it led to, with its choices; an earlier
 * turn whose reply ends on a question shows that question; anything else shows the start of the reply.
 */
export function scrubberAfter(mark: ScrubberMark, requests: readonly AgentRequest[]): ScrubberAfter {
  const open = mark.newest ? requests.find(request => request.kind === 'question') : undefined
  if (open) {
    const first = open.questions?.[0]
    const question = plainOpening(first?.question ?? open.text)
    const labels = (first?.options ?? open.options).map(option => option.label.replace(/\s*\(recommended\)\s*$/iu, ''))
    return { kind: 'asked', question, choices: labels.slice(0, SCRUBBER_CHOICES), more: Math.max(0, labels.length - SCRUBBER_CHOICES) }
  }
  if (!mark.reply) return { kind: 'none' }
  const questions = questionsOf(mark.reply)
  const last = questions.at(-1)
  // A reply that closes on a question is asking the user; one that asked on the way and went on is a reply.
  if (last !== undefined && plainOpening(mark.reply.text, 100_000).endsWith(plainOpening(last, 100_000))) {
    return { kind: 'asked', question: plainOpening(last), choices: [], more: 0 }
  }
  return { kind: 'reply', text: plainOpening(mark.reply.text) }
}

/** The most room between two ticks. */
const PITCH_MOST = 9
/** The share of the transcript's height the column may take: half, so it reads as a short ladder in the margin (Drake, October 27, 2026). */
const COLUMN_SHARE = 0.5

/**
 * Where each tick sits, from the top of the transcript: evenly spaced in one column centred on its height (Zach's pick A).
 * A long conversation packs the ticks closer, so the column always fits the transcript, however many there are.
 */
export function tickPlaces(count: number, height: number): { readonly pitch: number; readonly places: readonly number[] } {
  if (count <= 0 || height <= 0) return { pitch: 0, places: [] }
  const pitch = count === 1 ? PITCH_MOST : Math.min(PITCH_MOST, height * COLUMN_SHARE / (count - 1))
  const first = height / 2 - pitch * (count - 1) / 2
  return { pitch, places: Array.from({ length: count }, (_, index) => first + index * pitch) }
}

/** The tick nearest a point in the lane, if one is within reach. */
export function nearestTick(places: readonly number[], y: number, reach: number): number {
  let best = -1
  let distance = Number.POSITIVE_INFINITY
  for (let index = 0; index < places.length; index++) {
    const gap = Math.abs(places[index]! - y)
    if (gap < distance) { distance = gap; best = index }
  }
  return distance <= reach ? best : -1
}

/** How far the swell reaches either side of the pointer. */
export const SWELL_SIGMA_PX = 16

/**
 * How much each tick rises, from 0 at rest to 1 under the pointer, on a normal curve around it (Zach's pick, October 22,
 * 2026): the tick under the pointer is longest and brightest, and its neighbours rise less the further they are.
 */
export function swell(places: readonly number[], y: number | null, sigma = SWELL_SIGMA_PX): number[] {
  if (y === null) return places.map(() => 0)
  return places.map(place => Math.exp(-((place - y) ** 2) / (2 * sigma * sigma)))
}

/** How far the resting ticks show either side of the messages on screen, down the column. */
export const REST_SIGMA_PX = 20
/** A tick fainter than this at rest does not show at all, so the mark ends rather than trailing off for ever. */
const REST_FLOOR = 0.06

/**
 * How much of each tick shows at rest, from 1 beside the messages on screen to 0 away from them (Zach's pick C, November
 * 5, 2026): the ticks of the messages on screen show whole, and the ones above and below fade out on a normal curve of
 * their distance down the column from the nearest of them. With none on screen, none shows. Reached by the pointer or the
 * keyboard, the column ignores this and shows every tick.
 */
export function restingFade(places: readonly number[], onScreen: readonly number[], sigma = REST_SIGMA_PX): number[] {
  let top = Number.POSITIVE_INFINITY
  let foot = Number.NEGATIVE_INFINITY
  for (const index of onScreen) {
    const place = places[index]
    if (place === undefined) continue
    top = Math.min(top, place)
    foot = Math.max(foot, place)
  }
  if (top > foot) return places.map(() => 0)
  return places.map(place => {
    const gap = place < top ? top - place : place > foot ? place - foot : 0
    const shown = Math.exp(-(gap * gap) / (2 * sigma * sigma))
    return shown < REST_FLOOR ? 0 : Math.round(shown * 1000) / 1000
  })
}

/** The lane the ticks use: the column's margin, up to the widest lane, or none when the margin is too narrow to reach. */
export function scrubberLane(margin: number): number {
  return margin < SCRUBBER_NARROWEST_LANE_PX ? 0 : Math.min(SCRUBBER_LANE_PX, margin)
}
