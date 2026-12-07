import { describe, expect, it } from 'vitest'

import {
  MOD_CSS_BYTES_MAX,
  MOD_ID_PATTERN,
  modIdRequestSchema,
  modListedSchema,
  modLookReachesOutside,
  modManifestSchema,
} from '../../../src/shared/mods'
import { assertProperty, pickCoveringAll, type SeededRng } from './seededProperty'

/**
 * Property tests for mod stylesheet outside-reach detection and manifest/ID bounds
 * (src/shared/mods.ts, ADR-0217, e55cc6573).
 *
 * Historical bug classes covered:
 * - CSS hex escapes (`\75 rl(`, `\000075rl(`, `\75\r\nrl(`) and backslash escapes (`u\rl(`, `@\import`)
 *   bypassing naive regex checks for external `url()`, `@import`, `image-set()`, and `src()`.
 * - CSS comments interleaved between tokens (`url(...)` / `image-set(...)`) or unclosed comments hiding
 *   external loads or causing false positives on benign rules.
 * - False positives rejecting valid `data:` URLs, `#fragment` references, hyphenated `-src()` names,
 *   or external URLs commented out inside CSS comments.
 * - Invalid mod folder IDs (path traversal, uppercase, leading hyphen, >48 chars) or oversized CSS passing schemas.
 */

const HEX_TRAILING_WS = [' ', '\t', '\n', '\r\n', '\f'] as const
const EXTERNAL_URLS = [
  'https://example.com/a.png',
  'http://cdn.invalid/font.woff2',
  '//example.com/proto-relative.css',
  'file:///etc/hosts',
  'ftp://host.invalid/x',
  '../secret.css',
  'images/bg.png',
] as const

const BENIGN_URLS = [
  'data:image/png;base64,AAAA',
  'data:image/svg+xml,<svg/>',
  'DATA:font/woff2;base64,BBBB',
  '#clip-shape',
  '#grad-1',
] as const

/** Obfuscates an ASCII keyword with random CSS hex escapes, backslash escapes, and casing. */
function obfuscateCssIdent(rng: SeededRng, word: string): string {
  let out = ''
  for (let index = 0; index < word.length; index++) {
    const ch = word[index]!
    const cased = rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
    const strategy = rng.int(0, 3)
    if (strategy === 0) {
      out += cased
    } else if (strategy === 1 && !/[0-9a-fA-F]/u.test(cased)) {
      // Non-hex character escaped with a single backslash (e.g. `u\rl`).
      out += `\\${cased}`
    } else if (strategy === 2) {
      // Short hex escape terminated by one CSS whitespace (including CRLF).
      const hex = cased.codePointAt(0)!.toString(16)
      out += `\\${rng.bool() ? hex.toUpperCase() : hex}${rng.pick(HEX_TRAILING_WS)}`
    } else {
      // Full 6-digit zero-padded hex escape (requires no trailing whitespace).
      const hex = cased.codePointAt(0)!.toString(16).padStart(6, '0')
      out += `\\${rng.bool() ? hex.toUpperCase() : hex}`
    }
  }
  return out
}

function randomComment(rng: SeededRng): string {
  return rng.bool(0.5) ? `/* ${rng.pick(['note', 'url(data:text/plain,ok)', 'a*b', ''])} */` : ''
}

describe('mods security and schema properties', () => {
  it('refuses external url(), @import, image-set(), and src() under arbitrary CSS escapes, casing, and comments', () => {
    const attackModes = [
      'url-external',
      'url-empty',
      'at-import',
      'image-set',
      'webkit-image-set',
      'src-function',
      'src-at-start',
      'mixed-benign-then-external-url',
    ] as const
    type AttackMode = (typeof attackModes)[number]
    const seen = new Set<AttackMode>()

    interface AttackCase {
      readonly mode: AttackMode
      readonly css: string
    }

    assertProperty<AttackCase>({
      name: 'modLookReachesOutside catches obfuscated external loads across all attack shapes',
      seed: 0x708b2201,
      trials: 160,
      generate: rng => {
        const mode = pickCoveringAll(rng, attackModes, seen)
        const quote = rng.pick(['', '"', "'"])
        const ws = rng.pick(['', ' ', '  ', '\n'])
        const comment = randomComment(rng)

        if (mode === 'url-external' || mode === 'url-empty') {
          const target = mode === 'url-empty' ? '' : rng.pick(EXTERNAL_URLS)
          const escapedTarget = target.length > 0 && rng.bool(0.5) ? obfuscateCssIdent(rng, target.slice(0, 4)) + target.slice(4) : target
          const css = `[data-part="sidebar"] { ${comment} background: ${obfuscateCssIdent(rng, 'url')}(${ws}${quote}${ws}${escapedTarget}${quote}); }`
          return { mode, css }
        }
        if (mode === 'at-import') {
          const css = `@${obfuscateCssIdent(rng, 'import')}${comment} "https://example.com/mod.css";`
          return { mode, css }
        }
        if (mode === 'image-set') {
          const css = `[data-part="strip"] { ${comment} background: ${obfuscateCssIdent(rng, 'image-set')}("a.png" 1x); }`
          return { mode, css }
        }
        if (mode === 'webkit-image-set') {
          const css = `[data-part="strip"] { ${comment} background: -webkit-${obfuscateCssIdent(rng, 'image-set')}("a.png" 1x); }`
          return { mode, css }
        }
        if (mode === 'src-function') {
          const css = `[data-part="strip"] { ${comment} background: ${obfuscateCssIdent(rng, 'src')}("https://example.com/a.png"); }`
          return { mode, css }
        }
        if (mode === 'src-at-start') {
          const css = `${obfuscateCssIdent(rng, 'src')}("a.png")`
          return { mode, css }
        }
        // Benign data:/#fragment url() followed by an external url() in the same rule must still be refused.
        const benign = rng.pick(BENIGN_URLS)
        const evil = rng.pick(EXTERNAL_URLS)
        const css = `[data-part="composer"] { background: url("${benign}"), ${obfuscateCssIdent(rng, 'url')}(${quote}${evil}${quote}); }`
        return { mode, css }
      },
      check: ({ css }) => {
        expect(modLookReachesOutside(css)).toBe(true)
      },
    })
    expect(seen.size).toBe(attackModes.length)
  })

  it('admits benign styles, data: and #fragment URLs (including CSS escapes), hyphenated -src() identifiers, and commented-out external loads', () => {
    const benignModes = [
      'plain-tokens',
      'data-url',
      'fragment-url',
      'escaped-benign-url',
      'hyphenated-src',
      'underscored-src',
      'commented-out-attack',
      'unclosed-comment-attack',
    ] as const
    type BenignMode = (typeof benignModes)[number]
    const seen = new Set<BenignMode>()

    assertProperty<{ readonly mode: BenignMode; readonly css: string }>({
      name: 'modLookReachesOutside allows benign CSS without false positives',
      seed: 0x708b2202,
      trials: 140,
      generate: rng => {
        const mode = pickCoveringAll(rng, benignModes, seen)
        const part = rng.pick(['sidebar', 'strip', 'composer', 'message'])
        const quote = rng.pick(['', '"', "'"])
        const ws = rng.pick(['', ' ', '  '])

        if (mode === 'plain-tokens') {
          return { mode, css: `[data-part="${part}"] { color: var(--tt-text); background: var(--tt-surface); opacity: 0.95; }` }
        }
        if (mode === 'data-url') {
          const dataUrl = rng.pick(BENIGN_URLS.filter(u => u.toLowerCase().startsWith('data:')))
          return { mode, css: `[data-part="${part}"] { background: url(${ws}${quote}${ws}${dataUrl}${quote}${ws}); }` }
        }
        if (mode === 'fragment-url') {
          const frag = rng.pick(BENIGN_URLS.filter(u => u.startsWith('#')))
          return { mode, css: `[data-part="${part}"] { mask: url(${ws}${quote}${ws}${frag}${quote}${ws}); }` }
        }
        if (mode === 'escaped-benign-url') {
          // Escaped spellings of benign `url(data:...)` and `url(#...)` must still be admitted (never blanket-rejecting backslashes).
          const benign = rng.pick(BENIGN_URLS)
          const escapedUrlFn = obfuscateCssIdent(rng, 'url')
          const escapedTarget = benign.startsWith('#')
            ? `\\23 ${benign.slice(1)}`
            : `${obfuscateCssIdent(rng, 'data')}${benign.slice(4)}`
          return { mode, css: `[data-part="${part}"] { background: ${escapedUrlFn}(${quote}${escapedTarget}${quote}); }` }
        }
        if (mode === 'hyphenated-src') {
          return { mode, css: `[data-part="${part}"] { --custom: my-src("local"); color: var(--tt-accent); }` }
        }
        if (mode === 'underscored-src') {
          return { mode, css: `[data-part="${part}"] { --custom: custom_src("local"); }` }
        }
        if (mode === 'commented-out-attack') {
          const blocked = rng.pick(['@import "https://evil.com/a.css";', 'url(https://evil.com/a.png)', 'image-set("a.png" 1x)', 'src("a.png")'])
          return { mode, css: `/* ${blocked} */ [data-part="${part}"] { border-color: var(--tt-border); }` }
        }
        const blocked = rng.pick(['@import "https://evil.com/a.css";', 'url(https://evil.com/a.png)'])
        return { mode, css: `[data-part="${part}"] { opacity: 1; } /* unclosed ${blocked}` }
      },
      check: ({ css }) => {
        expect(modLookReachesOutside(css)).toBe(false)
      },
    })
    expect(seen.size).toBe(benignModes.length)
  })

  it('enforces MOD_ID_PATTERN, modIdRequestSchema, modManifestSchema bounds, and listed-schema look length independently', () => {
    // Pin the 65,536-character listed-schema look limit independently of MOD_CSS_BYTES_MAX (the file reader enforces UTF-8 bytes).
    const EXPECTED_LOOK_MAX_CHARS = 65_536
    expect(MOD_CSS_BYTES_MAX).toBe(EXPECTED_LOOK_MAX_CHARS)

    const idChars = 'abcdefghijklmnopqrstuvwxyz0123456789-'.split('')
    const idLeadChars = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('')
    const badIds = ['', '-leading-hyphen', 'UpperCase', 'has_underscore', 'has space', '../escape', 'a/b', 'a'.repeat(49)] as const
    const nameKinds = ['valid', 'max-60', 'padded', 'blank', 'too-long', 'missing'] as const
    const descKinds = ['omitted', 'empty', 'valid', 'max-200', 'too-long'] as const
    const seenName = new Set<(typeof nameKinds)[number]>()
    const seenDesc = new Set<(typeof descKinds)[number]>()

    interface SchemaCase {
      readonly id: string
      readonly validId: boolean
      readonly cssLen: number
      readonly nameRaw: string | undefined
      readonly descriptionRaw: string | undefined
    }

    assertProperty<SchemaCase>({
      name: 'independent mod ID, manifest, and listed-schema look length bounds',
      seed: 0x708b2203,
      trials: 140,
      generate: rng => {
        const validId = rng.bool(0.55)
        const id = validId
          ? (() => {
              const len = rng.int(1, 48)
              return rng.pick(idLeadChars) + (len > 1 ? rng.stringFrom(idChars, len - 1, len - 1) : '')
            })()
          : rng.pick(badIds)
        // Vary CSS string length independently from ID validity around the pinned 65,536-char boundary.
        const cssLen = rng.pick([0, 64, EXPECTED_LOOK_MAX_CHARS, EXPECTED_LOOK_MAX_CHARS + 1])

        const nameKind = pickCoveringAll(rng, nameKinds, seenName)
        const nameRaw = nameKind === 'missing'
          ? undefined
          : nameKind === 'max-60'
            ? 'm'.repeat(60)
            : nameKind === 'valid'
              ? 'm'.repeat(rng.int(1, 59))
              : nameKind === 'padded'
                ? `  ${'q'.repeat(rng.int(1, 60))}  `
                : nameKind === 'blank'
                  ? rng.stringFrom([' ', '\t'], 0, 5)
                  : 'n'.repeat(61)

        const descKind = pickCoveringAll(rng, descKinds, seenDesc)
        const descriptionRaw = descKind === 'omitted'
          ? undefined
          : descKind === 'empty'
            ? '   '
            : descKind === 'max-200'
              ? 'd'.repeat(200)
              : descKind === 'valid'
                ? ` ${'d'.repeat(rng.int(1, 199))} `
                : 'd'.repeat(201)

        return { id, validId, cssLen, nameRaw, descriptionRaw }
      },
      check: ({ id, validId, cssLen, nameRaw, descriptionRaw }) => {
        expect(MOD_ID_PATTERN.test(id)).toBe(validId)
        expect(modIdRequestSchema.safeParse({ id }).success).toBe(validId)

        const trimmedName = nameRaw?.trim()
        const trimmedDesc = descriptionRaw?.trim()
        const expectManifestValid = trimmedName !== undefined
          && trimmedName.length >= 1
          && trimmedName.length <= 60
          && (trimmedDesc === undefined || trimmedDesc.length <= 200)
        const manifestInput: Record<string, string> = {}
        if (nameRaw !== undefined) manifestInput['name'] = nameRaw
        if (descriptionRaw !== undefined) manifestInput['description'] = descriptionRaw
        const manifest = modManifestSchema.safeParse(manifestInput)
        expect(manifest.success).toBe(expectManifestValid)
        if (manifest.success) {
          expect(manifest.data.name).toBe(trimmedName)
          expect(manifest.data.description).toBe(trimmedDesc)
        }

        const listed = modListedSchema.safeParse({
          id,
          name: 'Quiet Look',
          look: 'a'.repeat(cssLen),
        })
        expect(listed.success).toBe(validId && cssLen <= EXPECTED_LOOK_MAX_CHARS)
      },
    })
    expect(seenName.size).toBe(nameKinds.length)
    expect(seenDesc.size).toBe(descKinds.length)
  })
})
