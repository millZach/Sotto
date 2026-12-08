// @vitest-environment jsdom
import type { ModsBridge } from '../../../../../src/shared/mods'
import type { ScheduledTasksBridge } from '../../../../../src/shared/scheduledTasks'
import { threadsStateFixture } from '../../../../fixtures/agentState'
import { phonesBridgeFixture } from '../../../../fixtures/renderer/hostBridges'
import { baseProps, isShown, onlyShown, settingsTab, settingsTablist } from '../../../../fixtures/renderer/settingsViewHarness'
import React from 'react'
import { i18n } from '@lingui/core'
import { generateMessageId } from '@lingui/message-utils/generateMessageId'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useOptionalAgents } from '../../../../../src/renderer/src/agents/AgentContext'
import { SettingsView } from '../../../../../src/renderer/src/features/settings/SettingsView'
import {
  findSettingControl, isSettingsSection, settingsIndex, settingsSectionHome, SETTINGS_PAGES, type SettingEntry, type SettingsSectionId,
} from '../../../../../src/renderer/src/features/settings/settingsPages'
import type { NotificationsBridge } from '../../../../../src/shared/desktopNotifications'
import type { MainActivityBridge, MainActivityState } from '../../../../../src/shared/mainActivity'
import type { OwnServersBridge } from '../../../../../src/shared/ownModelServers'
import type { PopupShortcutBridge } from '../../../../../src/shared/popup'
import type { SottoPlatform } from '../../../../../src/shared/platform'
import { agentContextFixture } from '../../../../fixtures/agentContext'

// Every Owl feature on, so every page and every setting shows; the stable test below turns them off.
const owl = vi.hoisted(() => ({ on: true }))
vi.mock('../../../../../src/renderer/src/state/owlFeature', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/renderer/src/state/owlFeature')>(),
  useOwlFeature: () => owl.on,
}))

afterEach(() => { owl.on = true; vi.unstubAllGlobals() })

/** Main answering for the panels that wait on it, Phones, Performance and Notifications, so their rows show as they do in the app. */
function withMain(): void {
  const activity: MainActivityState = { reading: { blockedShare: 0.03, longestFreezeMs: 90, freezesOver100ms: 0, bars: Array.from({ length: 60 }, () => 20), frozen: false }, recording: { phase: 'idle' }, noticeHidden: false }
  const mainActivity: MainActivityBridge = { read: vi.fn(async () => activity), command: vi.fn(async () => activity), onChanged: () => () => undefined }
  const notifications: NotificationsBridge = { test: vi.fn(async () => 'shown' as const), onOpened: () => () => undefined }
  // Your own model servers, with none saved: the group shows only with its bridge (ADR-0124).
  const ownServers: OwnServersBridge = { catalogue: vi.fn(async () => ({ entries: [], available: false })), chooseModels: vi.fn(), replaceKey: vi.fn(), list: vi.fn(async () => []), check: vi.fn(), add: vi.fn(), checkSaved: vi.fn(), remove: vi.fn() }
  // The popup's shortcut row (ADR-0181) shows only with its bridge.
  const popup: PopupShortcutBridge = { state: vi.fn(async () => ({ status: 'on' as const, chord: 'Alt+Shift+Space' })), onState: () => () => undefined,
    replace: vi.fn(async () => ({ ok: true as const })), onOpened: () => () => undefined }
  // Settings › Mods (ADR-0217) shows only with its bridge.
  const mods: ModsBridge = { list: vi.fn(async () => ({ mods: [] })), make: vi.fn(), openFolder: vi.fn(), reveal: vi.fn(), remove: vi.fn(),
    onChanged: () => () => undefined, onAllOff: () => () => undefined }
  // Settings › Scheduled tasks (ADR-0218) shows only with its bridge, here with no tasks yet.
  const scheduledTasks: ScheduledTasksBridge = { read: vi.fn(async () => ({ available: true, enabled: false, tasks: [], runs: [], playbooks: [], playbooksFolder: '',
    webhooks: { listening: false }, credentials: true })), command: vi.fn(async () => ({ ok: true as const })), onChanged: () => () => undefined }
  vi.stubGlobal('sotto', { ...window.sotto, phones: phonesBridgeFixture().bridge, mainActivity, notifications, ownServers, popup, mods, scheduledTasks })
}

function withAgents(): void {
  const state = threadsStateFixture({ cloneOverrides: false })
  vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, vi.fn(async () => state)))
}

/** The gates that are shut while every Owl feature is on. */
const OFF_WITH_EVERY_OWL = new Set<string>(['resume-after-restart', 'babysitting'])

const pageLabel = (id: string): string => SETTINGS_PAGES.find(page => page.id === id)!.label
const panelOf = (page: string): HTMLElement => document.getElementById(page === 'settings-appearance' ? 'settings-appearance-panel' : page)!

/** Every form control a page shows, outside dialogs and outside Appearance's preview (whose switches change only what it shows), by its element. */
function controlsOn(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>('[role="switch"], [role="radiogroup"], select, textarea, input:not([type="hidden"]):not([type="search"])')]
    .filter(control => !control.closest('[role="dialog"]') && !control.closest('.appearance-preview') && !control.closest('[role="radiogroup"]:not(:scope)'))
}

const nameOf = (control: HTMLElement): string => control.getAttribute('aria-label')
  ?? (control as HTMLInputElement).labels?.[0]?.textContent?.trim()
  ?? control.getAttribute('aria-labelledby')?.split(' ').map(id => document.getElementById(id)?.textContent?.trim()).join(' ')
  ?? control.outerHTML.slice(0, 80)

/** Scopes rail lookups to Settings' sidebar without running full-document dom-accessibility-api walks over hidden panels. */
function sidebar(): HTMLElement {
  const rail = document.querySelector<HTMLElement>('.settings-sidebar')
  if (!rail) throw new Error('Unable to find Settings sidebar (.settings-sidebar)')
  return rail
}
function findField(name = 'Find a setting'): HTMLElement {
  const matching = [...sidebar().querySelectorAll<HTMLElement>('input[type="search"]')].filter(input => input.getAttribute('aria-label') === name)
  return onlyShown(matching, `searchbox named "${name}" in Settings sidebar`)
}
function queryFoundList(name = 'Settings found'): HTMLElement | null {
  const matches = [...sidebar().querySelectorAll<HTMLElement>('ul')].filter(list => isShown(list) && list.getAttribute('aria-label') === name)
  if (matches.length > 1) throw new Error(`Expected at most one visible list named "${name}" in Settings sidebar, found ${matches.length}`)
  return matches[0] ?? null
}
function foundList(name = 'Settings found'): HTMLElement {
  const list = queryFoundList(name)
  if (!list) throw new Error(`No visible list named "${name}" in Settings sidebar`)
  return list
}
const panelForTab = (tab: HTMLElement): HTMLElement => document.getElementById(tab.getAttribute('aria-controls')!)!
/** Sets the Find a setting query in one change event (avoiding per-character full SettingsView re-renders) and optionally submits via Enter. */
async function submitFindQuery(user: ReturnType<typeof userEvent.setup>, field: HTMLElement, value: string): Promise<void> {
  field.focus()
  fireEvent.change(field, { target: { value } })
  await user.keyboard('{Enter}')
}

describe.each<SottoPlatform>(['win32', 'darwin', 'linux'])('Every setting is reachable on %s', platform => {
  it('names a control on its own page for every entry Find a setting offers, and offers an entry for every control', async () => {
    withAgents()
    withMain()
    render(<SettingsView {...baseProps({ platform })} />)
    await waitFor(() => expect(document.querySelector('.phones-name')).not.toBeNull())
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Tell me when main freezes', hidden: true })).toBeInTheDocument())
    const index = settingsIndex(platform)
    const resolved = new Map<SettingEntry, HTMLElement>()
    const missing: string[] = []
    for (const entry of index) {
      // What an Owl feature puts away while it is on: Restart stopped threads (ADR-0144) stands in Resume threads after a
      // restart's place and takes babysitting away. Stable reaches both (below).
      if (entry.gate !== undefined && OFF_WITH_EVERY_OWL.has(entry.gate)) continue
      const page = settingsSectionHome(entry.section).page
      // A setting that shows only in some states lands on its fallback until then.
      const control = findSettingControl(panelOf(page), entry.id) ?? (entry.fallback ? findSettingControl(panelOf(page), entry.fallback) : null)
      if (control) resolved.set(entry, control)
      else missing.push(`${entry.label} (${pageLabel(page)})`)
    }
    expect(missing.join('\n')).toBe('')

    // The other way round: a control no entry leads to could only be found by reading every page.
    const unreached: string[] = []
    for (const page of SETTINGS_PAGES) {
      for (const control of controlsOn(panelOf(page.id))) {
        // A control counts when the entry's control holds it, or opens the part of the page that does (Project defaults).
        const reaches = (found: HTMLElement): boolean => found === control || found.contains(control)
          || (found.hasAttribute('aria-controls') && document.getElementById(found.getAttribute('aria-controls')!)?.contains(control) === true)
        if (![...resolved.values()].some(reaches)) unreached.push(`${nameOf(control)} (${page.label})`)
      }
    }
    expect(unreached.join('\n')).toBe('')
  })
})

describe('Find a setting', () => {
  it('lists what matches with its page, opens the page on a press and puts focus on the setting', async () => {
    const user = userEvent.setup()
    withAgents()
    render(<SettingsView {...baseProps()} />)
    fireEvent.change(findField(), { target: { value: 'web links' } })
    // The pages give way to the matches while the field holds text.
    expect(document.querySelector('nav[aria-label="Settings sections"]')).not.toBeVisible()
    const found = foundList()
    expect(within(found).getAllByRole('button').map(button => button.textContent)).toEqual(['Web links in threadsThreads'])
    await user.click(within(found).getByRole('button', { name: /Web links in threads/u }))
    expect(settingsTab('Threads')).toHaveAttribute('aria-selected', 'true')
    expect(within(panelOf('settings-agents')).getByRole('radiogroup', { name: 'Web links in threads' })).toContainElement(document.activeElement as HTMLElement)
    expect(findField()).toHaveValue('')
    expect(settingsTablist()).toBeVisible()
  })

  it('works from the keyboard: Down into the matches, Up back to the field, Enter opens the first, Escape clears', async () => {
    const user = userEvent.setup()
    withAgents()
    render(<SettingsView {...baseProps()} />)
    const field = findField()
    field.focus()
    fireEvent.change(field, { target: { value: 'paste' } })
    const matches = within(foundList()).getAllByRole('button')
    expect(matches.map(button => button.textContent)).toEqual(['Paste delayDictation', 'Automatic pasteDictation'])
    expect(within(sidebar()).getByText('2 settings found')).toHaveAttribute('role', 'status')
    await user.keyboard('{ArrowDown}')
    expect(matches[0]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(matches[1]).toHaveFocus()
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(field).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(field).toHaveValue('')
    await submitFindQuery(user, field, 'merge method')
    expect(settingsTab('Git & worktrees')).toHaveAttribute('aria-selected', 'true')
    expect(within(panelOf('settings-git')).getByRole('combobox', { name: 'Default merge method' })).toHaveFocus()
  })

  it('opens 3D models, the page directly below Plugins, and puts focus on its heading', async () => {
    const user = userEvent.setup()
    withAgents()
    render(<SettingsView {...baseProps()} />)
    const tabs = [...settingsTablist().querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => tab.textContent)
    expect(tabs.indexOf('3D models')).toBe(tabs.indexOf('Plugins') + 1)
    await submitFindQuery(user, findField(), 'meshy glb')
    const tab = settingsTab('3D models')
    expect(tab).toHaveAttribute('aria-selected', 'true')
    expect(within(panelForTab(tab)).getByRole('heading', { level: 2, name: '3D models' })).toHaveFocus()
  })

  it('finds a setting by what the page says under it', () => {
    render(<SettingsView {...baseProps()} />)
    fireEvent.change(findField(), { target: { value: 'offline' } })
    expect(within(foundList()).getAllByRole('button').map(button => button.textContent)).toEqual(['AI formattingCleanup'])
  })

  it('matches the words in a row with no description of its own, such as Clear transcript history', () => {
    render(<SettingsView {...baseProps()} />)
    fireEvent.change(findField(), { target: { value: 'without changing' } })
    expect(within(foundList()).getAllByRole('button').map(button => button.textContent)).toContain('Clear transcript historyApplication')
  })

  it('leaves out a setting its page is not showing, such as the providers while the local host is off', () => {
    // No agent state: Providers shows only Loading providers, with no switch to land on.
    render(<SettingsView {...baseProps()} />)
    fireEvent.change(findField(), { target: { value: 'client updates' } })
    expect(within(sidebar()).getByText('No setting matches “client updates”.')).toBeVisible()
  })

  it('lands on a setting that shows only in some states, or where it will show until then', async () => {
    const user = userEvent.setup()
    const view = render(<SettingsView {...baseProps()} />)
    const field = findField()
    await submitFindQuery(user, field, 'custom instructions')
    expect(within(panelOf('settings-git')).getByRole('combobox', { name: 'Commit and pull request style' })).toHaveFocus()
    view.rerender(<SettingsView {...baseProps({ settings: { ...baseProps().settings, gitWritingStyle: 'custom' } })} />)
    await submitFindQuery(user, field, 'custom instructions')
    expect(within(panelOf('settings-git')).getByRole('textbox', { name: 'Custom instructions' })).toHaveFocus()
  })

  it('lands on the first computer’s projects folder when each computer has its own', () => {
    document.body.innerHTML = '<section id="root"><label>Default projects directory on this computer<input data-setting="projects-directory" aria-label="Default projects directory on this computer"></label><input data-setting="projects-directory" aria-label="Default projects directory on forge"></section>'
    const control = findSettingControl(document.getElementById('root')!, 'projects-directory')
    expect(control).toHaveAttribute('aria-label', 'Default projects directory on this computer')
    document.body.innerHTML = ''
  })

  it('finds a setting by the other words it goes by, and says so when nothing matches', () => {
    render(<SettingsView {...baseProps()} />)
    const field = findField()
    fireEvent.change(field, { target: { value: 'hotkey' } })
    expect(within(foundList()).getByRole('button', { name: /Dictation shortcuts/u })).toBeVisible()
    fireEvent.change(field, { target: { value: 'zebra' } })
    expect(within(sidebar()).getByText('No setting matches “zebra”.')).toBeVisible()
    expect(queryFoundList()).toBeNull()
  })

  it('offers only what the page shows: no Owl settings on stable, no dictation settings while dictation is off', () => {
    owl.on = false
    const stable = render(<SettingsView {...baseProps()} />)
    const stableField = findField()
    fireEvent.change(stableField, { target: { value: 'resume' } })
    expect(within(sidebar()).getByText('No setting matches “resume”.')).toBeVisible()
    // Babysitting stays on stable, where nothing has taken it away.
    fireEvent.change(stableField, { target: { value: 'babysit' } })
    expect(within(foundList()).getByRole('button', { name: /Let agents babysit pull requests/u })).toBeVisible()
    stable.unmount()
    owl.on = true
    render(<SettingsView {...baseProps({ settings: { ...baseProps().settings, dictationEnabled: false } })} />)
    fireEvent.change(findField(), { target: { value: 'paste' } })
    expect(within(sidebar()).getByText('No setting matches “paste”.')).toBeVisible()
  })

  it('finds Your own model servers only on Owl, where main gave the window its bridge, and opens Providers at the group', async () => {
    const user = userEvent.setup()
    withAgents()
    withMain()
    owl.on = false
    const stable = render(<SettingsView {...baseProps()} />)
    fireEvent.change(findField(), { target: { value: 'model servers' } })
    expect(within(sidebar()).getByText('No setting matches “model servers”.')).toBeVisible()
    stable.unmount()
    owl.on = true
    render(<SettingsView {...baseProps()} />)
    await waitFor(() => expect(document.getElementById('settings-providers')?.querySelector('.own-servers')).not.toBeNull())
    fireEvent.change(findField(), { target: { value: 'ollama' } })
    await user.click(within(foundList()).getByRole('button', { name: /APIs and your own model servers/u }))
    expect(settingsTab('Providers')).toHaveAttribute('aria-selected', 'true')
    expect(within(panelOf('settings-providers')).getByRole('button', { name: 'Add an API or server' })).toHaveFocus()
  })

  it('finds a setting by its translated name and still by its English one, and lands on the translated control', async () => {
    const user = userEvent.setup()
    // A stand-in translation of the names this needs; every other message shows in English.
    const translated = { Microphone: 'Mikrofon', Dictation: 'Diktat', 'Find a setting': 'Einstellung suchen', 'Settings found': 'Gefundene Einstellungen' }
    i18n.loadAndActivate({ locale: 'de', messages: Object.fromEntries(Object.entries(translated).map(([english, german]) => [generateMessageId(english), german])) })
    try {
      render(<SettingsView {...baseProps()} />)
      const field = findField('Einstellung suchen')
      field.focus()
      for (const typed of ['mikro', 'microphone']) {
        fireEvent.change(field, { target: { value: typed } })
        expect(within(foundList('Gefundene Einstellungen')).getAllByRole('button').map(button => button.textContent)[0]).toBe('MikrofonDiktat')
      }
      await user.keyboard('{Enter}')
      expect(within(panelOf('settings-capture')).getByRole('combobox', { name: 'Mikrofon' })).toHaveFocus()
    } finally {
      act(() => i18n.activate('en'))
    }
  })

  it('lands on a control its page still shows in English while the index shows a translated name', async () => {
    const user = userEvent.setup()
    withMain()
    // Only the index's name and its page are translated here; the switch keeps its English name, as a part of the page
    // another change has not translated yet would.
    const translated = { 'Tell me when main freezes': 'Melden, wenn main hängt', Performance: 'Leistung', 'Find a setting': 'Einstellung suchen', 'Settings found': 'Gefundene Einstellungen' }
    i18n.loadAndActivate({ locale: 'de', messages: Object.fromEntries(Object.entries(translated).map(([english, german]) => [generateMessageId(english), german])) })
    try {
      render(<SettingsView {...baseProps()} />)
      const control = await waitFor(() => { const found = document.querySelector<HTMLElement>('[data-setting="main-freeze-notice"]'); expect(found).not.toBeNull(); return found! })
      const field = findField('Einstellung suchen')
      field.focus()
      for (const typed of ['hängt', 'main freezes']) {
        fireEvent.change(field, { target: { value: typed } })
        expect(within(foundList('Gefundene Einstellungen')).getAllByRole('button').map(button => button.textContent)).toEqual(['Melden, wenn main hängtLeistung'])
      }
      await user.keyboard('{Enter}')
      expect(control).toHaveFocus()
    } finally {
      act(() => i18n.activate('en'))
    }
  })

  it('pulls focus to a found setting once, not on every later visit to its page', async () => {
    const user = userEvent.setup()
    render(<SettingsView {...baseProps()} />)
    await submitFindQuery(user, findField(), 'reduced motion')
    expect(within(panelOf('settings-appearance')).getByRole('combobox', { name: 'Reduced motion' })).toHaveFocus()
    settingsTab('Appearance').focus()
    await user.keyboard('{ArrowDown}{ArrowUp}')
    expect(settingsTab('Appearance')).toHaveFocus()
  })
})

/** Every section id Settings has answered to: the pages there were before October 22, 2026, and the Updates block. */
const OLD_SECTIONS = [
  ['settings-capture', 'Dictation'], ['settings-transcription', 'Dictation'], ['settings-formatting', 'Cleanup'], ['settings-providers', 'Providers'],
  ['settings-hosts', 'Hosts & phones'], ['settings-phones', 'Hosts & phones'], ['settings-cloud-iphone', 'Cloud iPhone'], ['settings-agents', 'Threads'],
  ['settings-watcher', 'Watcher'], ['settings-output', 'Dictation'], ['settings-appearance', 'Appearance'], ['settings-privacy', 'Application'],
  ['settings-updates', 'Application'], ['settings-git', 'Git & worktrees'], ['settings-performance', 'Performance'],
] as const

describe('Old section links', () => {
  it('opens every legacy section id on its page, where an element carries the id', () => {
    withAgents()
    const props = baseProps()
    const view = render(<SettingsView {...props} />)
    const originalScrollIntoView = Element.prototype.scrollIntoView
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    try {
      OLD_SECTIONS.forEach(([id, page], index) => {
        expect(isSettingsSection(id), id).toBe(true)
        // Always start from a different page so each section id proves it switches to its destination page.
        const away = page === 'Application' ? 'Dictation' : 'Application'
        act(() => { settingsTab(away).click() })
        expect(settingsTab(page), id).toHaveAttribute('aria-selected', 'false')
        scrolled.mockClear()
        view.rerender(<SettingsView {...props} openSection={{ section: id as SettingsSectionId, key: index + 1 }} />)
        const tab = settingsTab(page)
        expect(tab, id).toHaveAttribute('aria-selected', 'true')
        expect(tab.id, id).not.toBe('')
        const visible = panelForTab(tab)
        expect(visible, id).toHaveAttribute('role', 'tabpanel')
        expect(visible, id).toHaveAttribute('aria-labelledby', tab.id)
        expect(visible, id).toBeVisible()
        const target = document.getElementById(id)!
        expect(visible === target || visible.contains(target) || target.contains(visible), id).toBe(true)
        // A group further down the page is brought into view.
        if (settingsSectionHome(id as SettingsSectionId).group) expect(scrolled, id).toHaveBeenCalled()
      })
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
    }
  })

  it('opens a page again when the same section is asked for twice, and ignores an id it does not know', () => {
    const view = render(<SettingsView {...baseProps()} openSection={{ section: 'settings-git', key: 1 }} />)
    expect(settingsTab('Git & worktrees')).toHaveAttribute('aria-selected', 'true')
    act(() => { settingsTab('Cleanup').click() })
    view.rerender(<SettingsView {...baseProps()} openSection={{ section: 'settings-git', key: 2 }} />)
    expect(settingsTab('Git & worktrees')).toHaveAttribute('aria-selected', 'true')
    view.rerender(<SettingsView {...baseProps()} openSection={{ section: 'settings-nowhere' as SettingsSectionId, key: 3 }} />)
    expect(settingsTab('Git & worktrees')).toHaveAttribute('aria-selected', 'true')
    expect(isSettingsSection('settings-nowhere')).toBe(false)
  })

  it('falls back to the first page for a section whose page is hidden, such as Cleanup while dictation is off', () => {
    render(<SettingsView {...baseProps({ settings: { ...baseProps().settings, dictationEnabled: false } })} openSection={{ section: 'settings-formatting', key: 1 }} />)
    expect(settingsTab('Dictation')).toHaveAttribute('aria-selected', 'true')
  })
})
