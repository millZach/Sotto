// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAgentConfiguration, publicProviderEntityId, type AgentCommand, type AgentModel, type AgentSpeed, type AgentState } from '../../../src/shared/agents'
import { DEFAULT_SETTINGS, type AppSettings, type SettingsPatch } from '../../../src/shared/settings'
import type { WatcherIdentity } from '../../../src/shared/watcher'
import type { WatcherBridge, WatcherRoomResult, WatcherRoomState } from '../../../src/shared/watcherRoom'
import type { AppContextValue } from '../../../src/renderer/src/state/AppContext'
import { useOptionalApp } from '../../../src/renderer/src/state/AppContext'
import { useOptionalAgents } from '../../../src/renderer/src/agents/AgentContext'
import { pendingSettingsStore } from '../../../src/renderer/src/agents/pendingSettings'
import { ThreadOptions } from '../../../src/renderer/src/agents/ThreadOptions'
import { WorkerRolesSettings } from '../../../src/renderer/src/features/settings/WorkerRolesSettings'
import { WatcherRoomProvider } from '../../../src/renderer/src/watcher/watcherRoom'
import { agentContextFixture } from '../../fixtures/agentContext'
import { threadsStateFixture } from '../../fixtures/agentState'

vi.mock('../../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))
vi.mock('../../../src/renderer/src/agents/AgentContext', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/renderer/src/agents/AgentContext')>(), useOptionalAgents: vi.fn() }))

const HOST = '6c0f8f0e-7b1e-4d5a-9a43-1f4f0f3b2a10'
const at = new Date('2026-10-16T12:00:00Z').toISOString()
const caps = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }
const MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const
const FIVE = ['low', 'medium', 'high', 'xhigh', 'max']
const model = (provider: 'claude' | 'codex', native: string, name: string): AgentModel => ({ id: publicProviderEntityId(provider, 'model', native), name,
  provider: provider === 'claude' ? 'Claude Code' : 'Codex', providerId: provider, ready: true, reasoningEfforts: FIVE, defaultReasoningEffort: 'medium', runtimeModes: [...MODES],
  // Opus and Sol offer Fast (ADR-0143); Sonnet offers none here.
  ...(native !== 'sonnet' ? { speeds: [{ id: 'fast' as const, name: 'Fast' }] } : {}) })
const OPUS = publicProviderEntityId('claude', 'model', 'opus'), SONNET = publicProviderEntityId('claude', 'model', 'sonnet'), SOL = publicProviderEntityId('codex', 'model', 'gpt-6.1-sol')
const identity: WatcherIdentity = { target: { hostId: HOST, threadId: 'watcher' }, projectId: 'workshop', provider: 'claude', creationOperationId: '7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b', createdAt: at }

function agentState(watcherModel = OPUS, speed?: AgentSpeed): AgentState {
  const state = threadsStateFixture({ cloneOverrides: false, configuration: { ...defaultAgentConfiguration(), enabledProviders: ['claude', 'codex'] },
    host: { connected: true, name: 'Agents', version: '', capabilities: caps, projects: [],
      models: [model('claude', 'opus', 'Opus 5.5'), model('claude', 'sonnet', 'Sonnet 5.5'),
        { ...model('codex', 'gpt-6.1-sol', 'GPT-6.1 Sol'), speeds: [{ id: 'fast', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }] }],
      threads: [{ id: 'watcher', kind: 'watcher', title: 'Watcher', projectId: 'workshop', modelId: watcherModel, reasoningEffort: 'high', runtimeMode: 'approval-required', providerId: watcherModel === SOL ? 'codex' : 'claude', status: 'idle', requests: [], messages: [], ...(speed ? { speed } : {}) }] },
    topLevel: { activeThreadId: null, activeProjectId: null } })
  state.hostId = HOST
  return state
}
const room: WatcherRoomState = { current: identity, currentOptions: { modelId: OPUS, reasoningEffort: 'high', runtimeMode: 'approval-required', status: 'idle', connected: true },
  history: [], runtimeMode: 'approval-required', requests: [], watchedThreads: [], receipts: [], recoveryNotice: null, observedAt: at }

function show(watcherModel = OPUS, speed?: AgentSpeed, composer = false, quiet = false, workerRoles: AppSettings['workerRoles'] = {}) {
  const state = agentState(watcherModel, speed)
  const command = vi.fn<(request: AgentCommand) => Promise<AgentState | null>>(async () => state)
  vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, command))
  const updateSettings = vi.fn()
  vi.mocked(useOptionalApp).mockReturnValue({ navigation: 'settings', platform: 'win32', windowMaximized: false, settings: { ...DEFAULT_SETTINGS, workerRoles },
    update: { owlFeatures: { watcher: true, 'worker-roles': true } }, actions: { navigate: vi.fn(), updateSettings } } as unknown as AppContextValue)
  const ok = (state: WatcherRoomState): WatcherRoomResult => ({ status: 'ok', state })
  const bridge = { get: vi.fn(async () => ok(room)), open: vi.fn(async () => ok(room)), prepareStopAll: vi.fn(), stopAll: vi.fn(),
    setPermission: vi.fn(async () => ok(room)), onChanged: vi.fn(() => () => undefined) }
  const update = vi.fn<(patch: SettingsPatch) => Promise<boolean>>(async () => true)
  render(<WatcherRoomProvider bridge={bridge as unknown as WatcherBridge}>
    {composer ? <ThreadOptions thread={state.host.threads[0]!} state={state} command={command} watcher quiet={quiet ? { effortScore: 0 } : undefined} />
      : <WorkerRolesSettings settings={{ ...DEFAULT_SETTINGS, workerRoles }} platform="win32" onUpdateSettings={update} onOpenSection={vi.fn()} />}</WatcherRoomProvider>)
  return { command, bridge, update, updateSettings }
}
const orchestrating = () => screen.getByRole('article', { name: 'Orchestrating' })

beforeEach(() => { vi.mocked(useOptionalApp).mockReset(); vi.mocked(useOptionalAgents).mockReset(); pendingSettingsStore.clear() })
afterEach(() => { cleanup(); pendingSettingsStore.clear() })

describe('Orchestrating while Watcher runs: one choice in two places (#1041)', () => {
  it('shows Watcher’s own model, effort and permissions, and a model on its provider changes Watcher as its composer does', async () => {
    const { command, update } = show()
    const chip = await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model\. Now Opus 5\.5/u })
    expect(within(orchestrating()).getByRole('combobox', { name: /^Choose Watcher’s reasoning effort/u })).toHaveTextContent('High')
    expect(within(orchestrating()).getByRole('combobox', { name: 'Watcher’s permissions' })).toHaveTextContent('Ask for approval')
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('option', { name: 'Sonnet 5.5' }))
    // The model and the effort go to Watcher in one change, as the role saves them.
    await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'configure-thread', threadId: 'watcher', modelId: SONNET, reasoningEffort: 'medium' })))
    // Saved for the next Watcher too.
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SONNET, reasoningEffort: 'medium' } } })
  })

  it('starts a new Watcher for another provider’s model, as its composer does', async () => {
    const { bridge, command, update } = show()
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.1 Sol' }))
    await waitFor(() => expect(bridge.open).toHaveBeenCalledWith({ provider: 'codex', modelId: SOL, reasoningEffort: 'medium' }))
    expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'configure-thread' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SOL, reasoningEffort: 'medium' } } })
  })

  it('puts a running Watcher back on Orchestrating’s default with Reset all', async () => {
    const { command, update } = show(SONNET)
    const resetAll = await screen.findByRole('button', { name: 'Reset all roles to their defaults. 1 role is your choice' })
    expect(within(orchestrating()).getByText('Your choice')).toBeInTheDocument()
    fireEvent.click(resetAll)
    expect(update).toHaveBeenLastCalledWith({ workerRoles: {} })
    await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'high' })))
    expect(screen.getByText('The role you chose is back on its default.')).toBeInTheDocument()
  })

  it('sets Watcher’s speed from the card as its bolt does, and Reset all puts it back on Standard', async () => {
    const { command, update } = show()
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: 'Choose Watcher’s speed. Now Standard' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fast' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'high', speed: 'fast' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'high', speed: 'fast' } } })
    cleanup()
    const fast = show(OPUS, 'fast')
    expect(await within(orchestrating()).findByRole('combobox', { name: 'Choose Watcher’s speed. Now Fast' })).toBeInTheDocument()
    expect(orchestrating().querySelector('.worker-role__chip--speed')).toHaveAttribute('data-speed', 'fast')
    fireEvent.click(await screen.findByRole('button', { name: 'Reset all roles to their defaults. 1 role is your choice' }))
    await waitFor(() => expect(fast.command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'high', speed: null }))
  })

  it('applies a model and its saved speed in one patch, including a speed edited while the model is pending', async () => {
    const { command, update } = show(SONNET, undefined, false, false, {
      orchestrating: { modelId: SONNET, reasoningEffort: 'high', speed: 'fast' },
    })
    command.mockImplementation(() => new Promise(() => undefined))
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'medium', speed: 'fast' })
    expect(pendingSettingsStore.view('watcher').pending).toEqual({ model: { value: OPUS, awaiting: 'provider', error: null } })
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'fast' } } })
    fireEvent.click(within(orchestrating()).getByRole('combobox', { name: 'Choose Watcher’s speed. Now Fast' }))
    fireEvent.click(screen.getByRole('option', { name: 'Standard' }))
    expect(command).toHaveBeenLastCalledWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'medium', speed: null })
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'medium' } } })
    expect(pendingSettingsStore.view('watcher').pending.fast).toEqual({ value: 'standard', awaiting: 'provider', error: null })
  })

  it('shows saved Standard while a model patch is pending instead of the thread’s old Fast choice', async () => {
    const { command } = show(SONNET, 'fast', false, false, {
      orchestrating: { modelId: SONNET, reasoningEffort: 'high' },
    })
    command.mockImplementation(() => new Promise(() => undefined))
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'medium', speed: null })
    expect(pendingSettingsStore.view('watcher').pending).toEqual({ model: { value: OPUS, awaiting: 'provider', error: null } })
    expect(within(orchestrating()).getByRole('combobox', { name: 'Choose Watcher’s speed. Now Standard' })).toHaveTextContent('Standard')
  })

  it('keeps an unavailable speed across providers, restores it on a supported model and lets Standard clear it', async () => {
    const { bridge, update } = show(SOL, 'ultrafast', false, false, {
      orchestrating: { modelId: SOL, reasoningEffort: 'high', speed: 'ultrafast' },
    })
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await waitFor(() => expect(bridge.open).toHaveBeenCalledWith({ provider: 'claude', modelId: OPUS, reasoningEffort: 'medium' }))
    expect(update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'ultrafast' } } })
    cleanup()
    const returned = show(OPUS, undefined, false, false, {
      orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'ultrafast' },
    })
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: /^Choose Watcher’s model/u }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.1 Sol' }))
    await waitFor(() => expect(returned.bridge.open).toHaveBeenCalledWith({ provider: 'codex', modelId: SOL, reasoningEffort: 'medium', speed: 'ultrafast' }))
    expect(returned.update).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SOL, reasoningEffort: 'medium', speed: 'ultrafast' } } })
    cleanup()
    const standard = show(OPUS, 'fast', false, false, {
      orchestrating: { modelId: OPUS, reasoningEffort: 'high', speed: 'ultrafast' },
    })
    fireEvent.click(await within(orchestrating()).findByRole('combobox', { name: 'Choose Watcher’s speed. Now Fast' }))
    fireEvent.click(screen.getByRole('option', { name: 'Standard' }))
    expect(standard.update).toHaveBeenLastCalledWith({ workerRoles: {} })
    expect(standard.command).toHaveBeenCalledExactlyOnceWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, reasoningEffort: 'high', speed: null })
  })

  it('saves the bolt in Watcher’s composer for the next Watcher, and keeps the speed through a model change there', async () => {
    const { updateSettings } = show(OPUS, undefined, true)
    fireEvent.click(await screen.findByRole('button', { name: 'Thread speed: Standard' }))
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'high', speed: 'fast' } } })
    cleanup()
    const kept = show(OPUS, 'fast', true)
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    fireEvent.click(screen.getByRole('option', { name: /^Sonnet 5\.5/u }))
    expect(kept.updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SONNET, reasoningEffort: 'medium', speed: 'fast' } } })
  })

  it('keeps the shared speed when the quiet pill changes effort', () => {
    const { command, updateSettings } = show(OPUS, 'fast', true, true)
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Thread reasoning' }), { key: 'ArrowRight' })
    expect(command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'watcher', reasoningEffort: 'xhigh' })
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'xhigh', speed: 'fast' } } })
  })

  it('starts another provider’s Watcher on the shared speed where its model offers it', async () => {
    const { bridge, updateSettings } = show(OPUS, 'fast', true)
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.1 Sol' }))
    await waitFor(() => expect(bridge.open).toHaveBeenCalledWith({ provider: 'codex', modelId: SOL, speed: 'fast' }))
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SOL, reasoningEffort: 'medium', speed: 'fast' } } })
  })

  it('keeps the composer’s unavailable role speed across providers and restores it when returning', async () => {
    const { bridge, updateSettings } = show(SOL, 'ultrafast', true, false, {
      orchestrating: { modelId: SOL, reasoningEffort: 'high', speed: 'ultrafast' },
    })
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    await waitFor(() => expect(bridge.open).toHaveBeenCalledWith({ provider: 'claude', modelId: OPUS }))
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'ultrafast' } } })
    cleanup()
    const returned = show(OPUS, undefined, true, false, {
      orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'ultrafast' },
    })
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.1 Sol' }))
    await waitFor(() => expect(returned.bridge.open).toHaveBeenCalledWith({ provider: 'codex', modelId: SOL, speed: 'ultrafast' }))
    expect(returned.updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SOL, reasoningEffort: 'medium', speed: 'ultrafast' } } })
  })

  it('restores the saved first-entry role speed in the model patch after a Standard start', () => {
    const { command, updateSettings } = show(SONNET, undefined, true, true, {
      orchestrating: { modelId: SONNET, reasoningEffort: 'high', speed: 'fast' },
    })
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Thread reasoning' }), { key: 'ArrowRight' })
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: SONNET, reasoningEffort: 'xhigh', speed: 'fast' } } })
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(command).toHaveBeenLastCalledWith({ type: 'configure-thread', threadId: 'watcher', modelId: OPUS, speed: 'fast' })
    expect(updateSettings).toHaveBeenLastCalledWith({ workerRoles: { orchestrating: { modelId: OPUS, reasoningEffort: 'medium', speed: 'fast' } } })
  })

  it('clears a saved unavailable role speed when the composer explicitly chooses Standard', async () => {
    const standard = show(OPUS, 'fast', true, false, {
      orchestrating: { modelId: OPUS, reasoningEffort: 'high', speed: 'ultrafast' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Thread speed: Fast' }))
    await waitFor(() => expect(standard.command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'watcher', speed: null }))
    expect(standard.updateSettings).toHaveBeenLastCalledWith({ workerRoles: {} })
  })
})
