// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentCommand, AgentRuntimeMode, AgentState, AgentThread } from '../../../src/shared/agents'
import { E2E_THREADS_NOW } from '../../../src/shared/e2e'
import { DEFAULT_SETTINGS } from '../../../src/shared/settings'
import type { WatcherIdentity, WatcherOwnChange, WatcherThreadTarget } from '../../../src/shared/watcher'
import type { WatcherBridge, WatcherRoomResult, WatcherRoomState } from '../../../src/shared/watcherRoom'
import type { AppContextValue, AppNavigation } from '../../../src/renderer/src/state/AppContext'
import { useOptionalApp } from '../../../src/renderer/src/state/AppContext'
import { useAgents, useOptionalAgents } from '../../../src/renderer/src/agents/AgentContext'
import { SidebarChromeProvider } from '../../../src/renderer/src/agents/SidebarFrame'
import { ThreadsView } from '../../../src/renderer/src/agents/ThreadsView'
import { codexModeLine, cursorModeLine } from '../../../src/renderer/src/agents/permissionPresentation'
import { ThreadDraftStore } from '../../../src/renderer/src/agents/threadDraftStore'
import { rowOffers } from '../../../src/renderer/src/agents/threadMenu'
import { WatcherRoomProvider, targetForThread, watchedTargets } from '../../../src/renderer/src/watcher/watcherRoom'
import { roomView } from '../../../src/renderer/src/watcher/WatcherBeside'
import { WatcherView } from '../../../src/renderer/src/watcher/WatcherView'
import { WatcherOwnChangeLine } from '../../../src/renderer/src/watcher/WatcherOwnChange'
import { watcherModeDescriptions, WATCHER_PERMISSIONS_FOOT } from '../../../src/renderer/src/watcher/WatcherPermissionChip'
import { watchNotices } from '../../../src/renderer/src/watcher/watchNotice'
import { firstMessage } from '../../../src/renderer/src/watcher/watcherFirstMessage'
import { agentContextFixture } from '../../fixtures/agentContext'
import { threadsStateFixture } from '../../fixtures/agentState'
import { openSidebarFolders } from '../../fixtures/renderer/liveAgentState'

vi.mock('../../../src/renderer/src/state/AppContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/renderer/src/state/AppContext')>(),
  useOptionalApp: vi.fn(),
}))
vi.mock('../../../src/renderer/src/agents/AgentContext', () => ({ useAgents: vi.fn(), useOptionalAgents: vi.fn() }))

const NOW = E2E_THREADS_NOW
const HOST = '6c0f8f0e-7b1e-4d5a-9a43-1f4f0f3b2a10'
const REQUEST = '2b8f3c1d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const WATCH = '5d1f0a6e-2c3b-4a59-8e7d-6f5e4d3c2b1a'
const target = (threadId: string): WatcherThreadTarget => ({ hostId: HOST, threadId })
const at = new Date(NOW).toISOString()
const identity: WatcherIdentity = { target: target('watcher'), projectId: 'workshop', provider: 'codex', creationOperationId: '7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b', createdAt: at }

function watcherThread(): AgentThread {
  return { id: 'watcher', kind: 'watcher', title: 'Watcher', projectId: 'workshop', modelId: 'codex:gpt', providerId: 'codex', status: 'idle', requests: [],
    messages: [{ id: 'watcher-1', role: 'user', text: 'Fix the install line.', createdAt: at }, { id: 'watcher-2', role: 'assistant', text: 'Fixed it in two files.', createdAt: at }] }
}

function stateWithWatcher(): AgentState {
  const state = threadsStateFixture()
  state.hostId = HOST
  state.host.threads.push(watcherThread())
  openSidebarFolders(state)
  return state
}

const row = (threadId: string, title: string, patch: Partial<WatcherRoomState['watchedThreads'][number]> = {}): WatcherRoomState['watchedThreads'][number] =>
  ({ target: target(threadId), title, watched: true, paused: false, status: 'running', connected: true, settled: false, backgroundWorkCount: 0, waitsOn: [], participation: [], ...patch })

/** Watcher on Ask for approval, watching Footer links with a standing watch. */
function roomState(patch: Partial<WatcherRoomState> = {}): WatcherRoomState {
  return {
    current: identity, currentOptions: { modelId: 'codex:gpt', reasoningEffort: null, runtimeMode: 'approval-required', status: 'idle', connected: true }, history: [],
    runtimeMode: 'approval-required', standingWatches: [{ id: WATCH, target: target('footer-links'), createdAt: at, generation: 0 }], ownChanges: [],
    requests: [], watchedThreads: [row('footer-links', 'Footer links')],
    receipts: [], recoveryNotice: null, observedAt: at, ...patch,
  }
}

const later = (seconds: number): string => new Date(NOW + seconds * 1_000).toISOString()

/** A bridge that answers the way the contract says main does: fresh state, with the change made. */
function fakeBridge(initial: WatcherRoomState, legacy = false) {
  let state = initial
  const listeners = new Set<(next: WatcherRoomState) => void>()
  const ok = (next: WatcherRoomState): WatcherRoomResult => { state = next; return { status: 'ok', state } }
  const same = (a: WatcherThreadTarget, b: WatcherThreadTarget): boolean => a.hostId === b.hostId && a.threadId === b.threadId
  const bridge = {
    get: vi.fn(async () => ({ status: 'ok' as const, state })),
    open: vi.fn(async () => ok({ ...state, current: identity })),
    prepareStopAll: vi.fn(),
    stopAll: vi.fn(),
    onChanged: vi.fn((listener: (next: WatcherRoomState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }),
    ...legacy ? {} : {
      setPermission: vi.fn(async ({ runtimeMode }: { runtimeMode: AgentRuntimeMode }) => ok({ ...state, runtimeMode })),
      // As main does: Watch keeps a standing watch, and Stop watching ends it.
      watchThread: vi.fn(async ({ target: wanted }: { target: WatcherThreadTarget }) => ok({ ...state,
        standingWatches: [...(state.standingWatches ?? []).filter(watch => !same(watch.target, wanted)), { id: crypto.randomUUID(), target: wanted, createdAt: at, generation: 0 }],
        watchedThreads: state.watchedThreads.some(entry => same(entry.target, wanted)) ? state.watchedThreads.map(entry => same(entry.target, wanted) ? { ...entry, watched: true } : entry)
          : [...state.watchedThreads, row(wanted.threadId, wanted.threadId)] })),
      unwatchThread: vi.fn(async ({ target: wanted }: { target: WatcherThreadTarget }) => ok({ ...state,
        standingWatches: (state.standingWatches ?? []).filter(watch => !same(watch.target, wanted)),
        watchedThreads: state.watchedThreads.map(entry => same(entry.target, wanted) ? { ...entry, watched: false } : entry) })),
    },
  }
  return { bridge: bridge as unknown as WatcherBridge & typeof bridge & Required<Pick<typeof bridge, 'setPermission' | 'watchThread' | 'unwatchThread'>>,
    publish: (next: WatcherRoomState) => { state = next; for (const listener of listeners) listener(next) } }
}

function mockApp(navigation: AppNavigation, watcherEnabled = true, delegation = false): void {
  vi.mocked(useOptionalApp).mockReturnValue({
    navigation, platform: 'win32', windowMaximized: false, settings: DEFAULT_SETTINGS,
    update: { watcherEnabled, ...delegation ? { owlFeatures: { watcher: watcherEnabled, 'thread-delegation': true } } : {} }, actions: { navigate: vi.fn(), minimizeApp: vi.fn(), toggleMaximizeApp: vi.fn(), hideApp: vi.fn(), updateSettings: vi.fn() },
  } as unknown as AppContextValue)
}

function mockAgents(state: AgentState) {
  const command = vi.fn<(request: AgentCommand) => Promise<AgentState | null>>(async () => state)
  const connection = agentContextFixture(state, command, { threadDrafts: new ThreadDraftStore(command) })
  vi.mocked(useAgents).mockReturnValue(connection)
  vi.mocked(useOptionalAgents).mockReturnValue(connection)
  return command
}

function renderRoom(room: WatcherRoomState, options: { readonly state?: AgentState; readonly legacy?: boolean; readonly enabled?: boolean; readonly delegation?: boolean } = {}) {
  mockApp('watcher', options.enabled ?? true, options.delegation)
  mockAgents(options.state ?? stateWithWatcher())
  const { bridge, publish } = fakeBridge(room, options.legacy)
  const view = render(<WatcherRoomProvider bridge={bridge}><SidebarChromeProvider updateControl={null}><WatcherView now={NOW} /></SidebarChromeProvider></WatcherRoomProvider>)
  return { ...view, bridge, publish }
}

function renderThreads(room: WatcherRoomState, options: { readonly enabled?: boolean; readonly legacy?: boolean } = {}) {
  const state = stateWithWatcher()
  state.activeThreadId = 'footer-links'
  mockApp('threads', options.enabled ?? true)
  mockAgents(state)
  const { bridge, publish } = fakeBridge(room, options.legacy)
  render(<WatcherRoomProvider bridge={bridge}><ThreadsView now={NOW} /></WatcherRoomProvider>)
  return { bridge, publish }
}

// Wait for WatcherRoomProvider's async bridge.get() to mount the room's composer footer (#2420).
const watcherPane = async () => waitFor(() => {
  const pane = screen.getByRole('region', { name: 'Watcher' })
  expect(pane.querySelector('.thread-prompt__footer')).not.toBeNull()
  return pane
})

beforeEach(() => {
  vi.mocked(useAgents).mockReset(); vi.mocked(useOptionalAgents).mockReset(); vi.mocked(useOptionalApp).mockReset()
  localStorage.clear(); roomView.set({ besideId: null, share: 0.5 }); firstMessage.clear()
  const shown = watchNotices.get(); if (shown !== null) watchNotices.dismiss(shown.id)
})
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear() })

describe('Watcher’s permissions chip', () => {
  it('sits after model and reasoning with the four modes, Sotto’s names, a line each and the line that holds in every mode', async () => {
    const state = stateWithWatcher()
    // Main names each model's provider; the shared fixture's Codex model leaves it out.
    state.host.models.find(entry => entry.id === 'codex:gpt')!.providerId = 'codex'
    renderRoom(roomState(), { state })
    const pane = await watcherPane()
    // After the model (and reasoning where the model offers it), as on Threads.
    const chip = within(pane).getByRole('combobox', { name: 'Watcher’s permissions' })
    const model = pane.querySelector('.thread-prompt__footer :is(.thread-prompt__model, [aria-label="Thread model"])')!
    expect(model.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(chip).toHaveTextContent('Ask for approval')
    fireEvent.click(chip)
    const list = screen.getByRole('listbox', { name: 'Watcher’s permissions' })
    // A Codex Watcher reads the lines a Codex thread's menu gives (#2161): Allow edits runs commands in the project
    // without asking, and under Auto Codex's reviewer answers, so the generic lines would be wrong for it.
    expect(within(list).getAllByRole('option').map(option => option.textContent)).toEqual([
      `Ask for approval${codexModeLine('approval-required')}`, `Allow edits${codexModeLine('auto-accept-edits')}`, `Auto${codexModeLine('auto')}`, `Full access${codexModeLine('full-access')}`])
    expect(within(list).getByRole('option', { name: /^Allow edits/u })).toHaveTextContent('Codex edits files and runs commands in the project without asking.')
    expect(within(list).getByRole('option', { name: /^Auto/u })).toHaveTextContent('Codex’s own reviewer, a model run by OpenAI, answers what would come to you.')
    expect(within(list).getByRole('option', { name: /Ask for approval/ })).toHaveAttribute('aria-selected', 'true')
    // The line under the list is read, never chosen: it sits outside the listbox.
    const foot = screen.getByText(WATCHER_PERMISSIONS_FOOT)
    expect(list.contains(foot)).toBe(false)
  })

  it('saves a choice through main, shows it at once, and marks it until the provider confirms', async () => {
    const { bridge, publish } = renderRoom(roomState())
    const pane = await watcherPane()
    const chip = within(pane).getByRole('combobox', { name: 'Watcher’s permissions' })
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('option', { name: /Allow edits/ }))
    await waitFor(() => expect(bridge.setPermission).toHaveBeenCalledWith({ runtimeMode: 'auto-accept-edits' }))
    expect(chip).toHaveFocus()
    await waitFor(() => expect(chip).toHaveTextContent('Allow edits'))
    // Remembered, but the current Watcher still reports Ask for approval: dashed, with what is in force beside it.
    expect(chip).toHaveAttribute('data-pending', 'true')
    expect(chip).toHaveAccessibleDescription('Codex still asks for approval until it confirms.')
    act(() => publish(roomState({ runtimeMode: 'auto-accept-edits', currentOptions: { modelId: 'codex:gpt', reasoningEffort: null, runtimeMode: 'auto-accept-edits', status: 'idle', connected: true }, observedAt: later(30) })))
    await waitFor(() => expect(chip).not.toHaveAttribute('data-pending'))
    expect(chip).toHaveTextContent('Allow edits')
  })

  it('says main’s refusal in its own words and stays on the mode in force', async () => {
    const { bridge } = renderRoom(roomState())
    bridge.setPermission.mockResolvedValueOnce({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'Codex is not connected. Watcher stays on Ask for approval.', retryable: true })
    const pane = await watcherPane()
    const chip = within(pane).getByRole('combobox', { name: 'Watcher’s permissions' })
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('option', { name: /Full access/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Codex is not connected. Watcher stays on Ask for approval.')
    expect(chip).toHaveTextContent('Ask for approval')
  })

  it('answers the keyboard: Enter opens the list on the mode in force, arrows move, Escape closes back to the chip', async () => {
    const user = userEvent.setup()
    const { bridge } = renderRoom(roomState())
    const pane = await watcherPane()
    const chip = within(pane).getByRole('combobox', { name: 'Watcher’s permissions' })
    chip.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('option', { name: /Ask for approval/ })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: /Allow edits/ })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox', { name: 'Watcher’s permissions' })).toBeNull()
    expect(chip).toHaveFocus()
    expect(bridge.setPermission).not.toHaveBeenCalled()
  })

  it('offers only what the provider offers, leading with an unoffered remembered mode as unchoosable', async () => {
    const state = stateWithWatcher()
    state.host.models.find(model => model.id === 'codex:gpt')!.runtimeModes = ['approval-required', 'auto-accept-edits', 'full-access']
    renderRoom(roomState({ runtimeMode: 'auto' }), { state })
    const pane = await watcherPane()
    fireEvent.click(within(pane).getByRole('combobox', { name: 'Watcher’s permissions' }))
    const options = within(screen.getByRole('listbox', { name: 'Watcher’s permissions' })).getAllByRole('option')
    expect(options).toHaveLength(4)
    expect(options[0]).toHaveTextContent('Auto')
    expect(options[0]).toBeDisabled()
    expect(options.slice(1).map(option => option.querySelector('span')?.firstChild?.textContent)).toEqual(['Ask for approval', 'Allow edits', 'Full access'])
  })

  it('offers a Watcher on Cursor exactly Cursor’s three modes, each with the line a Cursor thread’s menu gives it', async () => {
    const state = stateWithWatcher()
    const model = state.host.models.find(entry => entry.id === 'codex:gpt')!
    model.providerId = 'cursor'; model.runtimeModes = ['approval-required', 'auto', 'full-access']
    renderRoom(roomState(), { state })
    fireEvent.click(within(await watcherPane()).getByRole('combobox', { name: 'Watcher’s permissions' }))
    const options = within(screen.getByRole('listbox', { name: 'Watcher’s permissions' })).getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual([
      `Ask for approval${cursorModeLine('approval-required')}`, `Auto${cursorModeLine('auto')}`, `Full access${cursorModeLine('full-access')}`])
    expect(options[0]).toHaveTextContent('It edits files inside the project without asking.')
    expect(options[1]).toHaveTextContent('Its classifier runs on Cursor’s servers')
  })

  it('gives a Watcher on another provider the general lines, with that provider named under Auto, and none of Codex’s', async () => {
    const state = stateWithWatcher()
    state.host.models.find(entry => entry.id === 'codex:gpt')!.providerId = 'claude'
    renderRoom(roomState(), { state })
    fireEvent.click(within(await watcherPane()).getByRole('combobox', { name: 'Watcher’s permissions' }))
    const lines = watcherModeDescriptions('Codex')
    expect(within(screen.getByRole('listbox', { name: 'Watcher’s permissions' })).getAllByRole('option').map(option => option.textContent)).toEqual([
      `Ask for approval${lines['approval-required']}`, `Allow edits${lines['auto-accept-edits']}`, `Auto${lines.auto}`, `Full access${lines['full-access']}`])
  })

  it('is chosen before Watcher exists, and a new Watcher starts on the remembered mode', async () => {
    const { bridge } = renderRoom(roomState({ current: null, currentOptions: null, runtimeMode: 'auto-accept-edits', watchedThreads: [], standingWatches: [] }))
    const choice = await screen.findByRole('group', { name: 'Watcher’s model' })
    const chip = within(choice).getByRole('combobox', { name: 'Watcher’s permissions' })
    expect(chip).toHaveTextContent('Allow edits')
    // Nothing is in force yet, so nothing waits.
    expect(chip).not.toHaveAttribute('data-pending')
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('option', { name: /Ask for approval/ }))
    await waitFor(() => expect(bridge.setPermission).toHaveBeenCalledWith({ runtimeMode: 'approval-required' }))
    await waitFor(() => expect(chip).toHaveTextContent('Ask for approval'))
  })

  it.each([
    ['works', (thread: AgentThread) => { thread.status = 'running' }],
    ['waits on a card', (thread: AgentThread) => { thread.requests = [{ id: 'ask', kind: 'permission', text: 'Run the tests?', options: [] }] }],
  ])('is fixed while Watcher %s, as a thread’s chips are, and says why', async (_, change) => {
    const state = stateWithWatcher()
    change(state.host.threads.find(thread => thread.id === 'watcher')!)
    const { bridge } = renderRoom(roomState(), { state })
    const chip = within(await watcherPane()).getByRole('combobox', { name: 'Watcher’s permissions' })
    expect(chip).toBeDisabled()
    expect(chip).toHaveAttribute('title', 'Watcher’s permissions: Ask for approval. Fixed while Watcher works. It can change once Watcher finishes and nothing waits on you.')
    fireEvent.click(chip)
    expect(screen.queryByRole('listbox', { name: 'Watcher’s permissions' })).toBeNull()
    expect(bridge.setPermission).not.toHaveBeenCalled()
  })

  it('leaves Watcher’s model live while it works, and shows the choice main keeps for its next turn', async () => {
    const state = stateWithWatcher()
    const gpt = state.host.models.find(model => model.id === 'codex:gpt')!
    gpt.providerId = 'codex'
    state.host.models.push({ ...gpt, id: 'codex:other', name: 'Other model' })
    state.host.capabilities = { ...state.host.capabilities, configureThread: true }
    state.host.threads.find(thread => thread.id === 'watcher')!.status = 'running'
    renderRoom(roomState({ nextTurnOptions: { modelId: 'codex:other', reasoningEffort: null } }), { state })
    const pane = await watcherPane()
    const model = within(pane).getByRole('combobox', { name: 'Thread model' })
    expect(model).toBeEnabled()
    expect(model).toHaveTextContent('Other model')
    expect(within(pane).getByText('Watcher starts its next turn on this choice.')).toBeInTheDocument()
    // Its permissions still wait for it.
    expect(within(pane).getByRole('combobox', { name: 'Watcher’s permissions' })).toBeDisabled()
  })

  it('says the mode as a fact where the bridge cannot change it', async () => {
    renderRoom(roomState(), { legacy: true })
    const pane = await watcherPane()
    expect(await within(pane).findByText('Ask for approval', { selector: '.thread-options__pinned' })).toBeInTheDocument()
    expect(within(pane).queryByRole('combobox', { name: 'Watcher’s permissions' })).toBeNull()
  })
})

describe('Watcher’s own changes', () => {
  const change = (patch: Partial<WatcherOwnChange> = {}): WatcherOwnChange =>
    ({ replyMessageId: 'watcher-2', turnId: 'turn-1', files: ['README.md', 'docs/guide.md'], fileCount: 2, reason: 'A one-word typo in two files is smaller than briefing a thread.', source: 'provider-file-change', ...patch })

  it('puts one quiet line under the reply it belongs to, with its reason, and the files on request', async () => {
    const user = userEvent.setup()
    renderRoom(roomState({ ownChanges: [change()] }))
    const pane = await watcherPane()
    const reply = pane.querySelector('[data-message-id="watcher-2"]')!
    const line = within(reply as HTMLElement).getByText('Watcher changed 2 files itself.').closest('.watcher-own')!
    expect(line).toHaveTextContent('Its reason: “A one-word typo in two files is smaller than briefing a thread.”')
    expect(pane.querySelector('[data-message-id="watcher-1"] .watcher-own')).toBeNull()
    const toggle = within(line as HTMLElement).getByRole('button', { name: 'Show the 2 files' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Files Watcher changed' })).toBeNull()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAccessibleName('Hide the 2 files')
    expect(within(screen.getByRole('list', { name: 'Files Watcher changed' })).getAllByRole('listitem').map(item => item.textContent)).toEqual(['README.md', 'docs/guide.md'])
    // Escape folds the files again and leaves focus on the button.
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('list', { name: 'Files Watcher changed' })).toBeNull()
    expect(toggle).toHaveFocus()
  })

  it('says it gave no reason when its reply gave none, and counts files it cannot name', () => {
    render(<WatcherOwnChangeLine change={change({ reason: null, files: ['README.md'], fileCount: 3 })} />)
    expect(screen.getByText('It gave no reason.')).toBeInTheDocument()
    expect(screen.getByText('Watcher changed 3 files itself.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show the 3 files' }))
    expect(screen.getByText('and 2 files more')).toBeInTheDocument()
  })

  it('marks nothing on another thread’s replies', async () => {
    const { publish } = renderThreads(roomState({ ownChanges: [change({ replyMessageId: 'footer-links-2' })] }))
    await screen.findByRole('region', { name: 'Footer links' })
    act(() => publish(roomState({ ownChanges: [change({ replyMessageId: 'footer-links-2' })], observedAt: later(5) })))
    expect(screen.queryByText(/Watcher changed/)).toBeNull()
  })
})

describe('watching a thread', () => {
  it('reads who is watched from main’s mark, and from participation where an older projection has none', () => {
    expect(watchedTargets(roomState({ watchedThreads: [row('footer-links', 'Footer links'), row('weekly-note', 'Weekly note', { watched: false })] })))
      .toEqual([target('footer-links')])
    const participant = { requestId: REQUEST, startedBy: 'watcher' as const, generation: 0, state: 'participating' as const, target: target('weekly-note'), promptCount: 1 }
    const older = roomState({ requests: [{ id: REQUEST, watcher: identity.target, rootUserMessageId: 'watcher-1', state: 'active', createdAt: at, closedAt: null, participants: [participant] }],
      watchedThreads: [{ target: target('weekly-note'), title: 'Weekly note', status: 'running', connected: true, settled: false, backgroundWorkCount: 0, waitsOn: [], participation: [participant] }] })
    expect(watchedTargets(older)).toEqual([target('weekly-note')])
  })

  it('addresses a thread by its owning host, whichever way the window keys it', () => {
    const state = stateWithWatcher()
    const thread = state.host.threads.find(item => item.id === 'footer-links')!
    expect(targetForThread(state, thread)).toEqual(target('footer-links'))
    expect(targetForThread(state, { ...thread, id: `host:${HOST}:footer-links` })).toEqual(target('footer-links'))
  })

  it('watches from the pane header at once, says so with Undo, and Undo stops it again', async () => {
    const user = userEvent.setup()
    const { bridge } = renderThreads(roomState({ watchedThreads: [], standingWatches: [] }))
    const pane = await screen.findByRole('region', { name: 'Footer links' })
    const watch = within(pane).getByRole('button', { name: 'Watch Footer links' })
    expect(watch).toHaveAttribute('aria-pressed', 'false')
    expect(within(pane).queryByText(/Watched by Watcher/)).toBeNull()
    await user.click(watch)
    expect(bridge.watchThread).toHaveBeenCalledWith({ target: target('footer-links') })
    await waitFor(() => expect(watch).toHaveAttribute('aria-pressed', 'true'))
    expect(watch).toHaveFocus()
    // The owl follows the logo and the toast says it was done; nothing stays under the composer.
    expect(within(pane).getByRole('img', { name: 'Watched by Watcher' })).toBeInTheDocument()
    expect(within(pane).queryByText(/Watched by Watcher\./)).toBeNull()
    const toast = document.querySelector('.watch-toast')
    expect(toast).toHaveAttribute('role', 'status')
    expect(toast).toHaveTextContent('Watcher is watching Footer links.')
    await user.click(screen.getByRole('button', { name: 'Undo: stop watching Footer links' }))
    expect(bridge.unwatchThread).toHaveBeenCalledWith({ target: target('footer-links') })
    await waitFor(() => expect(watch).toHaveAttribute('aria-pressed', 'false'))
    expect(document.querySelector('.watch-toast')).toHaveTextContent('Watcher stopped watching Footer links.')
    // Undo went with its toast; the composer under it keeps the keyboard, and the new toast does not take it.
    const prompt = within(pane).getByRole('textbox', { name: 'Prompt' })
    expect(prompt).toHaveFocus()
  })

  it('keeps the keyboard in the composer when a toast’s Dismiss goes away', async () => {
    const user = userEvent.setup()
    const { bridge } = renderThreads(roomState())
    const pane = await screen.findByRole('region', { name: 'Footer links' })
    const prompt = within(pane).getByRole('textbox', { name: 'Prompt' })
    const watch = within(pane).getByRole('button', { name: 'Watch Footer links' })
    await waitFor(() => expect(watch).toHaveAttribute('aria-pressed', 'true'))
    await user.click(watch)
    await waitFor(() => expect(watch).toHaveAttribute('aria-pressed', 'false'))
    // A refused press says why, with Dismiss; Dismiss takes the toast away and hands the keyboard back to the composer.
    bridge.watchThread.mockResolvedValueOnce({ status: 'refused', code: 'HOST_DISCONNECTED', message: 'Sotto Site’s host is not connected, so Footer links is not watched.', retryable: true })
    await user.click(within(pane).getByRole('button', { name: 'Watch Footer links' }))
    const dismiss = await screen.findByRole('button', { name: 'Dismiss' })
    dismiss.focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(prompt).toHaveFocus()
  })

  it('stops watching from the pane header, and says a refusal in main’s words', async () => {
    const { bridge } = renderThreads(roomState())
    const pane = await screen.findByRole('region', { name: 'Footer links' })
    bridge.unwatchThread.mockResolvedValueOnce({ status: 'refused', code: 'HOST_DISCONNECTED', message: 'Sotto Site’s host is not connected, so Footer links is still watched.', retryable: true })
    const watch = within(pane).getByRole('button', { name: 'Watch Footer links' })
    await waitFor(() => expect(watch).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.click(watch)
    expect(await screen.findByRole('alert')).toHaveTextContent('Sotto Site’s host is not connected, so Footer links is still watched.')
    expect(within(pane).getByRole('button', { name: 'Watch Footer links' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('puts the owl among each sidebar row’s actions, pressed while watched', async () => {
    const user = userEvent.setup()
    const { bridge } = renderThreads(roomState())
    const sidebar = within(screen.getByRole('complementary', { name: 'Thread sidebar' }))
    const footer = await sidebar.findByRole('button', { name: 'Watch Footer links' })
    await waitFor(() => expect(footer).toHaveAttribute('aria-pressed', 'true'))
    const weekly = sidebar.getByRole('button', { name: 'Watch Weekly note' })
    expect(weekly).toHaveAttribute('aria-pressed', 'false')
    await user.click(weekly)
    expect(bridge.watchThread).toHaveBeenCalledWith({ target: target('weekly-note') })
    await waitFor(() => expect(weekly).toHaveAttribute('aria-pressed', 'true'))
    // Watcher itself has no owl to press.
    expect(sidebar.queryByRole('button', { name: 'Watch Watcher' })).toBeNull()
  })

  it('offers the owl as the last stop of each row in All threads', async () => {
    const user = userEvent.setup()
    const { bridge } = renderRoom(roomState())
    await watcherPane()
    await user.click(screen.getByRole('button', { name: /^All threads, \d+\. Show the list$/ }))
    const list = screen.getByRole('dialog', { name: 'All threads' })
    const weeklyRow = within(list).getByRole('button', { name: 'Open Weekly note beside Watcher' }).closest('li')!
    const stops = within(weeklyRow).getAllByRole('button')
    expect(stops.at(-1)).toHaveAccessibleName('Watch Weekly note')
    expect(stops.at(-1)).toHaveAttribute('aria-pressed', 'false')
    expect(within(list).getByRole('button', { name: 'Watch Footer links' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(stops.at(-1)!)
    expect(bridge.watchThread).toHaveBeenCalledWith({ target: target('weekly-note') })
    // Pressing the owl leaves the list open; the row now carries the owl after its logo.
    expect(screen.getByRole('dialog', { name: 'All threads' })).toBeInTheDocument()
    await waitFor(() => expect(within(weeklyRow).getByRole('button', { name: 'Watch Weekly note' })).toHaveAttribute('aria-pressed', 'true'))
    expect(within(list).getByText(/The owl watches a thread until you press it again/)).toBeInTheDocument()
  })

  it('offers no Watch on a delegated thread anywhere, and says on its Delegated by line when Watcher watches it through its parent (#1217)', async () => {
    // Weekly note is a thread Footer links delegated to: Watcher talks only to Footer links, which directs it (pick B).
    const delegated = () => {
      const state = stateWithWatcher()
      state.host.threads.find(item => item.id === 'weekly-note')!.delegatedBy = 'footer-links'
      return state
    }
    vi.stubGlobal('sotto', { delegations: { read: vi.fn(async ({ threadId }: { threadId: string }) => ({ threadId, delegations: [], received: [] })),
      brief: vi.fn(async () => null), onChanged: () => () => undefined } })
    try {
      const state = delegated()
      state.activeThreadId = 'weekly-note'
      mockApp('threads', true, true)
      mockAgents(state)
      const { bridge, publish } = fakeBridge(roomState({ watchedThreads: [], standingWatches: [] }))
      render(<WatcherRoomProvider bridge={bridge}><ThreadsView now={NOW} /></WatcherRoomProvider>)
      const pane = await screen.findByRole('region', { name: 'Weekly note' })
      const by = await waitFor(() => { const element = pane.querySelector('.delegated-by'); expect(element).not.toBeNull(); return element as HTMLElement })
      expect(by).toHaveTextContent('Delegated by Footer links')
      expect(by).not.toHaveTextContent('Watched by Watcher through it')
      // No Watch in its pane header, nor among the sidebar's rows; the thread that delegated keeps its own.
      expect(within(pane).queryByRole('button', { name: 'Watch Weekly note' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Watch Weekly note' })).toBeNull()
      expect(within(screen.getByRole('complementary', { name: 'Thread sidebar' })).getByRole('button', { name: 'Watch Footer links' })).toBeInTheDocument()
      // Watching the thread that delegated, Watcher watches this one through it, and its line says so.
      act(() => { publish(roomState()) })
      await waitFor(() => expect(by).toHaveTextContent('Delegated by Footer links·Watched by Watcher through it'))
      expect(within(by).getByRole('button', { name: 'Open Footer links, the thread that delegated to this one' })).toBeInTheDocument()
      cleanup()
      // Two levels down, a thread Weekly note delegated is watched through it while Footer links, the top, is watched.
      const below = delegated()
      below.host.threads.find(item => item.id === 'notes-cleanup')!.delegatedBy = 'weekly-note'
      below.activeThreadId = 'notes-cleanup'
      mockApp('threads', true, true)
      mockAgents(below)
      render(<WatcherRoomProvider bridge={fakeBridge(roomState()).bridge}><ThreadsView now={NOW} /></WatcherRoomProvider>)
      const grandchild = await screen.findByRole('region', { name: 'Notes cleanup' })
      await waitFor(() => expect(grandchild.querySelector('.delegated-by')).toHaveTextContent('Delegated by Weekly note·Watched by Watcher through it'))
      expect(within(grandchild).queryByRole('button', { name: 'Watch Notes cleanup' })).toBeNull()
      cleanup()
      // Its row's menu, and its tile's on the rail, offer no Watch either: they share one offer.
      const child = delegated().host.threads.find(item => item.id === 'weekly-note')!
      const panes = { hasFocused: false } as unknown as Parameters<typeof rowOffers>[1]
      expect(rowOffers({ thread: child } as Parameters<typeof rowOffers>[0], panes, false).watch).toBe(false)
      expect(rowOffers({ thread: { ...child, delegatedBy: undefined } } as Parameters<typeof rowOffers>[0], panes, false).watch).toBe(true)
      // All threads has no owl at the end of its row.
      const user = userEvent.setup()
      renderRoom(roomState(), { state: delegated(), delegation: true })
      await watcherPane()
      await user.click(screen.getByRole('button', { name: /^All threads, \d+\. Show the list$/ }))
      const list = screen.getByRole('dialog', { name: 'All threads' })
      const weeklyRow = within(list).getByRole('button', { name: 'Open Weekly note beside Watcher' }).closest('li')!
      expect(within(weeklyRow).queryByRole('button', { name: 'Watch Weekly note' })).toBeNull()
      expect(within(list).getByRole('button', { name: 'Watch Footer links' })).toBeInTheDocument()
    } finally { vi.unstubAllGlobals() }
  })

  it('offers no owl where the bridge cannot watch, and nothing of watching with the gate off', async () => {
    renderThreads(roomState(), { legacy: true })
    const pane = await screen.findByRole('region', { name: 'Footer links' })
    await waitFor(() => expect(within(pane).getByRole('img', { name: 'Watched by Watcher' })).toBeInTheDocument())
    expect(screen.queryAllByRole('button', { name: /^Watch |^Stop watching/ })).toEqual([])
    cleanup()
    renderThreads(roomState(), { enabled: false })
    await screen.findByRole('region', { name: 'Footer links' })
    expect(screen.queryAllByRole('button', { name: /^Watch |^Stop watching/ })).toEqual([])
    expect(screen.queryByText(/Watched by Watcher/)).toBeNull()
  })
})
