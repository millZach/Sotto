// @vitest-environment node
/**
 * Deterministic property tests for URL and external link sanitization in
 * `src/shared/externalLinks.ts` and `src/shared/browser.ts`.
 *
 * Targets unsafe control/whitespace/backslash/bidi-spoofing rejection
 * (`UNSAFE_URL_CHARACTERS`), scheme allow-lists (`http`/`https` vs `mailto`),
 * credential stripping/rejection, length boundaries (`4096` and `BROWSER_URL_MAX`),
 * `http(s)://` double-slash enforcement on external links, and idempotence.
 */
import { describe, expect, it } from 'vitest'
import { BROWSER_URL_MAX, browserOpenLinkSchema, safeBrowserUrl } from '../../../src/shared/browser'
import { UNSAFE_URL_CHARACTERS, externalLinkSchema } from '../../../src/shared/externalLinks'
import { assertProperty, pickCoveringAll, type SeededRng } from './seededProperty'

const SAFE_PATH_TOKENS = ['a', 'z', '0', '9', '-', '_', '.', '~', '/'] as const
const SAFE_HOST_LABELS = ['example', 'sotto', 'sub-1', 'docs', 'localhost', 'app2'] as const
const SAFE_TLDS = ['com', 'org', 'dev', 'io', 'test'] as const
const DANGEROUS_SCHEMES = ['javascript', 'data', 'file', 'vbscript', 'ftp', 'blob', 'about', 'chrome', 'ssh', 'ms-msdt'] as const

// Every character class matched by UNSAFE_URL_CHARACTERS: backslash, C0 controls (0x00..0x1f), space (0x20), DEL (0x7f),
// bidi embeddings/overrides (U+202A..U+202E), and bidi isolates (U+2066..U+2069).
const UNSAFE_CHARS: readonly string[] = [
  '\\',
  ...Array.from({ length: 0x21 }, (_, code) => String.fromCharCode(code)),
  '\x7f',
  '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
  '\u2066', '\u2067', '\u2068', '\u2069',
]

function makeSafeHttpUrl(rng: SeededRng): string {
  const scheme = rng.pick(['http', 'https', 'HTTP', 'HTTPS', 'HtTpS'] as const)
  const host = `${rng.pick(SAFE_HOST_LABELS)}.${rng.pick(SAFE_TLDS)}`
  const port = rng.bool(0.35) ? `:${rng.int(80, 65_535)}` : ''
  const path = `/${rng.stringFrom(SAFE_PATH_TOKENS, 0, 20)}`
  const query = rng.bool(0.5) ? `?k=${rng.stringFrom(['a', 'b', '1', '-', '_'], 1, 10)}` : ''
  const hash = rng.bool(0.4) ? `#s-${rng.int(1, 99)}` : ''
  return `${scheme}://${host}${port}${path}${query}${hash}`
}

function makeSafeMailtoUrl(rng: SeededRng): string {
  const scheme = rng.pick(['mailto', 'MAILTO', 'MailTo'] as const)
  const user = rng.stringFrom(['a', 'b', 'c', '1', '.', '_', '-'], 1, 10)
  const domain = `${rng.pick(SAFE_HOST_LABELS)}.${rng.pick(SAFE_TLDS)}`
  const query = rng.bool(0.4) ? `?subject=${rng.stringFrom(['hi', 're', '1', '-'], 1, 6)}` : ''
  return `${scheme}:${user}@${domain}${query}`
}

function insertAt(text: string, index: number, insertion: string): string {
  return `${text.slice(0, index)}${insertion}${text.slice(index)}`
}

describe('URL and external link sanitization property tests', () => {
  it('accepts valid http/https URLs cleanly across both boundaries and preserves normalized hrefs and idempotence', () => {
    assertProperty<string>({
      name: 'valid http/https acceptance, exact normalization, and idempotence',
      seed: 0x0b70_5e11,
      trials: 160,
      generate: makeSafeHttpUrl,
      check: (url) => {
        expect(UNSAFE_URL_CHARACTERS.test(url)).toBe(false)
        expect(externalLinkSchema.safeParse(url).success).toBe(true)

        const expectedHref = new URL(url).href
        const safe = safeBrowserUrl(url)
        expect(safe).toBe(expectedHref)
        expect(safeBrowserUrl(safe!)).toBe(expectedHref)
        const parsed = new URL(safe!)
        expect(['http:', 'https:']).toContain(parsed.protocol)
        expect(parsed.username).toBe('')
        expect(parsed.password).toBe('')

        const openLink = browserOpenLinkSchema.safeParse({ url })
        expect(openLink.success).toBe(true)
        if (openLink.success) expect(openLink.data.url).toBe(expectedHref)
      },
    })
  })

  it('rejects every unsafe character (backslash, C0/space/DEL, bidi overrides/isolates) at any position in http/https and mailto URLs', () => {
    interface UnsafeCharCase {
      readonly httpUrl: string
      readonly mailtoUrl: string
      readonly unsafeChar: string
      readonly httpPos: number
      readonly mailtoPos: number
    }

    const seenChars = new Set<string>()

    assertProperty<UnsafeCharCase>({
      name: 'UNSAFE_URL_CHARACTERS rejection at arbitrary offsets',
      seed: 0x202e_2069,
      trials: 160,
      generate: (rng) => {
        const unsafeChar = pickCoveringAll(rng, UNSAFE_CHARS, seenChars)
        const httpUrl = makeSafeHttpUrl(rng)
        const mailtoUrl = makeSafeMailtoUrl(rng)
        return {
          httpUrl,
          mailtoUrl,
          unsafeChar,
          httpPos: rng.int(0, httpUrl.length),
          mailtoPos: rng.int(0, mailtoUrl.length),
        }
      },
      check: ({ httpUrl, mailtoUrl, unsafeChar, httpPos, mailtoPos }) => {
        const poisonedHttp = insertAt(httpUrl, httpPos, unsafeChar)
        const poisonedMailto = insertAt(mailtoUrl, mailtoPos, unsafeChar)
        expect(UNSAFE_URL_CHARACTERS.test(poisonedHttp)).toBe(true)
        expect(UNSAFE_URL_CHARACTERS.test(poisonedMailto)).toBe(true)
        expect(externalLinkSchema.safeParse(poisonedHttp).success).toBe(false)
        expect(safeBrowserUrl(poisonedHttp)).toBeNull()
        expect(browserOpenLinkSchema.safeParse({ url: poisonedHttp }).success).toBe(false)
        expect(externalLinkSchema.safeParse(poisonedMailto).success).toBe(false)
      },
    })
    expect(seenChars.size).toBe(UNSAFE_CHARS.length)
  })

  it('rejects credentials, dangerous schemes, malformed addresses, slashless http(s), empty/double-slash mailto, and over-length URLs while permitting safe mailto only in externalLinkSchema', () => {
    interface BoundaryCase {
      readonly mailtoUrl: string
      readonly credentialUrl: string
      readonly dangerousUrl: string
      readonly malformedUrl: string
      readonly slashlessHttpUrl: string
      readonly badMailtoUrl: string
    }

    assertProperty<BoundaryCase>({
      name: 'scheme, credential, malformed-URL, mailto, and slash-prefix guards',
      seed: 0x0bad_5c4e,
      trials: 140,
      generate: (rng) => {
        const scheme = rng.pick(['http', 'https'] as const)
        const host = `${rng.pick(SAFE_HOST_LABELS)}.${rng.pick(SAFE_TLDS)}`
        const user = rng.stringFrom(['a', 'b', '1'], 1, 6)
        const pass = rng.stringFrom(['p', 'q', '2'], 1, 6)
        const credForm = rng.pick([`${user}@`, `:${pass}@`, `${user}:${pass}@`] as const)
        const badScheme = rng.pick(DANGEROUS_SCHEMES)
        const malformedUrl = rng.pick(['https://', 'http://[bad', '://missing-scheme', 'not-a-url'] as const)
        const badMailtoUrl = rng.pick([
          'mailto:',
          'mailto:?subject=hello',
          `mailto://${host}`,
          'mailto:////path',
          `MAILTO://${user}@${host}`,
        ] as const)
        return {
          mailtoUrl: makeSafeMailtoUrl(rng),
          credentialUrl: `${scheme}://${credForm}${host}/page`,
          dangerousUrl: `${badScheme}://${host}/payload`,
          malformedUrl,
          slashlessHttpUrl: rng.bool() ? `${scheme}:${host}/path` : `${scheme}:/${host}/path`,
          badMailtoUrl,
        }
      },
      check: ({ mailtoUrl, credentialUrl, dangerousUrl, malformedUrl, slashlessHttpUrl, badMailtoUrl }) => {
        // Safe mailto is allowed for external message links, never for the embedded browser.
        expect(externalLinkSchema.safeParse(mailtoUrl).success).toBe(true)
        expect(safeBrowserUrl(mailtoUrl)).toBeNull()

        // Embedded credentials are rejected everywhere.
        expect(externalLinkSchema.safeParse(credentialUrl).success).toBe(false)
        expect(safeBrowserUrl(credentialUrl)).toBeNull()

        // Dangerous/non-web schemes and syntactically malformed URLs (without unsafe chars) are rejected everywhere.
        expect(externalLinkSchema.safeParse(dangerousUrl).success).toBe(false)
        expect(safeBrowserUrl(dangerousUrl)).toBeNull()
        expect(UNSAFE_URL_CHARACTERS.test(malformedUrl)).toBe(false)
        expect(externalLinkSchema.safeParse(malformedUrl).success).toBe(false)
        expect(safeBrowserUrl(malformedUrl)).toBeNull()

        // External links reject slashless `http:host/path` and empty or `//`-prefixed `mailto:`.
        expect(externalLinkSchema.safeParse(slashlessHttpUrl).success).toBe(false)
        expect(externalLinkSchema.safeParse(badMailtoUrl).success).toBe(false)
      },
    })

    // Exact length boundaries pinned independently of production constants (4096 external, 8192 browser).
    const EXPECTED_EXTERNAL_MAX = 4096
    const EXPECTED_BROWSER_URL_MAX = 8192
    expect(BROWSER_URL_MAX).toBe(EXPECTED_BROWSER_URL_MAX)

    const prefix = 'https://example.com/'
    const exactExternal = `${prefix}${'a'.repeat(EXPECTED_EXTERNAL_MAX - prefix.length)}`
    const overExternal = `${exactExternal}a`
    expect(externalLinkSchema.safeParse('').success).toBe(false)
    expect(externalLinkSchema.safeParse(exactExternal).success).toBe(true)
    expect(externalLinkSchema.safeParse(overExternal).success).toBe(false)

    const exactBrowser = `${prefix}${'a'.repeat(EXPECTED_BROWSER_URL_MAX - prefix.length)}`
    const overBrowser = `${exactBrowser}a`
    expect(safeBrowserUrl('')).toBeNull()
    expect(safeBrowserUrl(exactBrowser)).toBe(exactBrowser)
    expect(safeBrowserUrl(overBrowser)).toBeNull()
  })
})
