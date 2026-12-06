// @vitest-environment jsdom
import { deferred } from '../../../fixtures/deferred'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage, AgentRequest } from '../../../../src/shared/agents'
import type { RequestDraft, RequestDraftBridge, RequestDraftOwner, RequestDraftStatus } from '../../../../src/shared/requestDrafts'
import { AgentRequestCard, requestExplanation } from '../../../../src/renderer/src/agents/requests/AgentRequestCard'
import { ThreadWebLinks } from '../../../../src/renderer/src/tools/webLinks'
import type { ToolsPanelStore } from '../../../../src/renderer/src/tools/toolsPanelStore'
import type { BrowserBridge, BrowserPage } from '../../../../src/shared/browser'
import { textLinks } from '../../../../src/renderer/src/agents/requests/LinkedText'
import { messageLinks } from '../../../../src/renderer/src/agents/requests/messageLinks'
import { claudePending } from '../../../../src/main/agents/providers/claude/claudeRequests'
import { pendingRequest } from '../../../../src/main/agents/providers/codex/codexRequests'
import { grokPending } from '../../../../src/main/agents/grokRequests'
import {
  answerProgress, buildQuestionAnswers, EMPTY_SELECTION, isAnswered, isRequired, permissionAnswer, permissionSummary, pickOption, pickOther,
  RequestAnswerStore, type RequestAnswer, type StructuredQuestion, type SubmitOutcome,
} from '../../../../src/renderer/src/agents/requests/requestAnswers'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const single: StructuredQuestion = { id: 'q-db', header: 'Database', question: 'Which database?', multiSelect: false, allowFreeText: true,
  options: [{ id: 'pg', label: 'Postgres', description: 'Relational' }, { id: 'lite', label: 'SQLite' }] }
const multi: StructuredQuestion = { id: 'q-feat', question: 'Which features?', multiSelect: true, allowFreeText: false,
  options: [{ id: 'auth', label: 'Auth' }, { id: 'search', label: 'Search' }, { id: 'billing', label: 'Billing' }] }
const textual: StructuredQuestion = { id: 'q-name', question: 'Name the service', multiSelect: false, allowFreeText: true, options: [] }

function structured(questions: StructuredQuestion[] = [single, multi, textual]): AgentRequest {
  return { id: 'req-1', kind: 'question', text: 'Setup questions', options: [], questions }
}

function setup(request: AgentRequest, options: { outcome?: SubmitOutcome | 'throw'; blocked?: string | null; check?: boolean } = {}) {
  const store = new RequestAnswerStore()
  const onSubmit = vi.fn(async () => {
    if (options.outcome === 'throw') throw new Error('bridge gone')
    return options.outcome === undefined ? { error: null } : options.outcome
  })
  const onCheck = vi.fn(async () => true)
  const view = render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={request} blocked={options.blocked ?? null}
    onSubmit={onSubmit} {...(options.check === false ? {} : { onCheck })} store={store} />)
  return { store, onSubmit, onCheck, view, user: userEvent.setup() }
}

describe('request answers', () => {
  it.each(['thread', 'personal'] as const)('lets main check a bound %s answer before any extra refresh and keeps accepted stale requests closed', async kind => {
    const owner: RequestDraftOwner = { kind, ownerId: 'thread-a', providerId: 'claude' }
    const request = structured([single])
    const saved: RequestDraft = { target: { ...owner, requestId: request.id, questions: request.questions! },
      revision: 4, held: true, decisionId: 'exact-attempt', selections: { 'q-db': { optionIds: ['pg'], other: false, text: '' } } }
    const bridge: RequestDraftBridge = { get: vi.fn(async () => saved), status: vi.fn(async () => ({ status: 'draft' as const, draft: saved })),
      save: vi.fn(async draft => draft), list: vi.fn(async () => [saved]),
      discard: vi.fn(async () => false), check: vi.fn(async () => ({ status: 'accepted' as const, decisionId: 'exact-attempt', revision: 4 })) }
    const onCheck = vi.fn(async () => true), onSubmit = vi.fn(async () => ({ error: null }))
    render(<AgentRequestCard ownerId={owner.ownerId} ownerTitle="Workshop" draftOwner={owner} request={request} blocked={null}
      onSubmit={onSubmit} onCheck={onCheck} store={new RequestAnswerStore(() => bridge)} />)
    await waitFor(() => expect(screen.getByRole('radio', { name: /Postgres/u })).toBeChecked())
    await userEvent.setup().click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheck).not.toHaveBeenCalled()
    await screen.findByText('Answer sent.')
    expect(bridge.check).toHaveBeenCalledExactlyOnceWith(saved.target)
    expect(bridge.save).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    expect(screen.getByRole('radio', { name: /Postgres/u })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it.each(['uncertain', 'retry-ready'] as const)('re-reads an accepted same-ID native %s offer and exposes only explicit Check before new editing', async flag => {
    const owner: RequestDraftOwner = { kind: 'thread', ownerId: 'thread-a', providerId: 'claude' }, request = structured([single])
    let status: RequestDraftStatus = { status: 'accepted', decisionId: 'old-attempt', revision: 3 }
    const blank: RequestDraft = { target: { ...owner, requestId: request.id, questions: request.questions! },
      revision: 4, held: false, selections: {} }
    const bridge: RequestDraftBridge = { get: vi.fn(async () => null), status: vi.fn(async () => status),
      save: vi.fn(async draft => draft), list: vi.fn(async () => []), discard: vi.fn(async () => false),
      check: vi.fn(async () => ({ status: 'editable' as const, draft: blank })), onChanged: vi.fn(() => vi.fn()) }
    const onCheck = vi.fn(async () => true), onSubmit = vi.fn(async () => ({ error: null })), store = new RequestAnswerStore(() => bridge)
    const props = { ownerId: owner.ownerId, ownerTitle: 'Workshop', draftOwner: owner, blocked: null, onSubmit, onCheck, store }
    const view = render(<AgentRequestCard {...props} request={request} />)
    await screen.findByText('Answer sent.')
    status = { status: 'unconfirmed', revision: 3 }
    const reoffered = flag === 'uncertain' ? { ...request, delivery: 'uncertain' as const } : { ...request, answerRetryReady: true as const }
    view.rerender(<AgentRequestCard {...props} request={reoffered} />)
    await waitFor(() => expect(view.container.querySelector('.agent-request')).toHaveAttribute('data-phase', 'unconfirmed'))
    expect(bridge.status).toHaveBeenCalledTimes(2)
    expect(bridge.onChanged).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Answer sent.')).toBeNull()
    expect(screen.getByRole('radio', { name: /Postgres/u })).not.toBeChecked()
    expect(screen.getByRole('radio', { name: /Postgres/u })).toBeDisabled()
    expect(bridge.check).not.toHaveBeenCalled()
    expect(bridge.save).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(view.container.querySelector('.agent-request')).toHaveAttribute('data-phase', 'idle'))
    expect(bridge.check).toHaveBeenCalledExactlyOnceWith(blank.target)
    expect(onCheck).not.toHaveBeenCalled()
    expect(bridge.save).not.toHaveBeenCalled()
    status = { status: 'draft', draft: blank }
    view.rerender(<AgentRequestCard {...props} request={{ ...request, answerRetryReady: true }} />)
    await waitFor(() => expect(screen.getByRole('radio', { name: /Postgres/u })).toBeEnabled())
    expect(screen.getByRole('radio', { name: /Postgres/u })).not.toBeChecked()
    expect(onSubmit).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole('radio', { name: /SQLite/u }))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', questionAnswers: { 'q-db': { optionIds: ['lite'] } } })
    await screen.findByText('Answer sent.')
    // Retry-ready and uncertain are distinct native transitions, even though both
    // need a status read. A later uncertain offer must not reuse the loaded sent entry.
    status = { status: 'unconfirmed', revision: 6 }
    view.rerender(<AgentRequestCard {...props} request={{ ...request, delivery: 'uncertain' }} />)
    await waitFor(() => expect(view.container.querySelector('.agent-request')).toHaveAttribute('data-phase', 'unconfirmed'))
    expect(screen.getByRole('radio', { name: /SQLite/u })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
    expect(bridge.check).toHaveBeenCalledOnce()
    expect(onSubmit).toHaveBeenCalledOnce()
  })

  it('keeps native delivery uncertainty visible even if an older accepted read still arrives', async () => {
    const owner: RequestDraftOwner = { kind: 'thread', ownerId: 'thread-a', providerId: 'grok' }
    const bridge: RequestDraftBridge = { get: vi.fn(async () => null), status: vi.fn(async () => ({ status: 'accepted' as const, revision: 3, decisionId: 'old-attempt' })),
      save: vi.fn(async draft => draft), list: vi.fn(async () => []), discard: vi.fn(async () => false),
      check: vi.fn(async () => ({ status: 'editable' as const, draft: null })) }
    const view = render(<AgentRequestCard ownerId={owner.ownerId} ownerTitle="Workshop" draftOwner={owner}
      request={{ ...structured([single]), delivery: 'uncertain' }} blocked={null} onCheck={async () => true}
      onSubmit={async () => ({ error: null })} store={new RequestAnswerStore(() => bridge)} />)
    await waitFor(() => expect(view.container.querySelector('.agent-request')).toHaveAttribute('data-phase', 'sent'))
    expect(screen.queryByText('Answer sent.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    expect(bridge.check).not.toHaveBeenCalled()
  })

  it('keeps multiselect choices in native order and single choices exclusive with Other', () => {
    let selection = pickOption(multi, EMPTY_SELECTION, 'billing', true)
    selection = pickOption(multi, selection, 'auth', true)
    expect(selection.optionIds).toEqual(['auth', 'billing'])
    expect(pickOption(multi, selection, 'nope', true)).toBe(selection)
    let one = pickOption(single, EMPTY_SELECTION, 'pg', true)
    one = pickOther(single, one, true)
    expect(one).toMatchObject({ optionIds: [], other: true })
    expect(isAnswered(single, one)).toBe(false)
    expect(isAnswered(single, { ...one, text: 'Mongo' })).toBe(true)
    expect(pickOther(multi, EMPTY_SELECTION, true)).toBe(EMPTY_SELECTION)
  })

  it('builds answers keyed by question ID only once every question is answered', () => {
    const selections = { 'q-db': { optionIds: ['pg'], other: false, text: 'ignored' }, 'q-feat': { optionIds: ['search'], other: false, text: '' } }
    expect(buildQuestionAnswers([single, multi, textual], selections)).toBeNull()
    expect(buildQuestionAnswers([single, multi, textual], { ...selections, 'q-name': { optionIds: [], other: false, text: '  billing-api ' } })).toEqual({
      'q-db': { optionIds: ['pg'] }, 'q-feat': { optionIds: ['search'] }, 'q-name': { optionIds: [], text: 'billing-api' },
    })
  })

  it('maps a native permission choice to its exact ID and approval', () => {
    expect(permissionAnswer({ id: 'always-1', label: 'Always allow', kind: 'allow-always' })).toEqual({ answer: 'Always allow', approved: true, permissionChoice: 'always-1' })
    expect(permissionAnswer({ id: 'x', label: 'Cancel', kind: 'cancel' })).toMatchObject({ approved: false, permissionChoice: 'x' })
    expect(permissionSummary({ id: 'p', kind: 'permission', text: 'Run a command\nnpm test', options: [], context: { toolName: 'Bash', cwd: 'D:\\repo' } }))
      .toEqual({ title: 'Run a command', command: 'npm test', cwd: 'D:\\repo' })
  })
})

describe('AgentRequestCard', () => {
  it('renders every question with its real choices and sends one structured answer by keyboard', async () => {
    const { user, onSubmit } = setup(structured())
    expect(screen.getByRole('group', { name: /Which database\?/u })).toBeTruthy()
    expect(screen.getAllByRole('radio').map(input => (input as HTMLInputElement).value)).toEqual(['pg', 'lite', ''])
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    const send = screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)

    await user.click(screen.getByRole('radio', { name: 'Write my own answer' }))
    await user.click(screen.getByRole('textbox', { name: 'Other answer to: Which database?' }))
    await user.keyboard('DuckDB')
    await user.click(screen.getByRole('checkbox', { name: 'Search' }))
    await user.click(screen.getByRole('checkbox', { name: 'Auth' }))
    await user.type(screen.getByRole('textbox', { name: 'Name the service' }), 'ledger')
    expect(send.disabled).toBe(false)
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
    send.focus()
    await user.keyboard('{Enter}')
    await user.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', questionAnswers: {
      'q-db': { optionIds: [], text: 'DuckDB' }, 'q-feat': { optionIds: ['auth', 'search'] }, 'q-name': { optionIds: [], text: 'ledger' },
    } })
    await screen.findByText('Answer sent.')
    expect(screen.getByRole('radio', { name: /SQLite/u }).matches(':disabled')).toBe(true)
  })

  it('keeps selections for the exact request across a remount, and not for another request', async () => {
    const { user, store, view } = setup(structured([single]))
    await user.click(screen.getByRole('radio', { name: /Postgres/u }))
    view.unmount()
    const again = render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={structured([single])} blocked={null} onSubmit={async () => ({ error: null })} store={store} />)
    expect((screen.getByRole('radio', { name: /Postgres/u }) as HTMLInputElement).checked).toBe(true)
    again.unmount()
    render(<AgentRequestCard ownerId="thread-b" ownerTitle="Other" request={structured([single])} blocked={null} onSubmit={async () => ({ error: null })} store={store} />)
    expect((screen.getByRole('radio', { name: /Postgres/u }) as HTMLInputElement).checked).toBe(false)
  })

  it('shows only the permission choices the provider offered, with context', async () => {
    const request: AgentRequest = { id: 'perm-1', kind: 'permission', text: 'Allow Bash?', options: [],
      context: { toolName: 'Bash', command: 'rm -rf dist', cwd: 'D:\\repo', details: 'Deletes build output' },
      permissionChoices: [{ id: 'once', label: 'Allow once', kind: 'allow-once' }, { id: 'always', label: 'Always allow', kind: 'allow-always', description: 'For rm in this project' }, { id: 'no', label: 'Reject', kind: 'deny' }] }
    const { user, onSubmit } = setup(request)
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Allow once', 'Always allow', 'Reject'])
    expect(screen.queryByRole('button', { name: /session/u })).toBeNull()
    expect(screen.getByText('rm -rf dist')).toBeTruthy()
    expect(screen.getByText('For rm in this project')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Reject' }))
    expect(onSubmit).toHaveBeenCalledWith({ answer: 'Reject', approved: false, permissionChoice: 'no' })
  })

  it('leads a command with the model’s summary as its own words, then the command, and no raw input (ADR-0185)', () => {
    const request: AgentRequest = { id: 'perm-s', kind: 'permission', text: 'Run a command: Download the runs\ngh run download', options: [],
      context: { toolName: 'Bash', command: 'gh run download', summary: 'Download the runs', details: 'It also asks to run outside the sandbox.' } }
    const { container } = render(<AgentRequestCard ownerId="thread" ownerTitle="Compare runs" request={request} blocked={null} onSubmit={vi.fn(async () => ({ error: null }))} providerId="claude" store={new RequestAnswerStore()} />)
    expect(screen.getByText('Run a command')).toBeTruthy()
    const summary = container.querySelector('.agent-request__summary')!
    expect(summary.textContent).toBe('Claude Code saysDownload the runs')
    expect(summary.compareDocumentPosition(container.querySelector('.agent-request__command')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('.agent-request__details')).toBeNull()
    expect(container.querySelector('.agent-request__also')!.textContent).toBe('It also asks to run outside the sandbox.')
  })

  it('says a command came with no summary, and only a command', () => {
    const command: AgentRequest = { id: 'perm-n', kind: 'permission', text: 'npm test', options: [], context: { toolName: 'item/commandExecution/requestApproval', command: 'npm test' } }
    const first = render(<AgentRequestCard ownerId="thread" ownerTitle="Compare runs" request={command} blocked={null} onSubmit={vi.fn(async () => ({ error: null }))} providerId="codex" store={new RequestAnswerStore()} />)
    expect(screen.getByText('Codex gave no summary of this command.')).toBeTruthy()
    // A protocol method's name is no word for the user.
    expect(first.container.querySelector('.agent-request__tag')).toBeNull()
    first.unmount()
    const edit: AgentRequest = { id: 'perm-e', kind: 'permission', text: 'Edit a file: /a.ts', options: [], context: { toolName: 'Edit', action: 'Edit a file', target: '/a.ts', details: '- one\n+ two' } }
    const { container } = render(<AgentRequestCard ownerId="thread" ownerTitle="Compare runs" request={edit} blocked={null} onSubmit={vi.fn(async () => ({ error: null }))} providerId="claude" store={new RequestAnswerStore()} />)
    expect(screen.queryByText(/no summary/u)).toBeNull()
    expect(screen.getByText('Edit a file')).toBeTruthy()
    expect(container.querySelector('.agent-request__target')!.textContent).toBe('/a.ts')
    expect(container.querySelector('.agent-request__details')!.textContent).toBe('- one\n+ two')
    expect(container.querySelector('.agent-request__command')).toBeNull()
  })

  it('says what became of a summary Sotto asked for, without holding the answer back (ADR-0185)', () => {
    const card = (context: NonNullable<AgentRequest['context']>) => render(<AgentRequestCard ownerId="thread" ownerTitle="Compare runs" request={{ id: 'perm-a', kind: 'permission', text: 'npm test', options: [], context: { command: 'npm test', ...context } }} blocked={null} onSubmit={vi.fn(async () => ({ error: null }))} providerId="codex" store={new RequestAnswerStore()} />)
    const waiting = card({ summaryAsk: 'waiting' })
    expect(screen.getByRole('status').textContent).toBe('Asking Codex for a summary…')
    expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(false)
    waiting.unmount()
    const answered = card({ summaryAsk: 'answered', summary: 'Runs the tests.' })
    expect(answered.container.querySelector('.agent-request__summary')!.textContent).toBe('Sotto asked Codex what this doesRuns the tests.')
    answered.unmount()
    card({ summaryAsk: 'failed' })
    expect(screen.getByText('Codex couldn’t give a summary of this command.')).toBeTruthy()
  })

  it('keeps a refused answer answerable and holds an unconfirmed one until checked', async () => {
    const refused = setup({ id: 'perm-2', kind: 'permission', text: 'Allow?', options: [] }, { outcome: { error: 'The request is no longer pending.' } })
    await refused.user.click(screen.getByRole('button', { name: 'Allow' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The request is no longer pending.')
    expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(false)
    cleanup()

    const lost = setup({ id: 'perm-3', kind: 'permission', text: 'Allow?', options: [] }, { outcome: 'throw' })
    await lost.user.click(screen.getByRole('button', { name: 'Deny' }))
    await screen.findByText(/won’t be sent again until you check/u)
    expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(true)
    await lost.user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(lost.onCheck).toHaveBeenCalledTimes(1)
    await waitFor(() => expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(false))
    expect(lost.onSubmit).toHaveBeenCalledTimes(1)
  })

  it('never re-enables a request main marks as uncertain', async () => {
    const { onCheck, user } = setup({ id: 'perm-4', kind: 'permission', text: 'Allow?', options: [], delivery: 'uncertain' })
    expect(screen.getByText(/Sotto won’t send it again/u)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheck).toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('states why choices are unavailable and leaves plain questions to the composer', () => {
    setup({ id: 'perm-5', kind: 'permission', text: 'Allow?', options: [] }, { blocked: 'Reconnect Claude to answer.' })
    expect(screen.getByText('Reconnect Claude to answer.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    const onWriteAnswer = vi.fn()
    render(<AgentRequestCard ownerId="t" ownerTitle="T" request={{ id: 'q', kind: 'question', text: 'Which port?', options: [] }} blocked={null}
      onSubmit={async () => ({ error: null })} onWriteAnswer={onWriteAnswer} store={new RequestAnswerStore()} />)
    screen.getByRole('button', { name: 'Write an answer' }).click()
    expect(onWriteAnswer).toHaveBeenCalled()
  })
})

const optionalMode: StructuredQuestion = { id: 'mode', header: 'Mode', question: 'How thorough?', multiSelect: false, allowFreeText: false, required: false,
  options: [{ id: 'quick', label: 'Quick check' }, { id: 'full', label: 'Full check' }] }
const optionalNote: StructuredQuestion = { id: 'note', question: 'Anything else?', multiSelect: false, allowFreeText: true, options: [], required: false }
const requiredName: StructuredQuestion = { id: 'name', question: 'Project name', multiSelect: false, allowFreeText: true, options: [], required: true }
const nativeOnly = 'Sotto can’t show this kind of field. Decline it, or answer it in Codex if your Codex app can.'
const optionalCount: StructuredQuestion = { id: 'count', question: 'How many workers?', multiSelect: false, allowFreeText: false, options: [], required: false, unavailableReason: nativeOnly }
const requiredCode: StructuredQuestion = { id: 'code', header: 'Code', question: 'Uppercase code', multiSelect: false, allowFreeText: false, options: [], unavailableReason: nativeOnly }

describe('optional and unavailable native fields', () => {
  // Issue #2155: Codex 0.166.0 sends a question without choices as `isOther: false, options: null`.
  it('gives a Codex question without choices a text box and sends what was typed', async () => {
    const request = pendingRequest('u-2155', 'item/tool/requestUserInput', { threadId: 't', itemId: 'i', questions: [
      { id: 'q', header: 'Test', question: 'Enter a test value', isSecret: false, isOther: false, options: null },
    ] }, 't')!.request
    const { user, onSubmit } = setup(request)
    expect(screen.queryByText('This question has no choices Sotto can show.')).toBeNull()
    await user.type(screen.getByRole('textbox', { name: 'Test' }), 'fake-value-123')
    await user.click(screen.getByRole('button', { name: /^Send answer/u }))
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', questionAnswers: { q: { optionIds: [], text: 'fake-value-123' } } })
  })

  it('omits unanswered optional fields, keeps exact option IDs, and treats absent required as required', () => {
    const name = { optionIds: [], other: false, text: 'Sotto' }
    expect(buildQuestionAnswers([requiredName, optionalMode, optionalNote], { name })).toEqual({ name: { optionIds: [], text: 'Sotto' } })
    expect(buildQuestionAnswers([requiredName, optionalMode], { name, mode: { optionIds: ['full'], other: false, text: '' } }))
      .toEqual({ name: { optionIds: [], text: 'Sotto' }, mode: { optionIds: ['full'] } })
    // Whitespace alone is not an answer to an optional text field.
    expect(buildQuestionAnswers([optionalNote], { note: { optionIds: [], other: false, text: '   ' } })).toEqual({})
    const absent: StructuredQuestion = { id: 'name', question: 'Project name', multiSelect: false, allowFreeText: true, options: [] }
    expect(buildQuestionAnswers([absent], {})).toBeNull()
    expect(isRequired(absent)).toBe(true)
    expect(isRequired(optionalMode)).toBe(false)
  })

  it('blocks a started-but-empty Other on an optional question until it is finished or cleared', () => {
    const optionalOther: StructuredQuestion = { ...single, required: false }
    const started = pickOther(optionalOther, EMPTY_SELECTION, true)
    expect(answerProgress(optionalOther, started)).toBe('partial')
    expect(buildQuestionAnswers([optionalOther], { [optionalOther.id]: started })).toBeNull()
    expect(buildQuestionAnswers([optionalOther], { [optionalOther.id]: EMPTY_SELECTION })).toEqual({})
  })

  it('never serializes an unavailable field and never lets a required one be sent', () => {
    expect(pickOption({ ...optionalCount, options: [{ id: 'x', label: 'X' }] }, EMPTY_SELECTION, 'x', true)).toBe(EMPTY_SELECTION)
    const typed = { optionIds: [], other: false, text: '3' }
    expect(buildQuestionAnswers([requiredName, optionalCount], { name: { ...typed, text: 'Sotto' }, count: typed })).toEqual({ name: { optionIds: [], text: 'Sotto' } })
    expect(buildQuestionAnswers([requiredCode], { code: { ...typed, text: 'ABC' } })).toBeNull()
  })

  it('labels optional fields, sends without them, and clears an optional single choice by keyboard', async () => {
    const { user, onSubmit } = setup(structured([requiredName, optionalMode, optionalNote]))
    expect(screen.getByRole('group', { name: /How thorough\?.*Optional/u })).toBeTruthy()
    expect(screen.getByRole('group', { name: /Anything else\?.*Optional/u })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Project name' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Clear/u })).toBeNull()

    await user.click(screen.getByRole('radio', { name: 'Full check' }))
    const clear = screen.getByRole('button', { name: 'Clear choice for How thorough?' })
    clear.focus()
    await user.keyboard('{Enter}')
    expect(screen.getAllByRole('radio').some(radio => (radio as HTMLInputElement).checked)).toBe(false)
    expect(screen.queryByRole('button', { name: /Clear choice/u })).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Quick check' })))

    const send = screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), 'Sotto')
    expect(send.disabled).toBe(false)
    await user.click(send)
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', questionAnswers: { name: { optionIds: [], text: 'Sotto' } } })
  })

  it('explains unavailable fields in place of an input and holds a required one for the native client', async () => {
    const { user, onSubmit, view } = setup(structured([requiredName, optionalCount]))
    const count = screen.getByRole('group', { name: /How many workers\?.*Optional/u })
    expect(count.textContent).toContain(nativeOnly)
    expect(count.querySelectorAll('input, textarea')).toHaveLength(0)
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), 'Sotto')
    await user.click(screen.getByRole('button', { name: 'Send answers' }))
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', questionAnswers: { name: { optionIds: [], text: 'Sotto' } } })
    view.unmount()

    const blocked = setup({ ...structured([requiredCode, optionalNote]), id: 'req-code' })
    const code = screen.getByRole('group', { name: /Uppercase code/u })
    expect(code.textContent).toContain(nativeOnly)
    expect(code.querySelectorAll('input, textarea')).toHaveLength(0)
    expect(screen.queryByText('This question has no choices Sotto can show.')).toBeNull()
    expect(screen.getByText('Finish this form in the provider’s app.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement).disabled).toBe(true)
    await blocked.user.type(screen.getByRole('textbox', { name: /Anything else\?/u }), 'hi{Enter}')
    expect(blocked.onSubmit).not.toHaveBeenCalled()
  })
})

describe('native permission choices', () => {
  const base: AgentRequest = { id: 'perm-empty', kind: 'permission', text: 'Grant network access', options: [],
    context: { toolName: 'item/permissions/requestApproval', details: '{"permissions":{"network":true}}' } }

  it('offers no invented Allow when the provider supplied an explicit empty list, and says where to answer', () => {
    setup({ ...base, permissionChoices: [] })
    expect(screen.queryByRole('button', { name: /Allow|Deny/u })).toBeNull()
    expect(screen.getByText('Sotto has no choice it can send for this request. Answer it in the provider’s app.')).toBeTruthy()
    expect(screen.getByText('{"permissions":{"network":true}}')).toBeTruthy()
  })

  it('keeps legacy Allow and Deny only when choices are absent', () => {
    setup(base)
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Deny', 'Allow'])
  })

  it('sends exact session scopes and offers always only when the provider does', async () => {
    const { user, onSubmit } = setup({ ...base, id: 'perm-scopes', permissionChoices: [
      { id: 'allow-turn', label: 'Allow requested permissions for this turn', kind: 'allow-once' },
      { id: 'allow-session', label: 'Allow requested permissions for this session', kind: 'allow-session' },
      { id: 'decline', label: 'Deny', kind: 'deny' },
    ] })
    expect(screen.queryByRole('button', { name: /always/iu })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Allow requested permissions for this session' }))
    expect(onSubmit).toHaveBeenCalledWith({ answer: 'Allow requested permissions for this session', approved: true, permissionChoice: 'allow-session' })
  })
})

describe('simultaneous requests', () => {
  const docsQuestion: AgentRequest = { id: 'req-docs', kind: 'question', text: 'Docs', options: [], questions: [multi] }
  const workshopQuestion: AgentRequest = { id: 'req-work', kind: 'question', text: 'Workshop', options: [], questions: [single] }

  function card(store: RequestAnswerStore, owner: string, request: AgentRequest, onSubmit: (answer: RequestAnswer) => Promise<SubmitOutcome>) {
    return <AgentRequestCard ownerId={owner} ownerTitle={owner} request={request} blocked={null} onSubmit={onSubmit} store={store} />
  }

  it('keeps each thread’s selections while a pane switches, and a refusal keeps the original request and choice', async () => {
    const store = new RequestAnswerStore()
    const user = userEvent.setup()
    const refuse = vi.fn(async () => ({ error: 'Provider refused the answer.' }))
    const accept = vi.fn(async () => ({ error: null }))
    const view = render(card(store, 'workshop', workshopQuestion, refuse))
    await user.click(screen.getByRole('radio', { name: /SQLite/u }))
    view.rerender(card(store, 'docs', docsQuestion, accept))
    await user.click(screen.getByRole('checkbox', { name: 'Billing' }))
    view.rerender(card(store, 'workshop', workshopQuestion, refuse))
    expect((screen.getByRole('radio', { name: /SQLite/u }) as HTMLInputElement).checked).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Send answer' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Provider refused the answer.')
    expect(refuse).toHaveBeenCalledWith({ answer: '', questionAnswers: { 'q-db': { optionIds: ['lite'] } } })
    expect((screen.getByRole('radio', { name: /SQLite/u }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled).toBe(false)

    view.rerender(card(store, 'docs', docsQuestion, accept))
    expect((screen.getByRole('checkbox', { name: 'Billing' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(accept).not.toHaveBeenCalled()
  })

  it('sends one answer while delivery is pending or unknown, ignores edits, and keys owners apart', async () => {
    const store = new RequestAnswerStore()
    let release!: (outcome: SubmitOutcome) => void
    const send = vi.fn(() => { const pending = deferred<SubmitOutcome>(); release = pending.resolve; return pending.promise })
    const first = store.submit('thread-a', 'req', 'allow', send)
    await store.submit('thread-a', 'req', 'allow', send)
    store.select('thread-a', 'req', 'q', { optionIds: ['x'], other: false, text: '' })
    expect(store.get('thread-a', 'req')).toMatchObject({ phase: 'sending', selections: {} })
    expect(store.get('thread-ab', 'req').phase).toBe('idle')
    release(null)
    await first
    expect(store.get('thread-a', 'req').phase).toBe('unconfirmed')
    await store.submit('thread-a', 'req', 'allow', send)
    expect(send).toHaveBeenCalledTimes(1)

    store.select('thread-ab', 'req', 'q', { optionIds: ['y'], other: false, text: '' })
    store.prune('thread-a', [])
    expect(store.get('thread-a', 'req').phase).toBe('idle')
    expect(store.get('thread-ab', 'req').selections.q?.optionIds).toEqual(['y'])
    expect(RequestAnswerStore.key('thread-a', 'req')).toBe(['thread-a', 'req'].join(String.fromCharCode(0)))
  })
})

describe('native request explanation and tool context', () => {
  // The provider mappers are the real ones, so the duplicate check is held to what each provider actually puts in `text`.
  const codexForm = (message: string) => pendingRequest('elicit-1', 'mcpServer/elicitation/request', {
    threadId: 'native-thread', itemId: 'mcp-call-7', mode: 'form', message,
    requestedSchema: { type: 'object', required: ['channel'], properties: {
      channel: { type: 'string', title: 'Channel', description: 'Where should the notes go?', oneOf: [{ const: 'blog', title: 'Blog post' }, { const: 'email', title: 'Email digest' }] },
      note: { type: 'string', description: 'Anything reviewers should know' },
    } },
  }, 'native-thread')!.request
  const nativeMessage = 'The release-notes server needs a publishing target before it drafts v0.9.\n\nNothing is published until you confirm in the next step.'

  it('shows the native form message once, exactly, above fields that do not contain it, with its tool context', async () => {
    const request = codexForm(nativeMessage)
    expect(request.questions!.map(question => [question.header ?? '', question.question].join(' '))).not.toContain(nativeMessage)
    expect(JSON.stringify(request.context)).not.toContain('release-notes server')
    const { user, onSubmit } = setup(request)
    const card = screen.getByRole('region', { name: '2 questions' })
    const explanation = card.querySelector('.agent-request__text')!
    expect(explanation.textContent).toBe(nativeMessage)
    expect(card.textContent!.split('publishing target').length - 1).toBe(1)
    expect(within(card.querySelector<HTMLElement>('.agent-request__head')!).getByText('mcpServer/elicitation/request')).toBeTruthy()
    // An empty native context object adds nothing to read.
    expect(card.querySelector('.agent-request__details')).toBeNull()
    const [first] = screen.getAllByRole('group')
    expect(explanation.compareDocumentPosition(first!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Every field, choice and optional marker is still there, and the form still sends once.
    expect(screen.getAllByRole('radio').map(input => (input as HTMLInputElement).value)).toEqual(['blog', 'email'])
    expect(screen.getByRole('group', { name: /Anything reviewers should know.*Optional/u })).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: 'Email digest' }))
    await user.click(screen.getByRole('button', { name: 'Send answers' }))
    await user.click(screen.getByRole('button', { name: 'Send answers' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', questionAnswers: { channel: { optionIds: ['email'] } } })
  })

  it('does not repeat text a provider built from its own question prompts and choices', () => {
    const questions = [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }, { question: 'Name the service', options: [] }]
    const claude = claudePending({ type: 'control_request', request_id: 'c-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_1', input: { questions } } })!.request
    const claudeOne = claudePending({ type: 'control_request', request_id: 'c-2', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: questions.slice(0, 1) } } })!.request
    const codex = pendingRequest('u-1', 'item/tool/requestUserInput', { threadId: 't', itemId: 'i', questions: [
      { id: 'db', question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }, { id: 'name', question: 'Name the service', options: null },
    ] }, 't')!.request
    const grok = grokPending(3, 'x.ai/ask_user_question', { sessionId: 's', toolCallId: 'g-1', questions }, 't')!.request
    const codexCopied = codexForm('Where should the notes go?')
    for (const request of [claude, claudeOne, codex, grok, codexCopied]) {
      expect(requestExplanation(request)).toBeNull()
      const { view } = setup(request)
      expect(view.container.querySelector('.agent-request__text')).toBeNull()
      const prompt = request.questions![0]!.question
      expect(view.container.textContent!.split(prompt).length - 1).toBe(1)
      view.unmount()
    }
    // The tool that asked stays visible beside the count.
    setup(claude)
    expect(screen.getByRole('region', { name: '2 questions' }).querySelector('.agent-request__head')!.textContent).toBe('2 questionsAskUserQuestion')
  })

  it('keeps an explanation that adds to a prompt it quotes, and shows command, folder and details the native request carried', () => {
    const request: AgentRequest = { id: 'req-ctx', kind: 'question', text: 'Which database? The migration runs against it right after you answer.', options: [],
      questions: [single], context: { toolName: 'db_migrate', command: 'npm run migrate', cwd: 'D:\repo', details: '{"reason":"schema v3"}' } }
    expect(requestExplanation(request)).toBe(request.text)
    const { view } = setup(request)
    expect(view.container.querySelector('.agent-request__text')!.textContent).toBe(request.text)
    expect(view.container.querySelector('.agent-request__command')!.textContent).toBe('npm run migrate')
    expect(view.container.querySelector('.agent-request__cwd')!.textContent).toBe('in D:\repo')
    expect(view.container.querySelector('.agent-request__details')!.textContent).toBe('{"reason":"schema v3"}')
  })
})

describe('links in a question', () => {
  it('finds http and https addresses in text, without the punctuation that ends a sentence', () => {
    expect(textLinks('See https://host.ts.net/proto/, then (http://a.b/x_(y)). Not file:///c or javascript:alert(1).')).toEqual([
      { text: 'See ' }, { text: 'https://host.ts.net/proto/', url: 'https://host.ts.net/proto/' }, { text: ', then (' },
      { text: 'http://a.b/x_(y)', url: 'http://a.b/x_(y)' }, { text: '). Not file:///c or javascript:alert(1).' },
    ])
    expect(textLinks('https://user:pass@host.example/ and https://')).toEqual([{ text: 'https://user:pass@host.example/ and https://' }])
  })

  it('opens a link in a question or a choice without picking the choice', async () => {
    const openExternalLink = vi.fn(async () => ({ ok: true }))
    window.sotto = { openExternalLink } as unknown as NonNullable<typeof window.sotto>
    try {
      const { user } = setup(structured([{ id: 'q-variant', question: 'Which variant? All three are at https://laptop.tail.ts.net/states/', multiSelect: false, allowFreeText: false,
        options: [{ id: 'b', label: 'B', description: 'Sorted, as at https://laptop.tail.ts.net/states/?variant=B' }, { id: 'a', label: 'A, at https://laptop.tail.ts.net/states/?variant=A' }] }]))
      await user.click(screen.getByRole('link', { name: 'https://laptop.tail.ts.net/states/' }))
      expect(openExternalLink).toHaveBeenLastCalledWith('https://laptop.tail.ts.net/states/')
      await user.click(screen.getByRole('link', { name: 'https://laptop.tail.ts.net/states/?variant=B' }))
      expect(openExternalLink).toHaveBeenLastCalledWith('https://laptop.tail.ts.net/states/?variant=B')
      await user.click(screen.getByRole('link', { name: 'https://laptop.tail.ts.net/states/?variant=A' }))
      expect(openExternalLink).toHaveBeenLastCalledWith('https://laptop.tail.ts.net/states/?variant=A')
      expect(screen.getByRole('radio', { name: /^B/u })).not.toBeChecked()
      expect(screen.getByRole('radio', { name: /^A/u })).not.toBeChecked()
    } finally { delete window.sotto }
  })
})

describe('links from the message before a question', () => {
  const said = (id: string, role: 'user' | 'assistant', text: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({ id, role, text, createdAt: '2026-10-11T20:00:00.000Z', ...extra })
  const review = 'https://laptop.tail.ts.net/review/'

  it('takes each link in the agent’s newest message once, in the order written', () => {
    const messages = [
      said('m1', 'assistant', 'An older link, https://example.com/old, is not this question’s.'),
      said('m2', 'user', 'Show me https://example.com/mine'),
      said('m3', 'assistant', `**Review page:** ${review} (open in your browser)\n\nThe variants are also at [the tag](https://github.com/o/r/tree/t), and ${review} again.`),
    ]
    expect(messageLinks(messages)).toEqual([review, 'https://github.com/o/r/tree/t'])
  })

  it('leaves out only what the card already shows as a link', () => {
    const rowsFor = (request: AgentRequest): string[] => {
      const view = render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={request} blocked={null}
        onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} messageLinks={[review, 'https://example.com/form']} />)
      const rows = screen.queryAllByRole('link', { name: /^Open the link/u }).map(row => row.getAttribute('href')!)
      view.unmount()
      return rows
    }
    // A link in the question's words is a link already.
    expect(rowsFor(structured([{ ...single, question: `Which one? See ${review}` }]))).toEqual(['https://example.com/form'])
    // A header is a plain tag, so the same address there is no link, and its row stays.
    expect(rowsFor(structured([{ ...single, header: review }]))).toEqual([review, 'https://example.com/form'])
    // A form's text that only repeats its question and header is not shown, so an address only there keeps its row.
    const repeating: AgentRequest = { id: 'req-form', kind: 'question', text: 'Pick a layout https://example.com/form', options: [],
      questions: [{ ...single, header: 'https://example.com/form', question: 'Pick a layout' }] }
    expect(requestExplanation(repeating)).toBeNull()
    expect(rowsFor(repeating)).toEqual([review, 'https://example.com/form'])
    // A plain question's text is shown, with its links live.
    expect(rowsFor({ id: 'req-plain', kind: 'question', text: 'Keep https://example.com/form?', options: [] })).toEqual([review])
  })

  it('reads past a visual, finds nothing without an agent message, and ignores addresses that are not web links', () => {
    const visual = said('visual:v1', 'assistant', 'A diagram of the states', { visual: { kind: 'svg', title: 'States', source: '<svg/>' } as AgentMessage['visual'] })
    expect(messageLinks([said('m1', 'assistant', `See ${review}`), visual])).toEqual([review])
    // A host sends a visual without its drawing: words alone (ADR-0056), and the newest the agent wrote.
    const words = said('visual:v1', 'assistant', 'A diagram, https://example.com/visual')
    expect(messageLinks([said('m1', 'assistant', `See ${review}`), words])).toEqual(['https://example.com/visual'])
    expect(messageLinks([said('m1', 'user', `See ${review}`)])).toEqual([])
    expect(messageLinks([said('m1', 'assistant', 'file:///c/x, mailto:a@b.c and javascript:alert(1)')])).toEqual([])
  })

  it('shows each link as a row between the question and its choices, and opens it without picking a choice, even while the choices are unavailable', () => {
    const openExternalLink = vi.fn(async () => ({ ok: true }))
    window.sotto = { openExternalLink } as unknown as NonNullable<typeof window.sotto>
    try {
      render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={structured([single, multi])} blocked="Waiting for the provider to reconnect."
        onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} messageLinks={[review, 'http://localhost:8075/']} />)
      const rows = within(screen.getByRole('group', { name: 'Links from the message above' })).getAllByRole('link')
      expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(['Open the link, laptop.tail.ts.net/review/', 'Open the link, localhost:8075'])
      // In reading order: the first question's words, its links, then its choices; the second question gets none.
      const prompt = screen.getByText('Which database?')
      const firstChoice = screen.getByRole('radio', { name: /Postgres/u })
      expect(prompt.compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(rows[1]!.compareDocumentPosition(firstChoice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.getAllByRole('group', { name: 'Links from the message above' })).toHaveLength(1)
      expect(firstChoice).toBeDisabled()
      // A disabled fieldset disables its form controls, not a link in it. user-event treats everything inside one as
      // disabled, so the click is dispatched directly; the end-to-end spec presses it in Chromium.
      fireEvent.click(rows[1]!)
      expect(openExternalLink).toHaveBeenLastCalledWith('http://localhost:8075/')
      expect(firstChoice).not.toBeChecked()
    } finally { delete window.sotto }
  })

  it('shows them under a plain question’s words too, and shows nothing when there are none', () => {
    const plain: AgentRequest = { id: 'req-plain', kind: 'question', text: 'Which page should I keep?', options: [] }
    const { unmount } = render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={plain} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} messageLinks={[review]} />)
    expect(screen.getByRole('link', { name: 'Open the link, laptop.tail.ts.net/review/' })).toBeVisible()
    unmount()
    setup(structured())
    expect(screen.queryByRole('group', { name: 'Links from the message above' })).toBeNull()
  })
})

describe('a question’s pages', () => {
  const file = { token: 'f'.repeat(32), kind: 'file' as const, name: 'greeting-prototype.html', start: 'greeting-prototype.html' }
  const served = { token: 's'.repeat(32), kind: 'server' as const, name: 'localhost:8075', start: '' }
  const withPages = (request: AgentRequest): AgentRequest => ({ ...request, pages: [file, served] })

  it('shows each page as an Open the prototype row before the message’s links, and gives a served page’s address no row of its own', () => {
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={withPages(structured([single]))} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} messageLinks={['http://localhost:8075/', 'https://github.com/o/r/pull/1']} />)
    const rows = within(screen.getByRole('group', { name: 'Pages and links for this question' })).getAllByRole('link')
    expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(['Open the prototype, greeting-prototype.html', 'Open the prototype, localhost:8075', 'Open the link, github.com/o/r/pull/1'])
  })

  it('opens a page through main by its request and token, even while the choices are unavailable, and picks nothing', async () => {
    const openQuestionPage = vi.fn(async () => ({ ok: true as const }))
    window.sotto = { openQuestionPage } as unknown as NonNullable<typeof window.sotto>
    try {
      render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={withPages(structured([single]))} blocked="Waiting for the provider to reconnect."
        onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />)
      const row = screen.getByRole('link', { name: 'Open the prototype, greeting-prototype.html' })
      expect(row).toHaveAttribute('tabindex', '0')
      fireEvent.click(row)
      expect(openQuestionPage).toHaveBeenLastCalledWith({ threadId: 'thread-a', requestId: 'req-1', token: file.token })
      fireEvent.keyDown(screen.getByRole('link', { name: 'Open the prototype, localhost:8075' }), { key: 'Enter' })
      expect(openQuestionPage).toHaveBeenLastCalledWith({ threadId: 'thread-a', requestId: 'req-1', token: served.token })
      expect(screen.getByRole('radio', { name: /Postgres/u })).not.toBeChecked()
      await waitFor(() => expect(openQuestionPage).toHaveBeenCalledTimes(2))
      expect(screen.queryByText(/That page is no longer there|Sotto could not open that page/u)).toBeNull()
    } finally { delete window.sotto }
  })

  it('says so in plain words when a page is gone or could not open', async () => {
    const openQuestionPage = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'gone' }).mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
    window.sotto = { openQuestionPage } as unknown as NonNullable<typeof window.sotto>
    try {
      render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={withPages({ id: 'req-plain', kind: 'question', text: 'Which greeting?', options: [] })} blocked={null}
        onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />)
      fireEvent.click(screen.getByRole('link', { name: 'Open the prototype, greeting-prototype.html' }))
      expect(await screen.findByText(/That page is no longer there\. The file was moved or deleted, or the question was answered\. Nothing else changed\. Ask the agent where the page is now\./u)).toBeVisible()
      fireEvent.click(screen.getByRole('link', { name: 'Open the prototype, greeting-prototype.html' }))
      expect(await screen.findByText('Sotto could not open that page. Nothing else changed. Try again.')).toBeVisible()
    } finally { delete window.sotto }
  })
})

// A page main opened in Sotto's browser, as Web links in threads chose (ADR-0108), is shown where the thread's links show theirs.
describe('a question’s page opened in Sotto’s browser', () => {
  const file = { token: 'f'.repeat(32), kind: 'file' as const, name: 'greeting-prototype.html', start: 'greeting-prototype.html' }
  const opened = { id: 'page-1', url: 'http://127.0.0.1:5123/page/x/greeting-prototype.html' } as unknown as BrowserPage
  const card = () => <AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={{ id: 'req-plain', kind: 'question', text: 'Which greeting?', options: [], pages: [file] }} blocked={null}
    onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />

  it('shows the page in the thread’s Tools > Browser', async () => {
    window.sotto = { openQuestionPage: vi.fn(async () => ({ ok: true as const, page: opened })) } as unknown as NonNullable<typeof window.sotto>
    const store = { showBrowserPage: vi.fn(() => 'opened' as const) } as unknown as ToolsPanelStore
    try {
      render(<ThreadWebLinks threadId="thread-a" threadTitle="Workshop" bridge={{} as BrowserBridge} store={store}>{card()}</ThreadWebLinks>)
      fireEvent.click(screen.getByRole('link', { name: 'Open the prototype, greeting-prototype.html' }))
      await waitFor(() => expect(store.showBrowserPage).toHaveBeenCalledWith(opened, true))
      expect(screen.queryByRole('status')).toBeNull()
    } finally { delete window.sotto }
  })

  it('says where the page is when nothing here can show it', async () => {
    window.sotto = { openQuestionPage: vi.fn(async () => ({ ok: true as const, page: opened })) } as unknown as NonNullable<typeof window.sotto>
    try {
      render(card())
      fireEvent.click(screen.getByRole('link', { name: 'Open the prototype, greeting-prototype.html' }))
      expect(await screen.findByText('Opened in Sotto’s browser. Open Tools > Browser in this thread to see it.')).toBeVisible()
    } finally { delete window.sotto }
  })
})

// A question about a prototype that still names no page that opens (ADR-0108).
describe('a question whose prototype link is missing', () => {
  const missing = 'No working link. This question is about a prototype, and no page it names opens.'

  it.each<[string, AgentRequest]>([
    ['a structured question', { ...structured([single]), linkMissing: true }],
    ['a plain question', { id: 'req-plain', kind: 'question', text: 'Which chart should I build?', options: [], linkMissing: true }],
  ])('shows %s a muted row where Open the prototype would be, which is not a button', (_name, request) => {
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={request} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />)
    const row = screen.getByText(missing)
    expect(row).toBeVisible()
    expect(row.closest('a, button, [role="link"], [role="button"], [tabindex]')).toBeNull()
    expect(row.closest('.agent-request__no-link')).not.toBeNull()
    expect(screen.queryByRole('link', { name: /Open the prototype/u })).toBeNull()
  })

  it('keeps the message’s own links under the row, and shows no row without the mark', () => {
    const { unmount } = render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={{ ...structured([single]), linkMissing: true }} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} messageLinks={['https://github.com/o/r/pull/1']} />)
    const group = screen.getByRole('group', { name: 'Links from the message above' })
    const row = screen.getByText(missing)
    expect(within(group).queryByText(missing)).toBeNull()
    expect(row.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(group).getByRole('link', { name: 'Open the link, github.com/o/r/pull/1' })).toBeVisible()
    unmount()
    setup(structured([single]))
    expect(screen.queryByText(missing)).toBeNull()
  })

  it('still says the link is missing when the card offers a loopback page that did not answer', () => {
    const dead = { token: 'd'.repeat(32), kind: 'server' as const, name: 'localhost:9', start: '' }
    render(<AgentRequestCard ownerId="thread-a" ownerTitle="Workshop" request={{ ...structured([single]), linkMissing: true, pages: [dead] }} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />)
    expect(screen.getByText(missing)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open the prototype, localhost:9' })).toBeVisible()
  })
})

describe('composer question choices', () => {
  it('keeps a dedicated custom answer through choice changes and collapse, and sends only the explicit choice', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(async () => ({ error: null }))
    const store = new RequestAnswerStore()
    const question = { ...single, options: [{ id: 'pg (Recommended)', label: 'Postgres (Recommended)' }, { id: 'lite', label: 'SQLite' }] }
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={structured([question])}
      blocked={null} onSubmit={onSubmit} store={store} />)
    const custom = screen.getByRole('textbox', { name: 'Other answer to: Which database?' })
    const choice = screen.getByRole('radio', { name: 'Postgres (recommended)' })
    const send = screen.getByRole('button', { name: 'Send answer' })
    expect(custom).toBeVisible()
    expect(choice).not.toBeChecked()
    expect(send).toBeDisabled()
    choice.focus()
    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(screen.getByRole('radio', { name: 'Write my own answer' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(choice).toHaveFocus()
    expect(choice).toBeChecked()
    await user.type(custom, '  ')
    expect(send).toBeDisabled()
    await user.clear(custom)
    await user.type(custom, 'DuckDB{Enter}for local use')
    expect(custom).toHaveValue('DuckDB\nfor local use')
    expect(screen.getByRole('radio', { name: 'Write my own answer' })).toBeChecked()
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(choice)
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(custom).toHaveValue('DuckDB\nfor local use')
    await user.keyboard('{Escape}')
    expect(custom).not.toBeVisible()
    const reopen = screen.getByRole('button', { name: 'Show question' })
    expect(reopen).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(custom).toBeVisible()
    expect(choice).toBeChecked()
    await user.click(send)
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', questionAnswers: { 'q-db': { optionIds: ['pg (Recommended)'] } } })
  })

  it('does not invent a recommendation and makes legacy choices wait for Send answer', async () => {
    const { user, onSubmit } = setup({ id: 'legacy-question', kind: 'question', text: 'Choose a database', options: [{ id: 'sqlite', label: 'SQLite' }] })
    expect(screen.queryByText('(recommended)')).not.toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'SQLite' }))
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: 'sqlite' })
  })
})

describe('skipping a question', () => {
  it('offers Skip beside Send answer for a required question its provider lets the user skip, and sends the skip', async () => {
    const { user, onSubmit } = setup({ ...structured([single]), skippable: true })
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Skip question' }))
    expect(onSubmit).toHaveBeenCalledWith({ answer: '', skipped: true })
    expect(await screen.findByText('Question skipped.')).toBeInTheDocument()
  })

  it('offers no Skip when the provider cannot take one', () => {
    setup(structured([single]))
    expect(screen.queryByRole('button', { name: 'Skip question' })).toBeNull()
  })

  it('shows one Skip when the send button already skips optional questions', () => {
    setup({ ...structured([{ ...single, required: false }]), skippable: true })
    expect(screen.getAllByRole('button', { name: 'Skip question' })).toHaveLength(1)
  })
})

// Zach's pick on November 6, 2026 (ADR-0135): a Skip on each question of several, Skip the rest once one is answered.
describe('skipping one question of several', () => {
  const each = (question: StructuredQuestion): StructuredQuestion => ({ ...question, skippable: true })
  const several = (skippable = true): AgentRequest => ({ ...structured([each(single), each(multi), each(textual)]), ...(skippable ? { skippable: true } : {}) })

  it('folds a skipped question to one line, sends the rest with it marked skipped, and says how many were skipped', async () => {
    const { user, onSubmit } = setup(several())
    await user.click(screen.getByRole('radio', { name: /Postgres/ }))
    await user.click(screen.getByRole('button', { name: 'Skip this question: Which features?' }))
    expect(screen.getByText('The agent will use its own judgement.')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Auth' })).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Answer this question: Which features?' })).toHaveFocus())
    await user.type(screen.getByRole('textbox', { name: 'Name the service' }), 'ledger')
    expect(screen.getByText('Ready to send · 1 skipped')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send answers' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', questionAnswers: { 'q-db': { optionIds: ['pg'] }, 'q-feat': { optionIds: [], skipped: true }, 'q-name': { optionIds: [], text: 'ledger' } } })
    expect(await screen.findByText('Answers sent. You skipped 1 question.')).toBeInTheDocument()
  })

  it('brings a skipped question back with Answer it', async () => {
    const { user } = setup(several())
    await user.click(screen.getByRole('button', { name: 'Skip this question: Which features?' }))
    await user.click(screen.getByRole('button', { name: 'Answer this question: Which features?' }))
    expect(screen.getByRole('checkbox', { name: 'Auth' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip this question: Which features?' })).toBeInTheDocument()
  })

  it('offers Skip the rest only once a question is answered, and it skips every question still open', async () => {
    const { user, onSubmit } = setup(several())
    expect(screen.queryByRole('button', { name: 'Skip the rest' })).toBeNull()
    await user.click(screen.getByRole('radio', { name: /SQLite/ }))
    await user.click(screen.getByRole('button', { name: 'Skip the rest' }))
    expect(screen.getAllByText('Skipped.')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Skip the rest' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Send answers' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', questionAnswers: { 'q-db': { optionIds: ['lite'] }, 'q-feat': { optionIds: [], skipped: true }, 'q-name': { optionIds: [], skipped: true } } })
  })

  it('takes a question left unfinished with Skip the rest, and hands focus on to sending', async () => {
    const { user } = setup(several())
    await user.click(screen.getByRole('radio', { name: /Postgres/ }))
    await user.click(screen.getByRole('checkbox', { name: 'Auth' }))
    await user.click(screen.getByRole('button', { name: 'Skip the rest' }))
    expect(screen.getAllByText('Skipped.')).toHaveLength(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send answers' })).toHaveFocus())
    cleanup()
    const second = setup(several())
    await second.user.click(screen.getByRole('radio', { name: /Postgres/ }))
    await second.user.click(screen.getByRole('button', { name: 'Skip the rest' }))
    expect(screen.getAllByText('Skipped.')).toHaveLength(2)
  })

  it('keeps each Skip still while the card cannot be answered', () => {
    setup(several(), { blocked: 'Sotto is reconnecting.' })
    expect(screen.getByRole('button', { name: 'Skip this question: Which features?' })).toBeDisabled()
  })

  it('sends the card’s own skip once every question is skipped one at a time', async () => {
    const { user, onSubmit } = setup(several())
    for (const name of ['Which database?', 'Which features?', 'Name the service']) await user.click(screen.getByRole('button', { name: `Skip this question: ${name}` }))
    expect(screen.getAllByRole('button', { name: 'Skip questions' })).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Skip questions' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', skipped: true })
    expect(await screen.findByText('Questions skipped.')).toBeInTheDocument()
  })

  it('skips each question where the provider takes no skip of the whole card, as Grok Build does', async () => {
    const { user, onSubmit } = setup(several(false))
    await user.click(screen.getByRole('button', { name: 'Skip questions' }))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ answer: '', questionAnswers: { 'q-db': { optionIds: [], skipped: true }, 'q-feat': { optionIds: [], skipped: true }, 'q-name': { optionIds: [], skipped: true } } })
  })

  it('gives no question its own Skip where its adapter did not mark it, or where the card has one question', () => {
    setup({ ...structured([single, each(multi)]), skippable: true })
    expect(screen.queryByRole('button', { name: 'Skip this question: Which database?' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Skip this question: Which features?' })).toBeInTheDocument()
    cleanup()
    setup({ ...structured([each(single)]), skippable: true })
    expect(screen.queryByRole('button', { name: /Skip this question/ })).toBeNull()
  })
})

// Issue #2149: a confirmation (CONTEXT.md) pops up from the top of the composer, the way a question does (Zach's pick,
// November 4, 2026), and is answered with Allow once or Deny.
describe('a confirmation', () => {
  const confirmation = (): AgentRequest => pendingRequest(7, 'mcpServer/elicitation/request', { threadId: 'native-thread', serverName: 'node_repl', mode: 'form',
    message: 'Allow Computer Use to use "Sotto"?', requestedSchema: { type: 'object', properties: {} } }, 'thread')!.request

  it('docks above the composer, headed by what Codex is about to use, with Codex’s words as words rather than a command', () => {
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={confirmation()} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} providerId="codex" />)
    const card = screen.getByRole('region', { name: 'Codex is asking before it uses Computer Use.' })
    expect(card).toHaveAttribute('data-placement', 'composer')
    expect(card).toHaveAttribute('data-kind', 'permission')
    expect(within(card).getByText('Allow Computer Use to use "Sotto"?').tagName).toBe('P')
    expect(card.querySelector('pre, code')).toBeNull()
    expect(within(card).queryByRole('button', { name: 'Write an answer' })).toBeNull()
  })

  it('reaches Allow once first by keyboard, sends the choice with its approval, and folds away on Escape like a docked question', async () => {
    const onSubmit = vi.fn(async () => ({ error: null }))
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={confirmation()} blocked={null}
      onSubmit={onSubmit} store={new RequestAnswerStore()} />)
    const user = userEvent.setup()
    const choices = screen.getAllByRole('button').filter(button => button.hasAttribute('data-choice-kind'))
    expect(choices.map(button => button.textContent)).toEqual(['Allow once', 'Deny'])
    await user.tab(); await user.tab()
    expect(screen.getByRole('button', { name: 'Allow once' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Show permission request' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show permission request' }))
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ approved: false, permissionChoice: 'decline' }))
  })

  it('leaves a command’s permission in place even when asked to dock', () => {
    const command: AgentRequest = { id: 'perm-cmd', kind: 'permission', text: 'npm test', options: [], context: { command: 'npm test' },
      permissionChoices: [{ id: 'accept', label: 'Allow once', kind: 'allow-once' }, { id: 'decline', label: 'Deny', kind: 'deny' }] }
    render(<AgentRequestCard placement="composer" ownerId="thread-a" ownerTitle="Workshop" request={command} blocked={null}
      onSubmit={vi.fn(async () => ({ error: null }))} store={new RequestAnswerStore()} />)
    expect(document.querySelector('.agent-request')).not.toHaveAttribute('data-placement')
  })
})
