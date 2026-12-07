import { describe, expect, it } from 'vitest'

import {
  agentThreadWordsRequestSchema,
  THREAD_WORDS_MORE,
  THREAD_WORDS_QUERY,
  THREAD_WORDS_QUOTE,
  threadWordHit,
  threadWordMatchSchema,
  threadWordQuote,
  threadWordsQuery,
} from '../../../src/shared/threadWords'
import { assertProperty, pickCoveringAll, shrinkString, type SeededRng } from './seededProperty'

/**
 * Property tests for Search threads' word-search query normalization, quote bounds,
 * and match-offset alignment (src/shared/threadWords.ts, ADR-0209, 5ef6336d5, 6c8ac2cd5).
 *
 * Historical bug classes covered:
 * - Multi-whitespace and line-break runs in queries failing to match space-collapsed quotes.
 * - UTF-16 boundary cuts splitting surrogate pairs at THREAD_WORDS_QUERY / THREAD_WORDS_QUOTE,
 *   or leaving a lone low surrogate at the start of a mid-message SQLite slice.
 * - Quotes exceeding threadWordMatchSchema's THREAD_WORDS_QUOTE + 2 bound or misreporting
 *   leading/trailing ellipses.
 * - Locale case-folding changing string length (e.g. U+0130 'İ' -> 'i\u0307'), which would
 *   misalign highlight slice offsets if threadWordHit did not bail out.
 */

const WHITESPACE_TOKENS = [' ', '  ', '\t', '\n', '\r\n', '\u00a0', '\u2003'] as const
const WORD_TOKENS = ['owl', 'Sotto', 'lantern', 'watcher', 'alpha', 'Beta', 'Wait…', 'café', '東京', '🦉', '🧪', '𐐷', '🚀'] as const
const SAFE_TOKENS = [...WORD_TOKENS, ...WHITESPACE_TOKENS] as const
const ASTRAL_PAIRS = ['🦉', '🧪', '𐐷', '🚀'] as const
const BOUNDARY_MODES = ['random', 'whitespace-only', 'surrogate-at-cap', 'space-then-surrogate-at-cap', 'exact-cap'] as const
type QueryMode = (typeof BOUNDARY_MODES)[number]

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function generateQuery(rng: SeededRng, seen: Set<QueryMode>): string {
  const mode = pickCoveringAll(rng, BOUNDARY_MODES, seen)
  if (mode === 'whitespace-only') return rng.stringFrom(WHITESPACE_TOKENS, 0, 12)
  if (mode === 'surrogate-at-cap') {
    const lead = rng.stringFrom(WHITESPACE_TOKENS, 0, 3)
    const pad = 'a'.repeat(THREAD_WORDS_QUERY - 1)
    return `${lead}${pad}${rng.pick(ASTRAL_PAIRS)}tail`
  }
  if (mode === 'space-then-surrogate-at-cap') {
    const pad = `${'b'.repeat(THREAD_WORDS_QUERY - 2)} `
    return ` ${pad}${rng.pick(ASTRAL_PAIRS)}end `
  }
  if (mode === 'exact-cap') {
    const body = 'x'.repeat(THREAD_WORDS_QUERY - 2) + rng.pick(ASTRAL_PAIRS)
    return `${rng.pick(WHITESPACE_TOKENS)}${body}${rng.pick(WHITESPACE_TOKENS)}`
  }
  return rng.stringFrom(SAFE_TOKENS, 0, rng.bool(0.55) ? 140 : 25)
}

describe('threadWords properties', () => {
  it('normalizes and bounds queries without splitting surrogate pairs, stays idempotent, and matches request schema', () => {
    const seen = new Set<QueryMode>()
    assertProperty({
      name: 'threadWordsQuery normalization, surrogate safety, idempotence, and schema agreement',
      seed: 0x701a1101,
      trials: 140,
      generate: rng => generateQuery(rng, seen),
      shrink: shrinkString,
      check: query => {
        const out = threadWordsQuery(query)
        const collapsed = query.trim().replace(/\s+/gu, ' ')

        expect(out.length).toBeLessThanOrEqual(THREAD_WORDS_QUERY)
        expect(hasLoneSurrogate(out)).toBe(false)
        expect(out).toBe(out.trim())
        expect(out).not.toMatch(/[\t\n\r\u00a0\u2003]|\s{2,}/u)

        if (collapsed.length <= THREAD_WORDS_QUERY) {
          expect(out).toBe(collapsed)
        } else {
          expect(collapsed.startsWith(out)).toBe(true)
          const boundary = collapsed.charCodeAt(THREAD_WORDS_QUERY - 1)
          const expectedEnd = boundary >= 0xd800 && boundary <= 0xdbff ? THREAD_WORDS_QUERY - 1 : THREAD_WORDS_QUERY
          expect(out).toBe(collapsed.slice(0, expectedEnd).trim())
        }

        // Idempotence and schema admission agree on every normalized query.
        expect(threadWordsQuery(out)).toBe(out)
        expect(agentThreadWordsRequestSchema.safeParse({ query: out }).success).toBe(out.length > 0)
      },
    })
    expect(seen.size).toBe(BOUNDARY_MODES.length)
  })

  it('bounds quotes for threadWordMatchSchema, strips cut surrogates at both ends, and places ellipses accurately', () => {
    const quoteModes = ['random', 'mid-surrogate-start', 'surrogate-at-quote-cap', 'exact-quote-cap', 'short-whole'] as const
    type QuoteMode = (typeof quoteModes)[number]
    const seen = new Set<QuoteMode>()

    interface QuoteCase {
      readonly text: string
      readonly from: number
      readonly whole: boolean
      readonly role: 'user' | 'assistant'
      readonly more: number
    }

    assertProperty<QuoteCase>({
      name: 'threadWordQuote bounds, surrogate safety, ellipses, and match schema admission',
      seed: 0x701a1102,
      trials: 140,
      generate: rng => {
        const mode = pickCoveringAll(rng, quoteModes, seen)
        const role = rng.bool() ? 'user' : 'assistant'
        const more = rng.int(0, THREAD_WORDS_MORE)
        if (mode === 'mid-surrogate-start') {
          const pair = rng.pick(ASTRAL_PAIRS)
          const full = `${'k'.repeat(rng.int(1, 10))}${pair}${rng.stringFrom(SAFE_TOKENS, 1, 90)}`
          const pairAt = full.indexOf(pair)
          const from = pairAt + 1
          return { text: full.slice(from), from, whole: rng.bool(), role, more }
        }
        if (mode === 'surrogate-at-quote-cap') {
          const text = `${'q'.repeat(THREAD_WORDS_QUOTE - 1)}${rng.pick(ASTRAL_PAIRS)}after`
          return { text, from: rng.bool() ? 0 : rng.int(1, 40), whole: rng.bool(), role, more }
        }
        if (mode === 'exact-quote-cap') {
          const text = `${'z'.repeat(THREAD_WORDS_QUOTE - 2)}${rng.pick(ASTRAL_PAIRS)}`
          return { text, from: rng.bool() ? 0 : 12, whole: rng.bool(), role, more }
        }
        if (mode === 'short-whole') {
          return { text: rng.stringFrom(SAFE_TOKENS, 0, 12), from: 0, whole: true, role, more }
        }
        const raw = rng.stringFrom(SAFE_TOKENS, 1, 120)
        const from = rng.bool(0.35) ? 0 : rng.int(1, Math.max(1, raw.length - 1))
        const slice = from === 0 ? raw : raw.slice(from)
        return { text: slice, from, whole: rng.bool(), role, more }
      },
      shrink: sample => shrinkString(sample.text).map(text => ({ ...sample, text })),
      check: ({ text, from, whole, role, more }) => {
        const quote = threadWordQuote(text, from, whole)

        expect(quote.length).toBeLessThanOrEqual(THREAD_WORDS_QUOTE + 2)
        expect(threadWordMatchSchema.safeParse({
          threadId: 'thread-1',
          messageId: 'msg-1',
          role,
          quote,
          more,
        }).success).toBe(true)

        let expectedLine = text.replace(/\s+/gu, ' ')
        const strippedLeadingLow = /^[\uDC00-\uDFFF]/u.test(expectedLine)
        if (strippedLeadingLow) expectedLine = expectedLine.slice(1)
        const truncated = expectedLine.length > THREAD_WORDS_QUOTE
        const expectedStartEllipsis = from > 0
        const expectedEndEllipsis = !whole || truncated

        const expectedEnd = truncated
          ? (expectedLine.charCodeAt(THREAD_WORDS_QUOTE - 1) >= 0xd800 && expectedLine.charCodeAt(THREAD_WORDS_QUOTE - 1) <= 0xdbff
              ? THREAD_WORDS_QUOTE - 1
              : THREAD_WORDS_QUOTE)
          : expectedLine.length
        const expectedBody = expectedLine.slice(0, expectedEnd).trim()
        const expectedQuote = `${expectedStartEllipsis ? '…' : ''}${expectedBody}${expectedEndEllipsis ? '…' : ''}`

        expect(quote).toBe(expectedQuote)
        expect(expectedBody).toBe(expectedBody.trim())
        expect(expectedBody).not.toMatch(/[\t\n\r\u00a0\u2003]|\s{2,}/u)
        expect(expectedBody).not.toMatch(/^[\uDC00-\uDFFF]/u)
        expect(expectedBody).not.toMatch(/[\uD800-\uDBFF]$/u)
        expect(hasLoneSurrogate(quote)).toBe(false)
      },
    })
    expect(seen.size).toBe(quoteModes.length)
  })

  it('aligns threadWordHit across collapsed whitespace and case, and bails out when locale lower-casing changes length', () => {
    const hitModes = ['embedded-match', 'whitespace-query', 'no-match', 'blank-query', 'locale-case-fold'] as const
    type HitMode = (typeof hitModes)[number]
    const seen = new Set<HitMode>()

    interface HitCase {
      readonly mode: HitMode
      readonly quote: string
      readonly query: string
    }

    // Omit 'I'/'i' from positive match words so case-folding is locale-neutral even under Turkish/Azerbaijani locales.
    const asciiWords = ['Owl', 'Echo', 'Lantern', 'Socket', 'Watcher', 'Merge', 'Draft', 'Quote'] as const
    const varyCase = (rng: SeededRng, word: string): string =>
      rng.bool() ? word.toUpperCase() : rng.bool() ? word.toLowerCase() : word

    assertProperty<HitCase>({
      name: 'threadWordHit offset alignment, first-occurrence semantics, and case-length guard',
      seed: 0x701a1103,
      trials: 140,
      generate: rng => {
        const mode = pickCoveringAll(rng, hitModes, seen)
        if (mode === 'blank-query') {
          return {
            mode,
            quote: `${rng.pick(asciiWords)} ${rng.pick(asciiWords)}`,
            query: rng.stringFrom(WHITESPACE_TOKENS, 0, 6),
          }
        }
        if (mode === 'locale-case-fold') {
          const target = rng.pick(asciiWords)
          // U+0130 ('İ') expands to 'i\u0307' in non-tr/az locales (shifting later UTF-16 indices),
          // while staying length 1 in Turkish/Azerbaijani locales.
          return {
            mode,
            quote: `İstanbul ${target} report`,
            query: target.toLowerCase(),
          }
        }
        if (mode === 'no-match') {
          const words = Array.from({ length: rng.int(2, 6) }, () => rng.pick(asciiWords))
          return { mode, quote: words.join(' '), query: 'unmatched-sentinel-token' }
        }
        const phraseWords = Array.from({ length: rng.int(1, 3) }, () => rng.pick(asciiWords))
        const prefix = Array.from({ length: rng.int(0, 4) }, () => rng.pick(asciiWords))
        const suffix = Array.from({ length: rng.int(0, 4) }, () => rng.pick(asciiWords))
        const quote = [...prefix, ...phraseWords, ...suffix].join(' ')
        const sep = mode === 'whitespace-query' ? rng.pick(WHITESPACE_TOKENS) + rng.pick(WHITESPACE_TOKENS) : ' '
        const query = `${rng.bool() ? rng.pick(WHITESPACE_TOKENS) : ''}${phraseWords.map(w => varyCase(rng, w)).join(sep)}${rng.bool() ? rng.pick(WHITESPACE_TOKENS) : ''}`
        return { mode, quote, query }
      },
      check: ({ mode, quote, query }) => {
        const hit = threadWordHit(quote, query)
        const needle = query.trim().replace(/\s+/gu, ' ').toLocaleLowerCase()
        const lower = quote.toLocaleLowerCase()

        if (mode === 'blank-query' || mode === 'no-match' || lower.length !== quote.length) {
          expect(hit).toBeUndefined()
          return
        }

        // Embedded matches in length-preserving quotes must always resolve to the first exact slice.
        expect(hit).toBeDefined()
        const found = hit!
        expect(found.start).toBeGreaterThanOrEqual(0)
        expect(found.length).toBe(needle.length)
        expect(found.start + found.length).toBeLessThanOrEqual(quote.length)
        expect(quote.slice(found.start, found.start + found.length).toLocaleLowerCase()).toBe(needle)
        expect(lower.indexOf(needle)).toBe(found.start)
      },
    })
    expect(seen.size).toBe(hitModes.length)
  })
})
