// @vitest-environment jsdom
import { deferred } from '../../fixtures/deferred'
import { threadsStateFixture } from '../../fixtures/agentState'
import React from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultAgentConfiguration, PROVIDER_LABELS, providerIdSchema, type AgentBridge, type AgentModel, type AgentState, type ProviderId } from '../../../src/shared/agents'
import { heldProvidersOf } from '../../../src/shared/heldProviders'
import { useAgentConnection, useOptionalAgents } from '../../../src/renderer/src/agents/AgentContext'
import { ProvidersSettings } from '../../../src/renderer/src/features/settings/ProvidersSettings'
import { aimProviderSettings, takeAimedProvider } from '../../../src/renderer/src/features/settings/settingsTarget'
import { ThreadOptions } from '../../../src/renderer/src/agents/ThreadOptions'
import { AgentSetupFields } from '../../../src/renderer/src/features/settings/AgentAccountSettings'
import { agentContextFixture } from '../../fixtures/agentContext'
import { AppProvider } from '../../../src/renderer/src/state/AppContext'
import { createBridge, createController } from '../../fixtures/renderer/appHarness'

/** The providers an Owl feature holds; a run with no Owl answers shows none of them. */
const HELD: ReadonlySet<ProviderId> = heldProvidersOf({})

vi.mock('../../../src/renderer/src/agents/AgentContext', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/renderer/src/agents/AgentContext')>(), useOptionalAgents: vi.fn() }))
const caps = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }
function fixture(): AgentState {
  return threadsStateFixture({ cloneOverrides: false,
    configuration: { ...defaultAgentConfiguration(), enabledProviders: ['codex', 'claude', 'grok'], reasoning: 'claude', reasoningModel: 'coordinator-model' },
    host: { connected: true, name: 'Providers', version: '', capabilities: caps, projects: [],
      providers: providerIdSchema.options.map(id => ({ id, name: PROVIDER_LABELS[id], version: '1.2.3', connection: 'connected', capabilities: caps })),
      models: providerIdSchema.options.map(id => ({ id: `${id}:same-native-model`, name: `${id} model`, provider: PROVIDER_LABELS[id], providerId: id, ready: true })),
      threads: [{ id: 'thread', providerId: 'codex', projectId: 'project', title: 'Codex work', modelId: 'codex:same-native-model', status: 'idle', messages: [], requests: [] }],
    },
    topLevel: { activeThreadId: 'thread', activeProjectId: null } })
}
function provide(state = fixture()) {
  const command = vi.fn(async () => state)
  vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, command))
  return { state, command }
}
afterEach(() => { cleanup(); vi.clearAllMocks() })
function showDisconnected(): void {
  fireEvent.click(screen.getByRole('button', { name: /^Disconnected providers/u, expanded: false }))
}

/** Opens a provider's row, leaving it open if it already is, and returns what it shows. */
function openRow(provider: string): HTMLElement {
  if (!screen.queryByRole('button', { name: provider })) showDisconnected()
  const header = screen.getByRole('button', { name: provider })
  if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header)
  return screen.getByRole('region', { name: `${provider} details` })
}
/** Opens an open row's model list and returns it; the list is a dialog over the field. */
function openModels(provider: string): HTMLElement {
  fireEvent.click(within(openRow(provider)).getByRole('button', { name: new RegExp(`^Show ${provider} models, `, 'u') }))
  return screen.getByRole('dialog', { name: `${provider} models` })
}

describe('independent provider settings', () => {
  it.each([ProvidersSettings, AgentSetupFields])('replaces preparation with the agent read failure', Component => {
    const context = agentContextFixture(null, vi.fn(async () => null))
    vi.mocked(useOptionalAgents).mockReturnValue(context)
    const { rerender } = render(<Component />)
    expect(screen.getByRole('status')).toHaveTextContent(/Loading|Preparing/u)
    vi.mocked(useOptionalAgents).mockReturnValue({ ...context, error: 'Agent controls are unavailable. Reopen Sotto to reconnect.' })
    rerender(<Component />)
    expect(screen.getByRole('alert')).toHaveTextContent('Agent controls are unavailable. Reopen Sotto to reconnect.')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows and acts on this computer’s clients while another host is selected for new work', async () => {
    const LOCAL = '11111111-1111-4111-8111-111111111111', FORGE = '22222222-2222-4222-8222-222222222222'
    const base = fixture()
    const here = base.host.providers!.map(provider => provider.id === 'codex' ? { ...provider, version: '0.130.0' } : provider)
    // The selected host is forge, whose Codex is signed out. Its status is what the top level carries.
    const forge = base.host.providers!.map(provider => provider.id === 'codex'
      ? { ...provider, version: '0.120.0', connection: 'error' as const, problem: 'signed-out' as const, error: 'Could not connect Codex. Sign in to Codex on forge, then connect it again.' } : provider)
    const state: AgentState = { ...base, hostId: FORGE,
      configuration: { ...base.configuration, enabledProviders: ['grok'], checkClientUpdates: false },
      connections: [{ hostId: LOCAL, name: 'This computer', kind: 'local', connected: true }, { hostId: FORGE, name: 'forge', kind: 'remote', connected: true }],
      host: { ...base.host, providers: forge, clientHosts: [
        { hostId: LOCAL, connected: true, models: base.host.models, capabilities: caps, providers: here, enabledProviders: ['codex', 'claude', 'grok'], checkClientUpdates: true },
        { hostId: FORGE, connected: true, models: [], capabilities: caps, providers: forge },
      ] } }
    const { command } = provide(state)
    render(<ProvidersSettings />)
    // This computer's switches, version and status, never forge's.
    expect(screen.getByRole('switch', { name: 'Enable Codex' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('0.130.0')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(within(screen.getByRole('button', { name: 'Codex' })).getByText('Connected')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Check for client updates' })).toHaveAttribute('aria-checked', 'true')
    // Every press names this computer, so none reaches forge.
    openRow('Codex')
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Codex' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'disconnect', provider: 'codex', hostId: LOCAL }))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'check-client-updates', hostId: LOCAL }))
    fireEvent.click(screen.getByRole('switch', { name: 'Check for client updates' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'configure', patch: { checkClientUpdates: false }, hostId: LOCAL }))
  })
  it('tags this computer’s agent setting in an open row’s models, never the selected host’s', () => {
    const LOCAL = '11111111-1111-4111-8111-111111111111', FORGE = '22222222-2222-4222-8222-222222222222'
    const base = fixture()
    // Forge's agent setting would start threads on Claude Code; this computer's starts them on Codex.
    const state: AgentState = { ...base, hostId: FORGE, configuration: { ...base.configuration, defaultModelId: 'claude:same-native-model' },
      connections: [{ hostId: LOCAL, name: 'This computer', kind: 'local', connected: true }, { hostId: FORGE, name: 'forge', kind: 'remote', connected: true }],
      host: { ...base.host, clientHosts: [
        { hostId: LOCAL, connected: true, models: base.host.models, capabilities: caps, providers: base.host.providers, enabledProviders: ['codex', 'claude'], agentModelId: 'codex:same-native-model' },
        { hostId: FORGE, connected: true, models: [], capabilities: caps, providers: base.host.providers },
      ] } }
    provide(state)
    render(<ProvidersSettings />)
    expect(openModels('Codex')).toHaveTextContent('Agent setting')
    fireEvent.click(screen.getByRole('button', { name: 'Close models' }))
    expect(openModels('Claude Code')).not.toHaveTextContent('Agent setting')
  })
  it('says this computer’s host is off, and offers nothing that would reach the selected host, when it is turned off', () => {
    const FORGE = '22222222-2222-4222-8222-222222222222'
    const base = fixture()
    const { command } = provide({ ...base, hostId: FORGE, connections: [{ hostId: FORGE, name: 'forge', kind: 'remote', connected: true }],
      host: { ...base.host, clientHosts: [{ hostId: FORGE, connected: true, models: [], capabilities: caps, providers: base.host.providers }] } })
    render(<ProvidersSettings />)
    expect(screen.getByRole('status')).toHaveTextContent('This computer’s local host is off')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(command).not.toHaveBeenCalled()
  })
  it('asks a provider that needs attention again when Check again is pressed, after someone signs in', async () => {
    const state = fixture()
    state.host.providers = state.host.providers!.map(provider => provider.id === 'codex'
      ? { ...provider, connection: 'error' as const, problem: 'signed-out' as const, error: 'Could not connect Codex. Sign in to Codex on this machine, then connect it again.' } : provider)
    const { command } = provide(state)
    render(<ProvidersSettings />)
    openRow('Codex')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'check-client-updates' }))
    expect(command).toHaveBeenNthCalledWith(1, { type: 'refresh', provider: 'codex' })
    // A connected provider is left alone: Check again then only reads versions.
    command.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'check-client-updates' }))
    expect(command).toHaveBeenCalledTimes(1)
  })
  it('shows three enabled connections and disconnects only the selected provider', async () => {
    const { state, command } = provide()
    render(<ProvidersSettings />)
    for (const label of ['Codex', 'Claude Code', 'Grok Build']) expect(screen.getByRole('switch', { name: `Enable ${label}` })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Grok Build' }))
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Grok Build' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'disconnect', provider: 'grok' }))
    expect(state.configuration.reasoning).toBe('claude')
    expect(command).toHaveBeenCalledTimes(1)
  })
  it('keeps the Agents choice authoritative without a competing provider thread-default control', () => {
    const state = fixture()
    state.configuration.defaultModelId = 'grok:same-native-model'
    const { command } = provide(state)
    render(<ProvidersSettings />)
    // Muse and OpenCode are Owl features: with no Owl answers neither is offered at all (ADR-0079, ADR-0087).
    expect(screen.queryByRole('button', { name: 'Muse' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'OpenCode' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pi' })).toBeNull()
    for (const provider of providerIdSchema.options.filter(id => !HELD.has(id))) {
      fireEvent.click(screen.getByRole('button', { name: PROVIDER_LABELS[provider] }))
      expect(screen.queryByRole('combobox', { name: /default thread model/i })).toBeNull()
    }
    expect(state.configuration.reasoning).toBe('claude')
    expect(command).not.toHaveBeenCalled()
  })
  it('keeps Devin disabled on upgrade and explains native setup and data handling', async () => {
    const state = fixture()
    const devin = state.host.providers!.find(provider => provider.id === 'devin')!
    devin.connection = 'disconnected'
    const { command } = provide(state)
    render(<ProvidersSettings />)
    expect(screen.queryByRole('switch', { name: 'Enable Devin' })).toBeNull()
    showDisconnected()
    expect(screen.getByRole('switch', { name: 'Enable Devin' })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Devin' }))
    expect(screen.getByText(/Install Devin CLI and run devin auth login/)).toBeVisible()
    expect(screen.getByText(/Devin keeps its own history and analytics, outside Sotto.s control/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Devin' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'connect', provider: 'devin', notice: false }))
    expect(state.configuration.reasoning).toBe('claude')
  })
  it('regroups an open provider when its local connection changes and folds the disconnected rows with Escape', () => {
    const state = fixture()
    const claude = state.host.providers!.find(provider => provider.id === 'claude')!
    claude.connection = 'connecting'
    provide(state)
    const view = render(<ProvidersSettings />)
    expect(screen.queryByRole('button', { name: 'Claude Code' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Disconnected providers 1', expanded: false })).toBeVisible()
    showDisconnected()
    const panel = openRow('Claude Code')
    claude.connection = 'connected'
    view.rerender(<ProvidersSettings />)
    expect(screen.queryByRole('button', { name: /^Disconnected providers/u })).toBeNull()
    expect(screen.getByRole('region', { name: 'Claude Code details' })).toBe(panel)
    claude.connection = 'disconnected'
    view.rerender(<ProvidersSettings />)
    const header = screen.getByRole('button', { name: 'Claude Code' })
    fireEvent.keyDown(header, { key: 'Escape' })
    expect(header).toHaveFocus()
    fireEvent.keyDown(header, { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Disconnected providers 1', expanded: false })).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Claude Code' })).toBeNull()
  })
  it('opens one row at a time in place, and closes the open row from its header or with Escape', () => {
    provide()
    render(<ProvidersSettings />)
    const codex = screen.getByRole('button', { name: 'Codex' })
    const claude = screen.getByRole('button', { name: 'Claude Code' })
    // Every row starts closed.
    expect(screen.queryByRole('region', { name: /details$/u })).toBeNull()
    expect(codex).toHaveAttribute('aria-expanded', 'false')
    expect(codex).not.toHaveAttribute('aria-controls')
    // Codex's row opens in place, showing its connection, client and models; the others stay closed.
    fireEvent.click(codex)
    expect(codex).toHaveAttribute('aria-expanded', 'true')
    const panel = screen.getByRole('region', { name: 'Codex details' })
    expect(codex).toHaveAttribute('aria-controls', panel.id)
    expect(within(panel).getByRole('button', { name: 'Disconnect Codex' })).toBeVisible()
    expect(within(panel).getByText('Installed client')).toBeVisible()
    expect(within(panel).getByRole('button', { name: 'Show Codex models, 1 model' })).toBeVisible()
    expect(claude).toHaveAttribute('aria-expanded', 'false')
    expect(claude).not.toHaveAttribute('aria-controls')
    expect(screen.queryByRole('tablist')).toBeNull()
    // Opening another row closes the first.
    fireEvent.click(claude)
    expect(claude).toHaveAttribute('aria-expanded', 'true')
    expect(codex).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('region', { name: 'Codex details' })).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Claude Code details' })).getByRole('button', { name: 'Show Claude Code models, 1 model' })).toBeVisible()
    // Its header closes it again, leaving none open.
    fireEvent.click(claude)
    expect(screen.queryByRole('region', { name: /details$/u })).toBeNull()
    // Escape inside an open row closes it and gives focus back to its header.
    fireEvent.click(claude)
    const disconnect = screen.getByRole('button', { name: 'Disconnect Claude Code' })
    disconnect.focus()
    fireEvent.keyDown(disconnect, { key: 'Escape' })
    expect(claude).toHaveAttribute('aria-expanded', 'false')
    expect(claude).toHaveFocus()
  })
  it('moves between the rows’ headers with Up and Down, Home and End', () => {
    provide()
    render(<ProvidersSettings />)
    const shown = providerIdSchema.options.filter(id => !HELD.has(id)).map(id => screen.getByRole('button', { name: PROVIDER_LABELS[id] }))
    shown[0]!.focus()
    fireEvent.keyDown(shown[0]!, { key: 'ArrowDown' })
    expect(shown[1]).toHaveFocus()
    fireEvent.keyDown(shown[1]!, { key: 'ArrowUp' })
    expect(shown[0]).toHaveFocus()
    // Up from the first goes round to the last, and Down from the last back to the first.
    fireEvent.keyDown(shown[0]!, { key: 'ArrowUp' })
    expect(shown.at(-1)).toHaveFocus()
    fireEvent.keyDown(shown.at(-1)!, { key: 'ArrowDown' })
    expect(shown[0]).toHaveFocus()
    fireEvent.keyDown(shown[0]!, { key: 'End' })
    expect(shown.at(-1)).toHaveFocus()
    fireEvent.keyDown(shown.at(-1)!, { key: 'Home' })
    expect(shown[0]).toHaveFocus()
    // Moving opens nothing, and the switch beside a header keeps its own keys.
    expect(screen.queryAllByRole('region', { name: /details$/u })).toHaveLength(0)
    const toggle = screen.getByRole('switch', { name: 'Enable Codex' })
    toggle.focus()
    fireEvent.keyDown(toggle, { key: 'ArrowDown' })
    expect(toggle).toHaveFocus()
  })
  it('offers Muse in Sotto Owl with its own sign-in guidance (ADR-0079)', async () => {
    provide()
    render(<AppProvider bridge={createBridge({ getUpdateStatus: async () => ({ currentVersion: '0.1.37-owl.20261012.1', releaseTrack: 'owl', owlFeatures: { watcher: false, muse: true }, phase: { phase: 'unsupported' }, checkedAt: null }) as never })} createController={createController}><ProvidersSettings /></AppProvider>)
    const muse = await screen.findByRole('button', { name: 'Muse' })
    fireEvent.click(muse)
    expect(screen.getByText(/Uses your Muse sign-in on this computer/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy Muse login command' })).toBeVisible()
  })
  it('shows a provider-specific failure and retries it while others stay connected', async () => {
    const state = fixture()
    state.host.providers![1] = { ...state.host.providers![1]!, connection: 'error', error: 'Sign in to Claude Code.' }
    const { command } = provide(state)
    render(<ProvidersSettings />)
    showDisconnected()
    // The error shows under Claude Code's row while it is closed.
    expect(screen.getByRole('button', { name: 'Claude Code' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('alert')).toHaveTextContent('Sign in to Claude Code.')
    expect(within(screen.getByRole('button', { name: 'Claude Code' })).getByText('Needs attention')).toBeInTheDocument()
    openRow('Claude Code')
    expect(screen.getByRole('alert')).toHaveTextContent('Sign in to Claude Code.')
    fireEvent.click(screen.getByRole('button', { name: 'Retry Claude Code' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'connect', provider: 'claude', notice: false }))
    expect(state.host.providers![0]!.connection).toBe('connected')
  })
  it('shows only the open provider catalog and keeps new-thread defaults in Agents settings', () => {
    provide()
    const view = render(<ProvidersSettings />)
    const models = openModels('Claude Code')
    expect(within(models).getByText('claude model')).toBeVisible()
    expect(within(models).queryByText('codex model')).toBeNull()
    expect(screen.queryByLabelText('Reasoning account')).toBeNull()
    view.unmount()
    render(<AgentSetupFields />)
    expect(screen.queryByLabelText('Reasoning account')).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Thread model' })).toHaveTextContent('coordinator-model')
    expect(screen.queryByLabelText('Thread provider')).toBeNull()
  })
  it('keeps existing thread model choices in its provider and disables them when that provider is offline', () => {
    const state = fixture()
    const command = vi.fn(async () => state)
    const view = render(<ThreadOptions thread={state.host.threads[0]!} state={state} command={command} />)
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    expect(screen.getByRole('option', { name: 'codex model' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'claude model' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close model picker' }))
    state.host.providers![0]!.connection = 'disconnected'
    view.rerender(<ThreadOptions thread={state.host.threads[0]!} state={state} command={command} />)
    expect(screen.getByRole('combobox', { name: 'Thread model' })).toBeDisabled()
  })
  it('offers only permissions on a started thread whose provider cannot change its model', async () => {
    const state = fixture()
    const grok = state.host.providers!.find(provider => provider.id === 'grok')!
    grok.capabilities = { ...caps, configureThreadModel: false }
    state.host.models = state.host.models.map(model => model.providerId === 'grok' ? { ...model, reasoningEfforts: ['low', 'high'], runtimeModes: ['approval-required', 'auto', 'full-access'] } : model)
    const thread = { ...state.host.threads[0]!, id: 'grok-thread', providerId: 'grok' as const, modelId: 'grok:same-native-model', runtimeMode: 'approval-required' as const, reasoningEffort: 'high' }
    state.host.threads = [thread]
    const command = vi.fn(async () => state)
    render(<ThreadOptions thread={thread} state={state} command={command} />)
    expect(screen.getByRole('combobox', { name: 'Thread model' })).toBeDisabled()
    expect(screen.queryByRole('combobox', { name: 'Thread reasoning' })).toBeNull()
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread permissions' }))
    fireEvent.click(screen.getByRole('option', { name: 'Full access' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'grok-thread', runtimeMode: 'full-access' }))
  })
  it.each([false, true])('says why a started Grok thread keeps its effort, from the keyboard and to a screen reader (quiet %s)', quietComposer => {
    const state = fixture()
    const grok = state.host.providers!.find(provider => provider.id === 'grok')!
    grok.capabilities = { ...caps, configureThreadModel: false }
    state.host.models = state.host.models.map(model => model.providerId === 'grok' ? { ...model, reasoningEfforts: ['low', 'high'] } : model)
    const thread = { ...state.host.threads[0]!, id: 'grok-thread', providerId: 'grok' as const, modelId: 'grok:same-native-model', reasoningEffort: 'high' }
    state.host.threads = [thread]
    const command = vi.fn(async () => state)
    render(<ThreadOptions thread={thread} state={state} command={command} {...(quietComposer ? { quiet: { effortScore: 0 } } : {})} />)
    const reason = 'Grok Build keeps the effort a thread started on. To use another level, start a new thread.'
    const chip = screen.getByRole('button', { name: 'Thread reasoning, High' })
    // Reachable, said to be unavailable, and described by its reason; it opens nothing.
    expect(chip).not.toBeDisabled()
    expect(chip).toHaveAttribute('aria-disabled', 'true')
    expect(chip).toHaveAccessibleDescription(reason)
    expect(screen.getByRole('tooltip', { hidden: true })).not.toHaveAttribute('data-shown')
    fireEvent.click(chip)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveAttribute('data-shown')
    fireEvent.keyDown(chip, { key: 'Escape' })
    expect(screen.getByRole('tooltip', { hidden: true })).not.toHaveAttribute('data-shown')
    // A press from the keyboard shows it too, and leaving the chip puts it away.
    fireEvent.click(chip)
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveAttribute('data-shown')
    fireEvent.blur(chip)
    expect(screen.getByRole('tooltip', { hidden: true })).not.toHaveAttribute('data-shown')
    expect(command).not.toHaveBeenCalled()
  })
  it('keeps the effort chip a choice where the provider can change a started thread', () => {
    const state = fixture()
    state.host.models = state.host.models.map(model => model.providerId === 'grok' ? { ...model, reasoningEfforts: ['low', 'high'] } : model)
    const thread = { ...state.host.threads[0]!, id: 'grok-thread', providerId: 'grok' as const, modelId: 'grok:same-native-model', reasoningEffort: 'high' }
    state.host.threads = [thread]
    render(<ThreadOptions thread={thread} state={state} command={vi.fn(async () => state)} />)
    expect(screen.getByRole('combobox', { name: 'Thread reasoning' })).not.toBeDisabled()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })
  /** A started Devin thread on a model changed by `model`, its provider keeping the model but not the effort. */
  function devinThread(model: Partial<AgentModel>) {
    const state = fixture()
    state.host.providers!.find(provider => provider.id === 'devin')!.capabilities = { ...caps, configureThreadModel: false, configureThreadEffort: true }
    state.host.models = state.host.models.map(entry => entry.providerId === 'devin' ? { ...entry, ...model } : entry)
    const thread = { ...state.host.threads[0]!, id: 'devin-thread', providerId: 'devin' as const, modelId: 'devin:same-native-model', ...(model.reasoningEfforts?.length ? { reasoningEffort: 'high' } : {}) }
    state.host.threads = [thread]
    return { state, thread, command: vi.fn(async () => state) }
  }
  it('lets a started Devin thread change its effort while its model stays', async () => {
    const { state, thread, command } = devinThread({ reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' })
    render(<ThreadOptions thread={thread} state={state} command={command} />)
    expect(screen.getByRole('combobox', { name: 'Thread model' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Thread reasoning' })).not.toBeDisabled()
    expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  })
  it.each([false, true])('says a Devin model with no effort levels has none to choose (quiet %s)', quietComposer => {
    const { state, thread, command } = devinThread({ reasoningEfforts: [], noReasoningEfforts: true })
    render(<ThreadOptions thread={thread} state={state} command={command} {...(quietComposer ? { quiet: { effortScore: 0 } } : {})} />)
    const chip = screen.getByRole('button', { name: 'Thread reasoning, Provider default' })
    expect(chip).toHaveAttribute('aria-disabled', 'true')
    expect(chip).toHaveAccessibleDescription('Devin offers no effort levels for devin model. It runs at the model’s own setting.')
    fireEvent.click(chip)
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveAttribute('data-shown')
    expect(command).not.toHaveBeenCalled()
  })
  it('shows no effort chip for a Devin model whose levels are not read yet', () => {
    const { state, thread, command } = devinThread({})
    render(<ThreadOptions thread={thread} state={state} command={command} />)
    expect(screen.queryByRole('combobox', { name: 'Thread reasoning' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Thread reasoning/u })).toBeNull()
  })
  it.each([undefined, 'grok'] as const)('does not queue a healthy send behind provider connection %s in the renderer', async provider => {
    const state = fixture()
    const { promise: gate, resolve: release } = deferred<void>()
    const bridge: AgentBridge = { get: async () => state, onState: () => () => undefined,
      command: vi.fn(async command => { if (command.type === 'connect') await gate; return state }) }
    const { result } = renderHook(() => useAgentConnection(bridge))
    await waitFor(() => expect(result.current.state).not.toBeNull())
    let connecting!: Promise<AgentState | null>
    let sending!: Promise<AgentState | null>
    try {
      act(() => { connecting = result.current.command({ type: 'connect', ...(provider ? { provider } : {}) }) })
      act(() => { sending = result.current.command({ type: 'manual-send', threadId: 'thread', text: 'Hello', draftId: '00000000-0000-4000-8000-000000000001' }) })
      await waitFor(() => expect(bridge.command).toHaveBeenCalledWith(expect.objectContaining({ type: 'manual-send' })))
    } finally { await act(async () => { release(); await connecting; await sending }) }
  })
})

describe('a provider’s models, in provider settings', () => {
  function withModels(): AgentState {
    const state = fixture()
    state.host.models = [
      { id: 'codex:sol', name: 'GPT-6.1-Sol', provider: 'Codex', providerId: 'codex', ready: true, reasoningEfforts: ['low', 'high'] },
      { id: 'codex:mini', name: 'GPT-6-Codex-Mini', provider: 'Codex', providerId: 'codex', ready: true },
      { id: 'codex:retired', name: 'GPT-5-Retired', provider: 'Codex', providerId: 'codex', ready: false },
      { id: 'claude:opus', name: 'Opus 5.5', provider: 'Claude Code', providerId: 'claude', ready: true },
    ]
    return state
  }
  it('lists only the models the provider can use, behind a small field', () => {
    provide(withModels())
    render(<ProvidersSettings />)
    // The field counts usable models only, and no model shows until it is pressed.
    const field = within(openRow('Codex')).getByRole('button', { name: 'Show Codex models, 2 models' })
    expect(field).toHaveTextContent('2 models')
    expect(field).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('GPT-6.1-Sol')).toBeNull()
    fireEvent.click(field)
    expect(field).toHaveAttribute('aria-expanded', 'true')
    const list = screen.getByRole('dialog', { name: 'Codex models' })
    expect(within(list).getByText('GPT-6.1-Sol')).toBeVisible()
    expect(within(list).getByText('Low · High')).toBeVisible()
    expect(within(list).getByText('GPT-6-Codex-Mini')).toBeVisible()
    // A model the provider lists but cannot run is left out, not labelled.
    expect(within(list).queryByText('GPT-5-Retired')).toBeNull()
    expect(screen.queryByText('Unavailable')).toBeNull()
    expect(within(list).queryByText('Opus 5.5')).toBeNull()
  })
  it('says why there is no list when every model is unavailable', () => {
    const state = withModels()
    state.host.models = state.host.models.map(model => ({ ...model, ready: false }))
    provide(state)
    render(<ProvidersSettings />)
    const row = openRow('Codex')
    expect(within(row).queryByRole('button', { name: /^Show Codex models/u })).toBeNull()
    expect(row).toHaveTextContent('Codex lists no model you can use now. Check your Codex sign-in and plan, then refresh this provider.')
  })
  it('asks a disconnected provider to connect, though its last models are still in the catalog', () => {
    // Disconnecting keeps a provider's models, each marked not ready, until it connects again.
    const state = withModels()
    state.host.models = state.host.models.map(model => ({ ...model, ready: false }))
    state.host.providers = state.host.providers!.map(provider => provider.id === 'codex' ? { ...provider, connection: 'disconnected' as const } : provider)
    provide(state)
    render(<ProvidersSettings />)
    const row = openRow('Codex')
    expect(within(row).queryByRole('button', { name: /^Show Codex models/u })).toBeNull()
    expect(row).toHaveTextContent('Connect Codex to load its models.')
    expect(row).not.toHaveTextContent('sign-in and plan')
  })
  it('searches the list, then clears the search and closes on Escape, leaving the row open', () => {
    provide(withModels())
    render(<ProvidersSettings />)
    const field = within(openRow('Codex')).getByRole('button', { name: 'Show Codex models, 2 models' })
    fireEvent.click(field)
    const search = screen.getByRole('textbox', { name: 'Search models' })
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: 'codex mini' } })
    const list = screen.getByRole('dialog', { name: 'Codex models' })
    expect(within(list).getByText('GPT-6-Codex-Mini')).toBeVisible()
    expect(within(list).queryByText('GPT-6.1-Sol')).toBeNull()
    fireEvent.change(search, { target: { value: 'nothing like this' } })
    expect(within(list).getByText('No matching models.')).toBeVisible()
    fireEvent.change(search, { target: { value: '' } })
    // Down from search reaches the first row and moves along the rows; Up from the first goes back to search.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows[0]).toHaveFocus()
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' })
    expect(rows[1]).toHaveFocus()
    fireEvent.keyDown(rows[1]!, { key: 'ArrowUp' })
    fireEvent.keyDown(rows[0]!, { key: 'ArrowUp' })
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: 'nothing like this' } })
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(search).toHaveValue('')
    expect(within(list).getByText('GPT-6.1-Sol')).toBeVisible()
    fireEvent(list, new Event('cancel', { cancelable: true }))
    expect(screen.queryByRole('dialog', { name: 'Codex models' })).toBeNull()
    expect(field).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Codex' })).toHaveAttribute('aria-expanded', 'true')
  })
  it('lists a provider’s models under each model source, and a source’s name finds them', () => {
    const state = fixture()
    state.host.models = [
      { id: 'codex:a', name: 'Model A', provider: 'Codex', providerId: 'codex', ready: true, source: 'Anthropic' },
      { id: 'codex:b', name: 'Model B', provider: 'Codex', providerId: 'codex', ready: true, source: 'Google' },
    ]
    provide(state)
    render(<ProvidersSettings />)
    const list = openModels('Codex')
    expect(within(within(list).getByRole('region', { name: 'Anthropic' })).getByText('Model A')).toBeVisible()
    expect(within(within(list).getByRole('region', { name: 'Google' })).getByText('Model B')).toBeVisible()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search models' }), { target: { value: 'google' } })
    expect(within(list).queryByText('Model A')).toBeNull()
    expect(within(list).getByText('Model B')).toBeVisible()
  })
})

describe('the installed client, in provider settings', () => {
  it('names the installed and published versions, and updates on a press', async () => {
    const state = fixture()
    state.clientUpdates = [{ id: 'codex', installed: '0.155.1', published: '0.156.0', behind: true, channel: 'npm',
      command: 'npm install -g @openai/codex@latest', canInstall: true, checkedAt: new Date().toISOString(), state: 'idle' }]
    const { command } = provide(state)
    render(<ProvidersSettings />)
    openRow('Codex')
    expect(screen.getByText('0.155.1 is installed; 0.156.0 is published. Your threads keep working while it installs.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'update-client', provider: 'codex' }))
  })

  it('offers Update to the published version on a closed row, and updates from it', async () => {
    const state = fixture()
    state.clientUpdates = [{ id: 'claude', installed: '2.1.4', published: '2.1.7', behind: true, channel: 'npm',
      command: 'npm install -g @anthropic-ai/claude-code@latest', canInstall: true, checkedAt: new Date().toISOString(), state: 'idle' }]
    const { command } = provide(state)
    render(<ProvidersSettings />)
    expect(screen.getByRole('button', { name: 'Claude Code' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: /^Update Codex/u })).toBeNull()
    const chip = screen.getByRole('button', { name: 'Update Claude Code to 2.1.7' })
    expect(chip).toHaveTextContent('Update to 2.1.7')
    fireEvent.click(chip)
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'update-client', provider: 'claude' }))
  })

  it('offers no Update chip while client update checks are off', () => {
    const state = fixture()
    state.configuration.checkClientUpdates = false
    state.clientUpdates = [{ id: 'claude', installed: '2.1.4', published: '2.1.7', behind: true, channel: 'npm',
      canInstall: true, checkedAt: new Date().toISOString(), state: 'idle' }]
    provide(state)
    render(<ProvidersSettings />)
    expect(screen.queryByRole('button', { name: /^Update Claude Code/u })).toBeNull()
  })

  it('says mise does not list the published version yet, in its own words rather than main’s', () => {
    const state = fixture()
    state.clientUpdates = [{ id: 'codex', installed: '0.163.0', published: '0.164.0', behind: true, channel: 'mise', command: 'mise install codex@0.164.0',
      canInstall: true, checkedAt: new Date().toISOString(), state: 'failed', step: 1, failure: 'not-listed', error: 'mise does not list Codex 0.164.0 yet.' }]
    provide(state)
    render(<ProvidersSettings />)
    openRow('Codex')
    expect(screen.getByText('0.163.0 is installed. mise does not list 0.164.0 yet, so Sotto could not install it. Try again later.')).toBeTruthy()
  })

  it('says when a client is newer than the version Sotto checked', () => {
    const state = fixture()
    state.host.providers = state.host.providers!.map(provider => provider.id === 'codex' ? { ...provider, verifiedVersion: '0.150.0' } : provider)
    state.clientUpdates = [{ id: 'codex', installed: '0.155.1', published: '0.155.1', behind: false, channel: 'npm',
      canInstall: false, checkedAt: new Date().toISOString(), state: 'idle' }]
    provide(state)
    render(<ProvidersSettings />)
    openRow('Codex')
    expect(screen.getByText(/newer than the 0\.150\.0 Sotto has checked/u)).toBeTruthy()
  })

  it('updates with a thread working, and says the threads keep working rather than warning', async () => {
    const state = fixture()
    state.host.threads = [{ id: 'busy', providerId: 'codex', projectId: 'project', title: 'Codex work', modelId: 'codex:same-native-model', status: 'running', messages: [], requests: [] }]
    state.clientUpdates = [{ id: 'codex', installed: '0.155.1', published: '0.156.0', behind: true, channel: 'npm',
      command: 'npm install -g @openai/codex@latest', canInstall: true, checkedAt: new Date().toISOString(), state: 'idle' }]
    const { command } = provide(state)
    render(<ProvidersSettings />)
    openRow('Codex')
    expect(screen.getByText(/0\.156\.0 is published\. Your threads keep working while it installs\./u)).toBeTruthy()
    expect(screen.queryByText(/stops/u)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'update-client', provider: 'codex' }))
  })
})

describe('idle compaction on Claude Code’s page (ADR-0127)', () => {
  it('shows the switch only for Claude Code and saves what the user chooses', () => {
    provide()
    const onChange = vi.fn()
    render(<ProvidersSettings compactIdle={{ checked: true, onChange }} />)
    expect(screen.queryByRole('switch', { name: 'Compact idle threads' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code' }))
    const toggle = screen.getByRole('switch', { name: 'Compact idle threads' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText(/After 54 minutes idle, Sotto compacts a large Claude thread/)).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith(false)
  })
  it('opens at Claude Code when a thread’s Turn off sent the user here, and only that once', () => {
    const state = fixture()
    state.host.providers!.find(provider => provider.id === 'claude')!.connection = 'disconnected'
    provide(state)
    aimProviderSettings('claude')
    const view = render(<ProvidersSettings compactIdle={{ checked: true, onChange: vi.fn() }} />)
    expect(screen.getByRole('switch', { name: 'Compact idle threads' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Disconnected providers/u })).toHaveAttribute('aria-expanded', 'true')
    expect(takeAimedProvider()).toBeUndefined()
    view.unmount()
    render(<ProvidersSettings compactIdle={{ checked: true, onChange: vi.fn() }} />)
    expect(screen.queryByRole('switch', { name: 'Compact idle threads' })).not.toBeInTheDocument()
  })
})

describe('a provider that cannot connect yet, on its folded row (ADR-0200)', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const withProblem = (id: ProviderId, problem: 'signed-out' | 'not-installed' | 'too-old' | 'cannot-start', error: string): AgentState => {
    const state = fixture()
    state.configuration = { ...state.configuration, enabledProviders: [...new Set([...state.configuration.enabledProviders ?? [], id])] }
    state.host.providers = state.host.providers!.map(provider => provider.id === id ? { ...provider, connection: 'error' as const, problem, error } : provider)
    return state
  }

  it('says Not signed in in a word, keeps the client’s sentence for the opened row, and signs Codex in from a dialog', async () => {
    const waiting = { id: '11111111-1111-4111-8111-111111111111', provider: 'codex' as const, shape: 'device-code' as const, stage: 'waiting' as const, code: 'WDJB-MJHTQ', page: 'auth.openai.com' }
    const signIn = vi.fn(async (step: { type: string }) => step.type === 'cancel' ? null : waiting)
    vi.stubGlobal('sotto', { providerSignIn: { signIn } })
    const { command } = provide(withProblem('codex', 'signed-out', 'Could not connect Codex. Sign in to Codex on this machine, then connect it again.'))
    render(<ProvidersSettings />)
    showDisconnected()
    expect(within(screen.getByRole('button', { name: 'Codex' })).getByText('Not signed in')).toBeInTheDocument()
    // The folded row names the problem and offers the way past it; the client's own sentence is not an alert under it.
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Codex' }))
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to Codex on This computer' })
    expect(signIn).toHaveBeenCalledWith({ type: 'start', provider: 'codex' })
    expect(await within(dialog).findByText('WDJB-MJHTQ')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open sign-in page' }))
    await waitFor(() => expect(signIn).toHaveBeenCalledWith({ type: 'open', signInId: waiting.id }))
    // Cancel stops the sign-in, and Sotto checks the provider again.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(signIn).toHaveBeenCalledWith({ type: 'cancel', signInId: waiting.id }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'refresh', provider: 'codex' }))
    expect(within(openRow('Codex')).getByText('Could not connect Codex. Sign in to Codex on this machine, then connect it again.')).toBeInTheDocument()
  })

  it('offers no Sign in where Sotto cannot run the sign-in, and shows Devin’s command with Copy instead', async () => {
    const deliverOutput = vi.fn(async () => 'copied' as const)
    vi.stubGlobal('sotto', { providerSignIn: { signIn: vi.fn() }, deliverOutput })
    provide(withProblem('devin', 'signed-out', 'Sign in to Devin.'))
    render(<ProvidersSettings />)
    showDisconnected()
    expect(within(screen.getByRole('button', { name: 'Devin' })).getByText('Not signed in')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in to Devin' })).toBeNull()
    const row = openRow('Devin')
    expect(within(row).getByText('devin auth login')).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: 'Copy Devin login command' }))
    expect(await within(row).findByText('Devin login command copied.')).toBeInTheDocument()
  })

  it('offers Install guide for a provider that is not installed, and says the address when the browser does not open', async () => {
    const openExternalLink = vi.fn(async () => ({ ok: true as const }))
    vi.stubGlobal('sotto', { openExternalLink })
    provide(withProblem('grok', 'not-installed', 'Grok Build was not found.'))
    const view = render(<ProvidersSettings />)
    showDisconnected()
    expect(within(screen.getByRole('button', { name: 'Grok Build' })).getByText('Not installed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in to Grok Build' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open the Grok Build install guide' }))
    await waitFor(() => expect(openExternalLink).toHaveBeenCalledWith('https://docs.x.ai/build/overview'))
    expect(screen.queryByRole('alert')).toBeNull()
    view.unmount()
    vi.stubGlobal('sotto', { openExternalLink: vi.fn(async () => ({ ok: false as const })) })
    render(<ProvidersSettings />)
    showDisconnected()
    fireEvent.click(screen.getByRole('button', { name: 'Open the Grok Build install guide' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Your browser did not open. Go to docs.x.ai/build/overview to install Grok Build.')
  })

  it('keeps the client’s sentence in the opened row when a retry fails for the same reason', async () => {
    const said = 'Could not connect Codex. Sign in to Codex on this machine, then connect it again.'
    const state = withProblem('codex', 'signed-out', said)
    const command = vi.fn(async () => ({ ...state, error: said }))
    vi.mocked(useOptionalAgents).mockReturnValue(agentContextFixture(state, command))
    render(<ProvidersSettings />)
    const row = openRow('Codex')
    fireEvent.click(within(row).getByRole('button', { name: 'Retry Codex' }))
    await waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'connect', provider: 'codex', notice: false }))
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Retry Codex' })).toBeEnabled())
    // The same sentence came back from the press: it is said once, in the opened row, and not as an alert under the header.
    expect(within(row).getAllByText(said)).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    expect(screen.queryByText(said)).toBeNull()
  })

  it('offers Sign in before an update on a row that is not signed in, and the update once it is', () => {
    vi.stubGlobal('sotto', { providerSignIn: { signIn: vi.fn() } })
    const state = withProblem('claude', 'signed-out', 'Sign in to Claude Code.')
    state.clientUpdates = [{ id: 'claude', installed: '2.1.4', published: '2.1.7', behind: true, channel: 'npm',
      command: 'npm install -g @anthropic-ai/claude-code@latest', canInstall: true, checkedAt: new Date().toISOString(), state: 'idle' }]
    provide(state)
    const view = render(<ProvidersSettings />)
    showDisconnected()
    expect(screen.getByRole('button', { name: 'Sign in to Claude Code' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Update Claude Code to 2.1.7' })).toBeNull()
    view.unmount()
    state.host.providers = state.host.providers!.map(provider => provider.id === 'claude' ? { id: provider.id, name: provider.name, version: provider.version, connection: 'connected' as const, capabilities: provider.capabilities } : provider)
    provide(state)
    render(<ProvidersSettings />)
    expect(screen.queryByRole('button', { name: 'Sign in to Claude Code' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Update Claude Code to 2.1.7' })).toBeInTheDocument()
  })

  it.each([['too-old', 'Too old to use'], ['cannot-start', 'Can’t be started']] as const)('says %s in the same words for every provider', (problem, word) => {
    provide(withProblem('claude', problem, 'Claude Code said something of its own.'))
    render(<ProvidersSettings />)
    showDisconnected()
    expect(within(screen.getByRole('button', { name: 'Claude Code' })).getByText(word.replace('’', "'"))).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('still says Needs attention, with the client’s sentence under the row, for a problem Sotto has no word for', () => {
    const state = fixture()
    state.host.providers![1] = { ...state.host.providers![1]!, connection: 'error', error: 'Claude Code stopped answering.' }
    provide(state)
    render(<ProvidersSettings />)
    showDisconnected()
    expect(within(screen.getByRole('button', { name: 'Claude Code' })).getByText('Needs attention')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Claude Code stopped answering.')
  })
})
