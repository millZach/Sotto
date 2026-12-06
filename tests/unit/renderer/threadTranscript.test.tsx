// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentActivity } from '../../../src/shared/agentActivity'
import { defaultAgentConfiguration, EMPTY_AGENT_HOST, type AgentMessage, type AgentState, type AgentThread } from '../../../src/shared/agents'
import { LiveActivity } from '../../../src/renderer/src/agents/ThreadActivity'
import { clearSettledReplies, MessageList, ThreadTranscript, type ActivityContext } from '../../../src/renderer/src/agents/ThreadTranscript'
import { placeActivities } from '../../../src/renderer/src/agents/threadActivityView'
import { clockLabel, describeThreads } from '../../../src/renderer/src/agents/threadFacts'
import { ThreadDraftStore } from '../../../src/renderer/src/agents/threadDraftStore'

const context: ActivityContext = { liveTurn: 'turn-1', running: true, connected: true, provider: 'codex', onDisclosure: () => undefined }
const at = '2026-09-20T10:44:00.000Z'

const REPLY = [
  'A short answer.',
  '',
  '| a | b | c |',
  '| --- | --- | --- |',
  '| 1 | 2 | 3 |',
  '',
  '```ts',
  'const one = 1',
  '```',
].join('\n')

const messages: AgentMessage[] = [
  { id: 'm1', role: 'user', text: 'Show me the retry table.', createdAt: at },
  { id: 'm2', role: 'assistant', text: REPLY, createdAt: at },
  { id: 'm3', role: 'assistant', text: 'Still writing', createdAt: at },
]

function mount() {
  render(<MessageList messages={messages} provider="Codex" running placement={placeActivities(messages, messages, [])} context={context} />)
}

function stubClipboard(write: (text: string) => Promise<void> = async () => undefined) {
  const writeText = vi.fn(write)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  return writeText
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete (window as { sotto?: unknown }).sotto
})

describe('message copy control', () => {
  it('marks finished user and reply messages, and never the one being written', () => {
    mount()
    const controls = screen.getAllByRole('button', { name: /Copy (reply|message) as Markdown/u })
    expect(controls).toHaveLength(2)
    expect(controls[0]).toHaveAccessibleName('Copy message as Markdown')
    expect(controls[1]).toHaveAccessibleName('Copy reply as Markdown')
    const writing = document.querySelectorAll('.thread-message')[2]!
    expect(writing.querySelectorAll('.thread-message__copy')).toHaveLength(0)
    // It sits in the bottom-left corner: after the message's words, not in its header, so Tab reaches it last.
    for (const control of controls) {
      const article = control.closest('article')!
      expect(article.querySelector('header')!.contains(control)).toBe(false)
      expect(article.querySelector('.rich-message')!.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('heads every reply with the provider and time, as every sent message is headed You', () => {
    const turns: AgentMessage[] = [
      { id: 'u1', role: 'user', text: 'One?', createdAt: at },
      { id: 'r1', role: 'assistant', text: 'First.', createdAt: at },
      { id: 'u2', role: 'user', text: 'Two?', createdAt: at },
      { id: 'r2', role: 'assistant', text: 'Second.', createdAt: at },
    ]
    render(<MessageList messages={turns} provider="Codex" running={false} placement={placeActivities(turns, turns, [])} context={{ ...context, running: false }} />)
    const articles = [...document.querySelectorAll<HTMLElement>('.thread-message')]
    // Zach's pick B of the November 6 follow-ups: a later reply is headed as the first is, in view, ahead of its words.
    expect(articles.map(article => article.querySelector('header')?.textContent)).toEqual(
      [`You${clockLabel(Date.parse(at))}`, `Codex${clockLabel(Date.parse(at))}`, `You${clockLabel(Date.parse(at))}`, `Codex${clockLabel(Date.parse(at))}`])
    expect(articles.some(article => article.dataset.named !== undefined)).toBe(false)
  })

  it('copies the source Markdown on press and confirms for a moment', async () => {
    vi.useFakeTimers()
    const writeText = stubClipboard()
    mount()
    const control = screen.getByRole('button', { name: 'Copy reply as Markdown' })
    fireEvent.click(control)
    await act(async () => undefined)
    expect(writeText).toHaveBeenCalledWith(REPLY)
    expect(control).toHaveAttribute('data-copied')
    expect(control).toHaveTextContent('Copied')
    await act(async () => { vi.advanceTimersByTime(1700) })
    expect(control).not.toHaveAttribute('data-copied')
    expect(control).not.toHaveTextContent('Copied')
  })

  it('opens a two-item menu on Shift+F10 and copies plain text with tabbed table cells', async () => {
    const writeText = stubClipboard()
    mount()
    const control = screen.getByRole('button', { name: 'Copy reply as Markdown' })
    fireEvent.keyDown(control, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: 'Copy options' })
    const items = screen.getAllByRole('menuitem')
    expect(items.map(item => item.textContent)).toEqual(['Copy as Markdown', 'Copy as plain text'])
    expect(control).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(items[1]).toHaveFocus()
    fireEvent.keyDown(items[1]!, { key: 'Enter' })
    fireEvent.click(items[1]!)
    await act(async () => undefined)
    const text = writeText.mock.calls.at(-1)![0] as string
    expect(text).toContain('a\tb\tc')
    expect(text).not.toContain('```')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(control).toHaveFocus()
  })

  it('closes the menu on Escape and returns focus to the control', () => {
    stubClipboard()
    mount()
    const control = screen.getByRole('button', { name: 'Copy reply as Markdown' })
    fireEvent.keyDown(control, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: 'Copy options' })
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(control).toHaveFocus()
  })

  it('reads Copy failed when the clipboard refuses', async () => {
    stubClipboard(async () => { throw new Error('denied') })
    mount()
    const control = screen.getByRole('button', { name: 'Copy reply as Markdown' })
    fireEvent.click(control)
    await waitFor(() => expect(control).toHaveTextContent('Copy failed'))
    expect(control).not.toHaveAttribute('data-copied')
  })
})

describe('a pane holding the last turns of a long thread', () => {
  // The reported shape: the store keeps every message, the pane holds a window of the latest turns,
  // and the activity list still carries the work of the turns above that window.
  const clock = (minute: number): string => `2026-09-23T03:${String(minute).padStart(2, '0')}:00.000Z`
  const say = (id: string, role: AgentMessage['role'], minute: number): AgentMessage => ({ id, role, text: `${role} ${id}`, createdAt: clock(minute) })
  const history = [say('u0', 'user', 0), say('a0', 'assistant', 1), say('u1', 'user', 10), say('a1', 'assistant', 11),
    say('u2', 'user', 34), say('a2', 'assistant', 35)]
  const loaded = history.slice(4)
  const step = (id: string, turnId: string, afterMessageId: string, sequence: number, command: string, status: AgentActivity['status'] = 'completed'): AgentActivity =>
    ({ id, turnId, afterMessageId, sequence, kind: 'command', status, title: 'Bash', command })
  const lifecycle = (turnId: string, sequence: number, status: AgentActivity['status'], durationMs?: number): AgentActivity =>
    ({ id: `turn-${turnId}`, turnId, afterMessageId: turnId, sequence, kind: 'turn', status, title: 'Turn', ...(durationMs === undefined ? {} : { durationMs }) })
  const activities = [
    lifecycle('u0', 0, 'completed', 214_000), step('c0', 'u0', 'a0', 1, 'npm run earliest'),
    lifecycle('u1', 2, 'completed', 1_750_000), step('c1', 'u1', 'a1', 3, 'npm run earlier', 'failed'),
    lifecycle('u2', 4, 'running'), step('c2', 'u2', 'a2', 5, 'npm run now', 'running'),
  ]
  const live: ActivityContext = { liveTurn: 'u2', running: true, connected: true, provider: 'claude', onDisclosure: () => undefined }

  it('keeps the work of turns above the window from piling under the newest answer', () => {
    render(<MessageList messages={loaded} provider="claude" running placement={placeActivities(loaded, loaded, activities, false, true)} context={live} />)
    const transcript = document.body.textContent ?? ''
    expect(transcript).not.toContain('npm run earliest')
    expect(transcript).not.toContain('npm run earlier')
    expect(screen.queryByText(/Worked for/u)).not.toBeInTheDocument()
    // The live turn keeps its answer in view; the command it is running folds under the working line after the messages.
    expect(transcript).toContain('assistant a2')
    expect(transcript).not.toContain('npm run now')
  })

  it('puts each turn’s work between its own message and its reply once the earlier messages are loaded', () => {
    render(<MessageList messages={history} provider="claude" running placement={placeActivities(history, history, activities)} context={live} />)
    const turns = screen.getAllByRole('region', { name: /Worked for/u })
    turns.forEach((turn, index) => expect(turn).toHaveAccessibleName(['Worked for 3m 34s · 1 step · Ran 1 command', 'Worked for 29m 10s · 1 step · Ran 1 command'][index]))
    const transcript = document.body.textContent ?? ''
    const order = ['user u0', 'Worked for 3m 34s', 'assistant a0', 'user u1', 'Worked for 29m 10s', 'assistant a1', 'user u2', 'assistant a2']
    expect(order.map(text => transcript.indexOf(text))).toEqual([...order.map(text => transcript.indexOf(text))].sort((a, b) => a - b))
    expect(order.every(text => transcript.includes(text))).toBe(true)
  })
})

describe('a quick turn’s Worked for line (quiet turns, ADR-0134)', () => {
  const clock = (second: number): string => `2026-11-06T09:00:${String(second).padStart(2, '0')}.000Z`
  const messages: AgentMessage[] = [
    { id: 'u0', role: 'user', text: 'Which one was cut 3?', createdAt: clock(0) },
    { id: 'a0', role: 'assistant', text: 'The request policy.', createdAt: clock(3) },
    { id: 'u1', role: 'user', text: 'Run the tests.', createdAt: clock(10) },
    { id: 'a1', role: 'assistant', text: 'They pass.', createdAt: clock(40) },
  ]
  const activities: AgentActivity[] = [
    { id: 'turn-u0', turnId: 'u0', afterMessageId: 'u0', sequence: 0, kind: 'turn', status: 'completed', title: 'Turn', durationMs: 3_000 },
    { id: 'r0', turnId: 'u0', afterMessageId: 'u0', sequence: 1, kind: 'tool', status: 'completed', title: 'Read' },
    { id: 'turn-u1', turnId: 'u1', afterMessageId: 'u1', sequence: 2, kind: 'turn', status: 'completed', title: 'Turn', durationMs: 30_000 },
    { id: 'c1', turnId: 'u1', afterMessageId: 'u1', sequence: 3, kind: 'command', status: 'completed', title: 'Bash', command: 'npm test' },
  ]
  const finished: ActivityContext = { liveTurn: null, running: false, connected: true, provider: 'claude', onDisclosure: () => undefined }

  it('marks a turn under fifteen seconds with one step as quiet, keeps its line a named button, and leaves a longer turn alone', () => {
    render(<MessageList messages={messages} provider="Claude Code" running={false} placement={placeActivities(messages, messages, activities)} context={finished} />)
    const [quick, slow] = screen.getAllByRole('region', { name: /Worked for/u })
    expect(quick).toHaveAttribute('data-quiet')
    expect(slow).not.toHaveAttribute('data-quiet')
    expect(screen.getByRole('button', { name: 'Worked for 3.0s · 1 step · Used Read' })).toBeInTheDocument()
  })
})

describe('questions a folded reply asked (#1019)', () => {
  const clock = (minute: number): string => `2026-10-14T10:${String(minute).padStart(2, '0')}:00.000Z`
  const asking = 'Three investigators are tracing it. **Should Overview follow ADR-0078, or show every computer?** I will keep going meanwhile.'
  const turn: AgentMessage[] = [
    { id: 'u', role: 'user', text: 'Fix the Usage tab.', createdAt: clock(8) },
    { id: 'a1', role: 'assistant', text: asking, createdAt: clock(12) },
    { id: 'a2', role: 'assistant', text: 'The Models investigator is done. Is it fine? Yes: the alias and the model differ.', createdAt: clock(17) },
    { id: 'a3', role: 'assistant', text: 'All three are back and the fixes are in. Want me to open the pull request?', createdAt: clock(24) },
  ]
  const activities: AgentActivity[] = [
    { id: 'turn-u', turnId: 'u', afterMessageId: 'u', sequence: 0, kind: 'turn', status: 'completed', title: 'Turn', durationMs: 960_000 },
    { id: 'c1', turnId: 'u', afterMessageId: 'a1', sequence: 1, kind: 'command', status: 'completed', title: 'Bash', command: 'npm test' },
  ]
  const finished: ActivityContext = { liveTurn: null, running: false, connected: true, provider: 'claude', onDisclosure: () => undefined }
  const show = (messages: readonly AgentMessage[], running = false, context = finished) =>
    render(<MessageList messages={[...messages]} provider="Claude Code" running={running} placement={placeActivities([...messages], [...messages], activities)} context={context} />)

  it('quotes each question from a folded reply under the fold, and none from the final reply', () => {
    show(turn)
    const lifted = screen.getAllByRole('region', { name: /asked while working/u })
    expect(lifted).toHaveLength(2)
    expect(lifted[0]).toHaveTextContent(`Claude Code asked while working · ${clockLabel(Date.parse(clock(12)))}`)
    expect(lifted[0]).toHaveTextContent('Should Overview follow ADR-0078, or show every computer?')
    expect(lifted[1]).toHaveTextContent('Is it fine?')
    expect(screen.queryByText('Want me to open the pull request?')).not.toBeInTheDocument()
    const transcript = document.body.textContent ?? ''
    const order = ['Fix the Usage tab.', 'Worked for', 'Should Overview follow', 'All three are back']
    expect(order.map(text => transcript.indexOf(text))).toEqual([...order.map(text => transcript.indexOf(text))].sort((a, b) => a - b))
    // The reply that asked is still folded: only its question is on screen.
    expect(transcript).not.toContain('Three investigators are tracing it.')
  })

  it('opens the fold at the reply that asked, and hands it to the transcript', () => {
    const sought: HTMLElement[] = []
    show(turn, false, { ...finished, onSeek: message => sought.push(message) })
    fireEvent.click(screen.getAllByRole('button', { name: /^Show where it asked, at /u })[0]!)
    expect(screen.getByRole('button', { name: /Worked for/u })).toHaveAttribute('aria-expanded', 'true')
    expect(sought).toHaveLength(1)
    expect(sought[0]).toHaveAttribute('data-message-id', 'a1')
    expect(sought[0]).toHaveAttribute('data-sought')
    expect(sought[0]).toHaveAttribute('tabindex', '-1')
    expect(sought[0]).toHaveTextContent('Three investigators are tracing it.')
  })

  it('lifts nothing while the turn runs, because nothing is folded', () => {
    show(turn, true, { ...finished, liveTurn: 'u', running: true })
    expect(screen.queryByRole('region', { name: /asked while working/u })).not.toBeInTheDocument()
    expect(document.body.textContent).toContain('Three investigators are tracing it.')
  })

  it('says how many more questions a reply asked than it quotes', () => {
    const many = Array.from({ length: 6 }, (_, index) => `Should I change part ${index + 1} too?`).join(' ')
    show([turn[0]!, { ...turn[1]!, text: many }, turn[3]!])
    const [lifted] = screen.getAllByRole('region', { name: /asked while working/u })
    expect(lifted!.querySelectorAll('blockquote > p')).toHaveLength(4)
    expect(lifted).toHaveTextContent('2 more questions in that reply.')
  })
})

describe('cached activity placement and turn scoping parity', () => {
  const buildState = (threadMessages: AgentMessage[], activities: AgentActivity[], status: AgentThread['status'] = 'idle'): AgentState => ({
    configuration: { ...defaultAgentConfiguration(), enabled: true },
    connection: 'connected',
    host: {
      ...EMPTY_AGENT_HOST,
      hostId: 'laptop',
      connected: true,
      projects: [{ id: 'p1', title: 'Sotto', path: 'C:/workspace/sotto', providerId: 'claude' }],
      models: [{ id: 'claude:sonnet', name: 'Claude Sonnet', provider: 'Claude Code', providerId: 'claude', ready: true, defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high'] }],
      threads: [{
        id: 't1',
        title: 'Parity thread',
        projectId: 'p1',
        providerId: 'claude',
        modelId: 'claude:sonnet',
        status,
        updatedAt: at,
        messages: threadMessages,
        activities,
        requests: [],
      }],
    },
    activeThreadId: 't1',
    activeProjectId: 'p1',
    draft: '',
    draftThreadId: null,
    draftAttachments: [],
    draftRequestId: null,
    threadDrafts: [],
    composing: false,
    globalLaneBusy: false,
    busyThreadIds: [],
    credentials: { reasoning: false, secure: false },
    reasoningAccounts: [],
    historyEnabled: true,
    notice: '',
    error: null,
  })

  it('patches activity output by activity ID even after a snapshot refresh replaced activity object instances', () => {
    clearSettledReplies()
    const command = vi.fn(async () => state)
    const initialMessages: AgentMessage[] = [
      { id: 'u1', role: 'user', text: 'Run checks', createdAt: at },
      { id: 'a1', role: 'assistant', text: 'Done.', createdAt: '2026-09-20T10:44:05.000Z' },
    ]
    const makeCmd = (output: string): AgentActivity => ({
      id: 'cmd-1',
      turnId: 'turn-1',
      afterMessageId: 'u1',
      sequence: 1,
      kind: 'command',
      status: 'completed',
      title: 'Run command',
      command: 'npm test',
      output,
    })
    let state = buildState(initialMessages, [makeCmd('initial output')])
    const store = new ThreadDraftStore(command)
    store.receive(state)
    const view = (s: AgentState) => <ThreadTranscript row={describeThreads(s, Date.parse(at))[0]!} state={s} command={command} store={store} followSignal={0} />
    const rendered = render(view(state))

    // Open the bare turn fold, then the command row inside it.
    fireEvent.click(screen.getByRole('button', { name: /Worked/u }))
    fireEvent.click(screen.getByRole('button', { name: /npm test/u }))
    expect(document.body.textContent).toContain('initial output')

    // Snapshot refresh: appends a second turn with a brand-new, structurally equal activity object instance (retained by share()).
    const refreshedMessages: AgentMessage[] = [
      ...initialMessages,
      { id: 'u2', role: 'user', text: 'Next check', createdAt: '2026-09-20T10:44:08.000Z' },
      { id: 'a2', role: 'assistant', text: 'Summary.', createdAt: '2026-09-20T10:44:10.000Z' },
    ]
    state = buildState(refreshedMessages, [makeCmd('initial output')])
    act(() => { rendered.rerender(view(state)) })

    // In-place output update: must patch by activity ID so the new output renders instead of stale cached text.
    state = buildState(refreshedMessages, [makeCmd('updated output after refresh')])
    act(() => { rendered.rerender(view(state)) })
    expect(document.body.textContent).toContain('updated output after refresh')
  })

  it('patches a file-change diff after swapping anchors between two file-change records', () => {
    clearSettledReplies()
    const command = vi.fn(async () => state)
    const threadMessages: AgentMessage[] = [
      { id: 'u1', role: 'user', text: 'Edit files', createdAt: at },
      { id: 'a1', role: 'assistant', text: 'Step 1', createdAt: '2026-09-20T10:44:05.000Z' },
      { id: 'a2', role: 'assistant', text: 'Done.', createdAt: '2026-09-20T10:44:10.000Z' },
    ]
    const edit = (id: string, afterMessageId: string, path: string, diff?: string): AgentActivity => ({
      id,
      turnId: 'turn-1',
      afterMessageId,
      sequence: id === 'edit-1' ? 1 : 2,
      kind: 'file-change',
      status: 'completed',
      title: 'Edit',
      changes: [{ path, kind: 'update', ...(diff !== undefined ? { diff } : {}) }],
    })
    let state = buildState(threadMessages, [edit('edit-1', 'u1', 'src/one.ts'), edit('edit-2', 'a1', 'src/two.ts')])
    const store = new ThreadDraftStore(command)
    store.receive(state)
    const view = (s: AgentState) => <ThreadTranscript row={describeThreads(s, Date.parse(at))[0]!} state={s} command={command} store={store} followSignal={0} />
    const rendered = render(view(state))

    // Swap anchors between the two file-change records.
    state = buildState(threadMessages, [edit('edit-1', 'a1', 'src/one.ts'), edit('edit-2', 'u1', 'src/two.ts')])
    act(() => { rendered.rerender(view(state)) })

    // Now add a diff to edit-1: TurnChangedFiles must show the line counts from the added diff.
    state = buildState(threadMessages, [
      edit('edit-1', 'a1', 'src/one.ts', '--- a/src/one.ts\n+++ b/src/one.ts\n@@ -1 +1,2 @@\n-old\n+new\n+added\n'),
      edit('edit-2', 'u1', 'src/two.ts', '--- a/src/two.ts\n+++ b/src/two.ts\n@@ -1 +1 @@\n-a\n+b\n'),
    ])
    act(() => { rendered.rerender(view(state)) })
    expect(document.body.textContent).toContain('+3')
    expect(document.body.textContent).toContain('−2')
  })

  it('reorders turn activity groups when replies carrying distinct anchored groups are reordered', () => {
    const firstMsgs: AgentMessage[] = [
      { id: 'u1', role: 'user', text: 'Check both', createdAt: at },
      { id: 'a1', role: 'assistant', text: 'First', createdAt: '2026-09-20T10:44:02.000Z' },
      { id: 'a2', role: 'assistant', text: 'Second', createdAt: '2026-09-20T10:44:04.000Z' },
      { id: 'a3', role: 'assistant', text: 'Final.', createdAt: '2026-09-20T10:44:06.000Z' },
    ]
    const acts: AgentActivity[] = [
      { id: 'r1', turnId: 'turn-1', afterMessageId: 'a1', sequence: 1, kind: 'tool', status: 'completed', title: 'Read', text: '{"file_path":"first.ts"}' },
      { id: 'r2', turnId: 'turn-1', afterMessageId: 'a2', sequence: 2, kind: 'tool', status: 'completed', title: 'Grep', text: '{"pattern":"second"}' },
    ]
    const idleContext: ActivityContext = { liveTurn: null, running: false, connected: true, provider: 'Claude Code', onDisclosure: () => undefined }
    // Reuse the exact same placement reference across the rerender so `scopeTurnPlacement` must detect the order change.
    const placement = placeActivities(firstMsgs, firstMsgs, acts)
    const rendered = render(<MessageList messages={firstMsgs} provider="Claude Code" running={false} placement={placement} context={idleContext} />)
    expect(screen.getByRole('button', { name: /Used Read and Grep/u })).toBeInTheDocument()

    // Swap a1 and a2 so Grep's anchor now precedes Read's anchor in the turn.
    const swappedMsgs: AgentMessage[] = [firstMsgs[0]!, firstMsgs[2]!, firstMsgs[1]!, firstMsgs[3]!]
    act(() => {
      rendered.rerender(<MessageList messages={swappedMsgs} provider="Claude Code" running={false} placement={placement} context={idleContext} />)
    })
    expect(screen.getByRole('button', { name: /Used Grep and Read/u })).toBeInTheDocument()
  })

  it('keeps the first matching lifecycle record startedAt in LiveActivity when two lifecycle records share one turnId', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-20T10:46:00.000Z'))
    const thread: Pick<AgentThread, 'id' | 'status' | 'activities' | 'messages'> = {
      id: 't-live',
      status: 'running',
      messages: [{ id: 'u1', role: 'user', text: 'Go', createdAt: '2026-09-20T10:44:00.000Z' }],
      activities: [
        { id: 'turn-early', turnId: 'turn-1', afterMessageId: 'u1', sequence: 1, kind: 'turn', status: 'running', title: 'Turn', startedAt: '2026-09-20T10:44:00.000Z' },
        { id: 'turn-late', turnId: 'turn-1', afterMessageId: 'u1', sequence: 2, kind: 'turn', status: 'running', title: 'Turn', startedAt: '2026-09-20T10:45:55.000Z' },
        { id: 'step-1', turnId: 'turn-1', afterMessageId: 'u1', sequence: 3, kind: 'command', status: 'running', title: 'Run command', command: 'npm test', startedAt: '2026-09-20T10:44:01.000Z' },
      ],
    }
    render(<LiveActivity thread={thread} connected provider="Claude Code" />)
    fireEvent.click(screen.getByRole('button', { name: /Working, 1 step so far/u }))
    // First matching lifecycle started 2m 00s ago, not 5s ago.
    expect(document.body.textContent).toContain('Working for 2m 00s')
  })
})
