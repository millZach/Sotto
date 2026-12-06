// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThemeEditorHost } from '../../../src/renderer/src/features/settings/themes/ThemeEditor'
import { closeThemeEditor } from '../../../src/renderer/src/features/settings/themes/themeEditorSession'
import { BUILT_IN_THEMES, resolveThemeFor } from '../../../src/shared/themes/library'
import { ThemeGallery } from '../../../src/renderer/src/features/settings/themes/ThemeGallery'
import { APPEARANCE_CACHE_KEY, applyAppearance, appearancePreview, readCachedAppearance, resolveAppearance } from '../../../src/renderer/src/state/appearance'
import { DEFAULT_SETTINGS, type SettingsPatch, type AppSettings } from '../../../src/shared/settings'
import { OMARCHY_THEME_ID, guardOmarchyColors, omarchySuccessText, omarchyThemeSchema, parseOmarchyTheme } from '../../../src/shared/themes/omarchy'
import fixtures from '../../fixtures/omarchy-themes.json'
import legacyCache from '../../fixtures/omarchy-theme-cache-v0070.json'
import { AppearancePreview } from '../../../src/renderer/src/features/settings/themes/AppearancePreview'

afterEach(() => { cleanup(); act(() => closeThemeEditor()); appearancePreview.reset(); vi.unstubAllGlobals(); localStorage.clear() })
function gallery(system: string, light = false) {
 const theme = parseOmarchyTheme(fixtures.themes[light ? 'catppuccin-latte' : 'tokyo-night'].rendered, light ? 'Catppuccin Latte' : 'Tokyo Night')
 const shown = { ...DEFAULT_SETTINGS, appearance: 'system' as const, lightTheme: OMARCHY_THEME_ID, darkTheme: OMARCHY_THEME_ID, omarchyTheme: theme }
 const onSelect = vi.fn()
 const result = render(<ThemeGallery shown={shown} resolved={theme.appearance} system={system} onChooseMode={vi.fn()} onSelect={onSelect} onRemove={vi.fn()} onExport={vi.fn()} onAddTheme={vi.fn()} />)
 // Both halves on one theme show one grid; these tests look at each half's own grid.
 fireEvent.click(screen.getByRole('switch', {name:'A different theme when dark'}))
 return { shown, theme, onSelect, result }
}

describe('Omarchy Appearance', () => {
 it.each(Object.entries(legacyCache.themes))('repairs the base-version %s cache before first paint', (_name, cached) => {
  vi.stubGlobal('sotto', { platform: 'linux' })
  const oldTheme = omarchyThemeSchema.parse(cached)
  localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, appearance: oldTheme.appearance, lightTheme: OMARCHY_THEME_ID, darkTheme: OMARCHY_THEME_ID, omarchyTheme: oldTheme }))
  const choice = readCachedAppearance()
  expect(choice.omarchyTheme?.colors).toEqual(guardOmarchyColors(oldTheme.colors, oldTheme.appearance))
  const root = document.createElement('html')
  expect(() => applyAppearance(choice, root, true, null)).not.toThrow()
  expect(root.dataset.themeId).toBe(OMARCHY_THEME_ID)
  expect(root.style.getPropertyValue('--tt-success')).toBe(omarchySuccessText(choice.omarchyTheme!.colors, oldTheme.appearance))
 })
 it('falls back before first paint when a cached Omarchy palette cannot read', () => {
  vi.stubGlobal('sotto', { platform: 'linux' })
  const oldTheme = omarchyThemeSchema.parse(legacyCache.themes.everforest)
  const colors = { ...oldTheme.colors, canvas: 'oklch(1 0 0)', text: 'oklch(1 0 0)' }
  localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, darkTheme: OMARCHY_THEME_ID, omarchyTheme: { ...oldTheme, colors } }))
  const root = document.createElement('html')
  expect(() => applyAppearance(readCachedAppearance(), root, true, null)).not.toThrow()
  expect(root.dataset.themeId).toBe(DEFAULT_SETTINGS.darkTheme)
  expect(root.style.getPropertyValue('--tt-success')).toBe('')
 })
 it.each(['win32', 'darwin'])('%s still ignores an old Omarchy cache before first paint', platform => {
  vi.stubGlobal('sotto', { platform })
  localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, darkTheme: OMARCHY_THEME_ID, omarchyTheme: legacyCache.themes.everforest }))
  const root = document.createElement('html')
  const choice = readCachedAppearance()
  expect(choice).not.toHaveProperty('omarchyTheme')
  applyAppearance(choice, root, true, null)
  expect(root.dataset.themeId).toBe(DEFAULT_SETTINGS.darkTheme)
  expect(root.style.getPropertyValue('--tt-success')).toBe('')
 })
 it.each(['matching', 'waiting', 'missing'] as const)('Create theme copies the painted half when Omarchy is %s', async state => {
  const runtime = parseOmarchyTheme(fixtures.themes['tokyo-night'].rendered, 'Tokyo Night')
  const resolved = state === 'matching' ? 'dark' : 'light'
  const shown: AppSettings = { ...DEFAULT_SETTINGS, appearance: resolved, lightTheme: OMARCHY_THEME_ID, darkTheme: OMARCHY_THEME_ID, omarchyTheme: state === 'missing' ? null : runtime }
  const painted = resolveThemeFor(shown, resolved).colors
  const save = vi.fn<(patch: SettingsPatch) => Promise<boolean>>(async () => true)
  render(<><ThemeGallery shown={shown} resolved={resolved} system="Linux" onChooseMode={vi.fn()} onSelect={vi.fn()} onRemove={vi.fn()} onExport={vi.fn()} onAddTheme={vi.fn()} /><ThemeEditorHost settings={shown} onSave={save} getSettings={() => shown} /></>)
  fireEvent.click(screen.getByRole('button', {name:'Create theme'}))
  const dialog = screen.getByRole('dialog', {name:'Create theme'})
  expect(appearancePreview.draft).toMatchObject({appearance: resolved, colors: painted})
  fireEvent.change(within(dialog).getByLabelText('Theme name'), {target:{value:'Copied palette'}})
  fireEvent.click(within(dialog).getByRole('button', {name:'Create theme'}))
  await waitFor(() => expect(save).toHaveBeenCalledOnce())
  expect(save.mock.calls[0]).toEqual([expect.objectContaining({
   [resolved === 'dark' ? 'darkTheme' : 'lightTheme']: 'copied-palette',
   customThemes: [expect.objectContaining({appearance: resolved, colors: painted})],
  })])
 })

 it.each(['Windows', 'macOS'])('%s has exactly the original six choices in each half', system => {
  gallery(system)
  for (const mode of ['Light', 'Dark']) {
   const group = within(screen.getByRole('radiogroup', {name:`${mode} theme`}))
   expect(group.getAllByRole('radio')).toHaveLength(BUILT_IN_THEMES.length)
   expect(group.queryByText('Omarchy')).toBeNull()
  }
 })
 it.each(['Windows', 'macOS'])('%s treats an existing imported omarchy id as an ordinary single-mode theme', system => {
  const custom = { ...parseOmarchyTheme(fixtures.themes['tokyo-night'].rendered), id: 'omarchy' }
  const shown = { ...DEFAULT_SETTINGS, customThemes: [custom] }
  render(<ThemeGallery shown={shown} resolved="dark" system={system} onChooseMode={vi.fn()} onSelect={vi.fn()} onRemove={vi.fn()} onExport={vi.fn()} onAddTheme={vi.fn()} />)
  fireEvent.click(screen.getByRole('switch', {name:'A different theme when dark'}))
  expect(within(screen.getByRole('radiogroup', {name:'Light theme'})).getAllByRole('radio')).toHaveLength(BUILT_IN_THEMES.length)
  const dark = within(screen.getByRole('radiogroup', {name:'Dark theme'}))
  expect(dark.getAllByRole('radio')).toHaveLength(BUILT_IN_THEMES.length + 1)
  expect(dark.getByRole('radio', {name:'Omarchy'})).toBeInTheDocument()
  expect(screen.queryByText(/Waits for/)).toBeNull()
 })
 it.each([true, false])('Linux keeps a custom omarchy choice distinct from the runtime entry with a file: %s', present => {
  const runtime = parseOmarchyTheme(fixtures.themes['tokyo-night'].rendered, 'Tokyo Night')
  const custom = { ...runtime, id: 'omarchy', label: 'My Omarchy' }
  const shown = { ...DEFAULT_SETTINGS, darkTheme: 'omarchy', customThemes: [custom], omarchyTheme: present ? runtime : null }
  const onSelect = vi.fn()
  render(<ThemeGallery shown={shown} resolved="dark" system="Linux" onChooseMode={vi.fn()} onSelect={onSelect} onRemove={vi.fn()} onExport={vi.fn()} onAddTheme={vi.fn()} />)
  const dark = within(screen.getByRole('radiogroup', {name:'Dark theme'}))
  expect(dark.getAllByRole('radio')).toHaveLength(BUILT_IN_THEMES.length + 2)
  expect(dark.getByRole('radio', {name:'My Omarchy'})).toHaveAttribute('aria-checked', 'true')
  const entry = dark.getByRole('radio', {name: present ? 'Omarchy Tokyo Night' : 'Omarchy Waits for a dark Omarchy theme'})
  expect(entry).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(entry)
  expect(onSelect).toHaveBeenLastCalledWith({darkTheme: OMARCHY_THEME_ID})
 })
 it('names the current theme, offers a waiting half, and keeps the designed keyboard path', () => {
  const { onSelect } = gallery('Linux')
  const dark = within(screen.getByRole('radiogroup', {name:'Dark theme'}))
  const omarchy = dark.getByRole('radio', {name:'Omarchy Tokyo Night'})
  expect(omarchy).toHaveAttribute('aria-checked','true')
  expect(screen.getByText('Waits for a light Omarchy theme')).toBeVisible()
  fireEvent.keyDown(omarchy, {key:'ArrowDown'})
  expect(onSelect).toHaveBeenLastCalledWith({darkTheme:'t3-code'})
  fireEvent.keyDown(dark.getByRole('radio', {name:'Sotto'}), {key:'Home'})
  expect(onSelect).toHaveBeenLastCalledWith({darkTheme:OMARCHY_THEME_ID})
  expect(omarchy).toHaveFocus()
 })
 it('repaints across Omarchy modes under Match Linux and preserves an explicit mode or palette', () => {
  const { shown, theme } = gallery('Linux', true)
  const root = document.createElement('div')
  expect(resolveAppearance('system',true,shown)).toBe('light')
  applyAppearance(appearancePreview.effective(shown), root,true,null)
  expect(root.dataset.themeId).toBe(OMARCHY_THEME_ID)
  expect(root.style.getPropertyValue('--theme-canvas')).toBe(theme.colors.canvas)
  applyAppearance({...shown,appearance:'dark'},root,true,null)
  expect(root.dataset.themeId).toBe('t3-code')
  expect(root.dataset.theme).toBe('dark')
  expect(resolveAppearance('system',true,{...shown,lightTheme:'t3-code'})).toBe('dark')
 })
 it('repairs the runtime green on its surfaces and restores stock tokens when switching away', () => {
  const theme = parseOmarchyTheme(fixtures.themes['catppuccin-latte'].rendered)
  const root = document.createElement('div')
  applyAppearance({...DEFAULT_SETTINGS, appearance:'light', lightTheme:OMARCHY_THEME_ID, omarchyTheme:theme}, root, false, null)
  expect(root.style.getPropertyValue('--tt-success')).toBe(omarchySuccessText(theme.colors, 'light'))
  applyAppearance({...DEFAULT_SETTINGS, appearance:'light'}, root, false, null)
  expect(root.style.getPropertyValue('--tt-success')).toBe('')
 })
 it('explains the same Omarchy mode that the live widget preview wears', () => {
  const theme = parseOmarchyTheme(fixtures.themes['catppuccin-latte'].rendered)
  const shown = { ...DEFAULT_SETTINGS, lightTheme:OMARCHY_THEME_ID, darkTheme:OMARCHY_THEME_ID, omarchyTheme:theme }
  render(<AppearancePreview shown={shown} systemDark={true} system="Linux" creature="sotto" showCreature={false} watcher={false} />)
  expect(screen.getByText('The widget follows the Omarchy theme’s mode.')).toBeVisible()
  expect(document.querySelector('[data-widget-mode]')).toHaveAttribute('data-widget-mode','light')
 })
})
