// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  APPEARANCE_CACHE_KEY,
  AppearancePreview,
  THEME_PREVIEW_ID,
  applyAppearance,
  readCachedAppearance,
  resolveAppearance,
  systemPrefersDark,
  type AppearanceChoice,
} from '../../../src/renderer/src/state/appearance'
import { DEFAULT_SETTINGS } from '../../../src/shared/settings'
import { APP_ICON_BRAND_ATTRIBUTE } from '../../../src/shared/themeBranding'
import { createVividThemeColors } from '../../../src/shared/themes/engine'
import { DEFAULT_THEME_ID, parseThemeFile, type ThemeDefinition } from '../../../src/shared/themes/library'

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

const base: AppearanceChoice = {
  appearance: 'dark',
  lightTheme: 'graphite',
  darkTheme: 'graphite',
  appearanceContrast: 100,
  effortColor: 'ember',
  customThemes: [],
}

function aurora(): ThemeDefinition {
  return parseThemeFile({ version: 1, name: 'Aurora', appearance: 'dark', colors: createVividThemeColors('dark', '#101820', '#e0a040') })
}

describe('main-window appearance', () => {
  it('resolves System from the scheme and treats an unknowable scheme as the dark default', () => {
    expect(resolveAppearance('system', true)).toBe('dark')
    expect(resolveAppearance('system', false)).toBe('light')
    expect(resolveAppearance('light', true)).toBe('light')
    expect(systemPrefersDark(undefined)).toBe(true)
    expect(systemPrefersDark({ matchMedia: (() => ({ matches: false })) as unknown as Window['matchMedia'] })).toBe(false)
  })

  it('paints the theme that owns the resolved half, as canonical colours only', () => {
    const root = document.createElement('html')
    const custom = aurora()
    const choice: AppearanceChoice = { ...base, appearance: 'system', lightTheme: 'fern', darkTheme: custom.id, customThemes: [custom] }

    expect(applyAppearance(choice, root, true)).toBe('dark')
    expect(root.dataset.themeId).toBe(custom.id)
    expect(root.style.getPropertyValue('--theme-canvas')).toBe(custom.colors.canvas)

    // The system turning light hands the root to the independent light half.
    expect(applyAppearance(choice, root, false)).toBe('light')
    expect(root.dataset.themeId).toBe('fern')
    expect(root.style.getPropertyValue('--theme-canvas')).toMatch(/^oklch\(/u)
    expect(root.style.getPropertyValue('--theme-canvas')).not.toBe(custom.colors.canvas)
  })

  it('asks for the app icon brand only while the default theme paints', () => {
    const root = document.createElement('html')
    applyAppearance({ ...base, darkTheme: DEFAULT_THEME_ID }, root, true)
    expect(root.dataset.brand).toBe(APP_ICON_BRAND_ATTRIBUTE)

    applyAppearance(base, root, true)
    expect(root.dataset.brand).toBeUndefined()

    // A draft is its own palette, never the default one, so the mark follows the draft instead of the icon.
    applyAppearance({ ...base, darkTheme: DEFAULT_THEME_ID }, root, true, { appearance: 'dark', colors: aurora().colors })
    expect(root.dataset.themeId).toBe(THEME_PREVIEW_ID)
    expect(root.dataset.brand).toBeUndefined()
  })

  it('writes the contrast strength, clamped to its steps', () => {
    const root = document.createElement('html')
    applyAppearance({ ...base, appearanceContrast: 150 }, root, true)
    expect(root.style.getPropertyValue('--theme-contrast-base')).toBe('100%')
    expect(root.style.getPropertyValue('--theme-contrast-boost')).toBe('50%')
    expect(root.style.getPropertyValue('--theme-contrast-border-boost')).toBe('12.5%')

    applyAppearance({ ...base, appearanceContrast: 51 }, root, true)
    expect(root.style.getPropertyValue('--theme-contrast-base')).toBe('50%')
    expect(root.style.getPropertyValue('--theme-contrast-boost')).toBe('0%')
  })

  it('puts the effort colourway on the root as an attribute, and an unknown one falls back to Ember', () => {
    const root = document.createElement('html')
    applyAppearance({ ...base, effortColor: 'cyberpunk' }, root, true)
    expect(root.dataset.effortColor).toBe('cyberpunk')
    expect(readCachedAppearance().effortColor).toBe('cyberpunk')
    applyAppearance({ ...base, effortColor: 'neon' as AppearanceChoice['effortColor'] }, root, true)
    expect(root.dataset.effortColor).toBe('ember')
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...base, effortColor: 'neon' }))
    expect(readCachedAppearance().effortColor).toBe('ember')
  })

  it('never writes a colour that is not canonical, so an injected value cannot reach the style', () => {
    const root = document.createElement('html')
    const hostile = { ...aurora(), colors: { ...aurora().colors, canvas: 'red; background: url(https://example.com/x)' } }
    applyAppearance({ ...base, darkTheme: hostile.id, customThemes: [hostile] }, root, true)
    // The bad role is skipped (the stylesheet's colour stays); the valid roles still paint.
    expect(root.style.cssText).not.toContain('url(')
    expect(root.style.getPropertyValue('--theme-canvas')).toBe('')
    expect(root.style.getPropertyValue('--theme-text')).toMatch(/^oklch\(/u)
  })

  it('paints an editor draft over the saved theme without caching it, and the saved look returns without it', () => {
    const root = document.createElement('html')
    const draftColors = createVividThemeColors('light', '#fff8f0', '#c03060')
    applyAppearance(base, root, true)
    const saved = root.style.getPropertyValue('--theme-canvas')

    expect(applyAppearance(base, root, true, { appearance: 'light', colors: draftColors })).toBe('light')
    expect(root.dataset.themeId).toBe(THEME_PREVIEW_ID)
    expect(root.style.getPropertyValue('--theme-canvas')).toBe(draftColors.canvas)
    expect(readCachedAppearance().darkTheme).toBe('graphite')

    applyAppearance(base, root, true, null)
    expect(root.dataset.theme).toBe('dark')
    expect(root.dataset.themeId).toBe('graphite')
    expect(root.style.getPropertyValue('--theme-canvas')).toBe(saved)
  })

  it('suppresses transitions only when the painted mode or theme changes, for two frames', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    const root = document.createElement('html')

    applyAppearance(base, root, true)
    expect(root.dataset.themeSwitching).toBeUndefined()
    applyAppearance({ ...base, appearanceContrast: 120 }, root, true)
    expect(root.dataset.themeSwitching).toBeUndefined()

    applyAppearance({ ...base, darkTheme: 'citrine' }, root, true)
    expect(root.dataset.themeSwitching).toBe('')
    frames.shift()!(0)
    expect(root.dataset.themeSwitching).toBe('')
    frames.shift()!(0)
    expect(root.dataset.themeSwitching).toBeUndefined()
  })

  it('paints a first frame cached on Linen, Nocturne or Tropic in Clay, Graphite or Fern', () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ appearance: 'light', lightTheme: 'linen', darkTheme: 'nocturne' }))
    expect(readCachedAppearance()).toMatchObject({ lightTheme: 'clay', darkTheme: 'graphite' })
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ appearance: 'dark', lightTheme: 'tropic', darkTheme: 'tropic' }))
    expect(readCachedAppearance()).toMatchObject({ lightTheme: 'fern', darkTheme: 'fern' })
  })

  it('caches the applied look with only the selected custom themes, and validates the cache like settings', () => {
    const root = document.createElement('html')
    const custom = aurora()
    const unused = parseThemeFile({ version: 1, name: 'Unused', appearance: 'light', colors: { canvas: '#ffffff' } })
    applyAppearance({ ...base, appearance: 'system', darkTheme: custom.id, appearanceContrast: 120, customThemes: [custom, unused] }, root, true)
    const cached = readCachedAppearance()
    expect(cached).toMatchObject({ appearance: 'system', lightTheme: 'graphite', darkTheme: custom.id, appearanceContrast: 120 })
    expect(cached.customThemes.map(theme => theme.id)).toEqual([custom.id])

    // A cache that cannot be trusted comes back as the shipped defaults, not as the chosen halves.
    const restored = { ...base, appearance: DEFAULT_SETTINGS.appearance, lightTheme: DEFAULT_SETTINGS.lightTheme, darkTheme: DEFAULT_SETTINGS.darkTheme }
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ appearance: 'sepia', lightTheme: 'missing', darkTheme: 42, appearanceContrast: 999, customThemes: [{ id: 'x' }] }))
    expect(readCachedAppearance()).toEqual({ ...restored, appearanceContrast: 200 })
    localStorage.setItem(APPEARANCE_CACHE_KEY, '{not json')
    expect(readCachedAppearance()).toEqual(restored)
  })

  it('reads a cache saved with the retired glass and window transparency choices without them (ADR-0084)', () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...base, glassOpacity: 45, frostedWindow: true, frostSeeThrough: 70 }))
    const cached = readCachedAppearance()
    expect(cached).toEqual(base)
    const root = document.createElement('html')
    applyAppearance(cached, root, true)
    expect(root.getAttributeNames()).not.toContain('data-frost')
    expect(root.getAttribute('style')).not.toMatch(/glass|frost/u)
  })

  it('keeps each field of the newest pending choice, settles only matching saves, and drops a saved choice once settings catch up', () => {
    const preview = new AppearancePreview()
    const persisted = { ...DEFAULT_SETTINGS }
    const light = preview.choose({ appearance: 'light' })
    const citrine = preview.choose({ lightTheme: 'citrine' })
    expect(preview.effective(persisted)).toMatchObject({ appearance: 'light', lightTheme: 'citrine', darkTheme: DEFAULT_SETTINGS.darkTheme })

    // An older theme choice is superseded before its save answers.
    const fern = preview.choose({ lightTheme: 'fern' })
    preview.settle(citrine, false, persisted)
    expect(preview.effective(persisted)).toMatchObject({ appearance: 'light', lightTheme: 'fern' })

    preview.settle(light, true, persisted)
    const caughtUp = { ...persisted, appearance: 'light' as const }
    expect(preview.effective(caughtUp)).toMatchObject({ appearance: 'light', lightTheme: 'fern' })

    preview.settle(fern, false, caughtUp)
    expect(preview.effective(caughtUp)).toMatchObject({ appearance: 'light', lightTheme: DEFAULT_SETTINGS.lightTheme })
  })

  it('previews a draft separately from pending choices, and a reset clears both', () => {
    const preview = new AppearancePreview()
    const listener = vi.fn()
    const unsubscribe = preview.subscribe(listener)
    const sequence = preview.choose({ appearanceContrast: 155 })
    const draft = { appearance: 'dark' as const, colors: createVividThemeColors('dark', '#000000', '#ffffff') }
    preview.setDraft(draft)
    preview.setDraft(draft)
    expect(preview.draft).toBe(draft)
    preview.settle(sequence, true, DEFAULT_SETTINGS)
    preview.settle(sequence + 10, true, DEFAULT_SETTINGS)
    expect(listener).toHaveBeenCalledTimes(3)
    preview.reset()
    expect(preview.draft).toBeNull()
    expect(preview.effective(DEFAULT_SETTINGS).appearanceContrast).toBe(100)
    unsubscribe()
    preview.setDraft(null)
    expect(listener).toHaveBeenCalledTimes(4)
  })
})
