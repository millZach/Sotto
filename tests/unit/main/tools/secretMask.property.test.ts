// @vitest-environment node
/**
 * Deterministic property tests for `src/main/tools/secretMask.ts`.
 *
 * Targets historical bug classes in Unicode surrogate-safe cutting (`4c531a8d0`),
 * linear-time multi-encoding KMP secret detection (`66a927015`), asymmetric
 * space-vs-plus matching (`7cfb071fc`), whitespace/filename derived secret
 * matchers (`8aaf6b9be`), origin `keep` preservation (`a0601e93a`, `b429a18f3`),
 * and tidy-then-mask-then-cut ordering (`e97742e37`, `022e5d3c7`).
 */
import { describe, expect, it } from 'vitest'
import {
  MASK,
  MASK_MINIMUM,
  cutWhole,
  maskSecrets,
  secretMatcher,
  secretMatchers,
  tidyWords,
  type Tidy,
} from '../../../../src/main/tools/secretMask'
import { BROKEN_SURROGATE_RE } from '../../shared/activityGenerators'
import { assertProperty } from '../../shared/seededProperty'

const UNICODE_ATOMS = [
  'a', 'b', 'Z', '0', '9', '_', '-', '.', ' ',
  'é', 'ü', 'ñ', '中', 'λ', '€',
  '😀', '🚀', '𝄞',
] as const

const SECRET_ATOMS = [
  'a', 'b', 'Z', '0', '7', '_', '-', '.', ' ',
  '!', '~', '\'', '(', ')', '&', '=', '?', '/', ':', '*', '<', '>', '|',
  '"', '\\', '%', '+', '\t', '\n', '\r',
  'é', 'ö', '中', '😀', '🚀',
] as const

/** Strictly disjoint from `SECRET_ATOMS` so negative samples cannot accidentally spell a generated secret. */
const DISJOINT_PROSE_ATOMS = ['q', 'w', 'r', 'y', 'p', 'k', 'm', 'v', '3', '8', '5', '6'] as const
const TIDY_MODES: readonly Tidy[] = ['words', 'line', 'title']
const CONTROL_AND_BIDI_MARKS = [
  '\x00', '\x01', '\x07', '\x08', '\x0b', '\x0c', '\x0d', '\x1f', '\x7f',
  '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
  '\u2066', '\u2067', '\u2068', '\u2069',
] as const
const FILE_UNSAFE_CHARS = ['"', '*', '/', ':', '<', '>', '?', '\\', '|', '\x01', '\x1f', '\x7f', '\u202e', '\u2066'] as const

function isHighSurrogate(codeUnit: number | undefined): boolean {
  return codeUnit !== undefined && codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

/** Encodes every UTF-8 byte of `text` as `%XX` (upper or lower hex). */
function percentEncodeAllBytes(text: string, lowerCase: boolean): string {
  const bytes = Buffer.from(text, 'utf8')
  let out = ''
  for (const byte of bytes) {
    const hex = byte.toString(16).padStart(2, '0')
    out += `%${lowerCase ? hex : hex.toUpperCase()}`
  }
  return out
}

/** Encodes `text` using JSON `\uXXXX` escapes (including surrogate pairs for >U+FFFF). */
function jsonUnicodeEscape(text: string, lowerCase: boolean): string {
  let out = ''
  for (let index = 0; index < text.length; index++) {
    const hex = text.charCodeAt(index).toString(16).padStart(4, '0')
    out += `\\u${lowerCase ? hex : hex.toUpperCase()}`
  }
  return out
}

describe('secretMask property tests', () => {
  it('cuts Unicode strings to any cap without splitting surrogate pairs (4c531a8d0)', () => {
    interface CutCase {
      readonly text: string
      readonly maxValues: readonly number[]
    }

    assertProperty<CutCase>({
      name: 'cutWhole surrogate safety, prefix, tightness, idempotence, and monotonicity',
      seed: 0x4c53_1a8d,
      trials: 120,
      generate: (rng) => {
        const text = rng.stringFrom(UNICODE_ATOMS, 0, 24)
        const candidates = new Set<number>([-5, -1, 0, 1, text.length - 1, text.length, text.length + 1, text.length + 10])
        for (let index = 0; index < text.length; index++) {
          if (isHighSurrogate(text.charCodeAt(index))) {
            candidates.add(index)
            candidates.add(index + 1)
            candidates.add(index + 2)
          }
        }
        return { text, maxValues: [...candidates].sort((a, b) => a - b) }
      },
      check: ({ text, maxValues }) => {
        let previousLength = 0
        for (const max of maxValues) {
          const cut = cutWhole(text, max)
          const bound = Math.max(0, max)
          expect(cut.length).toBeLessThanOrEqual(bound)
          expect(text.startsWith(cut)).toBe(true)
          expect(cut).not.toMatch(BROKEN_SURROGATE_RE)
          if (text.length <= max) {
            expect(cut).toBe(text)
          } else {
            const expectedLength = bound > 0 && isHighSurrogate(text.charCodeAt(bound - 1)) ? bound - 1 : bound
            expect(cut.length).toBe(expectedLength)
          }
          expect(cutWhole(cut, max)).toBe(cut)
          expect(cut.length).toBeGreaterThanOrEqual(previousLength)
          previousLength = cut.length
        }
      },
    })
  })

  it('enforces code-point MASK_MINIMUM, derived whitespace/filename forms (8aaf6b9be), and asymmetric space-vs-plus rules (7cfb071fc)', () => {
    interface MatcherCase {
      readonly shortSecret: string
      readonly left: string
      readonly right: string
      readonly whitespaceGap: string
      readonly unsafeChar: string
    }

    assertProperty<MatcherCase>({
      name: 'secretMatcher code-point floor, derived forms, and space/+ asymmetry',
      seed: 0x7cfb_8aaf,
      trials: 120,
      generate: (rng) => {
        const shortCount = rng.int(0, MASK_MINIMUM - 1)
        // Frequently draw astral pairs so 2 code points = 4 UTF-16 code units.
        const shortSecret = rng.bool(0.6)
          ? rng.stringFrom(['😀', '🚀', '𝄞', 'é', 'a'], shortCount, shortCount)
          : rng.stringFrom(SECRET_ATOMS, shortCount, shortCount)
        const left = rng.stringFrom(['a', 'b', 'c', 'd', 'e', 'é', '😀'], 2, 4)
        const right = rng.stringFrom(['f', 'g', 'h', 'j', 'n', 'ö', '🚀'], 2, 4)
        const whitespaceGap = rng.pick(['  ', '\t', '\n', ' \t ', '   \n  '] as const)
        const unsafeChar = rng.pick(FILE_UNSAFE_CHARS)
        return { shortSecret, left, right, whitespaceGap, unsafeChar }
      },
      check: ({ shortSecret, left, right, whitespaceGap, unsafeChar }) => {
        // 1. Code-point floor: anything under MASK_MINIMUM code points (even 2 emoji = 4 code units) is never masked.
        expect(secretMatcher(shortSecret)).toBeNull()
        expect(secretMatchers(shortSecret)).toEqual([])

        // 2. Space in secret: matches space, +, %20, %2B, %2b, %2520, %252B, %252b.
        const spacedSecret = `${left} ${right}`
        const spacedMatcher = secretMatcher(spacedSecret)
        expect(spacedMatcher).not.toBeNull()
        expect(spacedMatcher!.spaced).not.toBeNull()
        for (const sep of [' ', '+', '%20', '%2B', '%2b', '%2520', '%252B', '%252b']) {
          expect(maskSecrets(`[${left}${sep}${right}]`, [spacedMatcher])).toBe(`[${MASK}]`)
        }

        // 3. Plus in secret (without space): matches +, %2B, %252B, \u002b, NEVER space/%20/%2520 (7cfb071fc).
        const plusSecret = `${left}+${right}`
        const plusMatcher = secretMatcher(plusSecret)
        expect(plusMatcher).not.toBeNull()
        expect(plusMatcher!.spaced).toBeNull()
        for (const sep of ['+', '%2B', '%2b', '%252B', '\\u002b']) {
          expect(maskSecrets(`[${left}${sep}${right}]`, [plusMatcher])).toBe(`[${MASK}]`)
        }
        for (const sep of [' ', '%20', '%2520']) {
          const unrelated = `[${left}${sep}${right}]`
          expect(maskSecrets(unrelated, [plusMatcher])).toBe(unrelated)
        }

        // 4. Derived forms (`secretMatchers`, 8aaf6b9be): collapsed whitespace, trimmed, and download-safe `_`/`-`.
        const paddedSecret = `  ${left}${whitespaceGap}${right}  `
        const derived = secretMatchers(paddedSecret)
        expect(maskSecrets(`raw:${paddedSecret}!`, derived)).toBe(`raw:${MASK}!`)
        // `closed` retains one leading and one trailing space, so it masks the surrounding single spaces too.
        expect(maskSecrets(`closed: ${left} ${right} !`, derived)).toBe(`closed:${MASK}!`)
        expect(maskSecrets(`trimmed:${left} ${right}!`, derived)).toBe(`trimmed:${MASK}!`)

        const fileSecret = `${left}${unsafeChar}${right}`
        const fileMatchers = secretMatchers(fileSecret)
        expect(maskSecrets(`dl/${left}_${right}.txt`, fileMatchers)).toBe(`dl/${MASK}.txt`)
        expect(maskSecrets(`dl/${left}-${right}.txt`, fileMatchers)).toBe(`dl/${MASK}.txt`)
      },
    })
  })

  it('masks secrets across raw, JSON, single/double percent, form, overlap, and KMP-mismatch encodings with zero false positives (66a927015)', () => {
    interface EncodingCase {
      readonly secret: string
      readonly prefix: string
      readonly suffix: string
      readonly unrelated: string
      readonly lowerHex: boolean
      readonly overlapBase: string
      readonly overlapMid: string
    }

    assertProperty<EncodingCase>({
      name: 'maskSecrets across all four KMP readings, partial-mismatch recovery, and overlapping matches',
      seed: 0x66a9_2701,
      trials: 140,
      generate: (rng) => {
        const secret = rng.stringFrom(SECRET_ATOMS, MASK_MINIMUM, 10)
        // Strictly disjoint alphabet guarantees unrelated prose never contains `secret` by coincidence.
        const rawPrefix = rng.stringFrom(DISJOINT_PROSE_ATOMS, 0, 8)
        const rawSuffix = rng.stringFrom(DISJOINT_PROSE_ATOMS, 0, 8)
        // Optionally place stray `%` or `\` right before the secret to exercise parser fallbacks.
        const stray = rng.pick(['', '100%', '%2', '\\', '\\x', '%25'] as const)
        const overlapBase = rng.stringFrom(['a', 'b', 'é', '😀'], 1, 2)
        const overlapMid = rng.stringFrom(['c', 'd', 'ö', '🚀'], 1, 2)
        return {
          secret,
          prefix: `${rawPrefix}${stray}`,
          suffix: rawSuffix,
          unrelated: `${DISJOINT_PROSE_ATOMS.join('')}${rng.stringFrom(DISJOINT_PROSE_ATOMS, 2, 12)}`,
          lowerHex: rng.bool(),
          overlapBase,
          overlapMid,
        }
      },
      check: ({ secret, prefix, suffix, unrelated, lowerHex, overlapBase, overlapMid }) => {
        const matcher = secretMatcher(secret)
        expect(matcher).not.toBeNull()

        const singleUri = encodeURIComponent(secret)
        const singleUriCased = lowerHex ? singleUri.replace(/%[0-9A-F]{2}/gu, hex => hex.toLowerCase()) : singleUri
        const forms = [
          secret,
          JSON.stringify(secret).slice(1, -1),
          jsonUnicodeEscape(secret, lowerHex),
          singleUriCased,
          percentEncodeAllBytes(secret, lowerHex),
          encodeURIComponent(singleUri),
          new URLSearchParams({ s: secret }).toString().slice(2),
        ]

        for (const encoded of forms) {
          const text = `${prefix}|${encoded}|${suffix}`
          expect(maskSecrets(text, [matcher])).toBe(`${prefix}|${MASK}|${suffix}`)
        }

        // Unrelated text built exclusively from `DISJOINT_PROSE_ATOMS` stays verbatim.
        expect(maskSecrets(unrelated, [matcher])).toBe(unrelated)

        // Adjacent copies coalesce into a single MASK without doubling.
        expect(maskSecrets(`(${secret}${secret})`, [matcher])).toBe(`(${MASK})`)

        // True overlapping occurrences (e.g. `ababa` in `abababa`): KMP fallback after a complete match
        // must catch the second overlapping match and coalesce the entire overlapping span into one MASK.
        const overlapSecret = `${overlapBase}${overlapMid}${overlapBase}${overlapMid}${overlapBase}`
        const overlapText = `${overlapBase}${overlapMid}${overlapBase}${overlapMid}${overlapBase}${overlapMid}${overlapBase}`
        const overlapMatcher = secretMatcher(overlapSecret)
        expect(overlapMatcher).not.toBeNull()
        expect(maskSecrets(`(${overlapText})`, [overlapMatcher])).toBe(`(${MASK})`)

        // Partial-mismatch recovery (e.g. `aab` in `aaab`): when the third `a` mismatches `b`,
        // KMP must fall back along `fallback[matched - 1]` rather than resetting to 0.
        const mismatchSecret = `${overlapBase}${overlapBase}${overlapMid}`
        const mismatchMatcher = secretMatcher(mismatchSecret)
        expect(mismatchMatcher).not.toBeNull()
        expect(maskSecrets(`(${overlapBase}${overlapBase}${overlapBase}${overlapMid})`, [mismatchMatcher])).toBe(
          `(${overlapBase}${MASK})`,
        )
      },
    })
  })

  it('preserves occurrences wholly inside keep (origin) while masking outside and boundary-straddling matches (a0601e93a, b429a18f3)', () => {
    interface KeepCase {
      readonly hostLabel: string
      readonly port: string
      readonly pathSegment: string
      readonly secretInsideHost: boolean
    }

    assertProperty<KeepCase>({
      name: 'maskSecrets keep origin preservation vs straddling matches',
      seed: 0xa060_b429,
      trials: 100,
      generate: (rng) => {
        const hostLabel = rng.stringFrom(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 4, 7)
        const port = String(rng.int(1000, 9999))
        const pathSegment = rng.stringFrom(['x', 'y', 'z', 'm', 'n', 'p'], 4, 7)
        return { hostLabel, port, pathSegment, secretInsideHost: rng.bool() }
      },
      check: ({ hostLabel, port, pathSegment, secretInsideHost }) => {
        const origin = `https://${hostLabel}.example:${port}`
        const insideSecret = secretInsideHost ? hostLabel : port
        const insideMatcher = secretMatcher(insideSecret)
        expect(insideMatcher).not.toBeNull()

        // 1. Secret wholly inside `origin` stays verbatim inside `origin`, but is masked everywhere else.
        const url = `${origin}/${pathSegment}?pin=${insideSecret}`
        expect(maskSecrets(`At ${url} (${insideSecret})`, [insideMatcher], origin)).toBe(
          `At ${origin}/${pathSegment}?pin=${MASK} (${MASK})`,
        )

        // 2. Secret straddling the end of `origin` (`:${port}/${pathSegment}`) is NOT wholly inside `origin`, so it MUST be masked.
        const straddleEndSecret = `${port}/${pathSegment}`
        const straddleEndMatcher = secretMatcher(straddleEndSecret)
        expect(straddleEndMatcher).not.toBeNull()
        expect(maskSecrets(`${origin}/${pathSegment}?ok=1`, [straddleEndMatcher], origin)).toBe(
          `https://${hostLabel}.example:${MASK}?ok=1`,
        )

        // 3. Secret straddling the start of `origin` (`at https://`) is NOT wholly inside `origin`, so it MUST be masked.
        const straddleStartSecret = 'at https://'
        const straddleStartMatcher = secretMatcher(straddleStartSecret)
        expect(straddleStartMatcher).not.toBeNull()
        expect(maskSecrets(`at ${origin}/ok`, [straddleStartMatcher], origin)).toBe(
          `${MASK}${hostLabel}.example:${port}/ok`,
        )
      },
    })
  })

  it('tidies, masks both raw and tidied views, and cuts in word coordinates without leaking prefixes or split surrogates (e97742e37, 022e5d3c7, 4c531a8d0)', () => {
    interface TidyMaskCutCase {
      readonly tidy: Tidy
      readonly tokenA: string
      readonly tokenB: string
      readonly mark: string
      readonly padLength: number
      readonly leakCharsBeforeCut: number
    }

    assertProperty<TidyMaskCutCase>({
      name: 'tidyWords and maskSecrets tidy/mask/cut ordering invariants',
      seed: 0xe977_022e,
      trials: 120,
      generate: (rng) => ({
        tidy: rng.pick(TIDY_MODES),
        tokenA: rng.stringFrom(['a', 'b', 'c', 'd', 'e', 'f'], 3, 5),
        tokenB: rng.stringFrom(['g', 'h', 'j', 'k', 'm', 'n'], 3, 5),
        mark: rng.pick(CONTROL_AND_BIDI_MARKS),
        padLength: rng.int(2, 16),
        leakCharsBeforeCut: rng.int(1, 4),
      }),
      check: ({ tidy, tokenA, tokenB, mark, padLength, leakCharsBeforeCut }) => {
        // 1. tidyWords invariants & agreement with maskSecrets([], ...).
        const messy = `  ${tokenA}${mark}\n\t  ${tokenB}\u00a0${mark}😀  `
        const cleaned = tidyWords(messy, tidy)
        expect(maskSecrets(messy, [], '', undefined, tidy)).toBe(cleaned)
        expect(cleaned).not.toMatch(BROKEN_SURROGATE_RE)
        for (const forbidden of CONTROL_AND_BIDI_MARKS) {
          expect(cleaned.includes(forbidden)).toBe(false)
        }
        if (tidy === 'words') {
          expect(cleaned.length).toBe(messy.length)
          expect(cleaned.includes('\n')).toBe(true)
        } else if (tidy === 'title') {
          expect(cleaned.includes('\n')).toBe(false)
        } else {
          expect(cleaned).toBe(cleaned.trim())
          expect(cleaned).not.toMatch(/\s{2,}/u)
          expect(cleaned.includes('\n')).toBe(false)
        }

        // 2. Raw-form secret broken by tidy (contains a mark that `tidy` replaces or drops) is STILL masked.
        const rawMarkSecret = `${tokenA}${mark}${tokenB}`
        const rawMarkMatcher = secretMatcher(rawMarkSecret)
        expect(rawMarkMatcher).not.toBeNull()
        const rawInput = `ok ${rawMarkSecret} end`
        const rawMasked = maskSecrets(rawInput, [rawMarkMatcher], '', undefined, tidy)
        expect(rawMasked).toContain(MASK)
        expect(rawMasked).not.toContain(tokenA)
        expect(rawMasked).not.toContain(tokenB)

        // 3. Tidied-form secret disguised by marks/spaces is STILL masked in every tidy mode:
        //    - in 'title', inserting `mark` inside `tokenA + tokenB` disappears on tidy -> spells secret.
        //    - in 'words'/'line', inserting `mark` (or extra spaces in 'line') between `tokenA` and `tokenB` becomes a space -> spells secret.
        const disguisedSecret = tidy === 'title' ? `${tokenA}${tokenB}` : `${tokenA} ${tokenB}`
        const disguisedText = tidy === 'title'
          ? `ok ${tokenA}${mark}${tokenB} end`
          : tidy === 'line'
            ? `ok ${tokenA}\t\n  ${mark}  ${tokenB} end`
            : `ok ${tokenA}${mark}${tokenB} end`
        const disguisedMatcher = secretMatcher(disguisedSecret)
        expect(disguisedMatcher).not.toBeNull()
        const disguisedMasked = maskSecrets(disguisedText, [disguisedMatcher], '', undefined, tidy)
        expect(disguisedMasked).toBe(`ok ${MASK} end`)

        // 4. Cut straddling a secret never leaks a prefix of the secret, even after tidying.
        const pad = 'q'.repeat(padLength)
        const cutAt = padLength + leakCharsBeforeCut
        const straddled = maskSecrets(`${pad}${disguisedText.slice(3)}`, [disguisedMatcher], '', cutAt, tidy)
        expect(straddled).toBe(`${pad}${MASK}`)
        expect(straddled).not.toContain(tokenA.slice(0, Math.min(leakCharsBeforeCut, tokenA.length)))

        // 5. Cut counted in tidied words, not masked output: many copies of a long secret whose MASK is shorter
        //    cannot pull the cut past `max` into a trailing secret placed right after `max`.
        const longSecret = `${tokenA}-${tokenB}-LONG-SECRET-TAIL`
        const longMatcher = secretMatcher(longSecret)
        expect(longMatcher).not.toBeNull()
        const prefixWords = `${longSecret} `.repeat(4) + 'q'.repeat(6)
        const tailCut = prefixWords.length
        const withTail = `${prefixWords}${longSecret}`
        const cutByWords = maskSecrets(withTail, [longMatcher], '', tailCut, tidy)
        expect(cutByWords).toBe(`${MASK} `.repeat(4) + 'q'.repeat(6))

        // 6. Surrogate-safe cut inside maskSecrets when `max` lands on a high surrogate in words.
        const emojiWords = `${pad}😀${tokenA}`
        expect(maskSecrets(emojiWords, [], '', padLength + 1, tidy)).toBe(pad)
        expect(maskSecrets(emojiWords, [], '', padLength + 2, tidy)).toBe(`${pad}😀`)
      },
    })
  })
})
