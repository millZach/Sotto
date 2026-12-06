// @vitest-environment node
/**
 * Deterministic property tests for page-automation guards and secret-bearing
 * output boundaries in `src/main/tools/pageAutomation.ts`.
 *
 * Targets historical bug classes in CSS selector attribute guards (`57f4ac107`,
 * `99d1aaea7`), text-exfiltration input guards (`e90ad294a`), CDP attribute
 * pair lookup, `cssIdentifier` escaping, `PageAutomation.told` / `maskedUrl`
 * post-mask fitting and surrogate safety (`022e5d3c7`, `4c531a8d0`, `b90aeaaf8`,
 * `a0601e93a`), and `PageAutomation.pointed` tag-split markup masking (`a8911d879`).
 */
import { describe, expect, it } from 'vitest'
import {
  PageAutomation,
  attributeOf,
  comparesPartOfAttribute,
  comparesValue,
  cssIdentifier,
  movesText,
  type PageDebugger,
  type PageFrame,
  type PageInput,
  type PagePicture,
} from '../../../src/main/tools/pageAutomation'
import { MASK, type Tidy } from '../../../src/main/tools/secretMask'
import { BROWSER_URL_MAX, safeBrowserUrl, type BROWSER_MODIFIERS } from '../../../src/shared/browser'
import { BROKEN_SURROGATE_RE } from '../shared/activityGenerators'
import { assertProperty, createRng, type SeededRng } from '../shared/seededProperty'

type Modifier = typeof BROWSER_MODIFIERS[number]

const NAMING_ATTRIBUTES = ['id', 'class', 'name', 'type', 'role', 'for', 'placeholder', 'data-testid'] as const
const NON_NAMING_ATTRIBUTES = ['value', 'data-value', 'href', 'src', 'title', 'aria-valuetext', 'data-secret', 'action', 'content'] as const
const PARTIAL_OPERATORS = ['^', '$', '*', '~', '|'] as const
const CARET_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'] as const
const BENIGN_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'b', 'd', 'z', '1', 'F2'] as const
const ALL_MODIFIERS: readonly Modifier[] = ['Alt', 'Control', 'Meta', 'Shift']

function randomCase(rng: SeededRng, word: string): string {
  return [...word].map(ch => (rng.bool(0.35) ? ch.toUpperCase() : ch.toLowerCase())).join('')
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

/** Creates an in-memory PageAutomation with `secret` already typed into its password field. */
async function createTypedAutomation(
  url: string,
  secret: string,
  extraHandle: (method: string, params: Record<string, unknown>) => unknown = () => undefined,
): Promise<MemoryAutomation> {
  const page = new MemoryPage(url, (method, params) => {
    const custom = extraHandle(method, params)
    if (custom !== undefined) return custom
    if (method === 'Runtime.evaluate' && params.expression === 'document.activeElement') return { result: { objectId: 'active' } }
    if (method === 'DOM.describeNode' && params.objectId === 'active') return { node: { backendNodeId: 7 } }
    if (method === 'DOM.describeNode' && params.backendNodeId === 7) return { node: { backendNodeId: 7, nodeName: 'INPUT', attributes: ['id', 'pw', 'type', 'password'] } }
    if (method === 'DOM.resolveNode') return { object: { objectId: `node-${String(params.backendNodeId)}` } }
    if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('isContentEditable')) return { result: { value: { text: secret, singleLine: true } } }
    return {}
  })
  const automation = new MemoryAutomation(page)
  await automation.typeSecret(async () => secret, () => undefined)
  return automation
}

describe('pageAutomation guard and secret boundary property tests', () => {
  it('blocks partial-attribute and non-naming value selectors while allowing naming and presence selectors (57f4ac107, 99d1aaea7)', () => {
    type SelectorKind =
      | 'allowed-naming'
      | 'allowed-presence'
      | 'blocked-partial'
      | 'blocked-partial-comment'
      | 'blocked-non-naming'
      | 'blocked-chained-non-naming'
      | 'blocked-comment-split'
      | 'blocked-namespace'
      | 'blocked-css-escape'
      | 'blocked-backslash-bracket'
      | 'blocked-equals-in-value'

    interface SelectorCase {
      readonly kind: SelectorKind
      readonly selector: string
      readonly expectPartial: boolean
      readonly expectValue: boolean
    }

    const kinds: readonly SelectorKind[] = [
      'allowed-naming',
      'allowed-presence',
      'blocked-partial',
      'blocked-partial-comment',
      'blocked-non-naming',
      'blocked-chained-non-naming',
      'blocked-comment-split',
      'blocked-namespace',
      'blocked-css-escape',
      'blocked-backslash-bracket',
      'blocked-equals-in-value',
    ]
    const seenKinds = new Set<SelectorKind>()

    assertProperty<SelectorCase>({
      name: 'comparesPartOfAttribute and comparesValue selector guard invariants',
      seed: 0x99d1_aaea,
      trials: 180,
      generate: (rng) => {
        const kind = seenKinds.size < kinds.length ? kinds[seenKinds.size]! : rng.pick(kinds)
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
    expect(seenKinds.size).toBe(kinds.length)
  })

  it('agrees with an independent oracle for movesText across key chords, clicks, drags, and benign inputs (e90ad294a)', () => {
    interface ActionCase {
      readonly action: PageInput
      readonly expectedBlocked: boolean
    }

    const keys = [...CARET_KEYS, ...BENIGN_KEYS, 'a', 'A', 'c', 'C', 'x', 'X', 'Insert', 'Delete'] as const

    function expectedMovesText(action: PageInput): boolean {
      if (action.type === 'drag') return true
      if (action.type === 'click') {
        return (action.clickCount ?? 1) > 1
          || (action.modifiers?.includes('Shift') ?? false)
          || action.button === 'middle'
      }
      if (action.type === 'key') {
        const mods = new Set(action.modifiers ?? [])
        const k = action.key.length === 1 ? action.key.toLowerCase() : action.key
        const hasCmd = mods.has('Control') || mods.has('Meta')
        if (hasCmd && (k === 'a' || k === 'c' || k === 'x')) return true
        if (mods.has('Control') && k === 'Insert') return true
        if (mods.has('Shift') && k === 'Delete') return true
        if (mods.has('Shift') && (CARET_KEYS as readonly string[]).includes(k)) return true
      }
      return false
    }

    assertProperty<ActionCase>({
      name: 'movesText oracle across key chords, clicks, drags, and non-moving actions',
      seed: 0xe90a_d294,
      trials: 200,
      generate: (rng) => {
        const category = rng.pick(['key', 'click', 'drag', 'other'] as const)
        let action: PageInput
        if (category === 'key') {
          const modifiers = ALL_MODIFIERS.filter(() => rng.bool(0.35))
          action = { type: 'key', key: rng.pick(keys), ...(modifiers.length > 0 ? { modifiers } : {}) }
        } else if (category === 'click') {
          const modifiers = ALL_MODIFIERS.filter(() => rng.bool(0.25))
          const button = rng.pick([undefined, 'left', 'middle', 'right'] as const)
          const clickCount = rng.pick([undefined, 1, 2, 3] as const)
          action = {
            type: 'click',
            x: rng.int(0, 400),
            y: rng.int(0, 400),
            ...(button !== undefined ? { button } : {}),
            ...(clickCount !== undefined ? { clickCount } : {}),
            ...(modifiers.length > 0 ? { modifiers } : {}),
          }
        } else if (category === 'drag') {
          action = { type: 'drag', from: { x: 10, y: 10 }, to: { x: 50, y: 50 } }
        } else {
          action = rng.pick<PageInput>([
            { type: 'type', text: 'hello' },
            { type: 'scroll', deltaX: 0, deltaY: 120 },
            { type: 'tap', x: 10, y: 20 },
            { type: 'hover', x: 10, y: 20 },
            { type: 'select', selector: '#s', values: ['a'] },
          ])
        }
        return { action, expectedBlocked: expectedMovesText(action) }
      },
      check: ({ action, expectedBlocked }) => {
        const reason = movesText(action)
        expect(reason !== null).toBe(expectedBlocked)
        if (expectedBlocked) expect(reason!.length).toBeGreaterThan(0)
      },
    })
  })

  it('walks CDP attribute pairs case-insensitively without confusing values for names, and escapes BMP CSS identifiers safely', () => {
    interface AttrAndIdCase {
      readonly pairs: readonly (readonly [string, string])[]
      readonly target: string
      readonly trailingDanglingName: boolean
      readonly rawId: string
    }

    const attrPool = ['type', 'id', 'name', 'aria-label', 'title', 'role', 'value'] as const
    const idAtoms = ['a', 'Z', '0', '9', '-', '_', ':', '.', '#', '[', ']', ' ', '/', '\\', '\0', '\x01', '\x1f', '\x7f', 'é', '中'] as const

    assertProperty<AttrAndIdCase>({
      name: 'attributeOf pair-walk and cssIdentifier escaping invariants',
      seed: 0x0a77_c551,
      trials: 140,
      generate: (rng) => {
        const target = rng.pick(attrPool)
        const count = rng.int(0, 6)
        const pairs: [string, string][] = []
        for (let index = 0; index < count; index++) {
          const name = randomCase(rng, rng.pick(attrPool))
          // Deliberately put `target` in attribute values to verify odd-index values are never treated as names.
          const value = rng.bool(0.5) ? target : rng.stringFrom(['a', 'b', '1', '-'], 1, 6)
          pairs.push([name, value])
        }
        const rawId = rng.bool(0.15)
          ? rng.pick(['-', '-0', '-9a', '0abc', '\0', '\x07x'] as const)
          : rng.stringFrom(idAtoms, 0, 12)
        return { pairs, target, trailingDanglingName: rng.bool(0.3), rawId }
      },
      check: ({ pairs, target, trailingDanglingName, rawId }) => {
        const flat: string[] = []
        for (const [k, v] of pairs) flat.push(k, v)
        if (trailingDanglingName) flat.push(target.toUpperCase())
        const expected = pairs.find(([k]) => k.toLowerCase() === target)?.[1]
        expect(attributeOf(flat, target)).toBe(expected)

        const escaped = cssIdentifier(rawId)
        expect(escaped.includes('\0')).toBe(false)
        // eslint-disable-next-line no-control-regex -- Checking that CSS.escape leaves no raw control characters.
        expect(/[\x01-\x1f\x7f]/u.test(escaped)).toBe(false)
        if (rawId === '-') expect(escaped).toBe('\\-')
        if (rawId.length > 0 && /^[0-9]/u.test(rawId)) {
          expect(escaped.startsWith(`\\${rawId.charCodeAt(0).toString(16)} `)).toBe(true)
        }
        if (rawId.length >= 2 && rawId[0] === '-' && /^[0-9]/u.test(rawId[1]!)) {
          expect(escaped.startsWith(`-\\${rawId.charCodeAt(1).toString(16)} `)).toBe(true)
        }
        if (rawId.includes('\0')) expect(escaped.includes('\uFFFD')).toBe(true)
      },
    })
  })

  it('keeps PageAutomation.told and maskedUrl within window caps, origin-preserving, secret-free, and surrogate-safe (022e5d3c7, 4c531a8d0, b90aeaaf8)', async () => {
    const seed = 0x022e_5d3c
    const rng = createRng(seed)
    const urlModes = ['normal', 'many-masks', 'straddle-origin'] as const

    for (let trial = 0; trial < 36; trial++) {
      const pin = String(rng.int(1000, 9999))
      const origin = `https://shop${rng.int(1, 9)}.example:${rng.int(3000, 8999)}`
      const max = rng.int(16, 48)
      const tidy: Tidy | undefined = rng.pick([undefined, 'words', 'line', 'title'] as const)
      const urlMode = trial < urlModes.length ? urlModes[trial]! : rng.pick(urlModes)
      const repeatCount = rng.int(80, 140)
      const secret = urlMode === 'straddle-origin' ? `${origin.slice(-5)}/secret` : pin
      const automation = await createTypedAutomation(`${origin}/checkout`, secret)
      try {
        // 1. `told`: when MASK (8 chars) is longer than `pin` (4 chars), an emoji right before `max`
        //    is pushed across the cut and must never be split into a lone surrogate (4c531a8d0).
        const padToEmoji = Math.max(0, max - MASK.length - 1)
        const textWithEmoji = `${secret}${'a'.repeat(padToEmoji)}😀tail`
        const toldEmoji = automation.told(textWithEmoji, max, tidy)
        expect(toldEmoji.length, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(max)
        expect(toldEmoji, `seed=${seed} trial=${trial}`).not.toMatch(BROKEN_SURROGATE_RE)
        expect(toldEmoji.includes(secret), `seed=${seed} trial=${trial}`).toBe(false)

        // Secret straddling the `max` cut must not leak any prefix of the secret.
        const straddlePad = 'b'.repeat(Math.max(0, max - 2))
        const toldStraddle = automation.told(`${straddlePad}${secret}after`, max, tidy)
        expect(toldStraddle.length, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(max)
        expect(toldStraddle, `seed=${seed} trial=${trial}`).not.toMatch(BROKEN_SURROGATE_RE)
        expect(toldStraddle.includes(secret.slice(0, 2)), `seed=${seed} trial=${trial}`).toBe(false)

        // 2. `maskedUrl`: always fits BROWSER_URL_MAX after URL encoding, keeps exact origin, and leaks no secret.
        const url = urlMode === 'straddle-origin'
          ? `${origin}/secret?next=1`
          : urlMode === 'many-masks'
            ? `${origin}/?q=${`${pin}/`.repeat(repeatCount)}`
            : `${origin}/done?pin=${pin}&host=${origin}`
        const masked = automation.maskedUrl(url)
        const safe = safeBrowserUrl(masked)
        expect(safe, `seed=${seed} trial=${trial} mode=${urlMode}`).not.toBeNull()
        expect(safe!.length, `seed=${seed} trial=${trial} mode=${urlMode}`).toBeLessThanOrEqual(BROWSER_URL_MAX)
        expect(new URL(safe!).origin, `seed=${seed} trial=${trial} mode=${urlMode}`).toBe(origin)
        expect(masked, `seed=${seed} trial=${trial} mode=${urlMode}`).not.toMatch(BROKEN_SURROGATE_RE)
        const afterOrigin = masked.slice(origin.length)
        expect(afterOrigin.includes(secret), `seed=${seed} trial=${trial} mode=${urlMode}`).toBe(false)
        if (urlMode === 'straddle-origin') {
          expect(masked, `seed=${seed} trial=${trial}`).toBe(`${origin}/${MASK}`)
        }
      } finally {
        automation.dispose()
      }
    }
  })

  it('masks picked element markup across tag splits, entities, attributes with >, and hidden blocks (a8911d879)', async () => {
    const seed = 0xa891_1d87
    const rng = createRng(seed)
    const modes = ['tag-split', 'spaced-boxes', 'entity', 'attr-gt', 'hidden-blocks'] as const

    for (let trial = 0; trial < 35; trial++) {
      const mode = trial < modes.length ? modes[trial]! : rng.pick(modes)
      const secret = mode === 'entity'
        ? `a&${rng.stringFrom(['b', 'c', 'd', '4', '8'], 2, 4)}>z`
        : mode === 'attr-gt'
          ? `${rng.stringFrom(['a', 'b', 'c'], 2, 3)}>${rng.stringFrom(['x', 'y', 'z'], 2, 3)}`
          : rng.stringFrom(['4', '8', '2', '1', 'p', 'w', 'k', 'm'], 4, 8)
      let html: string
      if (mode === 'tag-split') {
        const mid = Math.floor(secret.length / 2)
        html = `<p>Code ${secret.slice(0, mid)}<b>${secret.slice(mid)}</b> saved</p>`
      } else if (mode === 'spaced-boxes') {
        const boxes = [...secret].map(ch => `<span class="box">${ch}</span>`).join(' ')
        html = `<div>Your PIN ${boxes}</div>`
      } else if (mode === 'entity') {
        const encoded = secret.replace(/&/gu, '&amp;').replace(/>/gu, '&gt;')
        html = `<p>Key:&nbsp;${encoded}</p>`
      } else if (mode === 'attr-gt') {
        html = `<p title="${secret}">Visible</p>`
      } else {
        html = `<p><script>${secret}</script><style>${secret}</style><template>${secret}</template><!-- ${secret} -->Clean</p>`
      }

      const automation = await createTypedAutomation('https://shop.example/checkout', secret, (method, params) => {
        if (method === 'DOM.describeNode' && params.backendNodeId === 30) return { node: { nodeType: 1, localName: 'p', attributes: [] } }
        if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ role: { value: 'paragraph' }, name: { value: '' } }] }
        if (method === 'DOM.getBoxModel') return { model: { border: [0, 0, 10, 0, 10, 10, 0, 10] } }
        if (method === 'DOM.getOuterHTML') return { outerHTML: html }
        return undefined
      })
      try {
        const picked = await automation.pointed({ backendNodeId: 30 })
        expect(picked, `seed=${seed} trial=${trial} mode=${mode}`).not.toBeNull()
        const text = picked!.element.text
        expect(text, `seed=${seed} trial=${trial} mode=${mode}`).not.toMatch(BROKEN_SURROGATE_RE)
        expect(text.includes(secret), `seed=${seed} trial=${trial} mode=${mode}`).toBe(false)
        expect(text.replace(/\s+/gu, '').includes(secret.replace(/\s+/gu, '')), `seed=${seed} trial=${trial} mode=${mode}`).toBe(false)
        if (mode === 'tag-split' || mode === 'spaced-boxes') {
          // Tags or spaces splitting a secret must refuse all of the element's words as MASK (a8911d879).
          expect(text, `seed=${seed} trial=${trial} mode=${mode}`).toBe(MASK)
        } else if (mode === 'attr-gt') {
          expect(text, `seed=${seed} trial=${trial} mode=${mode}`).toBe('Visible')
        } else if (mode === 'hidden-blocks') {
          expect(text, `seed=${seed} trial=${trial} mode=${mode}`).toBe('Clean')
        } else {
          expect(text, `seed=${seed} trial=${trial} mode=${mode}`).toBe(`Key: ${MASK}`)
        }
      } finally {
        automation.dispose()
      }
    }
  })
})
