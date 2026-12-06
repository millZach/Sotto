// @vitest-environment jsdom
import { threadsStateFixture } from '../../fixtures/agentState'
import React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultAgentConfiguration, publicProviderEntityId, type AgentModel, type AgentState } from '../../../src/shared/agents'
import { DEFAULT_SETTINGS, type AppSettings, type SettingsPatch } from '../../../src/shared/settings'
import { useOptionalAgents } from '../../../src/renderer/src/agents/AgentContext'
import { MODEL_FAVORITES_KEY } from '../../../src/renderer/src/agents/modelFavorites'
import { WorkerRolesSettings } from '../../../src/renderer/src/features/settings/WorkerRolesSettings'
import { agentContextFixture } from '../../fixtures/agentContext'
import { firstMessage } from '../../../src/renderer/src/watcher/watcherFirstMessage'
import { useHeldProviders, useOwlFeature } from '../../../src/renderer/src/state/owlFeature'

vi.mock('../../../src/renderer/src/agents/AgentContext', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/renderer/src/agents/AgentContext')>(), useOptionalAgents: vi.fn() }))
// Muse is held to Owl unless a test says otherwise, as on a run whose Owl answer for it is off.
// Worker swarms is off, as on stable, unless a test turns it on.
vi.mock('../../../src/renderer/src/state/owlFeature', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/renderer/src/state/owlFeature')>(),
  useHeldProviders: vi.fn(() => new Set(['muse'])), useOwlFeature: vi.fn(() => false) }))

const caps = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }
const MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const
const FIVE = ['low', 'medium', 'high', 'xhigh', 'max']
const model = (provider: 'claude' | 'codex', native: string, name: string, efforts: string[], ready = true): AgentModel => ({
  id: publicProviderEntityId(provider, 'model', native), name, provider: provider === 'claude' ? 'Claude Code' : 'Codex', providerId: provider, ready,
  reasoningEfforts: efforts, ...(efforts.length ? { defaultReasoningEffort: 'medium' } : {}), runtimeModes: [...MODES] })

function state(claudeReady = true, devin = false): AgentState {
  return threadsStateFixture({ cloneOverrides: false,
    configuration: { ...defaultAgentConfiguration(), enabledProviders: ['claude', 'codex'] },
    host: { connected: true, name: 'Agents', version: '', capabilities: caps, projects: [], threads: [],
      providers: [{ id: 'claude', connection: claudeReady ? 'connected' : 'disconnected', name: 'Claude Code', version: '', capabilities: caps },
        { id: 'codex', connection: 'connected', name: 'Codex', version: '', capabilities: caps }],
      models: [model('claude', 'opus', 'Opus 5.5', FIVE, claudeReady), model('claude', 'sonnet', 'Sonnet 5.5', FIVE, claudeReady), model('claude', 'haiku', 'Haiku 5.5', [], claudeReady),
        model('codex', 'gpt-6.1-sol', 'GPT-6.1 Sol', FIVE), model('codex', 'gpt-6-astra', 'GPT-6 Astra', FIVE), model('codex', 'gpt-6-luna', 'GPT-6 Luna', ['low', 'medium', 'high']),
        ...devin ? [{ ...model('codex', 'swe-1', 'Devin SWE', FIVE), id: publicProviderEntityId('devin', 'model', 'swe-1'), provider: 'Devin', providerId: 'devin' as const }] : []]
        // Opus offers Fast the older way, and GPT-6.1 Sol both speeds in Codex's own names (ADR-0143).
        .map(item => item.name === 'Opus 5.5' ? { ...item, fastMode: {} } : item.name === 'GPT-6.1 Sol'
          ? { ...item, speeds: [{ id: 'fast' as const, name: 'Fast', description: '2x speed, increased usage' }, { id: 'ultrafast' as const, name: 'Ultrafast', description: '4x speed, highest usage' }] } : item) },
    topLevel: { activeThreadId: null, activeProjectId: null } })
}
function show(workerRoles: AppSettings['workerRoles'] = {}, agents = state()) {
  vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(agents, vi.fn(async () => agents)))
  const update = vi.fn<(patch: SettingsPatch) => Promise<boolean>>(async () => true)
  const open = vi.fn()
  render(<WorkerRolesSettings settings={{ ...DEFAULT_SETTINGS, workerRoles }} platform="win32" onUpdateSettings={update} onOpenSection={open} />)
  return { update, open }
}
const card = (name: string) => screen.getByRole('article', { name })
afterEach(() => {
  cleanup()
  localStorage.removeItem(MODEL_FAVORITES_KEY)
  vi.clearAllMocks()
  firstMessage.clear()
  vi.mocked(useHeldProviders).mockImplementation(() => new Set(['muse']))
  vi.mocked(useOwlFeature).mockImplementation(() => false)
})

describe('Settings, under Watcher: worker roles (#1041)', () => {
  it('shows each role on its default with its defaults in order', () => {
    show()
    expect(within(card('Building')).getByRole('combobox', { name: /^Choose Building’s model\. Now Opus 5\.5/u })).toHaveTextContent('Opus 5.5')
    expect(within(card('Building')).getByRole('combobox', { name: /^Choose Building’s reasoning effort/u })).toHaveTextContent('XHigh')
    expect(within(card('Building')).getByRole('combobox', { name: /^Choose what Building workers may do without asking/u })).toHaveTextContent('Allow edits')
    expect(within(card('Research')).getByText('Haiku 5.5 has none')).toBeInTheDocument()
    expect(within(card('Code review')).getByRole('combobox', { name: /model/u })).toHaveTextContent('GPT-6.1 Sol')
    const defaults = within(card('Code review')).getAllByRole('listitem')
    expect(defaults[0]).toHaveTextContent('Muse Wonder Full, XHighNot set up')
    expect(defaults[1]).toHaveTextContent('GPT-6.1 Sol, XHighIn use')
    // No new-thread default means Ask for approval, so Building's Allow edits is held back, and the card says so.
    expect(within(card('Building')).getByText(/^Workers never start wider than your new-thread default, so these start on “Ask for approval”\./u)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Reset all roles to their defaults/u })).toBeDisabled()
  })

  it('saves the whole row as the user’s choice once one setting changes, and nothing once it is back on the default', () => {
    const { update } = show()
    fireEvent.click(within(card('Building')).getByRole('combobox', { name: /model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Sonnet 5.5' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: publicProviderEntityId('claude', 'model', 'sonnet'), reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' } } })
    cleanup()
    const chosen = show({ building: { modelId: publicProviderEntityId('claude', 'model', 'sonnet'), reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' } })
    expect(within(card('Building')).getByText('Your choice')).toBeInTheDocument()
    fireEvent.click(within(card('Building')).getByRole('combobox', { name: /model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(chosen.update).toHaveBeenLastCalledWith({ workerRoles: {} })
  })

  it.each(['Building', 'Orchestrating'])('only offers models that can start a thread in %s', role => {
    const agents = state(true, true)
    const muse = { id: publicProviderEntityId('muse', 'model', 'wonder'), name: 'Muse Wonder', provider: 'Muse', providerId: 'muse' as const, ready: true }
    agents.host.models.push(muse, { ...model('claude', 'internal', 'Internal model', []), hiddenFromMenu: true },
      model('claude', 'unready', 'Unready model', [], false))
    agents.host.providers!.push({ id: 'muse', name: 'Muse', version: '', connection: 'disconnected', capabilities: caps },
      { id: 'devin', name: 'Devin', version: '', connection: 'connected', capabilities: { ...caps, threads: false } })
    const { update } = show({}, agents)
    fireEvent.click(within(card(role)).getByRole('combobox', { name: /model/u }))
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('aria-label')).sort()).toEqual(['Claude Code', 'Codex'])
    expect(screen.getByRole('option', { name: 'Sonnet 5.5' })).toBeEnabled()
    expect(screen.queryByRole('option', { name: 'Internal model' })).toBeNull()
    expect(screen.queryByRole('option', { name: 'Unready model' })).toBeNull()
    expect(update).not.toHaveBeenCalled()
  })

  it.each(['Building', 'Orchestrating'])('keeps Devin favorites and lists only those %s can use', role => {
    vi.mocked(useOwlFeature).mockImplementation(id => id === 'model-favorites')
    const agents = state(true, true)
    agents.host.providers!.push({ id: 'devin', name: 'Devin', version: '', connection: 'connected', capabilities: caps })
    const devin = { provider: 'Devin', providerId: 'devin', id: publicProviderEntityId('devin', 'model', 'swe-1'), name: 'Devin SWE' }
    const favorites = JSON.stringify([{ ...devin, id: publicProviderEntityId('devin', 'model', 'retired'), name: 'Retired SWE' }, devin])
    localStorage.setItem(MODEL_FAVORITES_KEY, favorites)
    const { update } = show({}, agents)
    fireEvent.click(within(card(role)).getByRole('combobox', { name: /model/u }))
    const tab = screen.getByRole('tab', { name: 'Favorites' })
    if (role === 'Building') {
      expect(tab).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByRole('option', { name: /Retired SWE/u })).toBeNull()
      fireEvent.click(screen.getByRole('option', { name: 'Devin SWE' }))
      expect(update).toHaveBeenCalledWith({ workerRoles: { building: expect.objectContaining({ modelId: devin.id }) } })
    } else {
      expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true')
      fireEvent.click(tab)
      expect(screen.queryAllByRole('option')).toHaveLength(0)
      expect(screen.getByText('Star a model to keep it here.')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('tab', { name: 'Devin' }))
      expect(screen.getByRole('note')).toHaveTextContent('Watcher can’t run on Devin yet.')
    }
    expect(localStorage.getItem(MODEL_FAVORITES_KEY)).toBe(favorites)
  })

  it('keeps a choice whose provider is away and says what starts meanwhile, and Reset puts the default back', () => {
    const { update } = show({ building: { modelId: publicProviderEntityId('claude', 'model', 'sonnet'), reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' } }, state(false))
    expect(within(card('Building')).getByRole('combobox', { name: /model/u })).toHaveTextContent('Sonnet 5.5')
    expect(within(card('Building')).getByText('Your choice, not available')).toBeInTheDocument()
    expect(within(card('Building')).getByText('Your choice, Sonnet 5.5, stays. Claude Code is not connected, so until it is, workers start on GPT-6.1 Sol, the next default.')).toBeInTheDocument()
    expect(within(card('UI')).getByText('Next default')).toBeInTheDocument()
    expect(screen.getByText(/^Claude Code is not connected, so \d roles start new work on their next default until it connects\. Nothing you chose has changed\.$/u)).toBeInTheDocument()
    fireEvent.click(within(card('Building')).getByRole('button', { name: 'Reset Building to its default, GPT-6.1 Sol at XHigh with Allow edits' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: {} })
    expect(screen.getByRole('status')).toHaveTextContent('Building is back on its default, GPT-6.1 Sol at XHigh.')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: publicProviderEntityId('claude', 'model', 'sonnet'), reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' } } })
  })

  it('offers Standard and the model’s own speeds beside Effort, each with its cost as a tooltip, and keeps a speed through a model change', () => {
    const { update } = show()
    const speed = within(card('Building')).getByRole('combobox', { name: 'Choose Building’s speed. Now Standard' })
    expect(speed).toHaveTextContent('Standard')
    expect(within(card('Research')).getByText('Standard only')).toBeInTheDocument()
    fireEvent.click(speed)
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Standard', 'Fast'])
    expect(screen.getByRole('option', { name: 'Fast' })).toHaveAttribute('title', 'Up to 2.5x faster output, at twice the price per token.')
    fireEvent.click(screen.getByRole('option', { name: 'Fast' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: publicProviderEntityId('claude', 'model', 'opus'), reasoningEffort: 'xhigh', speed: 'fast', runtimeMode: 'auto-accept-edits' } } })
    fireEvent.click(within(card('Code review')).getByRole('combobox', { name: /^Choose Code review’s speed/u }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Standard', 'Fast', 'Ultrafast'])
    expect(screen.getByRole('option', { name: 'Ultrafast' })).toHaveAttribute('title', '4x speed, highest usage.')
    cleanup()
    // Sonnet offers no speed: the choice stays saved, and the role starts at Standard there.
    const chosen = show({ building: { modelId: publicProviderEntityId('claude', 'model', 'opus'), reasoningEffort: 'xhigh', speed: 'fast', runtimeMode: 'auto-accept-edits' } })
    expect(within(card('Building')).getByRole('combobox', { name: 'Choose Building’s speed. Now Fast' })).toHaveTextContent('Fast')
    fireEvent.click(within(card('Building')).getByRole('combobox', { name: /model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Sonnet 5.5' }))
    expect(chosen.update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: publicProviderEntityId('claude', 'model', 'sonnet'), reasoningEffort: 'xhigh', speed: 'fast', runtimeMode: 'auto-accept-edits' } } })
  })

  it('resets every role at once, and opens Agents from a held permission', () => {
    const { update, open } = show({ ui: { modelId: publicProviderEntityId('codex', 'model', 'gpt-6.1-sol'), reasoningEffort: 'high', runtimeMode: 'approval-required' },
      research: { modelId: publicProviderEntityId('codex', 'model', 'gpt-6-luna'), reasoningEffort: 'low', runtimeMode: 'approval-required' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset all roles to their defaults. 2 roles are your choice' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: {} })
    fireEvent.click(within(card('Building')).getByRole('button', { name: 'Change it in Threads' }))
    expect(open).toHaveBeenCalledWith('settings-agents')
  })

  it('lists every provider for Orchestrating, saying why Watcher cannot run on one yet, beside a drawing of its composer', () => {
    show({}, state(true, true))
    const orchestrating = card('Orchestrating')
    fireEvent.click(within(orchestrating).getByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    expect(screen.getByRole('option', { name: 'GPT-6.1 Sol' })).toBeEnabled()
    fireEvent.click(screen.getByRole('tab', { name: 'Devin' }))
    expect(screen.queryByRole('option', { name: /^Devin SWE/u })).toBeNull()
    expect(screen.getByRole('note')).toHaveTextContent('Watcher can’t run on Devin yet.')
    fireEvent.click(screen.getByRole('button', { name: 'Close model picker' }))
    expect(within(orchestrating).getByRole('combobox', { name: /^Choose Watcher’s model\. Now Opus 5\.5/u })).toBeInTheDocument()
    expect(within(orchestrating).getByText('Permissions, Watcher’s own')).toBeInTheDocument()
    expect(orchestrating.querySelector('.worker-role__composer')).toHaveAttribute('aria-hidden', 'true')
    expect(within(orchestrating).getByText(/Watcher’s composer shows the same choices\. A change in either place changes both\./u)).toBeInTheDocument()
  })

  it('names Muse among Watcher’s providers only while Muse is not held to Owl on this run, and Cursor while it is not', () => {
    show()
    fireEvent.click(within(card('Orchestrating')).getByRole('combobox', { name: /^Choose Watcher’s model/u }))
    expect(screen.getByText(/Watcher runs on Codex, Claude Code, Grok Build, Cursor or Antigravity\.$/u)).toBeInTheDocument()
    cleanup()
    vi.mocked(useHeldProviders).mockReturnValue(new Set())
    show()
    fireEvent.click(within(card('Orchestrating')).getByRole('combobox', { name: /^Choose Watcher’s model/u }))
    expect(screen.getByText(/Watcher runs on Codex, Claude Code, Grok Build, Muse, Cursor or Antigravity\.$/u)).toBeInTheDocument()
  })

  it('lets a change to Orchestrating replace the first message’s own pick before Watcher exists', () => {
    firstMessage.update({ modelId: publicProviderEntityId('codex', 'model', 'gpt-6-astra'), effort: 'xhigh' })
    const { update } = show()
    fireEvent.click(within(card('Orchestrating')).getByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.1 Sol' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: publicProviderEntityId('codex', 'model', 'gpt-6.1-sol'), reasoningEffort: 'medium' } } })
    expect(firstMessage.get()).toMatchObject({ modelId: '', effort: null })
  })
})

describe('Settings, under Watcher: Workers on each role (worker swarms, ADR-0162)', () => {
  const swarms = (): void => { vi.mocked(useOwlFeature).mockImplementation(id => id === 'worker-swarms') }
  const SONNET = publicProviderEntityId('claude', 'model', 'sonnet')
  const usual = (role: string) => within(card(role)).getByRole('spinbutton', { name: `Usual number of ${role} workers for one request` })
  const upTo = (role: string) => within(card(role)).getByRole('spinbutton', { name: `Most ${role} workers Watcher starts for one request on its own` })

  it('shows no Workers on stable, and each role’s own on Owl, never on Orchestrating', () => {
    show()
    expect(screen.queryByRole('spinbutton')).toBeNull()
    cleanup()
    swarms()
    show()
    expect([usual('Research'), upTo('Research')].map(input => (input as HTMLInputElement).value)).toEqual(['1', '8'])
    expect((upTo('Code review') as HTMLInputElement).value).toBe('4')
    expect([usual('Computer use'), upTo('Computer use')].map(input => (input as HTMLInputElement).value)).toEqual(['1', '1'])
    expect(within(card('Orchestrating')).queryByRole('spinbutton')).toBeNull()
  })

  it('saves counts in the role’s row, moves the other number so Usual never passes Up to, and puts back anything but a whole number', () => {
    swarms()
    const { update } = show()
    fireEvent.change(upTo('Building'), { target: { value: '3' } })
    fireEvent.blur(upTo('Building'))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: publicProviderEntityId('claude', 'model', 'opus'), reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits', workers: { usual: 1, upTo: 3 } } } })
    update.mockClear()
    fireEvent.change(usual('Research'), { target: { value: '12' } })
    fireEvent.keyDown(usual('Research'), { key: 'Enter' })
    expect(update.mock.calls.at(-1)?.[0].workerRoles?.research?.workers).toEqual({ usual: 12, upTo: 12 })
    expect((upTo('Research') as HTMLInputElement).value).toBe('12')
    update.mockClear()
    fireEvent.change(usual('UI'), { target: { value: '0' } })
    fireEvent.blur(usual('UI'))
    expect(update).not.toHaveBeenCalled()
    expect((usual('UI') as HTMLInputElement).value).toBe('1')
    fireEvent.change(upTo('UI'), { target: { value: '1001' } })
    fireEvent.blur(upTo('UI'))
    expect((upTo('UI') as HTMLInputElement).value).toBe('2')
    expect(upTo('UI')).toHaveAttribute('max', '1000')
  })

  it('keeps a row’s counts through a model change, and Reset and Undo take them with the row', () => {
    swarms()
    const row = { modelId: SONNET, reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' as const, workers: { usual: 2, upTo: 4 } }
    const { update } = show({ building: row })
    fireEvent.click(within(card('Building')).getByRole('combobox', { name: /model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { ...row, modelId: publicProviderEntityId('claude', 'model', 'opus') } } })
    fireEvent.click(within(card('Building')).getByRole('button', { name: /^Reset Building to its default/u }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: row } })
  })

  it('keeps speed when counts change and counts when speed changes', () => {
    swarms()
    const row = { modelId: publicProviderEntityId('claude', 'model', 'opus'), reasoningEffort: 'xhigh', speed: 'fast' as const,
      runtimeMode: 'auto-accept-edits' as const, workers: { usual: 2, upTo: 4 } }
    const { update } = show({ building: row })
    fireEvent.change(upTo('Building'), { target: { value: '6' } })
    fireEvent.blur(upTo('Building'))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { ...row, workers: { usual: 2, upTo: 6 } } } })
    fireEvent.click(within(card('Building')).getByRole('combobox', { name: 'Choose Building’s speed. Now Fast' }))
    fireEvent.click(screen.getByRole('option', { name: 'Standard' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: row.modelId, reasoningEffort: row.reasoningEffort,
      runtimeMode: row.runtimeMode, workers: row.workers } } })
  })

  it('saves no counts once they are back on the role’s defaults', () => {
    swarms()
    const { update } = show({ building: { modelId: SONNET, reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits', workers: { usual: 1, upTo: 3 } } })
    fireEvent.change(upTo('Building'), { target: { value: '2' } })
    fireEvent.blur(upTo('Building'))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { building: { modelId: SONNET, reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' } } })
  })

  it('keeps saved counts whole on stable when another setting of the row changes', () => {
    const row = { modelId: SONNET, reasoningEffort: 'xhigh', runtimeMode: 'auto-accept-edits' as const, workers: { usual: 3, upTo: 6 } }
    const { update } = show({ research: row })
    fireEvent.click(within(card('Research')).getByRole('combobox', { name: /model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(update.mock.calls.at(-1)?.[0].workerRoles?.research?.workers).toEqual({ usual: 3, upTo: 6 })
  })
})
