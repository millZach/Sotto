// @vitest-environment jsdom
import { setPromptText, promptText } from './helpers/promptEditor'
import { ResponseStreamingProvider } from '../../../src/renderer/src/agents/responseStreaming'
import { deferred } from '../../fixtures/deferred'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentCapabilities, AgentCommand, AgentState } from '../../../src/shared/agents'
import { E2E_THREADS_NOW } from '../../../src/shared/e2e'
import { useAgents } from '../../../src/renderer/src/agents/AgentContext'
import { composerEnterIntent } from '../../../src/renderer/src/agents/composerKeys'
import { sendThreadRevision } from '../../../src/renderer/src/agents/threadSubmission'
import { ThreadDraftStore, submissionStatus } from '../../../src/renderer/src/agents/threadDraftStore'
import { ThreadsView } from '../../../src/renderer/src/agents/ThreadsView'
import { MessageRows } from '../../../src/renderer/src/agents/readingPlace'
import { WatcherConversationContext, WatcherKeptRepliesContext, type WatcherConversation } from '../../../src/renderer/src/watcher/WatcherReceipts'
import { describeThreads, organizeWorkspace } from '../../../src/renderer/src/agents/threadFacts'
import { liveAgentState, threadsStateFixture } from '../../fixtures/renderer/liveAgentState'
import { openPaneMenu, paneMenuItem } from '../../fixtures/renderer/paneMenu'

vi.mock('../../../src/renderer/src/agents/AgentContext', () => ({ useAgents: vi.fn() }))

const NOW = E2E_THREADS_NOW
const SETTLED_AT = new Date(NOW - 60_000).toISOString()
const ALL: AgentCapabilities = { projects: true, threads: true, submit: true, observe: true, questions: true, permissions: true, interrupt: true, messageOrigin: true, reconcile: true, configureThread: true }

/** An unmanaged idle thread: the manual composer is the one on the page. */
function manualState(threadId = 'grok-previews'): AgentState {
  const state = threadsStateFixture()

  state.activeThreadId = threadId
  return state
}

function mount(state: AgentState) {
  const live = liveAgentState(state)
  vi.mocked(useAgents).mockImplementation(live.useLive)
  const view = render(<ThreadsView now={NOW} />)
  return { live, view, prompt: () => screen.getByRole('textbox', { name: 'Prompt' }) }
}

beforeEach(() => { vi.mocked(useAgents).mockReset() })
afterEach(() => { cleanup(); delete (window as { sotto?: unknown }).sotto })

describe('composer Enter intent', () => {
  const key = (patch: Partial<Parameters<typeof composerEnterIntent>[0]> = {}) => composerEnterIntent({ key: 'Enter', shiftKey: false, altKey: false, defaultPrevented: false, isComposing: false, keyCode: 13, menuOpen: false, ...patch })
  it('sends on Enter and keeps Shift+Enter for a new line', () => {
    expect(key()).toBe('send')
    expect(key({ shiftKey: true })).toBe('newline')
    expect(key({ key: 'a' })).toBe('none')
  })
  it('never sends while composing text, after another handler took the key, or while a command menu is open', () => {
    expect(key({ isComposing: true })).toBe('none')
    expect(key({ keyCode: 229 })).toBe('none')
    expect(key({ defaultPrevented: true })).toBe('none')
    expect(key({ menuOpen: true })).toBe('none')
  })
})

describe('Threads manual composer', () => {
  it('lets the user set an unconfirmed prompt aside after checking so a newer message is not trapped', async () => {
    const state = manualState()
    const threadId = state.activeThreadId!
    const draftId = crypto.randomUUID()
    state.deliveries = [{ threadId, draftId, status: 'uncertain', createdAt: SETTLED_AT, updatedAt: SETTLED_AT }]
    state.threadDrafts = [{ threadId, draftId: crypto.randomUUID(), text: 'My next message', attachments: [], requestId: null, updatedAt: SETTLED_AT }]
    const { live, prompt } = mount(state)
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'refresh' })
    expect(screen.getByRole('button', { name: 'Continue with a new message' })).toBeEnabled()
    expect(promptText(prompt())).toBe('My next message')
    expect(live.manualSends()).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Continue with a new message' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send prompt' })).toBeEnabled())
    expect(live.command).toHaveBeenCalledWith({ type: 'set-aside-send', threadId, draftId })
    expect(live.state.deliveredDrafts).toEqual([])
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Set aside · Unconfirmed')
    expect(promptText(prompt())).toBe('My next message')
    expect(live.manualSends()).toBe(0)
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    await waitFor(() => expect(live.manualSends()).toBe(1))
    expect(live.command).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'manual-send', threadId, text: 'My next message' }))
  })

  it.each(['null', 'throw', 'refused'] as const)('keeps a %s set-aside result held and preserves newer typing', async outcome => {
    const state = manualState()
    const threadId = state.activeThreadId!
    const draftId = crypto.randomUUID()
    state.deliveries = [{ threadId, draftId, status: 'uncertain', createdAt: SETTLED_AT, updatedAt: SETTLED_AT }]
    const { live, prompt } = mount(state)
    const command = live.command.getMockImplementation()!
    live.command.mockImplementation(async request => {
      if (request.type !== 'set-aside-send') return command(request)
      if (outcome === 'throw') throw new Error('Lost reply')
      return outcome === 'null' ? null : { ...live.state, error: 'Recovery could not be saved. Nothing was sent.' }
    })
    setPromptText(prompt(), 'Keep this newer draft')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with a new message' }))
    await waitFor(() => expect(screen.getByLabelText('Pending message').querySelector('[role="alert"]')).not.toBeNull())
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    expect(promptText(prompt())).toBe('Keep this newer draft')
    expect(live.manualSends()).toBe(0)
  })

  it('releases a locally unconfirmed send only when main publishes its exact set-aside record', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Old prompt')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    await waitFor(() => expect(live.manualSends()).toBe(1))
    act(() => live.deliver(live.state.activeThreadId!, 'uncertain'))
    await screen.findByRole('button', { name: 'Continue with a new message' })
    setPromptText(prompt(), 'Newer prompt')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with a new message' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send prompt' })).toBeEnabled())
    expect(promptText(prompt())).toBe('Newer prompt')
    expect(live.manualSends()).toBe(1)
  })

  it('recovers a lost IPC send reply even when main has no delivery record for it', async () => {
    const { live, prompt } = mount(manualState())
    const command = live.command.getMockImplementation()!
    live.command.mockImplementation(async request => request.type === 'manual-send' ? null : command(request))
    setPromptText(prompt(), 'Possibly never reached main')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    await screen.findByRole('button', { name: 'Continue with a new message' })
    expect(live.state.deliveries).toEqual([])
    setPromptText(prompt(), 'Preserve my next draft')
    fireEvent.click(screen.getByRole('button', { name: 'Continue with a new message' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send prompt' })).toBeEnabled())
    expect(promptText(prompt())).toBe('Preserve my next draft')
    expect(live.state.deliveredDrafts).toEqual([])
    expect(live.manualSends()).toBe(1)
  })

  it.each([
    ['row', false], ['receipt', false], ['row', true], ['receipt', true],
    ['wrong-thread', false], ['wrong-draft', false], ['refused', false], ['unconfirmed', false],
  ] as const)('uses exact queue ownership before interpreting a %s reply (newer draft: %s)', async (evidence, newer) => {
    const state = manualState()
    const row = describeThreads(state, NOW).find(item => item.thread.id === state.activeThreadId)!
    let answer!: (state: AgentState | null) => void
    const command = vi.fn(async (request: AgentCommand): Promise<AgentState | null> => request.type === 'queue-followup'
      ? (() => { const pending = deferred<AgentState | null>(); answer = pending.resolve; return pending.promise })() : state)
    const store = new ThreadDraftStore(command)
    store.edit(row.thread.id, { text: 'Already queued' })
    const draft = store.draft(row.thread.id)
    const sending = sendThreadRevision(store, row, command, 1, 'queue')
    if (newer) store.edit(row.thread.id, { text: 'Newer typing' })
    const result = structuredClone(state)
    result.error = 'Working-copy status is unavailable.'
    result.followups = []
    result.followupReceipts = []
    if (evidence === 'row') result.followups = [{ id: crypto.randomUUID(), threadId: row.thread.id, draftId: draft.draftId,
      text: draft.text, attachments: [], status: 'queued', createdAt: SETTLED_AT, updatedAt: SETTLED_AT }]
    if (evidence === 'receipt' || evidence === 'wrong-thread' || evidence === 'wrong-draft') result.followupReceipts = [{
      threadId: evidence === 'wrong-thread' ? 'another-thread' : row.thread.id,
      draftId: evidence === 'wrong-draft' ? crypto.randomUUID() : draft.draftId,
    }]
    answer(evidence === 'unconfirmed' ? null : result)
    await sending
    const accepted = evidence === 'row' || evidence === 'receipt'
    const expectedText = newer ? 'Newer typing' : accepted || evidence === 'unconfirmed' ? '' : draft.text
    expect(store.draft(row.thread.id).text).toBe(expectedText)
    expect(submissionStatus(store.submissions()[0]!, result).status).toBe(accepted ? 'queued' : evidence === 'unconfirmed' ? 'uncertain' : 'failed')
    // A later publication cannot restore accepted text under a new revision or overwrite newer typing.
    store.receive(result)
    expect(store.draft(row.thread.id).text).toBe(expectedText)
    expect(result.error).toBe('Working-copy status is unavailable.')
    expect(command.mock.calls.filter(([request]) => request.type === 'queue-followup')).toEqual([[expect.objectContaining({ threadId: row.thread.id, draftId: draft.draftId, text: draft.text })]])
    store.flushAll()
  })

  it.each(['queued', 'submitting', 'uncertain'] as const)('recovers durable %s delivery after remount independently of a newer or empty draft', status => {
    const state = manualState()
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.providerId = 'claude'
    state.host.providers = [{ id: 'claude', name: 'Claude', version: 'fixture', connection: 'connected', capabilities: ALL },
      { id: 'codex', name: 'Codex', version: 'fixture', connection: 'connected', capabilities: ALL }]
    const draftId = crypto.randomUUID()
    state.deliveries = [{ threadId: thread.id, draftId, status, createdAt: SETTLED_AT, updatedAt: SETTLED_AT }]
    state.threadDrafts = [{ threadId: thread.id, draftId: crypto.randomUUID(), text: 'My newer draft', attachments: [], requestId: null, updatedAt: SETTLED_AT }]
    const { live, view, prompt } = mount(state)
    const check = () => within(screen.getByLabelText('Pending message')).getByRole('button', { name: 'Check again' })
    expect(screen.getByLabelText('Pending message')).not.toHaveTextContent('My newer draft')
    // Without prompt text there is no second, empty "You" bubble: only the state line and its action.
    expect(screen.getByLabelText('Pending message').closest('article')).toBeNull()
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Sotto will not send your last prompt twice.')
    expect(screen.getByLabelText('Pending message').querySelector('.rich-message')).toBeNull()
    if (status === 'uncertain') expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    else {
      // Main is still delivering it: the newer draft can only line up behind it in the queue, never go beside it.
      expect(screen.queryByRole('button', { name: 'Send prompt' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Queue prompt' })).toBeEnabled()
    }
    fireEvent.click(check())
    expect(live.command).toHaveBeenLastCalledWith({ type: 'refresh', provider: 'claude' })
    // A fresh page has no local submission text to use. Clearing the current
    // draft must not remove the independent durable recovery action either.
    setPromptText(prompt(), '')
    view.unmount()
    render(<ThreadsView now={NOW} />)
    expect(promptText(prompt())).toBe('')
    expect(check()).toBeEnabled()
    act(() => live.publish({ host: { ...live.state.host, providers: live.state.host.providers!.map(provider => provider.id === 'claude' ? { ...provider, connection: 'disconnected' } : provider) } }))
    // Disconnected, the pending line points to the one Reconnect the pane's More menu offers.
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Reconnect to check it.')
    expect(within(screen.getByLabelText('Pending message')).queryByRole('button')).toBeNull()
    fireEvent.click(paneMenuItem(document.body, 'Reconnect'))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'connect', provider: 'claude' })
    expect(live.manualSends()).toBe(0)
    act(() => live.publish({ deliveredDrafts: [{ threadId: thread.id, draftId }] }))
    expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument()
  })

  it.each(['null', 'throw'] as const)('keeps a %s IPC outcome unconfirmed and blocks replay until authoritative reconciliation', async failure => {
    const { live, prompt, view } = mount(manualState())
    const original = live.command.getMockImplementation()!
    live.command.mockImplementation(async request => {
      if (request.type === 'manual-send') {
        if (failure === 'throw') throw new Error('IPC reply unavailable')
        return null
      }
      return original(request)
    })
    setPromptText(prompt(), 'Possibly delivered')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    await screen.findByRole('button', { name: 'Check again' })
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Unconfirmed')
    expect(screen.getByLabelText('Pending message')).not.toHaveTextContent('Not sent')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    setPromptText(prompt(), 'Keep newer text')
    view.unmount()
    render(<ThreadsView now={NOW} />)
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'refresh' })
    expect(live.manualSends()).toBe(1)
    const draftId = live.sentDraftId('grok-previews')
    act(() => live.publish({ deliveredDrafts: [{ threadId: 'grok-previews', draftId }] }))
    expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument()
    expect(promptText(prompt())).toBe('Keep newer text')
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeEnabled()
  })

  it('sends with Enter, shows the pending message at once and ignores IME and open-menu Enter', () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Ship the preview')
    expect(fireEvent.keyDown(prompt(), { key: 'Enter', keyCode: 229 })).toBe(true)
    prompt().setAttribute('aria-expanded', 'true')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    prompt().removeAttribute('aria-expanded')
    expect(fireEvent.keyDown(prompt(), { key: 'Enter', shiftKey: true })).toBe(false)
    expect(promptText(prompt())).toBe('Ship the preview\n')
    expect(live.manualSends()).toBe(0)
    expect(fireEvent.keyDown(prompt(), { key: 'Enter' })).toBe(false)
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Ship the preview')
    expect(live.command).toHaveBeenCalledWith({ type: 'manual-send', threadId: 'grok-previews', draftId: expect.any(String), text: 'Ship the preview\n' })
    // Main saves the revision as it admits the send, so no draft save goes in front of it.
    const send = live.command.mock.calls.findIndex(([request]) => request.type === 'manual-send')
    expect(live.command.mock.calls.slice(0, send).some(([request]) => request.type === 'save-thread-draft')).toBe(false)
    expect(live.command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'assign' }))
  })

  it('keeps edits made during a pending send and clears nothing when the earlier prompt is accepted', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'First prompt')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    setPromptText(prompt(), 'Second thought while it sends')
    act(() => live.deliver('grok-previews', 'accepted', 'First prompt'))
    await waitFor(() => expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument())
    expect(promptText(prompt())).toBe('Second thought while it sends')
    expect(screen.getByLabelText('Thread transcript')).toHaveTextContent('First prompt')
  })

  it('empties the composer on the press and leaves it empty when the revision is accepted', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Only prompt')
    fireEvent.click(screen.getByRole('button', { name: 'Send prompt' }))
    expect(promptText(prompt())).toBe('')
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Only prompt')
    act(() => live.deliver('grok-previews', 'accepted', 'Only prompt'))
    await waitFor(() => expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument())
    expect(promptText(prompt())).toBe('')
  })

  it('offers Retry for a failed send under its own revision, whatever the composer holds', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Try this')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    const draftId = live.sentDraftId('grok-previews')
    act(() => live.deliver('grok-previews', 'failed'))
    await waitFor(() => expect(screen.getByLabelText('Pending message')).toHaveTextContent('Not sent'))
    expect(screen.getByRole('alert')).toHaveTextContent('It is back in the composer.')
    // The refusal put the prompt back in the composer, and retrying takes it out again.
    expect(promptText(prompt())).toBe('Try this')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(promptText(prompt())).toBe('')
    expect(live.manualSends()).toBe(2)
    expect(live.sentDraftId('grok-previews')).toBe(draftId)
    act(() => live.deliver('grok-previews', 'failed'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible())
    setPromptText(prompt(), 'Try this instead')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    expect(screen.getByLabelText('Pending message')).toHaveTextContent('Restoring it replaces the draft in the composer.')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument()
    expect(promptText(prompt())).toBe('Try this instead')
  })

  it('announces a rejected send once when delivery status arrives before its command receipt', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Keep this rejected prompt')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    act(() => { live.publish({
      error: 'The provider rejected this action.',
      deliveries: live.state.deliveries!.map(item => ({ ...item, status: 'failed' })),
    }) })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent('The provider rejected this action.')
    act(() => live.deliver('grok-previews', 'failed'))
    await waitFor(() => expect(within(screen.getByLabelText('Pending message')).getByRole('alert')).toHaveTextContent('The provider rejected this action.'))
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(promptText(prompt())).toBe('Keep this rejected prompt')
  })

  it('never resends an unconfirmed prompt: it offers Check again, or Reconnect when disconnected', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Maybe delivered')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    act(() => live.deliver('grok-previews', 'uncertain'))
    await waitFor(() => expect(screen.getByLabelText('Pending message')).toHaveTextContent('Unconfirmed'))
    setPromptText(prompt(), 'A new prompt')
    expect(fireEvent.keyDown(prompt(), { key: 'Enter' })).toBe(false)
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'refresh' })
    // The send's own unconfirmed error is told once, by the pending message; an unrelated error still shows.
    act(() => { live.publish({ error: 'The provider did not confirm the result.' }) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    act(() => { live.publish({ error: 'Could not save the projects folder.' }) })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the projects folder.')
    act(() => { live.publish({ error: null, host: { ...live.state.host, connected: false } }) })
    const menu = openPaneMenu(document.body)
    expect(within(menu).getAllByRole('menuitem', { name: 'Reconnect' })).toHaveLength(1)
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Reconnect' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'connect' })
    expect(live.manualSends()).toBe(1)
    expect(promptText(prompt())).toBe('A new prompt')
  })

  it('does not repeat an unconfirmed prompt that already appears in the provider history', async () => {
    const { live, prompt } = mount(manualState())
    setPromptText(prompt(), 'Maybe delivered')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    act(() => live.deliver('grok-previews', 'uncertain'))
    const draftId = live.sentDraftId('grok-previews')
    act(() => {
      live.publish({
        deliveries: live.state.deliveries!.map(item => item.draftId === draftId ? { ...item, messageId: 'provider-copy' } : item),
        host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === 'grok-previews' ? { ...thread, messages: [...thread.messages, { id: 'provider-copy', role: 'user' as const, text: 'Maybe delivered', createdAt: new Date(NOW).toISOString() }] } : thread) },
      })
    })
    const pending = await screen.findByLabelText('Pending message')
    expect(pending).toHaveTextContent('Unconfirmed')
    expect(pending.closest('article')).toBeNull()
    expect(within(pending).queryByText('You')).not.toBeInTheDocument()
    expect(pending).not.toHaveTextContent('Maybe delivered')
    expect(within(screen.getByLabelText('Thread transcript')).getAllByText('Maybe delivered')).toHaveLength(1)
    expect(within(pending).getByRole('button', { name: 'Check again' })).toBeEnabled()
  })

  it('keeps each thread’s draft across navigation and a new window', async () => {
    const { live, prompt, view } = mount(manualState())
    setPromptText(prompt(), 'Draft for previews')
    act(() => { live.publish({ activeThreadId: 'wav-stall' }) })
    // Leaving the thread saved it without waiting for the debounce.
    expect(live.command).toHaveBeenCalledWith(expect.objectContaining({ type: 'save-thread-draft', threadId: 'grok-previews', text: 'Draft for previews' }))
    expect(promptText(prompt())).toBe('')
    setPromptText(prompt(), 'Draft for the stall')
    act(() => { live.publish({ activeThreadId: 'grok-previews' }) })
    expect(promptText(prompt())).toBe('Draft for previews')
    view.unmount()
    render(<ThreadsView now={NOW} />)
    expect(promptText(prompt())).toBe('Draft for previews')
    act(() => { live.publish({ activeThreadId: 'wav-stall' }) })
    await waitFor(() => expect(promptText(prompt())).toBe('Draft for the stall'))
  })

  it('queues by default while a turn runs and says so, even with an empty composer', () => {
    const state = manualState()
    state.host.threads.find(item => item.id === 'grok-previews')!.status = 'running'
    state.host.capabilities = { ...state.host.capabilities, configureThread: true }
    mount(state)
    expect(screen.getByRole('combobox', { name: 'Thread model' })).toBeInTheDocument()
    expect(screen.queryByText(/Enter to queue/u)).not.toBeInTheDocument()
    expect(screen.queryByText(/Enter to send/)).not.toBeInTheDocument()
    expect(screen.queryByText('Available after this turn finishes.')).not.toBeInTheDocument()
    // An empty composer offers Stop where Queue will appear once there is text.
    expect(screen.queryByRole('button', { name: 'Queue prompt' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop agent' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Send prompt' })).not.toBeInTheDocument()
  })

  it('writes a question’s answer as a request-bound draft and sends it with answer', async () => {
    const state = manualState('visual-gate')
    const thread = state.host.threads.find(item => item.id === 'visual-gate')!
    thread.requests = [{ id: 'direction', kind: 'question', text: 'Which direction?', options: [] }]

    const { live } = mount(state)
    const answer = screen.getByRole('textbox', { name: 'Your answer' })
    setPromptText(answer, 'Go left')
    fireEvent.keyDown(answer, { key: 'Enter' })
    expect(live.command).toHaveBeenCalledWith(expect.objectContaining({ type: 'save-thread-draft', threadId: 'visual-gate', text: 'Go left', requestId: 'direction' }))
    await waitFor(() => expect(live.command).toHaveBeenCalledWith({ type: 'answer', threadId: 'visual-gate', requestId: 'direction', answer: 'Go left' }))
    expect(live.manualSends()).toBe(0)
  })

  it('keeps the draft editable while the provider is disconnected and says why it cannot send', () => {
    const state = manualState()
    state.host.connected = false
    const { prompt } = mount(state)
    setPromptText(prompt(), 'Later')
    expect(prompt()).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    expect(screen.getByText('Reconnect to send. Your draft stays here.')).toBeVisible()
    expect(screen.queryByText(/Enter to send/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Thread transcript')).toHaveTextContent('Add a preview button')
  })

  it('keeps the draft while the thread\'s host restarts for an update, and says that is why it cannot send (ADR-0040)', () => {
    const state = manualState()
    state.host.threads = state.host.threads.map(thread => ({ ...thread, clientConnected: false, clientReconnecting: true, clientRestartingForUpdate: true }))
    const { prompt } = mount(state)
    setPromptText(prompt(), 'After the update')
    expect(prompt()).toBeEnabled()
    expect(promptText(prompt())).toBe('After the update')
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    expect(screen.getByText('Its host is restarting after an update. Your draft stays here.')).toBeVisible()
    expect(screen.getByText('Reconnecting')).toBeVisible()
    expect(screen.queryByText('Claude disconnected')).not.toBeInTheDocument()
  })

  it('says Reconnecting to its host instead of restarting after an update on a transient host drop', () => {
    const state = manualState()
    state.host.threads = state.host.threads.map(thread => ({ ...thread, clientConnected: false, clientReconnecting: true }))
    const { prompt } = mount(state)
    setPromptText(prompt(), 'After the drop')
    expect(prompt()).toBeEnabled()
    expect(promptText(prompt())).toBe('After the drop')
    expect(screen.getByRole('button', { name: 'Send prompt' })).toBeDisabled()
    expect(screen.getByText('Reconnecting to its host. Your draft stays here.')).toBeVisible()
    expect(screen.getByText('Reconnecting')).toBeVisible()
    expect(screen.queryByText('Claude disconnected')).not.toBeInTheDocument()
    expect(screen.queryByText(/restarting after an update/i)).not.toBeInTheDocument()
  })
})

describe('Threads project folders', () => {
  it('groups threads under their projects with provider marks and working and attention indicators', () => {
    const state = threadsStateFixture()
    const organization = organizeWorkspace(state, describeThreads(state, NOW), '')
    expect(organization.open.map(folder => [folder.title, folder.rows.map(row => row.thread.id)])).toEqual([
      ['workshop', ['visual-gate', 'grok-previews', 'wav-stall']],
      ['sotto-site', ['footer-links']],
      ['notes', ['weekly-note']],
    ])
    expect(organization.settled.map(folder => [folder.title, folder.settled, folder.rows.map(row => row.settledBy)])).toEqual([
      ['workshop', false, ['provider', 'provider', 'provider']],
      ['notes', false, ['provider']],
    ])
    mount(threadsStateFixture())
    const projects = screen.getByRole('region', { name: 'Projects' })
    // Neither count is drawn any more: a group says how many threads it holds in its own name, and so does the shelf.
    expect(within(projects).getByRole('button', { name: 'workshop 3 threads' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: /^Settled 4 threads/ })).toBeVisible()
    expect(within(projects).getByRole('button', { name: 'Visual gate flake' }).querySelector('.thread-nav__ring')).toHaveAttribute('data-state', 'needs')
    fireEvent.click(within(projects).getByRole('button', { name: /^workshop/ }))
    expect(within(projects).queryByRole('button', { name: 'Visual gate flake' })).not.toBeInTheDocument()
    expect(within(projects).getByRole('button', { name: /^workshop/ })).toHaveTextContent('2 waiting on you')
  })

  it('settles and restores a thread under its own project', () => {
    const state = threadsStateFixture()
    const { live } = mount(state)
    fireEvent.click(screen.getByRole('button', { name: 'Settle Footer links' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'settle-thread', threadId: 'footer-links' })
    act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === 'footer-links' ? { ...thread, workspaceSettledAt: SETTLED_AT } : thread) } }) })
    expect(within(screen.getByRole('region', { name: 'Projects' })).queryByRole('button', { name: 'Footer links' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Settled 5/ }))
    const settled = screen.getByRole('region', { name: 'Settled' })
    expect(within(settled).getByRole('button', { name: /^sotto-site/ })).toBeVisible()
    fireEvent.click(within(settled).getByRole('button', { name: 'Restore Footer links' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'restore-thread', threadId: 'footer-links' })
    // A thread the provider closed is provider history, not a workspace restore.
    expect(within(settled).queryByRole('button', { name: 'Restore Release notes 1.4' })).not.toBeInTheDocument()
  })

  it('settles a whole project, keeps its live attention visible and restores it without touching individual settlement', () => {
    const state = threadsStateFixture()
    state.host.threads.find(thread => thread.id === 'wav-stall')!.workspaceSettledAt = SETTLED_AT
    const { live } = mount(state)
    fireEvent.click(screen.getByRole('button', { name: 'Settle project workshop' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'settle-project', projectId: 'workshop' })
    act(() => { live.publish({ host: { ...live.state.host, projects: live.state.host.projects.map(project => project.id === 'workshop' ? { ...project, workspaceSettledAt: SETTLED_AT } : project) } }) })
    const shelf = screen.getByRole('button', { name: /^Settled/ })
    expect(shelf).toHaveAccessibleName(/2 waiting on you/)
    fireEvent.click(shelf)
    const settled = screen.getByRole('region', { name: 'Settled' })
    expect(within(settled).getByRole('button', { name: 'Visual gate flake' })).toBeVisible()
    expect(within(settled).queryByRole('button', { name: 'Restore Streaming WAV stall' })).not.toBeInTheDocument()
    fireEvent.click(within(settled).getByRole('button', { name: 'Restore project workshop' }))
    expect(live.command).toHaveBeenLastCalledWith({ type: 'restore-project', projectId: 'workshop' })
    act(() => { live.publish({ host: { ...live.state.host, projects: live.state.host.projects.map(project => ({ ...project, workspaceSettledAt: null })) } }) })
    expect(within(screen.getByRole('region', { name: 'Projects' })).getByRole('button', { name: 'Visual gate flake' })).toBeVisible()
    expect(within(screen.getByRole('region', { name: 'Settled' })).getByRole('button', { name: 'Restore Streaming WAV stall' })).toBeVisible()
  })

  it('adds a project from a folder, or opens the project that already has it, and opens a new thread there', async () => {
    const choose = vi.fn(async () => 'D:\\Work\\new-app')
    ;(window as { sotto?: unknown }).sotto = { agents: { chooseProjectDirectory: choose } }
    const { live } = mount(threadsStateFixture())
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Browse with File Explorer' }))
    await waitFor(() => expect(live.command).toHaveBeenCalledWith({ type: 'create-project', title: 'new-app', path: 'D:\\Work\\new-app', useExisting: true }))
    choose.mockResolvedValueOnce('C:\\workshop\\')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add project' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Browse with File Explorer' }))
    await waitFor(() => expect(live.command).toHaveBeenCalledWith({ type: 'select-project', projectId: 'workshop' }))
    // Either way a new thread opens in the project, as its own pen would open one.
    await waitFor(() => expect(live.command).toHaveBeenCalledWith(expect.objectContaining({ type: 'create-thread', projectId: 'workshop', title: 'New thread' })))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'New thread' })).toBeVisible())
  })

  it('starts a new thread in a chosen project at once, with no dialog to fill in', async () => {
    const { live } = mount(threadsStateFixture())
    fireEvent.click(screen.getByRole('button', { name: 'New thread in sotto-site' }))
    expect(screen.queryByRole('dialog', { name: 'New thread' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'New thread' })).toBeVisible())
    expect(live.command).toHaveBeenCalledWith(expect.objectContaining({ type: 'create-thread', projectId: 'sotto-site', title: 'New thread' }))
  })
})

describe('Thread provider choice', () => {
  function providerState(nativeSessionStarted: boolean | undefined): AgentState {
    const state = manualState()
    state.host.models = state.host.models.map(model => ({ ...model, providerId: model.id.split(':')[0] as 'claude' | 'codex' | 'grok' }))
    state.host.providers = [
      { id: 'claude', name: 'Claude', version: '', connection: 'disconnected', capabilities: { ...ALL, configureThread: false } },
      { id: 'codex', name: 'Codex', version: '', connection: 'connected', capabilities: ALL },
      { id: 'grok', name: 'Grok', version: '', connection: 'connected', capabilities: { ...ALL, threads: false } },
    ]
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.providerId = 'claude'
    if (nativeSessionStarted === undefined) delete thread.nativeSessionStarted
    else thread.nativeSessionStarted = nativeSessionStarted
    return state
  }

  it('lets an unstarted thread choose any ready provider that can create threads', async () => {
    const { live } = mount(providerState(false))
    fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
    expect(screen.queryByRole('button', { name: 'Grok' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-5.4' }))
    await waitFor(() => expect(live.command).toHaveBeenCalledWith({ type: 'configure-thread', threadId: 'grok-previews', modelId: 'codex:gpt' }))
  })

  it('locks a started or unknown native conversation to its provider', () => {
    for (const started of [true, undefined]) {
      const state = providerState(started)
      state.host.providers![0] = { ...state.host.providers![0]!, connection: 'connected', capabilities: ALL }
      mount(state)
      fireEvent.click(screen.getByRole('combobox', { name: 'Thread model' }))
      expect(screen.queryByRole('button', { name: 'Codex' })).not.toBeInTheDocument()
      expect(screen.queryByText('This conversation stays with Claude.')).not.toBeInTheDocument()
      cleanup()
    }
  })
})

describe('Thread transcript scrolling', () => {
  const ROW = 100
  const VIEW = 500
  let tops: WeakMap<Element, number>
  beforeEach(() => {
    tops = new WeakMap()
    const height = (element: HTMLElement): number => element.querySelectorAll('.thread-message').length * ROW
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return height(this) })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => VIEW)
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) ?? 0 })
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.max(0, Math.min(value, height(this) - VIEW))) })
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('follows new messages at the end, keeps the reader’s place above it and anchors earlier pages', () => {
    const state = manualState()
    const at = new Date(NOW).toISOString()
    state.host.threads.find(item => item.id === 'grok-previews')!.messages = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: at }))
    const { live } = mount(state)
    const transcript = screen.getByRole('log', { name: 'Thread transcript' })
    expect(transcript.scrollTop).toBe(80 * ROW - VIEW)
    const append = (id: string): void => act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === 'grok-previews' ? { ...thread, messages: [...thread.messages, { id, role: 'assistant' as const, text: id, createdAt: at }] } : thread) } }) })
    append('following')
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)

    transcript.scrollTop = 1_000
    fireEvent.scroll(transcript)
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeVisible()
    append('while-reading')
    expect(transcript.scrollTop).toBe(1_000)
    expect(screen.getByRole('button', { name: 'New messages' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages (21)' }))
    expect(transcript.scrollTop).toBe(1_000 + 21 * ROW)
    expect(screen.getByText('History 0', { exact: true })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New messages' }))
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    expect(screen.queryByRole('button', { name: /Jump to latest|New messages/ })).not.toBeInTheDocument()
  })

  it('keeps the turns main’s window lets go of while the reader is above the end, and lets them go at the end', () => {
    // Main holds a thread on screen as a window of its newest turns, so a message that begins a turn takes the oldest turn
    // off the top: in Watcher's conversation, every piece of news. The reader was thrown off the row they were reading.
    const state = manualState()
    const at = new Date(NOW).toISOString()
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.messages = Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: at }))
    thread.earlierAvailable = true
    const { live } = mount(state)
    const transcript = screen.getByRole('log', { name: 'Thread transcript' })
    const rows = (): number => transcript.querySelectorAll('.thread-message').length
    // The window moves on by a turn: its oldest two messages go and a reply arrives at the end.
    const news = (id: string): void => act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(item => item.id === 'grok-previews'
      ? { ...item, messages: [...item.messages.slice(2), { id, role: 'assistant' as const, text: id, createdAt: at }] } : item) } }) })
    // At the end, the window is followed as it moves: nothing is held for a reader who is not reading back.
    news('news-at-the-end')
    expect(rows()).toBe(19)
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    // Reading the oldest message drawn, the reader keeps it, and every row above the end, through each piece of news.
    transcript.scrollTop = 0
    fireEvent.scroll(transcript)
    news('news-1')
    news('news-2')
    expect(screen.getByText('History 2', { exact: true })).toBeInTheDocument()
    expect(rows()).toBe(21)
    expect(transcript.scrollTop).toBe(0)
    expect(live.state.host.threads.find(item => item.id === 'grok-previews')!.messages[0]!.id).toBe('m6')
    // Back at the end, what the window let go is let go, and the end is followed again.
    fireEvent.click(screen.getByRole('button', { name: 'New messages' }))
    expect(screen.queryByText('History 2', { exact: true })).not.toBeInTheDocument()
    expect(rows()).toBe(17)
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    news('news-3')
    expect(rows()).toBe(16)
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
  })

  it('brings main’s window back to the oldest turn held before asking it for earlier messages', async () => {
    // Main widens its own window by twenty turns from the newest. Once it has moved on from the turns held here, those
    // twenty could all be on screen already, and the press would show nothing new.
    const state = manualState()
    const at = new Date(NOW).toISOString()
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.messages = Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: at }))
    thread.earlierAvailable = true
    const { live } = mount(state)
    const transcript = screen.getByRole('log', { name: 'Thread transcript' })
    transcript.scrollTop = 0
    fireEvent.scroll(transcript)
    act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(item => item.id === 'grok-previews'
      ? { ...item, messages: [...item.messages.slice(2), { id: 'news', role: 'assistant' as const, text: 'news', createdAt: at }] } : item) } }) })
    expect(screen.getByText('History 0', { exact: true })).toBeInTheDocument()
    vi.mocked(live.command).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    await waitFor(() => { expect(vi.mocked(live.command).mock.calls.map(([request]) => request)).toEqual([
      { type: 'load-earlier-messages', threadId: 'grok-previews', throughMessageId: 'm0' },
      { type: 'load-earlier-messages', threadId: 'grok-previews' }]) })
  })

  it('keeps a reader above the end where they are when they send, and follows a send from the end', async () => {
    const state = manualState()
    const at = new Date(NOW).toISOString()
    state.host.threads.find(item => item.id === 'grok-previews')!.messages = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: at }))
    const { live, prompt } = mount(state)
    const transcript = screen.getByRole('log', { name: 'Thread transcript' })
    transcript.scrollTop = 1_000
    fireEvent.scroll(transcript)
    setPromptText(prompt(), 'Sent from above')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    expect(transcript.scrollTop).toBe(1_000)
    act(() => live.deliver('grok-previews', 'accepted', 'Sent from above'))
    await waitFor(() => expect(screen.queryByLabelText('Pending message')).not.toBeInTheDocument())
    expect(transcript.scrollTop).toBe(1_000)
    expect(screen.getByRole('button', { name: 'New messages' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'New messages' }))
    setPromptText(prompt(), 'Sent from the end')
    fireEvent.keyDown(prompt(), { key: 'Enter' })
    expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    expect(screen.queryByRole('button', { name: /Jump to latest|New messages/ })).not.toBeInTheDocument()
  })

  describe('a reader above the end (#1452)', () => {
    // Lays each message out one row for each paragraph of an answer, so an answer can be read from its middle, and counts
    // each message the transcript reads: its box, its ID, or its place in a list of every message drawn.
    const select = Element.prototype.querySelectorAll
    const rows = (message: Element): number => Math.max(1, (message.textContent ?? '').split('Answer paragraph').length - 1)
    // The layout's own reading of the page is not the transcript's, and is not counted.
    let laying = false
    const drawnIn = (element: Element): Element[] => {
      const outer = laying
      laying = true
      try { return [...select.call(element, '.thread-message')] } finally { laying = outer }
    }
    const height = (element: HTMLElement): number => drawnIn(element).reduce((sum, message) => sum + rows(message), 0) * ROW
    let visits = 0
    beforeEach(() => {
      visits = 0
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return height(this) })
      vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.max(0, Math.min(value, height(this) - VIEW))) })
      // As a browser does, content that got shorter than the scroll position moves the position to its end, and it stays
      // there when the content grows again.
      vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) {
        const top = tops.get(this) ?? 0
        if (top === 0) return 0
        const clamped = Math.max(0, Math.min(top, this.scrollHeight - VIEW))
        if (clamped !== top) tops.set(this, clamped)
        return clamped
      })
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const log = this.closest<HTMLElement>('.thread-workspace__transcript')
        const drawn = log === null ? [] : drawnIn(log)
        const index = drawn.indexOf(this)
        if (index >= 0) visits++
        const top = index < 0 ? 0 : drawn.slice(0, index).reduce((sum, message) => sum + rows(message), 0) * ROW - log!.scrollTop
        const tall = index < 0 ? VIEW : rows(this) * ROW
        return { top, bottom: top + tall, left: 0, right: 600, width: 600, height: tall, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      })
      const dataset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'dataset')!.get!
      vi.spyOn(HTMLElement.prototype, 'dataset', 'get').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('thread-message')) visits++
        return dataset.call(this) as DOMStringMap
      })
      // A search of the transcript for messages walks every message drawn, however few it returns.
      const walks = (element: Element, selectors: string): void => {
        if (laying || !/message/u.test(selectors)) return
        const log = element.closest('.thread-workspace__transcript') ?? (() => { laying = true; try { return select.call(element, '.thread-workspace__transcript')[0] } finally { laying = false } })()
        if (log) visits += drawnIn(log).length
      }
      vi.spyOn(Element.prototype, 'querySelectorAll').mockImplementation(function (this: Element, selectors: string) {
        walks(this, selectors)
        return select.call(this, selectors)
      })
      const one = Element.prototype.querySelector
      vi.spyOn(Element.prototype, 'querySelector').mockImplementation(function (this: Element, selectors: string) {
        walks(this, selectors)
        return one.call(this, selectors)
      })
      // Each row the transcript reads through its rows, by its message's ID or by its place among the rows drawn.
      for (const name of ['element', 'inOrder'] as const) {
        const read = (MessageRows.prototype as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[name]
        if (read === undefined) continue
        vi.spyOn(MessageRows.prototype as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: MessageRows, ...args: unknown[]) {
          visits++
          return read.apply(this, args)
        })
      }
      const byClass = Element.prototype.getElementsByClassName
      vi.spyOn(Element.prototype, 'getElementsByClassName').mockImplementation(function (this: Element, names: string) {
        walks(this, names)
        return byClass.call(this, names)
      })
    })
    const at = (minute: number): string => new Date(NOW - (30 - minute) * 60_000).toISOString()
    /** Your message, three replies on the way and a ten-paragraph answer, folded under the turn's line once it ended. */
    function answered(earlier = 0, steps = 3): AgentState {
      const state = manualState()
      const thread = state.host.threads.find(item => item.id === 'grok-previews')!
      thread.status = 'idle'
      thread.messages = [
        ...Array.from({ length: earlier }, (_, index) => ({ id: `earlier-${index}`, role: 'user' as const, text: `Earlier ${index}.`, createdAt: at(0) })),
        { id: 'ask', role: 'user', text: 'Review the footer links.', createdAt: at(0) },
        ...Array.from({ length: steps }, (_, index) => ({ id: `step-${index + 1}`, role: 'assistant' as const, text: `Looking at part ${index + 1}.`, createdAt: at(1 + index / steps) })),
        { id: 'answer', role: 'assistant', text: Array.from({ length: 10 }, (_, n) => `Answer paragraph ${n + 1}.`).join('\n\n'), createdAt: at(5) },
      ]
      thread.activities = [
        { id: 'turn-ask', turnId: 'ask', afterMessageId: 'ask', sequence: 0, kind: 'turn', status: 'completed', title: 'Turn', startedAt: at(0), completedAt: at(5) },
        { id: 'ask-tool', turnId: 'ask', afterMessageId: 'ask', sequence: 1, kind: 'tool', status: 'completed', title: 'read_file', startedAt: at(0), completedAt: at(1) },
      ]
      return state
    }
    type Thread = AgentState['host']['threads'][number]
    function mountWith(state: AgentState, responseStreaming: 'live' | 'complete' = 'live', keptInView: readonly string[] = []) {
      const live = liveAgentState(state)
      vi.mocked(useAgents).mockImplementation(() => ({ ...live.useLive(), responseStreaming }))
      const conversation = { receipts: new Map(keptInView.map(id => [id, []])), takeovers: new Map() } as unknown as WatcherConversation
      // As Watcher's own pane provides them: the conversation, and the replies its transcript keeps in view.
      const kept = new Set(keptInView)
      const page = keptInView.length
        ? <WatcherConversationContext.Provider value={conversation}><WatcherKeptRepliesContext.Provider value={kept}><ThreadsView now={NOW} /></WatcherKeptRepliesContext.Provider></WatcherConversationContext.Provider>
        : <ThreadsView now={NOW} />
      render(<ResponseStreamingProvider value={responseStreaming}>{page}</ResponseStreamingProvider>)
      const transcript = screen.getByRole('log', { name: 'Thread transcript' })
      const update = (change: (thread: Thread) => Partial<Thread>): void => act(() => {
        live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(item => item.id === 'grok-previews' ? { ...item, ...change(item) } : item) } })
      })
      const scrollTo = (top: number): void => { transcript.scrollTop = top; fireEvent.scroll(transcript) }
      return { transcript, update, scrollTo }
    }

    it('stays on the answer they are reading when news moves main’s window past its turn, which stays folded as it was', () => {
      // The answered turn, then four short ones: main's window is its newest turns, and each piece of news moves it on.
      const state = answered()
      const thread = state.host.threads.find(item => item.id === 'grok-previews')!
      thread.messages = [...thread.messages, ...Array.from({ length: 4 }, (_, index) => [
        { id: `later-${index}`, role: 'user' as const, text: `Later ${index}.`, createdAt: at(6 + index) },
        { id: `reply-${index}`, role: 'assistant' as const, text: `Reply ${index}.`, createdAt: at(6 + index) }]).flat()]
      const { transcript, update, scrollTo } = mountWith(state)
      const answer = (): Element | null => transcript.querySelector('[data-message-id="answer"]')
      const folds = (): number => within(transcript).queryAllByRole('button', { name: /^Worked for/u }).length
      // What begins a turn moves the window on: here a message of the user's, in Watcher's conversation Sotto's own news.
      const news = (index: number) => [{ id: `wake-${index}`, role: 'user' as const, text: `Wake ${index}.`, createdAt: at(20 + index) },
        { id: `news-${index}`, role: 'assistant' as const, text: `News ${index}.`, createdAt: at(20 + index) }]
      expect(folds()).toBe(1)
      // Reading the answer's third paragraph: the answer begins two rows above the view's top.
      scrollTo(3 * ROW)
      expect(answer()!.getBoundingClientRect().top).toBe(-2 * ROW)
      // News: the window lets go of the answered turn, its five messages and its work, and a turn arrives at the end.
      update(item => ({ messages: [...item.messages.slice(5), ...news(1)], activities: [], earlierAvailable: true }))
      expect(answer(), 'the answer being read is still drawn').not.toBeNull()
      expect(answer()!.getBoundingClientRect().top).toBe(-2 * ROW)
      expect(transcript.scrollTop).toBe(3 * ROW)
      // Its turn is drawn as it was: folded under its line, its replies on the way not laid open above the reader.
      expect(folds()).toBe(1)
      expect(transcript.querySelector('[data-message-id="step-1"]')).toBeNull()
      // More news, and the next turn goes from the window too.
      update(item => ({ messages: [...item.messages.slice(2), ...news(2)] }))
      expect(answer()!.getBoundingClientRect().top).toBe(-2 * ROW)
      expect(transcript.querySelector('[data-message-id="later-0"]')).not.toBeNull()
      // Back at the end, the transcript is main's window again, and follows it.
      scrollTo(transcript.scrollHeight - VIEW)
      update(item => ({ messages: [...item.messages.slice(2), ...news(3)] }))
      expect(answer()).toBeNull()
      expect(transcript.querySelector('[data-message-id="later-0"]')).toBeNull()
      expect(transcript.querySelector('[data-message-id="later-1"]')).toBeNull()
      expect(folds()).toBe(0)
      expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    })

    it('stays where they are reading while the turn above opens and folds again, and the end is still followed', () => {
      const { transcript, update, scrollTo } = mountWith(answered())
      const answer = (): Element => transcript.querySelector('[data-message-id="answer"]')!
      expect(transcript.querySelector('[data-message-id="step-1"]')).toBeNull()
      // Reading the answer's third paragraph: the answer begins two rows above the view's top.
      scrollTo(3 * ROW)
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
      // The thread runs again with nothing new of its own (as Claude does to report background work): its last turn opens.
      update(() => ({ status: 'running' }))
      expect(transcript.querySelector('[data-message-id="step-1"]')).not.toBeNull()
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
      update(() => ({ status: 'idle' }))
      expect(transcript.querySelector('[data-message-id="step-1"]')).toBeNull()
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
      // At the end, the transcript still follows what arrives.
      fireEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
      update(item => ({ messages: [...item.messages, { id: 'later', role: 'user' as const, text: 'Now the header links.', createdAt: at(6) }] }))
      expect(transcript.scrollHeight).toBe(12 * ROW)
      expect(transcript.scrollTop).toBe(transcript.scrollHeight - VIEW)
    })

    it('lets go of the end for a reader who scrolls up a little while a reply is written, and follows again at the end', () => {
      // The window lays out what is written late; jsdom has no ResizeObserver, so the test says when it fires.
      const resized: (() => void)[] = []
      vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resized.push(callback) } observe(): void {} disconnect(): void {} })
      const { transcript, update, scrollTo } = mountWith(answered())
      const end = (): number => transcript.scrollHeight - VIEW
      const write = (paragraph: number): void => {
        update(item => ({ messages: item.messages.map(message => message.id === 'answer' ? { ...message, text: `${message.text}\n\nAnswer paragraph ${paragraph}.` } : message) }))
        act(() => { for (const callback of resized) callback() })
      }
      write(11)
      expect(transcript.scrollTop).toBe(end())
      // A nudge up, well inside the slack at the end that still counts as following.
      scrollTo(end() - 30)
      const reading = transcript.scrollTop
      write(12)
      expect(transcript.scrollTop).toBe(reading)
      update(item => ({ messages: [...item.messages, { id: 'next', role: 'user' as const, text: 'And the header?', createdAt: at(6) }] }))
      expect(transcript.scrollTop).toBe(reading)
      // Back at the end, the reply is followed again.
      scrollTo(end())
      write(13)
      expect(transcript.scrollTop).toBe(end())
      vi.unstubAllGlobals()
    })

    it('keeps a reader at the end there when the composer grows under the transcript and nothing in it changes (#1820)', () => {
      // The composer's room is the transcript's bottom padding: a draft of several lines grows it, and only the transcript's
      // own box hears of it, since its content keeps its size. jsdom has no ResizeObserver, so the test says what fires.
      const observers: { readonly callback: () => void; readonly observed: Element[] }[] = []
      vi.stubGlobal('ResizeObserver', class {
        private readonly observed: Element[] = []
        constructor(callback: () => void) { observers.push({ callback, observed: this.observed }) }
        observe(element: Element): void { this.observed.push(element) }
        disconnect(): void {}
      })
      const { transcript } = mountWith(answered())
      let room = 0
      const end = (): number => transcript.scrollHeight - VIEW
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return height(this) + (this === transcript ? room : 0) })
      vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { tops.set(this, Math.max(0, Math.min(value, height(this) + (this === transcript ? room : 0) - VIEW))) })
      expect(transcript.scrollTop).toBe(end())
      room = 2 * ROW
      act(() => { for (const { callback, observed } of observers) if (observed.includes(transcript)) callback() })
      expect(transcript.scrollTop).toBe(end())
      // The transcript's own move to the end, heard only after the end moved on again, as a draft restored on opening a
      // thread does before the move is heard, is followed there too rather than taken for the reader leaving the end.
      room = 3 * ROW
      fireEvent.scroll(transcript)
      expect(transcript.scrollTop).toBe(end())
      vi.unstubAllGlobals()
    })

    it('comes back to where they were reading when the answer is held back while written and then shown whole', () => {
      // With replies shown once complete, the reopened turn's answer is held back while written: the transcript grows too short
      // to keep the place, and the window can only scroll to its top. When the answer is whole again, so is the place.
      const { transcript, update, scrollTo } = mountWith(answered(), 'complete')
      const answer = (): Element => transcript.querySelector('[data-message-id="answer"]')!
      scrollTo(3 * ROW)
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
      update(() => ({ status: 'running' }))
      expect(transcript.querySelector('[data-message-id="answer"]')).toBeNull()
      expect(transcript.scrollTop).toBe(0)
      // The window says it scrolled, to the end the transcript was cut to: that is neither the reader's scroll nor following.
      fireEvent.scroll(transcript)
      update(() => ({ status: 'idle' }))
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
    })

    it('lets a held place go for a scroll the reader made while the transcript was cut short', () => {
      // Eight messages above: cut short, the transcript can still scroll, only not as far as the place.
      const { transcript, update, scrollTo } = mountWith(answered(8), 'complete')
      const answer = (): Element => transcript.querySelector('[data-message-id="answer"]')!
      scrollTo(11 * ROW)
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
      update(() => ({ status: 'running' }))
      expect(transcript.scrollTop).toBe(7 * ROW)
      // The reader scrolls up before their scroll is heard; the answer comes back with the next update.
      tops.set(transcript, 6 * ROW)
      update(() => ({ status: 'idle' }))
      expect(transcript.scrollTop).toBe(6 * ROW)
    })

    it('keeps a scroll the reader made while an update was on its way', () => {
      const LATE = '2026-07-12T19:39:59.999Z'
      const { transcript, update, scrollTo } = mountWith(answered())
      scrollTo(5 * ROW)
      // The update is drawn, and before it is put on screen the reader scrolls on: while its new message is drawn, after the
      // transcript itself was.
      const parse = Date.parse
      let armed = true
      vi.spyOn(Date, 'parse').mockImplementation((value: string) => {
        if (armed && value === LATE && new Error().stack?.includes('MessageArticle')) { armed = false; tops.set(transcript, 7 * ROW) }
        return parse(value)
      })
      update(item => ({ messages: [...item.messages, { id: 'late', role: 'user' as const, text: 'And the header?', createdAt: LATE }] }))
      expect(armed).toBe(false)
      expect(transcript.scrollTop).toBe(7 * ROW)
    })

    it('keeps the message the reader sees first, in the order the transcript shows them, not the order they were written', () => {
      // A reply that carries receipt cards stays in view after the open fold, so the fold shows step 1 and step 3, then step 2.
      const { transcript, update, scrollTo } = mountWith(answered(), 'live', ['step-2'])
      fireEvent.click(screen.getByRole('button', { name: /^Worked for/u }))
      const order = drawnIn(transcript).map(message => message.getAttribute('data-message-id'))
      expect(order).toEqual(['ask', 'step-1', 'step-3', 'step-2', 'answer'])
      const step = (): Element => transcript.querySelector('[data-message-id="step-3"]')!
      // Reading step 3, which starts half a row above the view.
      scrollTo(2.5 * ROW)
      expect(step().getBoundingClientRect().top).toBe(-ROW / 2)
      // Step 3 grows below where the reader is reading.
      update(item => ({ messages: item.messages.map(message => message.id === 'step-3' ? { ...message, text: 'Answer paragraph 1. Answer paragraph 2.' } : message) }))
      expect(step().getBoundingClientRect().top).toBe(-ROW / 2)
    })

    it('keeps the hold through Space and the arrow keys typed into a field in the transcript', () => {
      const { transcript, update, scrollTo } = mountWith(answered(), 'complete')
      const answer = (): Element => transcript.querySelector('[data-message-id="answer"]')!
      scrollTo(3 * ROW)
      update(() => ({ status: 'running' }))
      expect(transcript.scrollTop).toBe(0)
      // A field inside the transcript, as a request card's answer is.
      const field = document.createElement('textarea')
      transcript.querySelector('.thread-transcript__content')!.append(field)
      for (const key of [' ', 'ArrowDown', 'ArrowUp', 'PageDown']) fireEvent.keyDown(field, { key })
      update(() => ({ status: 'idle' }))
      expect(answer().getBoundingClientRect().top).toBe(-2 * ROW)
    })

    it('lets the hold go for a scrolling key pressed on the transcript itself', () => {
      const { transcript, update, scrollTo } = mountWith(answered(), 'complete')
      scrollTo(3 * ROW)
      update(() => ({ status: 'running' }))
      expect(transcript.scrollTop).toBe(0)
      // The reader took the scroll back where it was: the answer comes back below them, and nothing scrolls them to it.
      fireEvent.keyDown(transcript, { key: 'PageDown' })
      update(() => ({ status: 'idle' }))
      expect(transcript.scrollTop).toBe(0)
      expect(transcript.querySelector('[data-message-id="answer"]')!.getBoundingClientRect().top).toBe(ROW)
    })

    it('reads no more rows for an update when the drawn turn folds many more replies', () => {
      // Your message and the answer are drawn; the replies on the way fold under the turn's line, however many there are.
      const visitsFolding = (steps: number): number => {
        const { transcript, update, scrollTo } = mountWith(answered(0, steps))
        while (screen.queryByRole('button', { name: /^Show earlier messages/u })) fireEvent.click(screen.getByRole('button', { name: /^Show earlier messages/u }))
        expect(drawnIn(transcript).map(message => message.getAttribute('data-message-id'))).toEqual(['ask', 'answer'])
        scrollTo(3 * ROW)
        visits = 0
        update(item => ({ title: `${item.title}.` }))
        cleanup()
        return visits
      }
      const few = visitsFolding(60)
      const many = visitsFolding(600)
      expect(many - few).toBeLessThanOrEqual(2)
    })

    it('reads no more messages for an update when more of the history is drawn', () => {
      const state = manualState()
      state.host.threads.find(item => item.id === 'grok-previews')!.messages = Array.from({ length: 300 }, (_, index) => ({
        id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: new Date(NOW).toISOString() }))
      const { transcript, update, scrollTo } = mountWith(state)
      const visitsForAnUpdate = (): number => {
        scrollTo(Math.round(transcript.scrollHeight / 2))
        visits = 0
        update(item => ({ status: item.status === 'running' ? 'idle' : 'running' }))
        return visits
      }
      const few = visitsForAnUpdate()
      for (let page = 0; page < 3; page++) fireEvent.click(screen.getByRole('button', { name: /^Show earlier messages/u }))
      expect(drawnIn(transcript)).toHaveLength(300)
      const many = visitsForAnUpdate()
      expect(many - few).toBeLessThanOrEqual(8)
    })
  })

  /** Lays each drawn message out one row tall, in order, so the reader's place can measure where they read. */
  function layOutRows(): void {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const log = this.closest('[role="log"]') as HTMLElement | null
      if (this.getAttribute('role') === 'log') return DOMRect.fromRect({ x: 0, y: 0, width: 800, height: VIEW })
      if (!log || !this.matches('.thread-message[data-message-id]')) return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 })
      const index = [...log.querySelectorAll('.thread-message[data-message-id]')].indexOf(this)
      return DOMRect.fromRect({ x: 0, y: index * ROW - log.scrollTop, width: 800, height: ROW })
    })
  }
  const storeMessage = (index: number) => ({ id: `m${index}`, role: 'assistant' as const, text: `History ${index}`, createdAt: new Date(NOW).toISOString() })
  /** A thread holding its newest 100 messages, numbered 300–399, with the 300 before them in the store, shown to its oldest. */
  async function heldToItsOldest() {
    const state = manualState()
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.messages = Array.from({ length: 100 }, (_, index) => storeMessage(300 + index))
    thread.earlierAvailable = true
    const mounted = mount(state)
    layOutRows()
    const transcript = screen.getByRole('log', { name: 'Thread transcript' })
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages (20)' }))
    expect(screen.getByText('History 300', { exact: true })).toBeInTheDocument()
    // The reader is at the top of what the pane holds, by the button, as they are to press it.
    transcript.scrollTop = 0
    fireEvent.scroll(transcript)
    return { ...mounted, transcript }
  }
  /** The store answers with the `count` messages before the oldest the thread holds. */
  function storeAnswers(live: ReturnType<typeof mount>['live'], count: number): void {
    act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(item => {
      if (item.id !== 'grok-previews') return item
      const oldest = Number(item.messages[0]!.id.slice(1))
      return { ...item, messages: [...Array.from({ length: count }, (_, index) => storeMessage(oldest - count + index)), ...item.messages] }
    }) } }) })
  }

  it('shows the messages the store sends for Show earlier messages above the reader, who stays where they were (#214)', async () => {
    const { live, transcript } = await heldToItsOldest()
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    await waitFor(() => { expect(live.command).toHaveBeenCalledWith({ type: 'load-earlier-messages', threadId: 'grok-previews' }) })
    storeAnswers(live, 200)
    expect(transcript.querySelectorAll('.thread-message')).toHaveLength(300)
    expect(screen.getByText('History 100', { exact: true })).toBeInTheDocument()
    // Every row the reader had is still there, and they are where they were: 200 rows arrived above them.
    expect(screen.getByText('History 300', { exact: true })).toBeInTheDocument()
    expect(transcript.scrollTop).toBe(200 * ROW)
    // Going back to the end keeps all of them.
    transcript.scrollTop = 0
    fireEvent.scroll(transcript)
    fireEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
    expect(transcript.querySelectorAll('.thread-message')).toHaveLength(300)
  })

  it('shows what each of two presses brings, when the second comes before the first is answered (#214)', async () => {
    const { live, transcript } = await heldToItsOldest()
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    storeAnswers(live, 100)
    storeAnswers(live, 100)
    expect(transcript.querySelectorAll('.thread-message')).toHaveLength(300)
    expect(screen.getByText('History 100', { exact: true })).toBeInTheDocument()
    expect(transcript.scrollTop).toBe(200 * ROW)
  })

  it('asks main for earlier messages when the window holds all it was given and the store has more', async () => {
    const state = manualState()
    const thread = state.host.threads.find(item => item.id === 'grok-previews')!
    thread.messages = [{ id: 'm0', role: 'user', text: 'The oldest message the window holds', createdAt: new Date(NOW).toISOString() }]
    thread.earlierAvailable = true
    const { live } = mount(state)
    const earlier = screen.getByRole('button', { name: 'Show earlier messages' })
    fireEvent.click(earlier)
    await waitFor(() => { expect(live.command).toHaveBeenCalledWith({ type: 'load-earlier-messages', threadId: 'grok-previews' }) })
  })
})

it('shows a history save notice on its thread while keeping its composer available', () => {
  const state = manualState()
  const thread = state.host.threads.find(item => item.id === state.activeThreadId)!
  thread.historySaveNotice = 'Part of this thread’s history could not be saved. Other messages were kept.'
  mount(state)
  expect(screen.getByText(thread.historySaveNotice)).toHaveAttribute('role', 'alert')
  expect(screen.getByRole('textbox', { name: 'Prompt' })).toBeEnabled()
})
