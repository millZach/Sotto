// @vitest-environment node
/**
 * Deterministic property tests for page-automation guards and secret-bearing
 * output boundaries in `src/main/tools/pageAutomation.ts`.
 *
 * Targets historical bug classes in CSS selector attribute guards (`57f4ac107`,
 * `99d1aaea7`), text-exfiltration input guards (`e90ad294a`), retained-field
 * prefix masking (`8aaf6b9be`), `PageAutomation.told` / `maskedUrl` post-mask
 * fitting and surrogate safety (`022e5d3c7`, `4c531a8d0`, `b90aeaaf8`,
 * `a0601e93a`), and `PageAutomation.pointed` tag-split markup masking (`a8911d879`).
 */
import { describe, expect, it } from 'vitest'
import {
  PageAutomation,
  comparesPartOfAttribute,
  comparesValue,
  movesText,
  type PageDebugger,
  type PageFrame,
  type PageInput,
  type PagePicture,
} from '../../../../src/main/tools/pageAutomation'
import { MASK, cutWhole, type Tidy } from '../../../../src/main/tools/secretMask'
import { BROWSER_URL_MAX, safeBrowserUrl, type BROWSER_MODIFIERS } from '../../../../src/shared/browser'
import { BROKEN_SURROGATE_RE } from '../../shared/activityGenerators'
import { assertProperty, createRng, type SeededRng } from '../../shared/seededProperty'

type Modifier = typeof BROWSER_MODIFIERS[number]

const NAMING_ATTRIBUTES = ['id', 'class', 'name', 'type', 'role', 'for', 'placeholder', 'data-testid'] as const
const NON_NAMING_ATTRIBUTES = ['value', 'data-value', 'href', 'src', 'title', 'aria-valuetext', 'data-secret', 'action', 'content'] as const
const PARTIAL_OPERATORS = ['^', '$', '*', '~', '|'] as const
const CARET_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'] as const
const BENIGN_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'b', 'd', 'z', '1', 'F2'] as const
const ALL_MODIFIERS: readonly Modifier[] = ['Alt', 'Control', 'Meta', 'Shift']

const SELECTOR_KINDS = [
  'allowed-naming',
  'allowed-presence',
  'blocked-partial',
  'blocked-partial-comment',
  'blocked-non-naming',
  'blocked-chained-non-naming',
  'blocked-comment-split',
  'blocked-comment-hides-backslash',
  'blocked-namespace',
  'blocked-css-escape',
  'blocked-backslash-bracket',
  'blocked-equals-in-value',
] as const
type SelectorKind = (typeof SELECTOR_KINDS)[number]

function randomCase(rng: SeededRng, word: string): string {
  return [...word].map(ch => (rng.bool(0.35) ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

function describeAction(action: PageInput): string {
  if (action.type === 'key') {
    const mods = action.modifiers?.length ? `${action.modifiers.join('+')}+` : ''
    return `key:${mods}${action.key}`
  }
  if (action.type === 'click') {
    const mods = action.modifiers?.length ? `${action.modifiers.join('+')}+` : ''
    return `click:${mods}${action.button ?? 'left'}x${action.clickCount ?? 1}`
  }
  return action.type
}

/** Minimal synchronous in-memory debugger for pure PageAutomation secret/markup checks (no browser). */
class MemoryPage implements PageDebugger {
  attached = false
  constructor(
    public currentUrl: string,
    private readonly handle: (method: string, params: Record<string, unknown>) => unknown = () => ({}),
  ) {}
  isGone(): boolean { return false }
  url(): string { return this.currentUrl }
  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false }
  async sendCommand(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.handle(method, params)
  }
  onEvent(): void {}
  offEvent(): void {}
}

class MemoryAutomation extends PageAutomation {
  protected picture(frame: PageFrame): PagePicture {
    return { empty: false, width: frame.width, height: frame.height, dataUrl: `data:image/png;base64,${frame.data}` }
  }
  evidence(): null { return null }
  async thumbnail(): Promise<string | null> { return null }
}

/**
 * Creates an in-memory PageAutomation with `secret` typed into its password field.
 * `retainedValue` models what the password field kept after `Input.insertText` (e.g. a `maxlength` prefix).
 */
async function createTypedAutomation(
  url: string,
  secret: string,
  options: {
    readonly retainedValue?: string
    readonly extraHandle?: (method: string, params: Record<string, unknown>) => unknown
  } = {},
): Promise<MemoryAutomation> {
  const retained = options.retainedValue ?? secret
  const page = new MemoryPage(url, (method, params) => {
    const custom = options.extraHandle?.(method, params)
    if (custom !== undefined) return custom
    if (method === 'Runtime.evaluate' && params.expression === 'document.activeElement') return { result: { objectId: 'active' } }
    if (method === 'DOM.describeNode' && params.objectId === 'active') return { node: { backendNodeId: 7 } }
    if (method === 'DOM.describeNode' && params.backendNodeId === 7) return { node: { backendNodeId: 7, nodeName: 'INPUT', attributes: ['id', 'pw', 'type', 'password'] } }
    if (method === 'DOM.resolveNode') return { object: { objectId: `node-${String(params.backendNodeId)}` } }
    if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('isContentEditable')) return { result: { value: { text: retained, singleLine: true } } }
    return {}
  })
  const automation = new MemoryAutomation(page)
  await automation.typeSecret(async () => secret, () => undefined)
  return automation
}

describe('pageAutomation guard and secret boundary property tests', () => {
  it('blocks partial-attribute and non-naming value selectors while allowing naming and presence selectors (57f4ac107, 99d1aaea7)', () => {
    interface SelectorCase {
      readonly kind: SelectorKind
      readonly selector: string
      readonly expectPartial: boolean
      readonly expectValue: boolean
    }

    const seenKinds = new Set<SelectorKind>()

    assertProperty<SelectorCase>({
      name: 'comparesPartOfAttribute and comparesValue selector guard invariants',
      seed: 0x99d1_aaea,
      trials: 180,
      generate: (rng) => {
        const kind = seenKinds.size < SELECTOR_KINDS.length ? SELECTOR_KINDS[seenKinds.size]! : rng.pick(SELECTOR_KINDS)
        seenKinds.add(kind)
        const tag = rng.pick(['', 'input', 'a', 'div', 'label', 'button'] as const)
        const naming = randomCase(rng, rng.pick(NAMING_ATTRIBUTES))
        const nonNaming = randomCase(rng, rng.pick(NON_NAMING_ATTRIBUTES))
        const val = rng.stringFrom(['a', 'b', 'c', '1', '2', '-', '_'], 1, 8)
        const quote = rng.pick(['"', '\'', ''] as const)
        const sp1 = rng.pick(['', ' ', '  '] as const)
        const sp2 = rng.pick(['', ' '] as const)
        const flag = quote !== '' && rng.bool(0.3) ? rng.pick([' i', ' s'] as const) : ''
        const op = rng.pick(PARTIAL_OPERATORS)
        const wrap = (inner: string): string => rng.pick([
          inner,
          `:is(${inner})`,
          `:not(${inner})`,
          `:has(> ${inner})`,
          `form > ${inner}`,
        ] as const)

        switch (kind) {
          case 'allowed-naming':
            return {
              kind,
              selector: wrap(`${tag}[${sp1}${naming}${sp2}=${sp2}${quote}${val}${quote}${flag}]`),
              expectPartial: false,
              expectValue: false,
            }
          case 'allowed-presence':
            return {
              kind,
              selector: wrap(`${tag}[${sp1}${nonNaming}${sp1}]`),
              expectPartial: false,
              expectValue: false,
            }
          case 'blocked-partial': {
            const attr = rng.bool() ? naming : nonNaming
            return {
              kind,
              selector: wrap(`${tag}[${attr}${op}${sp2}=${quote}${val}${quote}]`),
              expectPartial: true,
              expectValue: true,
            }
          }
          case 'blocked-partial-comment': {
            const attr = rng.bool() ? naming : nonNaming
            const comment = rng.pick(['/**/', '/*gap*/', '/*a\nb*/'] as const)
            return {
              kind,
              selector: wrap(`${tag}[${attr}${op}${comment}=${quote}${val}${quote}]`),
              expectPartial: true,
              expectValue: true,
            }
          }
          case 'blocked-non-naming':
            return {
              kind,
              selector: wrap(`${tag}[${sp1}${nonNaming}${sp2}=${quote}${val}${quote}]`),
              expectPartial: false,
              expectValue: true,
            }
          case 'blocked-chained-non-naming':
            return {
              kind,
              selector: `${tag}[${naming}="${val}"][${nonNaming}="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          case 'blocked-comment-split': {
            const attr = rng.bool() ? naming : nonNaming
            return {
              kind,
              selector: `${tag}[${attr}/**/="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          }
          case 'blocked-comment-hides-backslash': {
            // As written, `/*gap*/` sits between `\` and `[`, so `(?<!\\)\[name=` matches;
            // only the comment-stripped `unnamed(...)` pass reveals `\[name=` and rejects it.
            const comment = rng.pick(['/**/', '/*gap*/'] as const)
            return {
              kind,
              selector: `[data-x\\${comment}[${naming}="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          }
          case 'blocked-namespace': {
            const ns = rng.pick(['*', 'svg', 'x'] as const)
            const attr = rng.bool() ? naming : nonNaming
            return {
              kind,
              selector: `${tag}[${ns}|${attr}="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          }
          case 'blocked-css-escape':
            return {
              kind,
              selector: rng.bool() ? `${tag}[v\\61lue="${val}"]` : `${tag}[\\6e ame="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          case 'blocked-backslash-bracket':
            return {
              kind,
              selector: `[data-x\\[${naming}="${val}"]`,
              expectPartial: false,
              expectValue: true,
            }
          case 'blocked-equals-in-value':
            return {
              kind,
              selector: rng.bool()
                ? `${tag}[${naming}="${val}=${val}"]`
                : `[data-x="[${naming}="]`,
              expectPartial: false,
              expectValue: true,
            }
        }
      },
      check: ({ kind, selector, expectPartial, expectValue }) => {
        expect(comparesPartOfAttribute(selector), `${kind}: ${selector}`).toBe(expectPartial)
        expect(comparesValue(selector), `${kind}: ${selector}`).toBe(expectValue)
      },
    })
    expect(seenKinds.size).toBe(SELECTOR_KINDS.length)
  })

  it('refuses every text-exfiltration chord, selection click, and drag while allowing benign inputs (e90ad294a)', () => {
    interface MovesTextCase {
      readonly action: PageInput
      readonly expectedBlocked: boolean
    }

    const withExtraModifiers = (rng: SeededRng, required: readonly Modifier[]): Modifier[] => {
      const result = new Set<Modifier>(required)
      for (const modifier of ALL_MODIFIERS) {
        if (rng.bool(0.3)) result.add(modifier)
      }
      return [...result]
    }

    // Enumerate every protected chord/gesture deterministically so none can be skipped by PRNG luck.
    const protectedBuilders: readonly ((rng: SeededRng) => PageInput)[] = [
      ...(['a', 'A', 'c', 'C', 'x', 'X'] as const).flatMap(letter => ([
        (rng: SeededRng): PageInput => ({ type: 'key', key: letter, modifiers: withExtraModifiers(rng, ['Control']) }),
        (rng: SeededRng): PageInput => ({ type: 'key', key: letter, modifiers: withExtraModifiers(rng, ['Meta']) }),
      ])),
      (rng: SeededRng): PageInput => ({ type: 'key', key: 'Insert', modifiers: withExtraModifiers(rng, ['Control']) }),
      (rng: SeededRng): PageInput => ({ type: 'key', key: 'Delete', modifiers: withExtraModifiers(rng, ['Shift']) }),
      ...CARET_KEYS.map(caret =>
        (rng: SeededRng): PageInput => ({ type: 'key', key: caret, modifiers: withExtraModifiers(rng, ['Shift']) }),
      ),
      (rng: SeededRng): PageInput => ({ type: 'click', x: rng.int(0, 400), y: rng.int(0, 400), clickCount: rng.pick([2, 3] as const) }),
      (rng: SeededRng): PageInput => ({ type: 'click', x: rng.int(0, 400), y: rng.int(0, 400), modifiers: withExtraModifiers(rng, ['Shift']) }),
      (rng: SeededRng): PageInput => ({ type: 'click', x: rng.int(0, 400), y: rng.int(0, 400), button: 'middle' }),
      (rng: SeededRng): PageInput => ({ type: 'drag', from: { x: rng.int(0, 200), y: rng.int(0, 200) }, to: { x: rng.int(201, 400), y: rng.int(201, 400) } }),
    ]

    // Include benign Control/Meta shortcuts so an over-broad guard rejecting all Control/Meta chords fails.
    const allowedBuilders: readonly ((rng: SeededRng) => PageInput)[] = [
      (rng: SeededRng): PageInput => ({ type: 'key', key: rng.pick(['b', 'd', 'z'] as const), modifiers: ['Control'] }),
      (rng: SeededRng): PageInput => ({ type: 'key', key: rng.pick(['b', 'd', 'z'] as const), modifiers: ['Meta'] }),
      (rng: SeededRng): PageInput => ({ type: 'key', key: rng.pick(['a', 'c', 'x', ...BENIGN_KEYS] as const), modifiers: rng.bool() ? ['Alt'] : [] }),
      (rng: SeededRng): PageInput => ({ type: 'key', key: rng.pick(CARET_KEYS), modifiers: (['Alt', 'Control', 'Meta'] as const).filter(() => rng.bool(0.35)) }),
      (rng: SeededRng): PageInput => rng.bool() ? { type: 'key', key: 'Insert', modifiers: rng.bool() ? ['Shift'] : [] } : { type: 'key', key: 'Delete', modifiers: rng.bool() ? ['Control'] : [] },
      (rng: SeededRng): PageInput => ({ type: 'click', x: rng.int(0, 400), y: rng.int(0, 400), button: rng.pick([undefined, 'left', 'right'] as const), clickCount: rng.pick([undefined, 1] as const), modifiers: (['Alt', 'Control', 'Meta'] as const).filter(() => rng.bool(0.25)) }),
      (): PageInput => ({ type: 'type', text: 'hello' }),
      (): PageInput => ({ type: 'scroll', deltaX: 0, deltaY: 120 }),
      (): PageInput => ({ type: 'tap', x: 10, y: 20 }),
      (): PageInput => ({ type: 'hover', x: 10, y: 20 }),
      (): PageInput => ({ type: 'select', selector: '#s', values: ['a'] }),
    ]

    let cursor = 0
    const deterministicCount = protectedBuilders.length + allowedBuilders.length
    assertProperty<MovesTextCase>({
      name: 'movesText blocks every protected chord/gesture and allows benign actions',
      seed: 0xe90a_d294,
      trials: 160,
      generate: (rng) => {
        if (cursor < protectedBuilders.length) {
          return { action: protectedBuilders[cursor++]!(rng), expectedBlocked: true }
        }
        if (cursor < deterministicCount) {
          return { action: allowedBuilders[cursor++ - protectedBuilders.length]!(rng), expectedBlocked: false }
        }
        const blocked = rng.bool()
        const build = rng.pick(blocked ? protectedBuilders : allowedBuilders)
        return { action: build(rng), expectedBlocked: blocked }
      },
      check: ({ action, expectedBlocked }) => {
        const label = describeAction(action)
        const reason = movesText(action)
        expect(reason !== null, label).toBe(expectedBlocked)
        if (expectedBlocked) expect(reason!.length, label).toBeGreaterThan(0)
      },
    })
  })

  it('keeps PageAutomation.told and maskedUrl within window caps, origin-preserving, retained-prefix-masked, and surrogate-safe (022e5d3c7, 4c531a8d0, 8aaf6b9be, b90aeaaf8)', async () => {
    const seed = 0x022e_5d3c
    const rng = createRng(seed)
    const urlModes = ['normal', 'many-masks', 'emoji-boundary', 'straddle-origin'] as const
    type UrlMode = (typeof urlModes)[number]

    interface UrlScenario {
      readonly mode: UrlMode
      readonly origin: string
      readonly secret: string
      readonly retainedValue: string
      readonly url: string
      readonly checkExtra: (automation: MemoryAutomation, masked: string, label: string) => void
    }

    function buildUrlScenario(mode: UrlMode): UrlScenario {
      const pin = String(rng.int(1000, 9999))
      const origin = `https://shop${rng.int(1, 9)}.example:${rng.int(3000, 8999)}`
      switch (mode) {
        case 'normal': {
          const longSecret = `pw${pin}-${rng.stringFrom(['a', 'b', 'c', 'd', 'e', 'f'], 6, 10)}`
          const retainedPrefix = longSecret.slice(0, rng.int(4, longSecret.length - 2))
          return {
            mode,
            origin,
            secret: longSecret,
            retainedValue: retainedPrefix,
            url: `${origin}/done?pin=${longSecret}&host=${origin}`,
            checkExtra: (automation, masked, label) => {
              // Retained field prefix (`8aaf6b9be`) and short-URL exact path/query preservation.
              expect(automation.masked(`kept=${retainedPrefix}`), label).toBe(`kept=${MASK}`)
              expect(masked, label).toBe(`${origin}/done?pin=${MASK}&host=${origin}`)
            },
          }
        }
        case 'many-masks': {
          const repeatCount = rng.int(120, 180)
          const url = `${origin}/?q=${`${pin}/`.repeat(repeatCount)}`
          return {
            mode,
            origin,
            secret: pin,
            retainedValue: pin,
            url,
            checkExtra: (automation, masked, label) => {
              const fullMasked = automation.masked(url, origin)
              expect(masked.startsWith(`${origin}/?q=${MASK}/`), label).toBe(true)
              expect(fullMasked.startsWith(masked), label).toBe(true)
              expect(masked.length, label).toBeGreaterThan(origin.length + 1 + MASK.length)
              if (masked.length < fullMasked.length) {
                const oneLonger = cutWhole(fullMasked, masked.length + 1)
                const extended = oneLonger.length > masked.length ? oneLonger : cutWhole(fullMasked, masked.length + 2)
                const extendedSafe = safeBrowserUrl(extended)
                expect(extendedSafe === null || extendedSafe.length > BROWSER_URL_MAX, label).toBe(true)
              }
            },
          }
        }
        case 'emoji-boundary': {
          // Place astral `😀` (12 encoded URL bytes; lone high surrogate would encode as 9 bytes `%EF%BF%BD`)
          // right across `BROWSER_URL_MAX` so leaving 10 encoded bytes forces `cutWhole` to avoid splitting a pair.
          const prefixEncoded = `${origin}/?q=${encodeURIComponent(MASK)}&t=`
          const padLength = ((BROWSER_URL_MAX - prefixEncoded.length - 10) % 12 + 12) % 12
          const url = `${origin}/?q=${pin}&t=${'a'.repeat(padLength)}${'😀'.repeat(700)}`
          return {
            mode,
            origin,
            secret: pin,
            retainedValue: pin,
            url,
            checkExtra: (automation, masked, label) => {
              const fullMasked = automation.masked(url, origin)
              expect(masked.startsWith(`${origin}/?q=${MASK}&t=${'a'.repeat(padLength)}😀`), label).toBe(true)
              expect(masked.length, label).toBeLessThan(fullMasked.length)
              expect(masked, label).not.toMatch(BROKEN_SURROGATE_RE)
            },
          }
        }
        case 'straddle-origin': {
          const secret = `${origin.slice(-5)}/secret`
          return {
            mode,
            origin,
            secret,
            retainedValue: secret,
            url: `${origin}/secret?next=1`,
            checkExtra: (_automation, masked, label) => {
              expect(masked, label).toBe(`${origin}/${MASK}`)
            },
          }
        }
      }
    }

    for (let trial = 0; trial < 36; trial++) {
      const max = rng.int(16, 48)
      const tidy: Tidy | undefined = rng.pick([undefined, 'words', 'line', 'title'] as const)
      const mode = trial < urlModes.length ? urlModes[trial]! : rng.pick(urlModes)
      const scenario = buildUrlScenario(mode)
      const label = `seed=${seed} trial=${trial} mode=${mode}`
      const automation = await createTypedAutomation(`${scenario.origin}/checkout`, scenario.secret, {
        retainedValue: scenario.retainedValue,
      })
      try {
        // 1. `told`: when MASK (8 chars) is longer than a 4-char PIN, an emoji right before `max`
        //    is pushed across the cut and must never be split into a lone surrogate (4c531a8d0).
        const padToEmoji = Math.max(0, max - MASK.length - 1)
        const toldEmoji = automation.told(`${scenario.secret}${'a'.repeat(padToEmoji)}😀tail`, max, tidy)
        expect(toldEmoji.length, label).toBeLessThanOrEqual(max)
        expect(toldEmoji, label).not.toMatch(BROKEN_SURROGATE_RE)
        expect(toldEmoji.includes(scenario.secret), label).toBe(false)

        // Secret straddling the `max` cut must disclose zero characters: exact padding + two mask bullets.
        const straddlePad = 'b'.repeat(Math.max(0, max - 2))
        const toldStraddle = automation.told(`${straddlePad}${scenario.secret}after`, max, tidy)
        expect(toldStraddle, label).toBe(`${straddlePad}${MASK.slice(0, 2)}`)

        // 2. `maskedUrl`: always fits BROWSER_URL_MAX after URL encoding, keeps exact origin, and preserves the longest fitting prefix.
        const masked = automation.maskedUrl(scenario.url)
        const safe = safeBrowserUrl(masked)
        expect(safe, label).not.toBeNull()
        expect(safe!.length, label).toBeLessThanOrEqual(BROWSER_URL_MAX)
        expect(new URL(safe!).origin, label).toBe(scenario.origin)
        expect(masked, label).not.toMatch(BROKEN_SURROGATE_RE)
        expect(masked.slice(scenario.origin.length).includes(scenario.secret), label).toBe(false)
        scenario.checkExtra(automation, masked, label)
      } finally {
        automation.dispose()
      }
    }
  })

  it('masks picked element markup across tag splits, entities, attributes with >, and hidden blocks (a8911d879)', async () => {
    const seed = 0xa891_1d87
    const rng = createRng(seed)
    const modes = ['tag-split', 'spaced-boxes', 'entity', 'attr-gt', 'hidden-blocks'] as const
    type MarkupMode = (typeof modes)[number]

    function buildMarkupCase(mode: MarkupMode): { readonly secret: string; readonly html: string; readonly expectedText: string } {
      switch (mode) {
        case 'tag-split': {
          const secret = rng.stringFrom(['4', '8', '2', '1', 'p', 'w', 'k', 'm'], 4, 8)
          const mid = Math.floor(secret.length / 2)
          return {
            secret,
            html: `<p>Code ${secret.slice(0, mid)}<b>${secret.slice(mid)}</b> saved</p>`,
            // Tags splitting a secret must refuse all of the element's words as MASK (a8911d879).
            expectedText: MASK,
          }
        }
        case 'spaced-boxes': {
          const secret = rng.stringFrom(['4', '8', '2', '1', 'p', 'w', 'k', 'm'], 4, 8)
          const boxes = [...secret].map(ch => `<span class="box">${ch}</span>`).join(' ')
          return { secret, html: `<div>Your PIN ${boxes}</div>`, expectedText: MASK }
        }
        case 'entity': {
          const secret = `a&${rng.stringFrom(['b', 'c', 'd', '4', '8'], 2, 4)}>z`
          const encoded = secret.replace(/&/gu, '&amp;').replace(/>/gu, '&gt;')
          return { secret, html: `<p>Key:&nbsp;${encoded}</p>`, expectedText: `Key: ${MASK}` }
        }
        case 'attr-gt': {
          const secret = `${rng.stringFrom(['a', 'b', 'c'], 2, 3)}>${rng.stringFrom(['x', 'y', 'z'], 2, 3)}`
          return { secret, html: `<p title="${secret}">Visible</p>`, expectedText: 'Visible' }
        }
        case 'hidden-blocks': {
          const secret = rng.stringFrom(['4', '8', '2', '1', 'p', 'w', 'k', 'm'], 4, 8)
          return {
            secret,
            html: `<p><script>${secret}</script><style>${secret}</style><template>${secret}</template><!-- ${secret} -->Clean</p>`,
            expectedText: 'Clean',
          }
        }
      }
    }

    for (let trial = 0; trial < 35; trial++) {
      const mode = trial < modes.length ? modes[trial]! : rng.pick(modes)
      const { secret, html, expectedText } = buildMarkupCase(mode)

      const automation = await createTypedAutomation('https://shop.example/checkout', secret, {
        extraHandle: (method, params) => {
          if (method === 'DOM.describeNode' && params.backendNodeId === 30) return { node: { nodeType: 1, localName: 'p', attributes: [] } }
          if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ role: { value: 'paragraph' }, name: { value: '' } }] }
          if (method === 'DOM.getBoxModel') return { model: { border: [0, 0, 10, 0, 10, 10, 0, 10] } }
          if (method === 'DOM.getOuterHTML') return { outerHTML: html }
          return undefined
        },
      })
      try {
        const picked = await automation.pointed({ backendNodeId: 30 })
        expect(picked, `seed=${seed} trial=${trial} mode=${mode}`).not.toBeNull()
        const text = picked!.element.text
        expect(text, `seed=${seed} trial=${trial} mode=${mode}`).not.toMatch(BROKEN_SURROGATE_RE)
        expect(text.includes(secret), `seed=${seed} trial=${trial} mode=${mode}`).toBe(false)
        expect(text.replace(/\s+/gu, '').includes(secret.replace(/\s+/gu, '')), `seed=${seed} trial=${trial} mode=${mode}`).toBe(false)
        expect(text, `seed=${seed} trial=${trial} mode=${mode}`).toBe(expectedText)
      } finally {
        automation.dispose()
      }
    }
  })
})
