// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage, AgentState, AgentThread } from '../../../src/shared/agents'
import { clientAgentState, hostEntityKey } from '../../../src/shared/clientIdentity'
import type { DelegatedView, DelegationsBridge, DelegationsChanged, DelegationView, RefusedView } from '../../../src/shared/delegation'
import { E2E_THREADS_NOW } from '../../../src/shared/e2e'
import { useAgents } from '../../../src/renderer/src/agents/AgentContext'
import { DelegatedWorkRow, DelegationWorldProvider, delegationsByTurn, stillWorkingAgents, type DelegationWorld } from '../../../src/renderer/src/agents/DelegatedWork'
import type { AgentBackgroundWork } from '../../../src/shared/agentMonitoring'
import { threadOrnamentAllowed } from '../../../src/shared/threadActivity'
import { DelegationStore } from '../../../src/renderer/src/agents/delegations'
import { delegatedKind, delegatedLine, delegatedNote, delegatedState, delegatedSummary, pendingRequestOf, delegationRefusalLine, delegationWaitLine, stopLabel, stopLine, userTurnRunning, workingDelegatedThreads } from '../../../src/renderer/src/agents/delegationWords'
import { MessageList, type ActivityContext } from '../../../src/renderer/src/agents/ThreadTranscript'
import { placeActivities } from '../../../src/renderer/src/agents/threadActivityView'
import { describeThreads, organizeWorkspace, rowStatus, threadDescriber, type ThreadRow } from '../../../src/renderer/src/agents/threadFacts'
import { ThreadsView } from '../../../src/renderer/src/agents/ThreadsView'
import { swarmAnglesByLead } from '../../../src/renderer/src/agents/SwarmAngles'
import { SplitLayoutStore } from '../../../src/renderer/src/agents/splitLayout'
import { useOptionalApp, type AppContextValue } from '../../../src/renderer/src/state/AppContext'
import { liveAgentState, threadsStateFixture } from '../../fixtures/renderer/liveAgentState'

vi.mock('../../../src/renderer/src/agents/AgentContext', () => ({ useAgents: vi.fn() }))
vi.mock('../../../src/renderer/src/state/AppContext', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/renderer/src/state/AppContext')>(), useOptionalApp: vi.fn() }))

/** Delegation between threads (#1029, design A) as the window shows it, only where the Owl list turns it on. */
function owl(on: boolean, quiet = false, dynamic = false): void {
  vi.mocked(useOptionalApp).mockReturnValue({ update: { currentVersion: '0.1.37-owl.20261012.1', phase: { phase: 'up-to-date' }, checkedAt: null,
    owlFeatures: { watcher: false, 'thread-delegation': on, 'quiet-composer': quiet, 'dynamic-threads': dynamic } } } as unknown as AppContextValue)
}

const NOW = E2E_THREADS_NOW
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()
const PARENT = 'visual-gate', CHILD = 'gate-review', GRANDCHILD = 'gate-check'

function view(patch: Partial<DelegatedView> = {}): DelegatedView {
  return { id: crypto.randomUUID(), thread: CHILD, action: 'start', work: 'code-review', rootUserMessageId: 'visual-gate-1', anchorMessageId: 'visual-gate-1',
    briefMessageId: 'gate-review-1', outcome: 'working', told: false, createdAt: at(5), waiting: false, ...patch }
}
/** A delegation Sotto refused: a start names a provider and no thread; a send names the thread it would have gone to. */
function refusedView(patch: Partial<RefusedView> = {}): RefusedView {
  return { id: crypto.randomUUID(), provider: 'codex', action: 'start', work: 'research', outcome: 'refused', refusal: 'PERMISSION_TOO_WIDE',
    rootUserMessageId: 'visual-gate-1', anchorMessageId: 'visual-gate-1', createdAt: at(4), ...patch }
}

/** Visual gate flake (Claude, running) delegated a review to Codex, which delegated a check in turn; both still work. */
function delegatingState(): AgentState {
  const state = threadsStateFixture()
  const child = (id: string, title: string, delegatedBy: string, minutes: number): AgentThread => ({ id, title, projectId: 'workshop', modelId: 'codex:gpt', providerId: 'codex', status: 'running',
    delegatedBy, requests: [], updatedAt: at(minutes),
    messages: [{ id: `${id}-1`, role: 'user', text: `Brief for ${title}`, createdAt: at(minutes) }] })
  state.host.threads.push(child(CHILD, 'Review the gate fix', PARENT, 3), child(GRANDCHILD, 'Check the capture', CHILD, 2))
  state.host.threads.find(thread => thread.id === PARENT)!.providerId = 'claude'
  return state
}

/** A stand-in for main's read: what each thread delegated and was sent, and main's word that some changed. */
function bridge(views: Record<string, DelegationView[]>, received: Record<string, DelegatedView[]> = {}) {
  const listeners = new Set<(change: DelegationsChanged) => void>()
  const fake: DelegationsBridge & { readonly reads: string[] } = {
    reads: [],
    read: vi.fn(async ({ threadId }: { threadId: string }) => { fake.reads.push(threadId); return { threadId, delegations: views[threadId] ?? [], received: received[threadId] ?? [] } }),
    brief: vi.fn(async () => null),
    onChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return { fake, views, change: (threadIds: string[]) => { for (const listener of [...listeners]) listener({ threadIds }) }, listening: () => listeners.size }
}

function mount(state: AgentState, liveClock = false) {
  const live = liveAgentState(state)
  vi.mocked(useAgents).mockImplementation(live.useLive)
  // A layout of its own, so a split one test opens is not the next test's.
  render(<ThreadsView now={liveClock ? undefined : NOW} layoutStore={new SplitLayoutStore()} />)
  return live
}
const openFolder = (name: RegExp): void => {
  const toggle = screen.getByRole('button', { name })
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
}

beforeEach(() => { vi.mocked(useAgents).mockReset(); vi.mocked(useOptionalApp).mockReset() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('delegation words', () => {
  it('says how the delegating thread\'s wait went, for each outcome as the prototype words it', () => {
    const started = at(5), now = Date.parse(started) + 72_000
    expect(delegationWaitLine(view({ waiting: true }), now)).toBe('Sotto is starting it and sending the brief.')
    expect(delegationWaitLine(view({ waiting: true, action: 'send' }), now)).toBe('Sotto is sending it the brief.')
    expect(delegationWaitLine(view({ waiting: true, wait: { seconds: 300, startedAt: started } }), now)).toBe('This thread waits up to 5 min for it. 1 min 12 s so far.')
    expect(delegationWaitLine(view({ wait: { seconds: 300, startedAt: started, wentOnAt: at(0) } }), now)).toBe('This thread waited 5 min, then went on. The answer comes back as a wake-up.')
    expect(delegationWaitLine(view({ wait: { seconds: 0, startedAt: started, wentOnAt: started } }), now)).toBe('This thread did not wait for it. The answer comes back as a wake-up.')
    expect(delegationWaitLine(view({ outcome: 'answered', outcomeAt: new Date(Date.parse(started) + 100_000).toISOString(), wait: { seconds: 300, startedAt: started } }), now))
      .toBe('Answered in 1 min 40 s, while this thread waited for it.')
    expect(delegationWaitLine(view({ outcome: 'answered', outcomeAt: new Date(Date.parse(started) + 420_000).toISOString(), told: true, wait: { seconds: 300, startedAt: started, wentOnAt: at(0) } }), now))
      .toBe('Answered in 7 min, after this thread went on. This thread has been told.')
    // A wake-up can wait in the queue, or not be taken: until the thread is told, the row says so.
    expect(delegationWaitLine(view({ outcome: 'answered', outcomeAt: new Date(Date.parse(started) + 420_000).toISOString(), wait: { seconds: 300, startedAt: started, wentOnAt: at(0) } }), now))
      .toBe('Answered in 7 min, after this thread went on. This thread has not been told yet.')
    expect(delegationWaitLine(view({ outcome: 'background' }), now)).toBe('Its turn ended with background work still running. This thread hears when it settles.')
    expect(delegationWaitLine(view({ outcome: 'failed', told: true, wait: { seconds: 0, startedAt: started, wentOnAt: started } }), now)).toBe('Its last turn failed. Open it to see why.')
    expect(delegationWaitLine(view({ outcome: 'failed', wait: { seconds: 0, startedAt: started, wentOnAt: started } }), now)).toBe('Its last turn failed. This thread has not been told yet. Open it to see why.')
    expect(delegationWaitLine(view({ outcome: 'failed', notSent: 'provider' }), now)).toBe('Sotto could not start it or send it the brief. Nothing was sent.')
    expect(delegationWaitLine(view({ outcome: 'stopped', outcomeAt: started }), now)).toMatch(/^Stopped at \d{1,2}:\d{2}\s?[ap]m\. Nothing more will come of it\.$/u)
    expect(delegationWaitLine(view({ outcome: 'paused', notSent: 'target-changed', outcomeAt: started }), now)).toMatch(/^You sent to it at .+, so Sotto did not send this brief\.$/u)
    expect(delegationWaitLine(view({ outcome: 'paused', outcomeAt: started }), now)).toMatch(/^You sent to it at .+\. This thread sends it nothing more until your turn there ends\.$/u)
    expect(delegationWaitLine(view({ outcome: 'unknown', unknownWhy: 'restarted' }), now)).toBe('Sotto restarted while it worked. Nothing was resent. Open it to see where it got to.')
    expect(delegationWaitLine(view({ outcome: 'unknown', unknownWhy: 'unconfirmed' }), now)).toBe('Its provider did not confirm the brief arrived. Sotto has not sent it again. Open it to see whether it is working on it.')
    expect(delegationWaitLine(view({ outcome: 'unknown', unknownWhy: 'gone' }), now)).toBe('Its thread is gone from Sotto, so nothing more will come of it.')
  })

  it('words a delegation no machine could take as a message of the threads catalog (#1032, ADR-0123)', () => {
    const line = 'The machine or system it asked for could not take it: none was connected, it had no copy of this project, or it was not This computer, where delegated threads start for now. {nothing}'
    expect(delegationRefusalLine({ action: 'start', refusal: 'MACHINE_UNAVAILABLE' })).toBe(line.replace('{nothing}', 'Nothing was started.'))
    expect(readFileSync('src/locales/threads/en.po', 'utf8')).toContain(`msgid "${line}"`)
  })

  it('words a delegation whose branch could not go as a message of the threads catalog, calling a test run a check (#1033, ADR-0123)', () => {
    const line = 'It asked to start from this thread\'s branch, and the branch could not go: this thread had uncommitted changes and it was not a check, it was not on a branch, or Git could not copy it. {nothing} Commit first, then ask again.'
    expect(delegationRefusalLine({ action: 'start', refusal: 'BRANCH_UNAVAILABLE' })).toBe(line.replace('{nothing}', 'Nothing was started.'))
    expect(readFileSync('src/locales/threads/en.po', 'utf8')).toContain(`msgid "${line}"`)
  })

  it('says why Sotto refused a delegation, that nothing was started or sent, and what would let it through', () => {
    expect(delegationRefusalLine({ action: 'start', refusal: 'PERMISSION_TOO_WIDE' })).toBe('It asked for more permission than this thread has, or than your new-thread default allows. '
      + 'A delegated thread gets no more than either. Nothing was started. To give it more, raise the lower of the two first.')
    expect(delegationRefusalLine({ action: 'start', refusal: 'LEVEL_LIMIT' })).toBe('This thread was started by a delegated thread, and delegation goes two levels deep, so it cannot delegate. Nothing was started.')
    // Only a refusal recorded before #1183 has it: Sotto no longer limits how many threads start.
    expect(delegationRefusalLine({ action: 'start', refusal: 'IN_FLIGHT_LIMIT' })).toBe('This computer already had as many new threads working as Threads in flight allowed, a limit Sotto no longer has. Nothing was started.')
    expect(delegationRefusalLine({ action: 'send', refusal: 'PAUSED' })).toBe('You were working in that thread, so it takes no brief until your turn there ends. Nothing was sent.')
    expect(delegationRefusalLine({ action: 'send', refusal: 'PROMPT_LIMIT' })).toBe('That thread already had 4 briefs from this thread in this turn. Your next message to this thread renews the limit. Nothing was sent.')
    expect(delegationRefusalLine({ action: 'send', refusal: 'PROVIDER_UNAVAILABLE' })).toMatch(/^That thread's provider or model was not available/u)
    expect(delegationRefusalLine({ action: 'start', refusal: 'PROVIDER_UNAVAILABLE' })).toMatch(/^The model it asked for was not ready on this computer/u)
    // #1032: a machine or system a new thread named could not take it.
    expect(delegationRefusalLine({ action: 'start', refusal: 'MACHINE_UNAVAILABLE' })).toBe('The machine or system it asked for could not take it: none was connected, '
      + 'it had no copy of this project, or it was not This computer, where delegated threads start for now. Nothing was started.')
    // Every rule main records has its own words, and none is an error code.
    for (const refusal of ['NOT_ADMITTED', 'NO_USER_MESSAGE', 'PERMISSION_NOT_COMPARABLE', 'TARGET_CHANGED', 'PENDING_USER_REQUEST', 'UNKNOWN_THREAD'] as const) {
      const line = delegationRefusalLine({ action: 'send', refusal })
      expect(line, refusal).not.toMatch(/Sotto turned it down|[A-Z]{2,}_[A-Z]/u)
      expect(line, refusal).toMatch(/Nothing was sent\.$/u)
    }
  })

  it('says the pause only while the user\'s own turn in the delegated thread runs (decision 6)', () => {
    const brief = view({ outcome: 'answered', briefMessageId: 'brief-1' })
    const thread = (status: AgentThread['status'], newestUser: string): AgentThread => ({ id: CHILD, title: 'Review the gate fix', projectId: 'workshop', modelId: 'codex:gpt', providerId: 'codex',
      status, delegatedBy: PARENT, requests: [], messages: [{ id: 'brief-1', role: 'user', text: 'Brief', createdAt: at(5) },
        ...newestUser === 'brief-1' ? [] : [{ id: newestUser, role: 'user' as const, text: 'Mine', createdAt: at(1) }]] })
    // Done, with nothing running: nothing holds either thread back, so nothing is said.
    expect(userTurnRunning(thread('idle', 'brief-1'), [brief])).toBe(false)
    expect(delegatedNote('Visual gate flake', brief, false, false)).toBeUndefined()
    // The brief's own turn running is not the user's.
    expect(userTurnRunning(thread('running', 'brief-1'), [brief])).toBe(false)
    // The user's own message started the turn that runs: the thread that delegated waits it out.
    expect(userTurnRunning(thread('running', 'mine-1'), [brief])).toBe(true)
    expect(delegatedNote('Visual gate flake', brief, true, true)).toBe('Your turn is running. Visual gate flake sends nothing here until it ends.')
    // Until its briefs are read, a running turn is not called the user's.
    expect(userTurnRunning(thread('running', 'mine-1'), [])).toBe(false)
    // A brief the user's turn paused says so while the turn runs; one still being worked on warns before a send.
    expect(delegatedNote('Visual gate flake', { outcome: 'paused' }, false, true)).toBe('Your turn is running. Visual gate flake sends nothing here until it ends.')
    expect(delegatedNote('Visual gate flake', { outcome: 'paused' }, false, false)).toBeUndefined()
    expect(delegatedNote('Visual gate flake', { outcome: 'working' }, false, true)).toBe('If you send here, Visual gate flake sends nothing more until your turn ends.')
    for (const outcome of ['answered', 'failed', 'stopped', 'unknown'] as const) expect(delegatedNote('Visual gate flake', { outcome }, false, false), outcome).toBeUndefined()
  })

  it('names what Stop also stops: the delegated threads below, both levels, whose turn still runs', () => {
    const threads = delegatingState().host.threads
    expect(workingDelegatedThreads(threads, PARENT)).toBe(2)
    expect(workingDelegatedThreads(threads, CHILD)).toBe(1)
    expect(workingDelegatedThreads(threads.map(thread => thread.id === GRANDCHILD ? { ...thread, status: 'idle' as const } : thread), PARENT)).toBe(1)
    expect([0, 1, 2].map(stopLabel)).toEqual(['Stop agent', 'Stop agent and the thread it delegated that is working', 'Stop agent and the 2 threads it delegated that are working'])
    expect(stopLine(2)).toBe('Stop also stops the 2 threads it delegated that are working.')
  })
})

describe('delegated threads in the sidebar', () => {
  const folderOf = (state: AgentState, query = '', delegation = true) => organizeWorkspace(state, describeThreads(state, NOW), query, null, delegation, NOW)
  const ids = (state: AgentState, query = '', delegation = true): string[] => [...folderOf(state, query, delegation).open, ...folderOf(state, query, delegation).settled].flatMap(folder => folder.rows.map(row => row.thread.id))

  it('lists no row for a delegated thread at either level while delegation is on, and each as any thread while it is off', () => {
    const state = delegatingState()
    expect(ids(state)).toContain(PARENT)
    expect(ids(state)).not.toContain(CHILD)
    expect(ids(state)).not.toContain(GRANDCHILD)
    // Each is reached from the top of its delegation, the row the sidebar marks while it is in the pane.
    expect(folderOf(state).listedAs).toEqual(new Map([[CHILD, PARENT], [GRANDCHILD, PARENT]]))
    // With the Owl switch off nothing changes: they list as ordinary rows, in activity order, with no nesting.
    expect(ids(state, '', false)).toEqual(expect.arrayContaining([PARENT, CHILD, GRANDCHILD]))
    expect(folderOf(state, '', false).listedAs).toBeUndefined()
  })

  it.each([undefined, '33333333-3333-4333-8333-333333333333'])('lists a delegated swarm lead and its angles for host %s only with swarms on', hostId => {
    const source = delegatingState()
    const swarm = { id: 'swarm', leadThreadId: CHILD, count: 1, done: 0, failed: 0, queued: 0 }
    source.host.threads.find(thread => thread.id === CHILD)!.swarm = swarm
    source.host.threads.find(thread => thread.id === GRANDCHILD)!.swarm = { ...swarm, index: 0, state: 'working' }
    source.hostId = hostId
    const state = clientAgentState(source)
    const parent = hostEntityKey(hostId, PARENT), lead = hostEntityKey(hostId, CHILD), angle = hostEntityKey(hostId, GRANDCHILD)
    const organized = organizeWorkspace(state, describeThreads(state, NOW), '', null, true, NOW, true)
    const rows = [...organized.open, ...organized.settled].flatMap(folder => folder.rows)
    expect(rows.map(row => row.thread.id)).toEqual(expect.arrayContaining([parent, lead]))
    expect(rows.map(row => row.thread.id)).not.toContain(angle)
    expect(organized.listedAs).toEqual(new Map([[angle, lead]]))
    expect(swarmAnglesByLead(state.host.threads, organized.listedAs).get(lead)?.map(thread => thread.id)).toEqual([angle])
    expect(ids(state)).not.toContain(lead)
  })

  it('keeps orphaned and looped delegated threads out of top-level Open/Recent/Settled, surfacing them only in Needs you when waiting', () => {
    const state = delegatingState()
    state.host.threads = state.host.threads.filter(thread => thread.id !== PARENT)
    // Neither orphan child nor its grandchild leaks into top-level folders or Recent/Working now.
    expect(ids(state)).not.toContain(CHILD)
    expect(ids(state)).not.toContain(GRANDCHILD)
    expect(folderOf(state).listedAs).toEqual(new Map([[GRANDCHILD, CHILD]]))
    expect(folderOf(state).needsYou.entries.map(entry => entry.row.thread.id)).not.toContain(CHILD)
    // An orphaned child that only failed (no pending approval/question) stays out of Needs you too (matching iPhone #2866).
    state.host.threads.find(thread => thread.id === CHILD)!.status = 'error'
    expect(folderOf(state).needsYou.entries.map(entry => entry.row.thread.id)).not.toContain(CHILD)
    // When an orphaned child (or its grandchild) waits on the user, it surfaces in Needs you so no request is stranded.
    state.host.threads.find(thread => thread.id === GRANDCHILD)!.requests = [{ id: 'orphan-ask', kind: 'question', text: 'Continue?', options: [] }]
    const waitingOrphan = folderOf(state)
    expect(ids(state)).not.toContain(CHILD)
    expect(waitingOrphan.needsYou.entries.find(entry => entry.row.thread.id === CHILD)?.row)
      .toMatchObject({ waitingFor: 'question', stateLabel: 'Needs your answer', waitingIn: 'Check the capture' })
    // A loop of delegated links also stays out of top-level lists and surfaces in Needs you only when waiting.
    const looped = delegatingState()
    looped.host.threads.find(thread => thread.id === PARENT)!.delegatedBy = GRANDCHILD
    expect(ids(looped)).not.toContain(CHILD)
    expect(ids(looped)).not.toContain(GRANDCHILD)
    expect(ids(looped)).not.toContain(PARENT)
    looped.host.threads.find(thread => thread.id === CHILD)!.requests = [{ id: 'loop-ask', kind: 'permission', text: 'Run test', options: [] }]
    expect(folderOf(looped).needsYou.entries.map(entry => entry.row.thread.id)).toContain(CHILD)
  })

  it('keeps open delegated threads folded under a settled parent at either level, rolling Needs you up without leaking into Open or Recent', () => {
    const state = delegatingState()
    const thread = (id: string): AgentThread => state.host.threads.find(item => item.id === id)!
    const open = (given: AgentState): string[] => folderOf(given).open.flatMap(folder => folder.rows.map(row => row.thread.id))
    // The top is settled while its delegated review and grandchild remain unsettled: neither leaks into Open/Recent,
    // both stay folded under PARENT in listedAs, and the child's approval rolls up onto PARENT in Settled and Needs you.
    thread(PARENT).workspaceSettledAt = at(1)
    thread(PARENT).requests = []; thread(PARENT).status = 'idle'
    thread(CHILD).status = 'idle'; thread(CHILD).finishedUnread = true
    thread(CHILD).requests = [{ id: 'review-permission', kind: 'permission', text: 'Run gh pr merge', options: [] }]
    const organized = folderOf(state)
    expect(open(state)).not.toContain(CHILD)
    expect(open(state)).not.toContain(GRANDCHILD)
    expect(organized.listedAs).toEqual(new Map([[CHILD, PARENT], [GRANDCHILD, PARENT]]))
    expect(organized.settled.flatMap(folder => folder.rows).find(row => row.thread.id === PARENT))
      .toMatchObject({ waitingFor: 'approval', stateLabel: 'Needs your approval', waitingIn: 'Review the gate fix' })
    expect(organized.needsYou.entries.find(entry => entry.row.thread.id === PARENT)?.row)
      .toMatchObject({ waitingFor: 'approval', waitingIn: 'Review the gate fix' })
    // With no pending requests, unsettled Just finished children under a settled parent stay completely out of Open and Recent.
    thread(CHILD).requests = []
    thread(GRANDCHILD).status = 'idle'; thread(GRANDCHILD).finishedUnread = true
    const quiet = folderOf(state)
    expect(quiet.open.flatMap(folder => folder.rows).map(row => row.thread.id)).not.toContain(CHILD)
    expect(quiet.open.flatMap(folder => folder.rows).map(row => row.thread.id)).not.toContain(GRANDCHILD)
    expect(quiet.needsYou.entries.map(entry => entry.row.thread.id)).not.toContain(PARENT)
    // The first level is settled and the second is open: both still fold under PARENT.
    const second = delegatingState()
    second.host.threads.find(item => item.id === CHILD)!.workspaceSettledAt = at(1)
    expect(open(second)).not.toContain(GRANDCHILD)
    expect(folderOf(second).listedAs).toEqual(new Map([[CHILD, PARENT], [GRANDCHILD, PARENT]]))
    // With the top open, nothing changes: both stay hidden under it.
    expect(open(delegatingState())).not.toContain(CHILD)
  })

  it('keeps delegated threads settled with their thread out of Open, and says on its Settled row when one waits', () => {
    const state = delegatingState()
    // What main records when the user settles Visual gate flake: its delegated threads settle with it, under its timestamp.
    for (const thread of state.host.threads) if ([PARENT, CHILD, GRANDCHILD].includes(thread.id)) thread.workspaceSettledAt = at(1)
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.requests = []; parent.status = 'idle'
    state.host.threads.find(thread => thread.id === CHILD)!.requests = [{ id: 'review-permission', kind: 'permission', text: 'Run gh pr merge', options: [] }]
    const organized = folderOf(state)
    const open = organized.open.flatMap(folder => folder.rows.map(row => row.thread.id))
    for (const id of [PARENT, CHILD, GRANDCHILD]) expect(open).not.toContain(id)
    expect(ids(state)).not.toContain(CHILD)
    expect(ids(state)).not.toContain(GRANDCHILD)
    expect(organized.listedAs).toEqual(new Map([[CHILD, PARENT], [GRANDCHILD, PARENT]]))
    const shelf = organized.settled.find(folder => folder.id === 'workshop')!
    expect(shelf.rows.find(row => row.thread.id === PARENT)).toMatchObject({ waitingFor: 'approval', stateLabel: 'Needs your approval', waitingIn: 'Review the gate fix' })
    expect(shelf.needs).toBeGreaterThan(0)
  })

  it('rolls a delegated thread\'s error up onto the delegating row in its own words, below a waiting request', () => {
    const state = delegatingState()
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.requests = []
    parent.status = 'idle'
    const row = (): ThreadRow => folderOf(state).open.flatMap(folder => folder.rows).find(item => item.thread.id === PARENT)!
    state.host.threads.find(thread => thread.id === GRANDCHILD)!.status = 'error'
    expect(row()).toMatchObject({ state: 'needs', waitingFor: null, stateLabel: 'Needs attention', attention: true, waitingIn: 'Check the capture' })
    // A question below outranks an error below.
    state.host.threads.find(thread => thread.id === CHILD)!.requests = [{ id: 'review-question', kind: 'question', text: 'Which theme?', options: [] }]
    expect(row()).toMatchObject({ waitingFor: 'question', stateLabel: 'Needs your answer', waitingIn: 'Review the gate fix' })
    // The thread's own error outranks an error below.
    state.host.threads.find(thread => thread.id === CHILD)!.requests = []
    parent.status = 'error'
    expect(row()).toMatchObject({ stateLabel: 'Needs attention' })
    expect(row().waitingIn).toBeUndefined()
  })

  it('keeps an unread finish working while a child works, then shows Just finished when it ends', () => {
    owl(true)
    vi.stubGlobal('sotto', { delegations: bridge({}).fake })
    const state = delegatingState()
    state.host.threads = state.host.threads.filter(thread => [PARENT, CHILD, GRANDCHILD].includes(thread.id))
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.status = 'idle'; parent.requests = []; parent.finishedUnread = true
    state.activeThreadId = GRANDCHILD
    const folder = folderOf(state).open.find(item => item.id === 'workshop')!
    expect(folder.working).toBe(1)
    const row = folder.rows.find(item => item.thread.id === PARENT)!
    expect(row).toMatchObject({ state: 'working', stateLabel: 'Working', workingSince: Date.parse(at(3)), when: '3 min', attention: false })
    expect(row.waitingIn).toBeUndefined()
    expect(rowStatus(row)).toMatchObject({ text: 'Working', finished: false })
    const live = mount(state)
    openFolder(/^workshop \d+ threads?$/u)
    const button = (): HTMLElement => screen.getByRole('button', { name: 'Visual gate flake' })
    expect(button().querySelector('.thread-nav__ring')).not.toHaveAttribute('data-unseen')
    expect(button().querySelector('.thread-nav__status')).toHaveTextContent('Working')
    expect(button()).not.toHaveTextContent('Just finished')
    // A closed folder reads the rolled-up count too.
    fireEvent.click(screen.getByRole('button', { name: /^workshop \d+ threads?$/u }))
    expect(screen.getByRole('button', { name: /^workshop \d+ threads?$/u }).closest('.thread-folder')).toHaveTextContent('1 working')
    openFolder(/^workshop \d+ threads?$/u)
    act(() => live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === PARENT ? thread : { ...thread, status: 'idle' }) } }))
    expect(button().querySelector('.thread-nav__status')).toHaveTextContent('Just finished')
    expect(button().querySelector('.thread-nav__ring')).toHaveAttribute('data-unseen', 'true')
    expect(folderOf(live.state).open.find(item => item.id === 'workshop')!.working).toBe(0)
  })

  it('ticks from the earliest child and recomputes the roll-up without changing the kept parent row', () => {
    owl(true)
    vi.stubGlobal('sotto', { delegations: bridge({}).fake })
    const state = delegatingState()
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.status = 'idle'; parent.requests = []; parent.finishedUnread = true
    state.activeThreadId = GRANDCHILD
    const describe = threadDescriber()
    const original = describe(state, NOW).find(row => row.thread.id === PARENT)!
    const rolled = (now: number): ThreadRow => organizeWorkspace(state, describe(state, now), '', null, true, now).open
      .flatMap(folder => folder.rows).find(row => row.thread.id === PARENT)!
    expect(rolled(NOW).when).toBe('3 min')
    expect(rolled(NOW + 60_000).when).toBe('4 min')
    expect(describe(state, NOW + 60_000).find(row => row.thread.id === PARENT)).toBe(original)
    expect(original.state).toBe('done')
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    const live = mount(state, true)
    openFolder(/^workshop \d+ threads?$/u)
    const clock = (): Element => screen.getByRole('button', { name: 'Visual gate flake' }).querySelector('.thread-nav__time')!
    expect(clock()).toHaveTextContent('3 min')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(clock()).toHaveTextContent('4 min')
    // The earlier child ends; the parent's cached own row still has no working clock.
    act(() => live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === CHILD ? { ...thread, status: 'idle' } : thread) } }))
    expect(clock()).toHaveTextContent('3 min')
    act(() => live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === GRANDCHILD ? { ...thread, status: 'idle' } : thread) } }))
    expect(screen.getByRole('button', { name: 'Visual gate flake' })).toHaveTextContent('Just finished')
    const stoppedClock = clock().textContent
    act(() => { vi.advanceTimersByTime(2_000) })
    expect(clock().textContent).toBe(stoppedClock)
  })

  it('keeps needs ahead of work, its own working clock ahead of children, and settled rows alone', () => {
    const state = delegatingState()
    const thread = (id: string): AgentThread => state.host.threads.find(item => item.id === id)!
    const parent = thread(PARENT)
    const row = (): ThreadRow => [...folderOf(state).open, ...folderOf(state).settled].flatMap(folder => folder.rows).find(item => item.thread.id === PARENT)!
    // The parent's own permission wins over children working.
    expect(row()).toMatchObject({ state: 'needs', waitingFor: 'approval' })
    expect(row().waitingIn).toBeUndefined()
    parent.requests = []; parent.status = 'idle'
    thread(CHILD).requests = [{ id: 'review-question', kind: 'question', text: 'Which theme?', options: [] }]
    expect(row()).toMatchObject({ state: 'needs', waitingFor: 'question', waitingIn: 'Review the gate fix' })
    parent.requests = [{ id: 'own-permission', kind: 'permission', text: 'Run the command?', options: [] }]
    expect(row()).toMatchObject({ state: 'needs', waitingFor: 'approval' })
    expect(row().waitingIn).toBeUndefined()
    parent.requests = []; thread(CHILD).requests = []; parent.status = 'running'
    expect(row().workingSince).toBe(describeThreads(state, NOW).find(item => item.thread.id === PARENT)!.workingSince)
    parent.status = 'idle'
    for (const id of [PARENT, CHILD, GRANDCHILD]) thread(id).workspaceSettledAt = at(1)
    expect(row()).toMatchObject({ state: 'done', settledBy: 'thread' })
    expect(Number.isNaN(row().workingSince)).toBe(true)
  })

  it('uses Waiting only while every working child is waiting on a command', () => {
    const state = delegatingState()
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.status = 'idle'; parent.requests = []
    const child = state.host.threads.find(thread => thread.id === CHILD)!
    const grandchild = state.host.threads.find(thread => thread.id === GRANDCHILD)!
    for (const thread of [child, grandchild]) {
      thread.status = 'idle'
      thread.backgroundWork = [{ id: 'command', type: 'command', label: 'Build' }]
    }
    const row = (): ThreadRow => folderOf(state).open.flatMap(folder => folder.rows).find(item => item.thread.id === PARENT)!
    expect(row()).toMatchObject({ state: 'working', stateLabel: 'Waiting', workingSince: Date.parse(at(3)) })
    grandchild.backgroundWork = [{ id: 'agent', type: 'subagent', label: 'Review' }]
    expect(row().stateLabel).toBe('Working')
    // Working wins regardless of which child is read first.
    child.backgroundWork = grandchild.backgroundWork
    grandchild.backgroundWork = [{ id: 'command', type: 'command', label: 'Build' }]
    expect(row().stateLabel).toBe('Working')
    expect(folderOf(state, '', false).open.flatMap(folder => folder.rows).find(item => item.thread.id === PARENT)!.state).toBe('done')
  })

  it('finds no delegated thread by search', () => {
    const state = delegatingState()
    expect(folderOf(state, 'Check the capture').matching).toBe(0)
    expect(ids(state, 'Check the capture')).not.toContain(GRANDCHILD)
    expect(ids(state, 'Check the capture', false)).toContain(GRANDCHILD)
  })

  it('says Needs your approval or Needs your answer on the delegating row when a thread below it waits, its own waiting first', () => {
    const state = delegatingState()
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.requests = []
    parent.status = 'idle'
    const thread = (id: string): AgentThread => state.host.threads.find(item => item.id === id)!
    const row = (): ThreadRow => folderOf(state).open.flatMap(folder => folder.rows).find(item => item.thread.id === PARENT)!
    expect(row()).toMatchObject({ state: 'working', waitingFor: null })
    thread(GRANDCHILD).requests = [{ id: 'check-question', kind: 'question', text: 'Which theme?', options: [] }]
    expect(row()).toMatchObject({ state: 'needs', waitingFor: 'question', stateLabel: 'Needs your answer', attention: true, waitingIn: 'Check the capture' })
    // A permission below outranks a question below.
    thread(CHILD).requests = [{ id: 'review-permission', kind: 'permission', text: 'Run gh pr merge', options: [] }]
    expect(row()).toMatchObject({ waitingFor: 'approval', stateLabel: 'Needs your approval', waitingIn: 'Review the gate fix' })
    // The thread's own waiting wins.
    parent.requests = [{ id: 'own-question', kind: 'question', text: 'Ship it?', options: [] }]
    expect(row()).toMatchObject({ waitingFor: 'question', stateLabel: 'Needs your answer' })
    expect(row().waitingIn).toBeUndefined()
    // The panes keep the thread's own row: the roll-up is the sidebar's.
    expect(describeThreads(state, NOW).find(item => item.thread.id === PARENT)!.waitingIn).toBeUndefined()
  })

  it('shows the delegating row only, marks it current while a delegated thread is in the pane, and says what waits below it', () => {
    owl(true)
    vi.stubGlobal('sotto', { delegations: bridge({}).fake })
    const state = delegatingState()
    state.activeThreadId = GRANDCHILD
    const parent = state.host.threads.find(thread => thread.id === PARENT)!
    parent.requests = []
    state.host.threads.find(thread => thread.id === CHILD)!.requests = [{ id: 'review-permission', kind: 'permission', text: 'Run gh pr merge', options: [] }]
    mount(state)
    openFolder(/^workshop \d+ threads?$/u)
    const nav = screen.getByRole('complementary', { name: 'Thread sidebar' })
    expect(within(nav).queryByRole('button', { name: 'Review the gate fix' })).toBeNull()
    expect(within(nav).queryByRole('button', { name: 'Check the capture' })).toBeNull()
    const row = within(nav).getByRole('button', { name: 'Visual gate flake' })
    expect(row).toHaveAttribute('aria-current', 'page')
    expect(row).toHaveAccessibleDescription(/Needs your approval.*Waiting in Review the gate fix/u)
    expect(document.querySelector('[data-delegation-level]')).toBeNull()
    // The mark is all that moves: the delegating row still opens beside the delegated thread in the pane, by its button,
    // by Ctrl+Enter and by Ctrl+click, rather than replacing it.
    expect(row).toHaveAttribute('aria-keyshortcuts', 'Control+Enter')
    expect(within(nav).getByRole('button', { name: 'Open Visual gate flake beside' })).toBeInTheDocument()
    fireEvent.click(row, { ctrlKey: true })
    const panes = (): string[] => [...document.querySelectorAll('section.thread-pane[data-thread-id]')].map(pane => pane.getAttribute('data-thread-id')!)
    expect(panes()).toEqual(expect.arrayContaining([GRANDCHILD, PARENT]))
    cleanup()
    owl(false)
    mount(delegatingState())
    openFolder(/^workshop \d+ threads?$/u)
    expect(screen.getByRole('button', { name: 'Review the gate fix' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check the capture' })).toBeInTheDocument()
  })
})

describe('delegated work in the delegating thread', () => {
  const context: ActivityContext = { liveTurn: null, running: false, connected: true, provider: 'claude', onDisclosure: () => undefined }
  const messages: AgentMessage[] = [
    { id: 'ask', role: 'user', text: 'Fix the flake and have it reviewed.', createdAt: at(10) },
    { id: 'reply', role: 'assistant', text: 'Fixed, and I handed the review to Codex.', createdAt: at(9) },
    { id: 'later', role: 'user', text: 'Thanks.', createdAt: at(4) },
  ]
  const thread = (id: string, title: string, patch: Partial<AgentThread> = {}): AgentThread =>
    ({ id, title, projectId: 'workshop', modelId: 'codex:gpt', providerId: 'codex', status: 'idle', messages: [], requests: [], ...patch })
  const world = (open = vi.fn(), threads: readonly AgentThread[] = [thread(CHILD, 'Review the gate fix')]): DelegationWorld => ({
    thread: id => threads.find(item => item.id === id), hostName: () => 'This computer', open, liveClock: false, now: NOW,
  })
  const order = (): (string | null)[] => [...document.querySelectorAll('[data-message-id], .delegated-work__row')].map(element => element.getAttribute('data-message-id') ?? element.getAttribute('aria-label'))

  it.each(['ask', 'hidden-wake-up'])('keeps unfinished rows for anchor %s, under an unfolded reply or in the trailing list', anchorMessageId => {
    const open = vi.fn()
    const working = view({ anchorMessageId, wait: { seconds: 300, startedAt: at(9) } })
    const list = (shown: DelegationView): React.ReactElement => <DelegationWorldProvider world={world(open)}><MessageList messages={messages} provider="Claude Code" running={false}
      placement={placeActivities(messages, messages, [])} context={context} delegations={delegationsByTurn([shown], messages)} /></DelegationWorldProvider>
    const { rerender } = render(list(working))
    const row = screen.getByRole('listitem', { name: 'Review: Review the gate fix, Working' })
    expect(row.querySelector('.delegated-work__kind')).toHaveTextContent('Review')
    expect(row.querySelector('.delegated-work__meta')).toHaveTextContent('Codex·This computer')
    expect(row.querySelector('.delegated-work__state')).toHaveTextContent('Working')
    expect(row).toHaveTextContent('This thread waited 5 min, then went on.')
    expect(order()).toEqual(anchorMessageId === 'ask'
      ? ['ask', 'reply', 'Review: Review the gate fix, Working', 'later']
      : ['ask', 'reply', 'later', 'Review: Review the gate fix, Working'])
    const link = within(row).getByRole('button', { name: 'Open Review the gate fix' })
    expect(link).toHaveAccessibleDescription(/Codex.*This computer.*Working.*This thread waited 5 min/u)
    fireEvent.click(link)
    expect(open).toHaveBeenCalledWith(CHILD)
    for (const outcome of ['answered', 'stopped', 'failed'] as const) {
      rerender(list(working))
      expect(screen.getByRole('listitem')).toBeInTheDocument()
      rerender(list({ ...working, outcome, outcomeAt: at(1) }))
      expect(screen.queryByRole('listitem')).toBeNull()
      expect(screen.queryByRole('list', { name: 'Delegated work' })).toBeNull()
      expect(screen.queryByRole('region', { name: 'Still working after this reply' })).toBeNull()
    }
    for (const outcome of ['unknown', 'paused', 'background', 'working'] as const) {
      rerender(list({ ...working, outcome }))
      expect(screen.getByRole('listitem')).toHaveAttribute('data-outcome', outcome)
    }
    rerender(list(refusedView({ anchorMessageId })))
    expect(screen.getByRole('listitem')).toHaveAttribute('data-outcome', 'refused')
  })

  describe('a Dynamic thread\'s worker', () => {
    const OLD = 'worker-before'
    const worker = { chosen: { model: 'native:codex:model:gpt-6.1-sol', effort: 'high', speed: 'fast' }, why: 'Another maker\'s read.', effortHeld: true, replaces: crypto.randomUUID(), replacedThread: OLD } as const
    const row = (shown: DelegatedView): void => {
      const threads = [thread(CHILD, 'Review the gate fix', { modelId: 'edited-since', reasoningEffort: 'low' }), thread(OLD, 'First review')]
      render(<DelegationWorldProvider world={{ ...world(vi.fn(), threads), chosenWords: chosen => `${chosen.model}, ${chosen.effort}` }}><ul><DelegatedWorkRow view={shown} /></ul></DelegationWorldProvider>)
    }

    it('says what the overseer chose as the worker started, why, and which row it took over from', () => {
      owl(true, false, true)
      row(view(worker))
      const shown = screen.getByRole('listitem')
      // Not the model and effort the thread has since been changed to.
      expect(shown.querySelector('.delegated-work__meta')).toHaveTextContent('native:codex:model:gpt-6.1-sol, high')
      expect(shown).toHaveTextContent('Why: Another maker\'s read.')
      expect(shown).toHaveTextContent('Its effort was held to the most you allow in Settings.')
      expect(shown).toHaveTextContent('It took over from First review.')
      expect(within(shown).getByRole('button', { name: 'Actions for Review the gate fix' })).toBeInTheDocument()
    })

    it('keeps its model, effort and menu when its reason has gone with Keep local history', () => {
      owl(true, false, true)
      const { why: _why, ...withoutReason } = worker; void _why
      row(view(withoutReason))
      const shown = screen.getByRole('listitem')
      expect(shown.querySelector('.delegated-work__meta')).toHaveTextContent('native:codex:model:gpt-6.1-sol, high')
      expect(shown).not.toHaveTextContent('Why:')
      expect(within(shown).getByRole('button', { name: 'Actions for Review the gate fix' })).toBeInTheDocument()
    })

    it('draws as any other row where the Owl feature is off, with the record left whole', () => {
      owl(true, false, false)
      row(view(worker))
      const shown = screen.getByRole('listitem')
      expect(shown.querySelector('.delegated-work__meta')).toHaveTextContent('Codex')
      expect(shown).not.toHaveTextContent('Why:')
      expect(shown).not.toHaveTextContent('took over')
      expect(within(shown).queryByRole('button', { name: /^Actions for / })).toBeNull()
    })

    it('gives the worker to another model from its menu: the models it may go to, then the move, and a move it could not make said on the row', async () => {
      owl(true, false, true)
      const give = vi.fn(async (): Promise<string | null> => 'Grok Build is off the list Dynamic threads may use. Tick it in Settings, under Threads, to give it work. Nothing was started.')
      const giveChoices = vi.fn(() => [{ id: 'native:claude:model:opus', name: 'Opus 5.5', provider: 'claude' as const }])
      const threads = [thread(CHILD, 'Review the gate fix'), thread(OLD, 'First review')]
      const shown = view(worker)
      render(<DelegationWorldProvider world={{ ...world(vi.fn(), threads), chosenWords: chosen => chosen.model, give, giveChoices }}><ul><DelegatedWorkRow view={shown} /></ul></DelegationWorldProvider>)
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Review the gate fix' }))
      expect(giveChoices).toHaveBeenCalledWith(worker.chosen.model)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Give it to another model…' }))
      const models = await screen.findByRole('menu', { name: 'Give Review the gate fix to' })
      await waitFor(() => expect(within(models).getByRole('menuitem', { name: 'Opus 5.5' })).toHaveFocus())
      fireEvent.click(within(models).getByRole('menuitem', { name: 'Opus 5.5' }))
      expect(give).toHaveBeenCalledWith(shown.id, 'native:claude:model:opus')
      expect(await screen.findByRole('alert')).toHaveTextContent('Grok Build is off the list')
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('offers no move where no other model is on the list, and says why', () => {
      owl(true, false, true)
      render(<DelegationWorldProvider world={{ ...world(vi.fn(), [thread(CHILD, 'Review the gate fix')]), chosenWords: chosen => chosen.model, give: vi.fn(), giveChoices: () => [] }}><ul><DelegatedWorkRow view={view(worker)} /></ul></DelegationWorldProvider>)
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Review the gate fix' }))
      const item = screen.getByRole('menuitem', { name: /Give it to another model…/u })
      expect(item).toBeDisabled()
      expect(item).toHaveAttribute('title', 'No other ready model is on the list in Settings.')
    })

    it('says You chose this on a worker the user gave the piece to', () => {
      owl(true, false, true)
      row(view({ ...worker, byUser: true, why: 'The user gave this piece to Opus 5.5.' }))
      const shown = screen.getByRole('listitem')
      expect(shown).toHaveTextContent('You: You chose this.')
      expect(shown).not.toHaveTextContent('Why:')
    })

    it('counts workers by provider on the Worked for line only where the Owl feature is on', () => {
      const threads: Record<string, Pick<AgentThread, 'providerId' | 'requests'>> = { a: { providerId: 'codex', requests: [] }, b: { providerId: 'claude', requests: [] } }
      const of = (shown: DelegatedView | RefusedView) => shown.thread === undefined ? undefined : threads[shown.thread]
      const views = [view({ thread: 'a', chosen: worker.chosen }), view({ thread: 'b', chosen: worker.chosen })]
      expect(delegatedSummary(views, of, false, true)).toBe('2 workers on 2 providers')
      expect(delegatedSummary(views, of)).toBe('2 reviews')
    })
  })

  it('shows a refused delegation in the turn it was asked in: what was refused and why, with no link, since nothing started', () => {
    // Sotto found no message of the user's for this one, so it has no turn.
    const { anchorMessageId: _anchor, rootUserMessageId: _root, ...turnless } = refusedView({ refusal: 'NO_USER_MESSAGE', createdAt: at(1) })
    void _anchor; void _root
    const rows = delegationsByTurn([view({ anchorMessageId: 'ask', outcome: 'answered', outcomeAt: at(8) }), refusedView({ anchorMessageId: 'ask', createdAt: at(8) }),
      refusedView({ anchorMessageId: 'ask', action: 'send', thread: CHILD, refusal: 'PAUSED', createdAt: at(7) }), turnless], messages)
    render(<DelegationWorldProvider world={world()}><MessageList messages={messages} provider="Claude Code" running={false} placement={placeActivities(messages, messages, [])} context={context} delegations={rows} /></DelegationWorldProvider>)
    const start = screen.getAllByRole('listitem', { name: 'Research, not delegated, Refused' })[0]!
    expect(start).toHaveAttribute('data-state', 'refused')
    expect(start.querySelector('.delegated-work__state')).toHaveTextContent('Refused')
    expect(start.querySelector('.delegated-work__meta')).toHaveTextContent('Codex·This computer')
    expect(start).toHaveTextContent('It asked for more permission than this thread has, or than your new-thread default allows. A delegated thread gets no more than either. Nothing was started.')
    expect(within(start).queryByRole('button')).toBeNull()
    // A refused send names the thread it would have gone to, its provider and machine, and links nowhere: nothing was sent.
    const send = screen.getByRole('listitem', { name: 'Research, not sent to Review the gate fix, Refused' })
    expect(send).toHaveTextContent('Not sent to Review the gate fix')
    expect(send).toHaveTextContent('You were working in that thread, so it takes no brief until your turn there ends. Nothing was sent.')
    expect(within(send).queryByRole('button')).toBeNull()
    // Refusals stay under the reply or in the trailing list; the answered delegation is gone.
    expect(order()).toEqual(['ask', 'reply', 'Research, not delegated, Refused', 'Research, not sent to Review the gate fix, Refused', 'later', 'Research, not delegated, Refused'])
  })

  it('a finished turn keeps its rows in the Worked for fold, says them in a few words, and keeps what still works under its reply', () => {
    const folding: AgentMessage[] = [
      { id: 'ask', role: 'user', text: 'Go with A, and check the night scene on every theme.', createdAt: at(10) },
      { id: 'step', role: 'assistant', text: 'Handing the checks out.', createdAt: at(9) },
      { id: 'final', role: 'assistant', text: 'Muse is checking the build plan for your pick, A.', createdAt: at(6) },
    ]
    const threads = [
      thread('muse-plan', 'Build plan for your pick, A', { providerId: 'muse', status: 'running' }),
      thread('contrast', 'Check text contrast on every theme', { providerId: 'claude', status: 'running' }),
      thread('capture', 'Capture the night scene', { providerId: 'claude', status: 'running',
        requests: [{ id: 'allow', kind: 'permission', text: 'Allow?', options: [], context: { command: 'npm run design:capture' } }] }),
      thread('motion', 'Check reduced motion', { providerId: 'claude' }),
      thread('found', 'Find where the scene draws text', { providerId: 'claude' }),
      thread('spec', 'Spec review', { providerId: 'codex' }),
    ]
    const made = [
      view({ anchorMessageId: 'ask', thread: 'found', work: 'research', outcome: 'answered', outcomeAt: at(8) }),
      view({ anchorMessageId: 'ask', thread: 'motion', work: 'building', outcome: 'failed', outcomeAt: at(7), told: true }),
      view({ anchorMessageId: 'ask', thread: 'muse-plan', work: 'code-review', outcome: 'working', wait: { seconds: 0, startedAt: at(6) } }),
      view({ anchorMessageId: 'ask', thread: 'contrast', work: 'ui', outcome: 'working', wait: { seconds: 0, startedAt: at(6) } }),
      view({ anchorMessageId: 'ask', thread: 'capture', work: 'computer-use', outcome: 'working', wait: { seconds: 0, startedAt: at(6) } }),
      view({ anchorMessageId: 'ask', thread: 'spec', work: 'code-review', outcome: 'working', waiting: true }),
    ]
    const disclosed = vi.fn()
    render(<DelegationWorldProvider world={world(vi.fn(), threads)}><MessageList messages={folding} provider="Claude Code" running={false}
      placement={placeActivities(folding, folding, [])} context={{ ...context, onDisclosure: disclosed }} delegations={delegationsByTurn(made, folding)} /></DelegationWorldProvider>)
    // Folded, the Worked for line says what the fold holds, and what waits on the user or failed.
    const fold = screen.getByRole('button', { name: /^Worked for/u })
    expect(fold).toHaveTextContent('· 4 delegated threads · 1 review · Muse review · 1 needs you · 1 failed')
    // Work still going after the reply stays in view under it, the Muse review among it; what settled does not.
    const still = screen.getByRole('region', { name: 'Still working after this reply' })
    const states = (root: HTMLElement): Record<string, string | null> => Object.fromEntries(within(root).getAllByRole('listitem')
      .map(row => [row.getAttribute('aria-label')!.replace(/, [^,]+$/u, ''), row.querySelector('.delegated-work__state')!.textContent]))
    expect(Object.keys(states(still))).toEqual(['Muse review: Build plan for your pick, A', 'UI work: Check text contrast on every theme', 'Computer use: Capture the night scene', 'Review: Spec review'])
    expect(states(still)).toEqual({ 'Muse review: Build plan for your pick, A': 'Working', 'UI work: Check text contrast on every theme': 'Working',
      'Computer use: Capture the night scene': 'Needs you', 'Review: Spec review': 'Starting' })
    expect(within(still).getByRole('listitem', { name: 'Computer use: Capture the night scene, Needs you' })).toHaveTextContent('Waiting for your permission: npm run design:capture. Answer it below.')
    expect(document.querySelector('[data-message-id="final"]')!.compareDocumentPosition(still) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Opened, the fold holds a row for every delegation of the turn, in the order they were made.
    fireEvent.click(fold)
    const inFold = screen.getByRole('list', { name: 'Delegated work' })
    expect(inFold.closest('.thread-work__body')).not.toBeNull()
    // Open, the fold holds those rows itself, so they are not drawn a second time under the reply.
    expect(screen.queryByRole('region', { name: 'Still working after this reply' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Open Build plan for your pick, A' })).toHaveLength(1)
    expect(states(inFold)).toEqual({ 'Research: Find where the scene draws text': 'Answered', 'Building: Check reduced motion': 'Failed',
      'Muse review: Build plan for your pick, A': 'Working', 'UI work: Check text contrast on every theme': 'Working',
      'Computer use: Capture the night scene': 'Needs you', 'Review: Spec review': 'Starting' })
    expect(within(inFold).getByRole('listitem', { name: 'Building: Check reduced motion, Failed' })).toHaveTextContent('Its last turn failed. Open it to see why.')
    // Each kind has its own mark as well as its word.
    const marks = new Set([...inFold.querySelectorAll('.delegated-work__glyph')].map(svg => svg.getAttribute('class')))
    expect(marks.size).toBe(3)
    // Closed again, what still works stands under the reply again.
    fireEvent.click(fold)
    expect(screen.getByRole('region', { name: 'Still working after this reply' })).toBeInTheDocument()
  })

  it('stands the provider\'s own agents still running under the last finished reply, beside its open delegations, until each ends', () => {
    owl(true)
    const turns: AgentMessage[] = [
      { id: 'first', role: 'user', text: 'Look into the flake.', createdAt: at(20) },
      { id: 'first-reply', role: 'assistant', text: 'Looked.', createdAt: at(19) },
      { id: 'ask', role: 'user', text: 'Fix it and have it checked.', createdAt: at(10) },
      { id: 'step', role: 'assistant', text: 'Sending agents out.', createdAt: at(9) },
      { id: 'final', role: 'assistant', text: 'Muse is checking the fix; my agents are still reading.', createdAt: at(6) },
    ]
    const threads = [thread('muse-plan', 'Check the fix', { providerId: 'muse', status: 'running' })]
    const made = [view({ anchorMessageId: 'ask', thread: 'muse-plan', work: 'code-review', outcome: 'working', wait: { seconds: 0, startedAt: at(6) } })]
    const task = (type: AgentBackgroundWork['type'], label: string): AgentBackgroundWork => ({ id: crypto.randomUUID(), type, label, startedAt: at(6) })
    const work = [task('subagent', 'Read the capture code'), task('workflow', 'Workflow'), task('command', 'npm run watch')]
    const list = (agents: readonly AgentBackgroundWork[] | undefined, running = false): React.ReactElement => <DelegationWorldProvider world={world(vi.fn(), threads)}>
      <MessageList messages={turns} provider="Claude Code" running={running} placement={placeActivities(turns, turns, [])} context={context}
        delegations={delegationsByTurn(made, turns)} backgroundWork={stillWorkingAgents(agents, true)} /></DelegationWorldProvider>
    const rows = (root: HTMLElement): (string | null)[] => within(root).getAllByRole('listitem').map(row => row.getAttribute('aria-label'))
    const { rerender } = render(list(work))
    // One heading over the open delegation and the agents, in that order; the command is the ornament's alone, and a
    // workflow with no label of its own is not named twice.
    const still = screen.getByRole('region', { name: 'Still working after this reply' })
    expect(rows(still)).toEqual(['Muse review: Check the fix, Working', 'Subagent: Read the capture code, Working', 'Workflow, Working'])
    expect(within(still).getAllByRole('list')).toHaveLength(1)
    expect(still).not.toHaveTextContent('npm run watch')
    // An agent row is not a delegated thread: it opens nothing.
    expect(within(within(still).getByRole('listitem', { name: 'Subagent: Read the capture code, Working' })).queryByRole('button')).toBeNull()
    expect(document.querySelector('[data-message-id="final"]')!.compareDocumentPosition(still) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getAllByRole('region', { name: 'Still working after this reply' })).toHaveLength(1)
    // Open, the fold holds the turn's work, so nothing stands under the reply; closed again, the rows are back.
    const fold = screen.getByRole('button', { name: /^Worked for/u })
    fireEvent.click(fold)
    expect(screen.queryByRole('listitem', { name: 'Subagent: Read the capture code, Working' })).toBeNull()
    fireEvent.click(fold)
    expect(screen.getByRole('listitem', { name: 'Subagent: Read the capture code, Working' })).toBeInTheDocument()
    // Each row goes when its task ends; the delegation still working keeps the heading.
    rerender(list([work[1]!]))
    expect(rows(screen.getByRole('region', { name: 'Still working after this reply' }))).toEqual(['Muse review: Check the fix, Working', 'Workflow, Working'])
    rerender(list([]))
    expect(rows(screen.getByRole('region', { name: 'Still working after this reply' }))).toEqual(['Muse review: Check the fix, Working'])
    // While the newest turn runs, its reply is not finished, and the composer's ornament says what still works.
    rerender(list(work, true))
    expect(screen.queryByRole('listitem', { name: 'Subagent: Read the capture code, Working' })).toBeNull()
    // While the Owl list keeps delegation off, the agents stand nowhere under the reply; the composer's creature still says so.
    owl(false)
    rerender(list(work))
    expect(screen.queryByRole('listitem', { name: 'Subagent: Read the capture code, Working' })).toBeNull()
  })

  it('stands background agents under a reply with nothing to fold, and only where the composer\'s ornament may show them', () => {
    owl(true)
    const turns: AgentMessage[] = [{ id: 'ask', role: 'user', text: 'Start the review agents.', createdAt: at(10) }, { id: 'reply', role: 'assistant', text: 'Started.', createdAt: at(9) }]
    const agents = [{ id: crypto.randomUUID(), type: 'teammate' as const, label: 'Check the docs' }, { id: crypto.randomUUID(), type: 'remote-agent' as const, label: 'Run on forge' }]
    const threads = [thread('found', 'Find the scene code', { providerId: 'claude' }), thread('spec', 'Spec review', { providerId: 'codex', status: 'running' })]
    const made = [view({ anchorMessageId: 'ask', thread: 'found', work: 'research', outcome: 'answered', outcomeAt: at(8) }),
      view({ anchorMessageId: 'ask', thread: 'spec', work: 'code-review', outcome: 'working', wait: { seconds: 0, startedAt: at(8) } }),
      refusedView({ anchorMessageId: 'ask' }),
      view({ anchorMessageId: 'ask', thread: 'found', work: 'research', outcome: 'unknown' }),
      view({ anchorMessageId: 'ask', thread: 'found', work: 'research', outcome: 'paused' })]
    const list = (work: readonly AgentBackgroundWork[] | undefined): React.ReactElement => <DelegationWorldProvider world={world(vi.fn(), threads)}>
      <MessageList messages={turns} provider="Claude Code" running={false} placement={placeActivities(turns, turns, [])} context={context}
        delegations={delegationsByTurn(made, turns)} backgroundWork={stillWorkingAgents(work, true)} /></DelegationWorldProvider>
    const labels = (root: ParentNode): (string | null)[] => [...root.querySelectorAll('.delegated-work__row')].map(row => row.getAttribute('aria-label'))
    const { rerender } = render(list(agents))
    // Unfinished settled rows stay above the heading; the answered row is gone.
    const still = screen.getByRole('region', { name: 'Still working after this reply' })
    expect(labels(still)).toEqual(['Review: Spec review, Working', 'Teammate: Check the docs, Working', 'Remote agent: Run on forge, Working'])
    const retained = ['Research, not delegated, Refused', 'Research: Find the scene code, Unknown', 'Research: Find the scene code, Paused']
    expect(labels(document)).toEqual([...retained, ...labels(still)])
    expect(screen.getAllByRole('region', { name: 'Still working after this reply' })).toHaveLength(1)
    // With no agents running, all unfinished rows stay under the reply, with no heading.
    rerender(list(undefined))
    expect(screen.queryByRole('region', { name: 'Still working after this reply' })).toBeNull()
    expect(labels(document)).toEqual(['Review: Spec review, Working', ...retained])
    // A turn stopped before it wrote any reply has no reply for the heading to follow, so its agents get no rows.
    const asked = turns.slice(0, 1)
    rerender(<DelegationWorldProvider world={world(vi.fn(), threads)}>
      <MessageList messages={asked} provider="Claude Code" running={false} placement={placeActivities(asked, asked, [])} context={context}
        backgroundWork={stillWorkingAgents(agents, true)} /></DelegationWorldProvider>)
    expect(screen.queryByRole('region', { name: 'Still working after this reply' })).toBeNull()
    expect(labels(document)).toEqual([])
    // Commands alone, or a thread whose ornament is held back, give no rows at all.
    expect(stillWorkingAgents([{ id: crypto.randomUUID(), type: 'command', label: 'npm run watch' }], true)).toBeUndefined()
    expect(stillWorkingAgents(agents, false)).toBeUndefined()
    expect(stillWorkingAgents(undefined, true)).toBeUndefined()
    const open = { status: 'idle' as const, requests: [] as AgentThread['requests'] }
    expect(threadOrnamentAllowed(open, true)).toBe(true)
    expect(threadOrnamentAllowed(open, false)).toBe(false)
    expect(threadOrnamentAllowed({ ...open, status: 'error' }, true)).toBe(false)
    expect(threadOrnamentAllowed({ ...open, archivedAt: at(1) }, true)).toBe(false)
    expect(threadOrnamentAllowed({ ...open, requests: [{ id: 'q', kind: 'question', text: 'Which?', options: [] }] }, true)).toBe(false)
  })

  it('goes in a wake-up\'s turn when the call was made there, and last when its turn is not shown unless it is older than what is', () => {
    // A call in a wake-up's turn keeps the user's message as its budget's root, and its row goes in the wake-up's turn.
    const woken = view({ rootUserMessageId: 'ask', anchorMessageId: 'later' })
    const missing = view({ anchorMessageId: 'elsewhere', createdAt: at(5) })
    const older = view({ anchorMessageId: 'elsewhere', createdAt: at(60) })
    const byTurn = delegationsByTurn([view({ anchorMessageId: 'ask' }), woken, missing, older], messages)
    expect(byTurn.get('later')).toEqual([woken])
    expect([...byTurn.keys()]).toEqual(['ask', 'later', ''])
    expect(byTurn.get('')).toEqual([missing])
  })
})

describe('the words of delegated work', () => {
  const asking = (kind: 'permission' | 'question', command?: string): AgentThread['requests'][number] =>
    ({ id: kind, kind, text: 'Allow?', options: [], ...command ? { context: { command } } : {} })
  const open = { requests: [] as AgentThread['requests'] }

  it('names each state, and what a waiting thread waits on, permission ahead of question', () => {
    const cases: [DelegationView, 'review' | 'muse-review' | 'work', boolean, string, string][] = [
      [view({ waiting: true }), 'review', false, 'starting', 'Starting'],
      [view({ wait: { seconds: 0, startedAt: at(4) } }), 'work', false, 'working', 'Working'],
      [view({ wait: { seconds: 0, startedAt: at(4) } }), 'work', true, 'needs-you', 'Needs you'],
      [view({ outcome: 'background' }), 'work', true, 'needs-you', 'Needs you'],
      [view({ outcome: 'background' }), 'work', false, 'background', 'Background work'],
      [view({ outcome: 'answered', outcomeAt: at(1) }), 'work', false, 'answered', 'Answered'],
      [view({ outcome: 'answered', outcomeAt: at(1) }), 'muse-review', false, 'returned', 'Returned'],
      [view({ outcome: 'failed' }), 'work', true, 'failed', 'Failed'],
      [view({ outcome: 'stopped' }), 'work', false, 'stopped', 'Stopped'],
      [view({ outcome: 'paused' }), 'work', false, 'paused', 'Paused'],
      [view({ outcome: 'unknown' }), 'work', false, 'unknown', 'Unknown'],
      [refusedView(), 'work', false, 'refused', 'Refused'],
    ]
    for (const [delegation, kind, waits, id, word] of cases) expect(delegatedState(delegation, kind, waits), `${delegation.outcome} ${kind} ${waits}`).toEqual({ id, word })
    expect(delegatedKind('code-review', 'muse')).toBe('muse-review')
    expect(delegatedKind('code-review', 'codex')).toBe('review')
    expect(delegatedKind('code-review', undefined)).toBe('review')
    expect(delegatedKind('ui', 'muse')).toBe('work')
    const working = view({ wait: { seconds: 0, startedAt: at(4) } })
    const both = { requests: [asking('question'), asking('permission', 'npm run design:capture')] }
    expect(pendingRequestOf(working, both)?.kind).toBe('permission')
    expect(pendingRequestOf(view({ outcome: 'answered' }), both)).toBeUndefined()
    expect(pendingRequestOf(working, { ...both, archivedAt: at(1) })).toBeUndefined()
    expect(delegatedLine(working, 'needs-you', NOW, asking('permission', 'npm run design:capture'))).toBe('Waiting for your permission: npm run design:capture. Answer it below.')
    expect(delegatedLine(working, 'needs-you', NOW, asking('question'))).toBe('Waiting for your answer to its question. Answer it below.')
    const answered = view({ outcome: 'answered', outcomeAt: at(1), wait: { seconds: 300, startedAt: at(2) } })
    expect(delegatedLine(answered, 'returned', NOW, undefined)).toBe('Answered in 1 min, while this thread waited for it. Open it to read what it found.')
    // A thread the window no longer lists cannot be opened, so the line does not say to open it.
    expect(delegatedLine(answered, 'returned', NOW, undefined, false)).toBe('Answered in 1 min, while this thread waited for it.')
  })

  it('sums a turn up: started work by kind, then what needs you, failed, is unknown or was refused', () => {
    const muse = { providerId: 'muse' as const, ...open }, codex = { providerId: 'codex' as const, ...open }
    const waiting = { providerId: 'claude' as const, requests: [asking('question')] }
    const threads: Record<string, typeof muse | typeof codex | typeof waiting> = { a: muse, b: muse, c: codex, d: waiting, e: codex }
    const of = (delegation: DelegationView) => delegation.thread === undefined ? undefined : threads[delegation.thread]
    expect(delegatedSummary([refusedView()], of)).toBe('1 refused')
    expect(delegatedSummary([view({ thread: 'a' }), view({ thread: 'b' })], of)).toBe('2 Muse reviews')
    expect(delegatedSummary([view({ thread: 'c', outcome: 'unknown' }), view({ thread: 'd', work: 'ui', outcome: 'background' }), view({ thread: 'e', work: 'building', outcome: 'failed' }), refusedView()], of))
      .toBe('2 delegated threads · 1 review · 1 needs you · 1 failed · 1 unknown · 1 refused')
    expect(delegatedSummary([], of)).toBe('')
  })
})

describe('the window\'s read of delegations', () => {
  it('asks main once for a shown thread, and again only when main names it', async () => {
    const { fake, change } = bridge({ [PARENT]: [view()] })
    const store = new DelegationStore(() => fake)
    const heard = vi.fn()
    const stop = store.subscribe(PARENT, heard)
    expect(fake.reads).toEqual([])
    store.want(PARENT); store.want(PARENT)
    await waitFor(() => expect(store.delegations(PARENT).made).toHaveLength(1))
    expect(fake.reads).toEqual([PARENT])
    change(['another-thread'])
    expect(fake.reads).toEqual([PARENT])
    change([PARENT]); change([PARENT])
    await waitFor(() => expect(fake.reads).toEqual([PARENT, PARENT, PARENT]))
    expect(heard).toHaveBeenCalled()
    stop()
    change([PARENT])
    expect(fake.reads).toHaveLength(3)
    expect(store.delegations(PARENT)).toEqual({ made: [], received: [] })
  })
})

describe('the delegating and the delegated thread\'s panes', () => {
  function stateWith(active: string): AgentState {
    const state = delegatingState()
    state.activeThreadId = active
    return state
  }

  it.each([false, true])('Stop still names and stops delegated work; only the full composer explains it (quiet: %s)', async quiet => {
    owl(true, quiet)
    const reads = bridge({ [PARENT]: [view({ rootUserMessageId: 'visual-gate-1', wait: { seconds: 300, startedAt: at(4) }, waiting: true })] })
    vi.stubGlobal('sotto', { delegations: reads.fake })
    const live = mount(stateWith(PARENT))
    const stop = screen.getByRole('button', { name: 'Stop agent and the 2 threads it delegated that are working' })
    expect(screen.queryByText('Stop also stops the 2 threads it delegated that are working.') !== null).toBe(!quiet)
    fireEvent.click(stop)
    expect(live.command).toHaveBeenCalledWith({ type: 'interrupt', threadId: PARENT })
    // The pane read its delegations once, and draws the row in the turn it answers.
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Review: Review the gate fix, Working' })).toBeInTheDocument())
    expect(reads.fake.reads).toEqual([PARENT])
    await act(async () => { reads.views[PARENT] = [view({ outcome: 'answered', outcomeAt: at(1), wait: { seconds: 300, startedAt: at(4) } })]; reads.change([PARENT]) })
    await waitFor(() => expect(document.querySelector('.delegated-work__row')).toBeNull())
  })

  it.each([false, true])('a delegated thread keeps its parent link and send warning (quiet: %s)', async quiet => {
    owl(true, quiet)
    // The delegated thread reads the briefs it was sent with its own delegations, not its parent's list.
    const reads = bridge({}, { [CHILD]: [view({ outcome: 'working' })] })
    vi.stubGlobal('sotto', { delegations: reads.fake })
    const state = stateWith(CHILD)
    // The check it delegated in turn has finished, so its own Stop stops it alone.
    state.host.threads.find(thread => thread.id === GRANDCHILD)!.status = 'idle'
    const live = mount(state)
    const by = await waitFor(() => { const element = document.querySelector('.delegated-by'); expect(element).not.toBeNull(); return element as HTMLElement })
    expect(by).toHaveTextContent('Delegated by Visual gate flake')
    await waitFor(() => expect(by.querySelector('.delegation-outcome')).toHaveTextContent('Working'))
    await waitFor(() => expect(document.querySelector('.thread-message[data-from="delegation"] header')).toHaveTextContent('Visual gate flakedelegated'))
    expect(screen.getByText('If you send here, Visual gate flake sends nothing more until your turn ends.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop agent' })).toBeInTheDocument()
    expect(reads.fake.reads).toEqual([CHILD])
    fireEvent.click(within(by).getByRole('button', { name: 'Open Visual gate flake, the thread that delegated to this one' }))
    expect(live.command).toHaveBeenCalledWith({ type: 'select-thread', threadId: PARENT })
  })

  it('a delegated thread says nothing under its composer once done, and the pause only while the user\'s own turn runs', async () => {
    owl(true)
    const reads = bridge({}, { [CHILD]: [view({ outcome: 'answered', outcomeAt: at(2) })] })
    vi.stubGlobal('sotto', { delegations: reads.fake })
    const state = stateWith(CHILD)
    const child = state.host.threads.find(thread => thread.id === CHILD)!
    child.status = 'idle'
    state.host.threads.find(thread => thread.id === GRANDCHILD)!.status = 'idle'
    const live = mount(state)
    await waitFor(() => expect(document.querySelector('.delegated-by .delegation-outcome')).toHaveTextContent('Answered'))
    expect(document.querySelector('.delegation-note')).toBeNull()
    // The user sends their own message there: while its turn runs, the thread that delegated waits it out.
    const onChild = (patch: (thread: AgentThread) => Partial<AgentThread>): void => {
      act(() => { live.publish({ host: { ...live.state.host, threads: live.state.host.threads.map(thread => thread.id === CHILD ? { ...thread, ...patch(thread) } : thread) } }) })
    }
    onChild(thread => ({ status: 'running', messages: [...thread.messages, { id: 'gate-review-mine', role: 'user', text: 'Also check the light theme.', createdAt: at(1) }] }))
    await waitFor(() => expect(document.querySelector('.delegation-note')).toHaveTextContent('Your turn is running. Visual gate flake sends nothing here until it ends.'))
    // Its turn ends: nothing holds either thread back, and the line goes.
    onChild(() => ({ status: 'idle' }))
    await waitFor(() => expect(document.querySelector('.delegation-note')).toBeNull())
  })

  it('stable shows none of it and asks main nothing', () => {
    owl(false)
    const reads = bridge({ [PARENT]: [view()] })
    vi.stubGlobal('sotto', { delegations: reads.fake })
    mount(stateWith(PARENT))
    expect(screen.getByRole('button', { name: 'Stop agent' })).toBeInTheDocument()
    expect(document.querySelector('.delegated-work, .delegated-by, .delegation-note')).toBeNull()
    expect(reads.fake.reads).toEqual([])
    expect(reads.listening()).toBe(0)
  })
})
