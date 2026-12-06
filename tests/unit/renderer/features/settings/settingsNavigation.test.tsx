// @vitest-environment jsdom
import { threadsStateFixture } from '../../../../fixtures/agentState'
import { baseProps, copy, deferred, selectCategory, settingsTab } from '../../../../fixtures/renderer/settingsViewHarness'
import React from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { useOptionalAgents } from '../../../../../src/renderer/src/agents/AgentContext'
import { SettingsView } from '../../../../../src/renderer/src/features/settings/SettingsView'
import { defaultAgentConfiguration, type AgentState } from '../../../../../src/shared/agents'
import { DEFAULT_SETTINGS, parseSettings } from '../../../../../src/shared/settings'
import { agentContextFixture } from '../../../../fixtures/agentContext'

describe('SettingsView', () => {
  it('turns letting agents babysit pull requests off with the pull request settings, saying what each value does (ADR-0061)', async () => {
    const user = userEvent.setup()
    const update = vi.fn(async () => true)
    const view = render(<SettingsView {...baseProps({ onUpdateSettings: update })} />)
    await selectCategory('Git & worktrees')

    const toggle = screen.getByRole('switch', { name: 'Let agents babysit pull requests' })
    expect(toggle).toBeChecked()
    expect(toggle).toHaveAccessibleDescription('An agent can hand its pull request to Sotto, which wakes the thread when the pull request needs it.')
    // It sits with what happens when a pull request is made or merged, after Auto-settle merged threads.
    const switches = screen.getAllByRole('switch').map(item => item.getAttribute('aria-label'))
    expect(switches.indexOf('Let agents babysit pull requests')).toBe(switches.indexOf('Auto-settle merged threads') + 1)
    await user.click(toggle)
    expect(update).toHaveBeenCalledWith({ babysitPullRequests: false })

    view.rerender(<SettingsView {...baseProps({ onUpdateSettings: update, settings: { ...DEFAULT_SETTINGS, onboardingComplete: true, babysitPullRequests: false } })} />)
    expect(screen.getByRole('switch', { name: 'Let agents babysit pull requests' })).toHaveAccessibleDescription(
      'Agents can’t start babysitting, and Sotto stops any they started. You can still babysit one yourself.')
  })

  it('exposes exactly one category at a time with keyboard navigation into its controls', async () => {
    const user = userEvent.setup()
    render(<SettingsView {...baseProps()} />)
    const categories = ['Dictation', 'Cleanup', 'Threads', 'Keyboard', 'Git & worktrees', 'Providers', 'Hosts & phones', 'Cloud iPhone', 'Appearance', 'Application']
    for (const name of categories) {
      await selectCategory(name)
      expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
      const panel = screen.getByRole('tabpanel', { name })
      expect(panel).toBeVisible()
      expect(settingsTab(name)).toHaveAttribute('aria-selected', 'true')
      // The sidebar foot's room switch is a tablist of its own, so the count is scoped to the sections.
      expect(within(screen.getByRole('tablist', { name: 'Settings sections' })).getAllByRole('tab', { selected: true })).toHaveLength(1)
      expect(screen.getAllByRole('tabpanel', { hidden: true })).toHaveLength(categories.length)
    }
    settingsTab('Application').focus()
    await user.keyboard('{Home}')
    expect(settingsTab('Dictation')).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(settingsTab('Cleanup')).toHaveFocus()
    // The column continues into the sidebar foot (the room switch, then the page links) before the room itself.
    await user.tab()
    expect(screen.getByRole('tablist', { name: 'Page' })).toContainElement(document.activeElement as HTMLElement)
    for (const name of ['Settings', 'Help']) {
      await user.tab()
      expect(screen.getByRole('link', { name })).toHaveFocus()
    }
    await user.tab()
    expect(screen.getByRole('tabpanel', { name: 'Cleanup' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('switch', { name: 'AI formatting' })).toHaveFocus()
    expect(screen.queryByRole('group', { name: 'Press to start and stop' })).not.toBeInTheDocument()
    settingsTab('Cleanup').focus()
    await user.keyboard('{End}')
    expect(settingsTab('Application')).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(settingsTab('Appearance')).toHaveFocus()
  })

  it('preserves invalid numeric drafts and their validation when returning to a category', async () => {
    const user = userEvent.setup()
    const update = vi.fn(async () => true)
    render(<SettingsView {...baseProps({ onUpdateSettings: update })} />)
    await selectCategory('Dictation')
    await user.clear(screen.getByRole('textbox', { name: 'Paste delay' }))
    await user.type(screen.getByRole('textbox', { name: 'Paste delay' }), '49')
    await selectCategory('Cleanup')
    expect(screen.queryByRole('textbox', { name: 'Paste delay' })).not.toBeInTheDocument()
    await selectCategory('Dictation')
    expect(screen.getByRole('textbox', { name: 'Paste delay' })).toHaveValue('49')
    expect(screen.getByText('Enter a whole number between 50 and 1000.')).toBeVisible()
    expect(update).not.toHaveBeenCalled()
  })

  it('reports a pending save failure after navigation and restores the authoritative value on return', async () => {
    const user = userEvent.setup()
    const pending = deferred<boolean>()
    const props = baseProps({ onUpdateSettings: vi.fn(() => pending.promise) })
    render(<SettingsView {...props} />)
    await selectCategory('Dictation')
    await user.clear(screen.getByRole('textbox', { name: 'Paste delay' }))
    await user.type(screen.getByRole('textbox', { name: 'Paste delay' }), '300')
    await selectCategory('Cleanup')
    expect(props.onUpdateSettings).toHaveBeenCalledWith({ pasteDelayMs: 300 })
    pending.resolve(false)
    expect(await screen.findByRole('alert')).toHaveTextContent('That setting could not be saved. Your previous setting is still active.')
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.getByRole('tabpanel', { name: 'Cleanup' })).toBeVisible()
    await selectCategory('Dictation')
    expect(screen.getByRole('textbox', { name: 'Paste delay' })).toHaveValue(String(props.settings.pasteDelayMs))
  })

  it('makes the complete field matrix available through its categories', async () => {
    render(<div><SettingsView {...baseProps()} /></div>)
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Microphone' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Change shortcut, Ctrl Shift Space' })).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Sound cues' })).toBeVisible()
    expect(screen.getByRole('slider', { name: 'Recording limit' })).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Show floating widget when idle' })).toBeChecked()
    expect(screen.getByRole('heading', { level: 3, name: 'Parakeet v3' })).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Whitespace formatting' })).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Automatic clipboard copy' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Automatic clipboard copy' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Automatic paste' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Paste delay' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Success message duration' })).toBeVisible()
    await selectCategory('Appearance')
    expect(screen.getByRole('combobox', { name: 'Reduced motion' })).toBeVisible()
    await selectCategory('Application')
    for (const name of [copy.settingsLaunchAtStartupLabel, 'Start minimized', 'Keep local history']) {
      expect(screen.getByRole('switch', { name })).toBeVisible()
    }
    expect(screen.getByRole('combobox', { name: 'History retention' })).toBeVisible()
  })

})

it('runs the pages in four runs, dictation, threads, connections and the app, and keeps new-thread defaults inline', async () => {
    const capabilities = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }
    const state: AgentState = threadsStateFixture({ cloneOverrides: false,
    configuration: { ...defaultAgentConfiguration(), reasoning: 'claude' },
    host: { connected: false, name: 'Providers', version: '', capabilities, projects: [], models: [], threads: [] },
    topLevel: { connection: 'disconnected', activeThreadId: null, activeProjectId: null } })
    vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, vi.fn(async () => state)))
    const { container } = render(<SettingsView {...baseProps()} />)
    await selectCategory('Threads')
    const nav = screen.getByRole('tablist', { name: 'Settings sections' })
    expect(within(nav).getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Dictation', 'Cleanup', 'Threads', 'Keyboard', 'Git & worktrees', 'Providers', 'Hosts & phones', 'Cloud iPhone', 'Appearance', 'Application',
    ])
    // A divider opens each run after the first.
    expect(within(nav).getAllByRole('tab').filter(tab => tab.hasAttribute('data-run-start')).map(tab => tab.textContent)).toEqual(['Threads', 'Providers', 'Appearance'])
    const agents = container.querySelector('#settings-agents') as HTMLElement
    expect(within(agents).queryByRole('button', { name: 'Configure agents' })).toBeNull()
    expect(within(agents).queryByRole('combobox', { name: 'Reasoning account' })).toBeNull()
    expect(within(agents).queryByRole('textbox', { name: 'Automatic follow-up limit' })).toBeNull()
    expect(within(agents).queryByLabelText('Reasoning API key')).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Agent configuration' })).toBeNull()
  })

it('preserves saved defaults without dormant reasoning, voice or wake controls', async () => {
    const capabilities = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }
    const state: AgentState = threadsStateFixture({ cloneOverrides: false,
    configuration: { ...defaultAgentConfiguration(), reasoning: 'claude' },
    host: { connected: false, name: 'Providers', version: '', capabilities, projects: [], models: [], threads: [] },
    topLevel: { connection: 'disconnected', activeThreadId: null, activeProjectId: null } })
    vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, vi.fn(async () => state)))
    const { container, rerender } = render(<SettingsView {...baseProps()} />)
    await selectCategory('Threads')
    const agents = container.querySelector('#settings-agents') as HTMLElement
    expect(within(agents).getByText('New threads, replies, the browser & visuals')).toBeInTheDocument()
    expect(within(agents).queryByText('Advanced wake settings')).toBeNull()
    expect(within(agents).queryByRole('button', { name: 'Stop speech' })).toBeNull()
    expect(within(agents).queryByRole('combobox', { name: 'Reasoning account' })).toBeNull()
    // A legacy flag cannot restore the removed controls.
    rerender(<SettingsView {...baseProps({ settings: parseSettings({ ...DEFAULT_SETTINGS, onboardingComplete: true, voiceCoordinatorEnabled: true }) })} />)
    expect(within(agents).getByText('New threads, replies, the browser & visuals')).toBeInTheDocument()
    expect(within(agents).queryByText('Advanced wake settings')).toBeNull()
  })
