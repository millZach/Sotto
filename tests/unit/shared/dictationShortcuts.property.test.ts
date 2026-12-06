// @vitest-environment node
/**
 * Deterministic property tests for dictation shortcut canonicalization,
 * alias/formatting equivalence, keyboard-event chord building, and validation
 * across platforms (`src/shared/dictationShortcuts.ts`, `src/shared/accelerator.ts`).
 */
import { describe, expect, it } from 'vitest'
import { formatAccelerator, parseAccelerator } from '../../../src/shared/accelerator'
import {
  MAX_SHORTCUTS_PER_ROLE,
  canonicalChord,
  chordFromKeyboardEvent,
  chordNeedsListener,
  chordTokens,
  keyTokenFromCode,
  sameChord,
  standbyAllowed,
  startShortcut,
  validateChord,
  type ChordRefusal,
  type DictationShortcutSet,
  type ShortcutRole,
} from '../../../src/shared/dictationShortcuts'
import type { SottoPlatform } from '../../../src/shared/platform'
import { assertProperty, pickCoveringAll, type SeededRng } from './seededProperty'

const PLATFORMS: readonly SottoPlatform[] = ['darwin', 'win32', 'linux']

const PLATFORM_MODIFIERS: Readonly<Record<SottoPlatform, readonly string[]>> = {
  darwin: ['Fn', 'Control', 'Alt', 'Shift', 'CommandOrControl'],
  win32: ['CommandOrControl', 'Alt', 'Shift', 'Super'],
  linux: ['Super', 'CommandOrControl', 'Alt', 'Shift'],
}

const FOREIGN_MODIFIERS: Readonly<Record<SottoPlatform, readonly string[]>> = {
  darwin: ['Super'],
  win32: ['Fn', 'Control'],
  linux: ['Fn', 'Control'],
}

const VALID_KEYS: readonly string[] = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  'Space', 'Enter', 'Tab', 'Backspace', 'Delete', 'Up', 'Down', 'Left', 'Right',
  'Home', 'End', 'PageUp', 'PageDown', 'Escape',
]

const NON_F_KEYS: readonly string[] = ['A', 'K', 'Z', '0', '9', 'Space', 'Enter', 'Tab', 'Backspace', 'Delete', 'Up', 'Home']
const F_KEYS: readonly string[] = Array.from({ length: 24 }, (_, i) => `F${i + 1}`)

const WIN32_LINUX_ALIASES: Readonly<Record<string, readonly string[]>> = {
  CommandOrControl: ['CommandOrControl', 'CmdOrCtrl', 'Control', 'Ctrl'],
  Alt: ['Alt', 'Option'],
  Shift: ['Shift', 'shift'],
  Super: ['Super', 'Meta', 'Win', 'Windows'],
  Enter: ['Enter', 'Return'],
  Escape: ['Escape', 'Esc'],
}

const ALIASES: Readonly<Record<SottoPlatform, Readonly<Record<string, readonly string[]>>>> = {
  darwin: {
    CommandOrControl: ['CommandOrControl', 'CmdOrCtrl', 'Command', 'Cmd', 'Super', 'Meta', '⌘'],
    Control: ['Control', 'Ctrl', '⌃'],
    Alt: ['Alt', 'Option', '⌥'],
    Shift: ['Shift', '⇧'],
    Fn: ['Fn', 'fn'],
    Enter: ['Enter', 'Return'],
    Escape: ['Escape', 'Esc'],
  },
  win32: WIN32_LINUX_ALIASES,
  linux: WIN32_LINUX_ALIASES,
}

const RESERVED_BY_PLATFORM: Readonly<Record<SottoPlatform, readonly string[]>> = {
  darwin: ['CommandOrControl+Space', 'CommandOrControl+Tab', 'CommandOrControl+Q', 'CommandOrControl+Shift+3', 'CommandOrControl+Shift+4', 'CommandOrControl+Shift+5'],
  win32: ['Super+L', 'Alt+Tab', 'Alt+F4', 'Super', 'CommandOrControl+Alt+Delete'],
  linux: [],
}

function aliasToken(rng: SeededRng, token: string, platform: SottoPlatform): string {
  const pool = ALIASES[platform][token]
  const chosen = pool ? rng.pick(pool) : token
  return rng.bool(0.35) ? chosen.toLowerCase() : chosen
}

function aliasAndShuffleChord(rng: SeededRng, canonical: string, platform: SottoPlatform): string {
  const tokens = chordTokens(canonical).map(token => aliasToken(rng, token, platform))
  if (tokens.length > 0 && rng.bool(0.4)) tokens.push(rng.pick(tokens))
  const pad = rng.pick(['', ' ', '  '] as const)
  return rng.shuffle(tokens).join(`${pad}+${pad}`)
}

describe('dictationShortcuts property tests', () => {
  it('canonicalChord is permutation-invariant, duplicate-invariant, idempotent, and rejects foreign modifiers and multi-key inputs', () => {
    interface CanonicalCase {
      readonly platform: SottoPlatform
      readonly modifiers: readonly string[]
      readonly key: string | null
      readonly permuted: readonly string[]
      readonly foreignModifier: string
      readonly secondKey: string
    }

    assertProperty<CanonicalCase>({
      name: 'canonicalChord platform ordering, idempotence, and refusal invariants',
      seed: 0xca40_41ca,
      trials: 180,
      generate: (rng) => {
        const platform = rng.pick(PLATFORMS)
        const order = PLATFORM_MODIFIERS[platform]
        const modifiers = order.filter(() => rng.bool(0.45))
        const key = modifiers.length === 0 || rng.bool(0.75) ? rng.pick(VALID_KEYS) : null
        const base = key ? [...modifiers, key] : [...modifiers]
        const withDupes = rng.bool(0.5) && base.length > 0 ? [...base, rng.pick(base)] : base
        const otherKeys = VALID_KEYS.filter(k => k !== key)
        return {
          platform,
          modifiers,
          key,
          permuted: rng.shuffle(withDupes),
          foreignModifier: rng.pick(FOREIGN_MODIFIERS[platform]),
          secondKey: rng.pick(otherKeys),
        }
      },
      check: ({ platform, modifiers, key, permuted, foreignModifier, secondKey }) => {
        const expected = [...modifiers, ...(key ? [key] : [])].join('+')
        const actual = canonicalChord(permuted, platform)
        expect(actual).toBe(expected)

        // Idempotent when fed back through chordTokens.
        expect(canonicalChord(chordTokens(actual!), platform)).toBe(actual)

        // Foreign platform modifiers, empty arrays, unknown tokens, and two distinct keys are always refused.
        expect(canonicalChord([], platform)).toBeNull()
        expect(canonicalChord([...permuted, foreignModifier], platform)).toBeNull()
        expect(canonicalChord([...permuted, 'Insert'], platform)).toBeNull()
        if (key !== null) {
          expect(canonicalChord([...permuted, secondKey], platform)).toBeNull()
        }
      },
    })
  })

  it('sameChord is an equivalence relation invariant to aliases, casing, whitespace, duplicates, and formatAccelerator round-trips', () => {
    interface EquivCase {
      readonly platform: SottoPlatform
      readonly canonical: string
      readonly variantA: string
      readonly variantB: string
      readonly distinct: string
    }

    assertProperty<EquivCase>({
      name: 'sameChord equivalence and formatAccelerator/parseAccelerator round-trip',
      seed: 0x5a3e_c40d,
      trials: 180,
      generate: (rng) => {
        const platform = rng.pick(PLATFORMS)
        const mods = PLATFORM_MODIFIERS[platform]
        const chosenMods = rng.shuffle(mods).slice(0, rng.int(1, 3))
        const key = rng.pick(VALID_KEYS)
        const canonical = canonicalChord([...chosenMods, key], platform)!
        const otherKey = rng.pick(VALID_KEYS.filter(k => k !== key))
        const distinct = canonicalChord([...chosenMods, otherKey], platform)!
        return {
          platform,
          canonical,
          variantA: aliasAndShuffleChord(rng, canonical, platform),
          variantB: aliasAndShuffleChord(rng, canonical, platform),
          distinct,
        }
      },
      check: ({ platform, canonical, variantA, variantB, distinct }) => {
        // Reflexive, symmetric, transitive across aliased/permuted/duplicated variants.
        expect(sameChord(canonical, canonical, platform)).toBe(true)
        expect(sameChord(canonical, variantA, platform)).toBe(true)
        expect(sameChord(variantA, canonical, platform)).toBe(true)
        expect(sameChord(variantA, variantB, platform)).toBe(true)

        // Distinct chords never collapse.
        expect(sameChord(canonical, distinct, platform)).toBe(false)
        expect(sameChord(variantA, distinct, platform)).toBe(false)

        // Both editing and display formats preserve visible platform labels and round-trip through parseAccelerator back to the exact canonical chord.
        const editing = formatAccelerator(canonical, platform, 'editing')
        const display = formatAccelerator(canonical, platform, 'display')
        for (const formatted of [editing, display]) {
          expect(sameChord(canonical, formatted, platform)).toBe(true)
          expect(parseAccelerator(formatted, platform)).toBe(canonical)
        }
        const canonicalParts = chordTokens(canonical)
        if (platform === 'darwin') {
          if (canonicalParts.includes('CommandOrControl')) {
            expect(display).toContain('⌘')
            expect(editing).toContain('Command')
          }
          if (canonicalParts.includes('Alt')) {
            expect(display).toContain('⌥')
            expect(editing).toContain('Option')
          }
          if (canonicalParts.includes('Control')) {
            expect(display).toContain('⌃')
            expect(editing).toContain('Control')
          }
          if (canonicalParts.includes('Shift')) {
            expect(display).toContain('⇧')
            expect(editing).toContain('Shift')
          }
        } else if (platform === 'win32') {
          if (canonicalParts.includes('Super')) expect(display).toContain('Win')
          if (canonicalParts.includes('CommandOrControl')) expect(display).toContain('Ctrl')
        }
      },
    })
  })

  it('chordFromKeyboardEvent keeps held modifiers, replaces prior non-modifier key, avoids duplicates, and applies Linux layout symbol rules', () => {
    interface KeyEventSpec {
      readonly code: string
      readonly key: string
      readonly expected: Readonly<Record<SottoPlatform, string | null>>
    }

    interface KeyEventCase {
      readonly platform: SottoPlatform
      readonly events: readonly KeyEventSpec[]
      readonly linuxLetterCode: string
      readonly linuxLayoutKey: string
    }

    const CODE_POOL: readonly KeyEventSpec[] = [
      { code: 'ControlLeft', key: 'Control', expected: { darwin: 'Control', win32: 'CommandOrControl', linux: 'CommandOrControl' } },
      { code: 'ControlRight', key: 'Control', expected: { darwin: 'Control', win32: 'CommandOrControl', linux: 'CommandOrControl' } },
      { code: 'MetaLeft', key: 'Meta', expected: { darwin: 'CommandOrControl', win32: 'Super', linux: 'Super' } },
      { code: 'OSRight', key: 'Meta', expected: { darwin: 'CommandOrControl', win32: 'Super', linux: 'Super' } },
      { code: 'AltLeft', key: 'Alt', expected: { darwin: 'Alt', win32: 'Alt', linux: 'Alt' } },
      { code: 'ShiftLeft', key: 'Shift', expected: { darwin: 'Shift', win32: 'Shift', linux: 'Shift' } },
      { code: 'KeyA', key: 'a', expected: { darwin: 'A', win32: 'A', linux: 'A' } },
      { code: 'KeyQ', key: 'q', expected: { darwin: 'Q', win32: 'Q', linux: 'Q' } },
      { code: 'Digit5', key: '5', expected: { darwin: '5', win32: '5', linux: '5' } },
      { code: 'F9', key: 'F9', expected: { darwin: 'F9', win32: 'F9', linux: 'F9' } },
      { code: 'Space', key: ' ', expected: { darwin: 'Space', win32: 'Space', linux: 'Space' } },
      { code: 'ArrowUp', key: 'ArrowUp', expected: { darwin: 'Up', win32: 'Up', linux: 'Up' } },
      { code: 'Numpad1', key: '1', expected: { darwin: null, win32: null, linux: null } },
      { code: 'CapsLock', key: 'CapsLock', expected: { darwin: null, win32: null, linux: null } },
    ]

    assertProperty<KeyEventCase>({
      name: 'chordFromKeyboardEvent state invariants and Linux layout-key mapping',
      seed: 0x0e0e_1100,
      trials: 140,
      generate: (rng) => ({
        platform: rng.pick(PLATFORMS),
        events: Array.from({ length: rng.int(1, 8) }, () => rng.pick(CODE_POOL)),
        linuxLetterCode: `Key${rng.pick([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'])}`,
        linuxLayoutKey: rng.pick(['a', 'z', 'm', '9', 'é', 'Unidentified'] as const),
      }),
      check: ({ platform, events, linuxLetterCode, linuxLayoutKey }) => {
        const modSet = new Set(PLATFORM_MODIFIERS[platform])
        let held: string[] = []
        for (const event of events) {
          const prev = [...held]
          const expectedToken = event.expected[platform]
          const next = chordFromKeyboardEvent({ code: event.code, key: event.key }, held, platform)
          // Never mutates caller array.
          expect(held).toEqual(prev)
          expect(keyTokenFromCode(event.code, event.key, platform)).toBe(expectedToken)

          // Compute exact expected next chord independently of production implementation.
          let expectedNext: string[]
          if (expectedToken === null || prev.includes(expectedToken)) {
            expectedNext = prev
          } else if (modSet.has(expectedToken)) {
            expectedNext = [...prev, expectedToken]
          } else {
            expectedNext = [...prev.filter(token => modSet.has(token)), expectedToken]
          }
          expect(next).toEqual(expectedNext)
          held = next
        }

        // Linux binds the symbol typed in the first layout when alphanumeric, falling back to physical key otherwise.
        const linuxMapped = keyTokenFromCode(linuxLetterCode, linuxLayoutKey, 'linux')
        const expectedLinux = /^[a-z0-9]$/iu.test(linuxLayoutKey) ? linuxLayoutKey.toUpperCase() : linuxLetterCode.slice(3)
        expect(linuxMapped).toBe(expectedLinux)
        // macOS and Windows always use the physical code letter regardless of layout symbol.
        expect(keyTokenFromCode(linuxLetterCode, linuxLayoutKey, 'darwin')).toBe(linuxLetterCode.slice(3))
        expect(keyTokenFromCode(linuxLetterCode, linuxLayoutKey, 'win32')).toBe(linuxLetterCode.slice(3))
      },
    })
  })

  it('validateChord enforces every ChordRefusal rule, precedence, self-edit exception, bidirectional hold overlap, and standby/start helpers across all platforms', () => {
    const ALL_REFUSALS: readonly ChordRefusal[] = [
      'escape', 'plain-key', 'needs-key', 'lone-modifier', 'reserved', 'duplicate', 'overlap', 'too-many', 'hold-modifier',
    ]
    const seenRefusals = new Set<ChordRefusal>()

    interface ValidateCase {
      readonly platform: SottoPlatform
      readonly refusal: ChordRefusal
      readonly listener: boolean
      readonly safeMod: string
      readonly nonFKey: string
      readonly fKey: string
    }

    assertProperty<ValidateCase>({
      name: 'validateChord acceptance and all 9 refusal codes',
      seed: 0x0a11_da7e,
      trials: 160,
      generate: (rng) => {
        const refusal = pickCoveringAll(rng, ALL_REFUSALS, seenRefusals)
        const platform: SottoPlatform = refusal === 'hold-modifier'
          ? 'linux'
          : refusal === 'reserved' || refusal === 'overlap' || refusal === 'lone-modifier'
            ? rng.pick(['darwin', 'win32'] as const)
            : rng.pick(PLATFORMS)
        const nonShiftMods = PLATFORM_MODIFIERS[platform].filter(m => m !== 'Shift' && m !== 'Fn')
        return {
          platform,
          refusal,
          listener: rng.bool(),
          safeMod: rng.pick(nonShiftMods),
          nonFKey: rng.pick(NON_F_KEYS),
          fKey: rng.pick(F_KEYS),
        }
      },
      check: ({ platform, refusal, listener, safeMod, nonFKey, fKey }) => {
        const emptySet: DictationShortcutSet = { press: [], hold: [] }
        const validMain = canonicalChord([safeMod, 'Shift', 'K'], platform)!

        // A valid non-reserved press shortcut succeeds in main slot on every platform regardless of listener.
        expect(validateChord(validMain, { role: 'press', index: 0 }, emptySet, platform, { listener })).toEqual({ ok: true })
        // Standalone F-key is accepted on press (never rejected as plain-key) and on Linux hold.
        expect(validateChord(fKey, { role: 'press', index: 0 }, emptySet, platform, { listener })).toEqual({ ok: true })
        if (platform === 'linux') {
          expect(validateChord(fKey, { role: 'hold', index: null }, emptySet, 'linux', { listener })).toEqual({ ok: true })
        }
        // Editing the exact slot holding a chord never flags itself as a duplicate.
        expect(validateChord(validMain, { role: 'press', index: 0 }, { press: [validMain], hold: [] }, platform, { listener })).toEqual({ ok: true })

        const expectRefusal = (
          chord: string,
          target: { role: ShortcutRole; index: number | null },
          set: DictationShortcutSet,
          opts: { listener: boolean },
          expectedCode: ChordRefusal,
        ): void => {
          const result = validateChord(chord, target, set, platform, opts)
          expect(result.ok, `expected ${expectedCode} for ${chord} on ${platform}`).toBe(false)
          if (!result.ok) expect(result.code).toBe(expectedCode)
        }

        switch (refusal) {
          case 'escape':
            expectRefusal(`${safeMod}+Esc`, { role: 'press', index: 0 }, emptySet, { listener }, 'escape')
            break
          case 'plain-key':
            expectRefusal(nonFKey, { role: 'press', index: 0 }, emptySet, { listener }, 'plain-key')
            expectRefusal(`Shift+${nonFKey}`, { role: 'press', index: 0 }, emptySet, { listener }, 'plain-key')
            break
          case 'needs-key':
            expectRefusal('', { role: 'press', index: 0 }, emptySet, { listener }, 'needs-key')
            if (platform !== 'linux') {
              // Main slot rejects listener-only chords (modifier-only) even when listener is available.
              const modOnly = platform === 'darwin' ? 'Control+Alt' : 'CommandOrControl+Super'
              expectRefusal(modOnly, { role: 'press', index: 0 }, emptySet, { listener: true }, 'needs-key')
              expectRefusal(modOnly, { role: 'press', index: null }, { press: [validMain], hold: [] }, { listener: false }, 'needs-key')
            } else {
              expectRefusal('Super+Shift', { role: 'press', index: null }, { press: [validMain], hold: [] }, { listener: true }, 'needs-key')
            }
            break
          case 'lone-modifier':
            expectRefusal('Shift+Shift', { role: 'press', index: null }, { press: [validMain], hold: [] }, { listener: true }, 'lone-modifier')
            break
          case 'reserved': {
            const reservedList = RESERVED_BY_PLATFORM[platform]
            for (const reserved of reservedList) {
              // For win32 'Super', test on an extra press slot with listener:true so it reaches reserved BEFORE lone-modifier.
              const target = reserved === 'Super'
                ? { role: 'press' as const, index: null }
                : { role: 'press' as const, index: 0 }
              const set = reserved === 'Super' ? { press: [validMain], hold: [] } : emptySet
              expectRefusal(reserved, target, set, { listener: true }, 'reserved')
            }
            break
          }
          case 'duplicate': {
            const aliased = platform === 'darwin' ? 'Shift+Cmd+k' : 'shift+ctrl+k'
            const existing = canonicalChord(['CommandOrControl', 'Shift', 'K'], platform)!
            expectRefusal(aliased, { role: 'press', index: null }, { press: [existing], hold: [] }, { listener: true }, 'duplicate')
            break
          }
          case 'overlap': {
            const holdPair = platform === 'darwin' ? 'Control+Alt' : 'CommandOrControl+Super'
            const longerPress = `${holdPair}+Space`
            const disjointHold = platform === 'darwin' ? 'Control+Shift' : 'CommandOrControl+Shift'
            // Strictly larger than `disjointHold` (3 tokens vs 2) without containing all of its modifiers,
            // so a size-only subset check falsely flags overlap.
            const disjointPress = platform === 'darwin' ? 'Alt+CommandOrControl+K' : 'Alt+Super+K'
            // Direction 1: adding a longer press chord when hold already holds its proper modifier subset.
            expectRefusal(longerPress, { role: 'press', index: null }, { press: [validMain], hold: [holdPair] }, { listener: true }, 'overlap')
            // Direction 2: adding a modifier-only hold chord that is a proper subset of an existing press chord.
            expectRefusal(holdPair, { role: 'hold', index: null }, { press: [longerPress], hold: [] }, { listener: true }, 'overlap')
            // Non-overlap controls: disjoint modifier hold does not overlap a same-sized/longer press chord,
            // and a press-only modifier chord does not overlap a longer press chord.
            expect(validateChord(disjointPress, { role: 'press', index: null }, { press: [validMain], hold: [disjointHold] }, platform, { listener: true })).toEqual({ ok: true })
            expect(validateChord(disjointHold, { role: 'hold', index: null }, { press: [disjointPress], hold: [] }, platform, { listener: true })).toEqual({ ok: true })
            if (platform === 'darwin') {
              expect(validateChord('Fn+Space', { role: 'press', index: null }, { press: [validMain, 'Fn'], hold: [] }, 'darwin', { listener: true })).toEqual({ ok: true })
            }
            break
          }
          case 'too-many': {
            const fullRow = Array.from({ length: MAX_SHORTCUTS_PER_ROLE }, (_, i) => canonicalChord([safeMod, `F${i + 1}`], platform)!)
            expectRefusal(validMain, { role: 'press', index: null }, { press: fullRow, hold: [] }, { listener }, 'too-many')
            // Row-cap check runs before duplicate detection when adding to a full row.
            expectRefusal(fullRow[0]!, { role: 'press', index: null }, { press: fullRow, hold: [] }, { listener }, 'too-many')
            break
          }
          case 'hold-modifier':
            expectRefusal('Super+F9', { role: 'hold', index: null }, emptySet, { listener }, 'hold-modifier')
            break
        }
      },
    })
    expect(seenRefusals.size).toBe(ALL_REFUSALS.length)

    // Standby and startShortcut helpers.
    expect(standbyAllowed(['CommandOrControl+Shift+Space'])).toBe(false)
    expect(standbyAllowed(['CommandOrControl+Shift+Space', 'Fn', 'Control+Alt'])).toBe(true)
    expect(standbyAllowed(['CommandOrControl+Shift+Space', 'Fn', 'Alt+K'])).toBe(false)
    expect(chordNeedsListener('Fn+Space', 'press')).toBe(true)
    expect(startShortcut({ hotkey: 'Ctrl+Space', hotkeyStandby: false, pressShortcuts: ['Fn'] })).toBe('Ctrl+Space')
    expect(startShortcut({ hotkey: 'Ctrl+Space', hotkeyStandby: true, pressShortcuts: ['Fn'] })).toBe('Fn')
    expect(startShortcut({ hotkey: 'Ctrl+Space', hotkeyStandby: true, pressShortcuts: [] })).toBe('Ctrl+Space')
  })
})
