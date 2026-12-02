// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { EMPTY_AGENT_HOST, type AgentThread } from '../../../src/shared/agents'
import { watcherOverview, watcherObservationKey, WATCHER_GROUPS, WATCHER_QUIET_MS,
  type WatcherObservation } from '../../../src/shared/watcherOverview'
import { centerHostId, centerTime } from '../../fixtures/watcher'

const now = Date.parse(centerTime)
function thread(patch: Partial<AgentThread> = {}): AgentThread {
  return { id: 'worker', hostId: centerHostId, projectId: 'project', title: 'Worker', modelId: 'model', status: 'idle', messages: [], requests: [], ...patch }
}
const openPr = { number: 1, url: 'https://github.com/owner/repo/pull/1', title: 'PR', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: centerTime }
function project(patch: Partial<AgentThread>, observation?: Partial<WatcherObservation>) {
  const item = thread(patch)
  const state = { host: { ...EMPTY_AGENT_HOST, connected: true, threads: [item] } }
  const observations = observation ? new Map([[watcherObservationKey(item), { observedAt: centerTime, fresh: true, ...observation }]]) : new Map()
  const before = structuredClone(state)
  const row = watcherOverview(state, now, observations)[0]!
  expect(state).toEqual(before)
  return row
}

describe('Overview projection', () => {
  it('keeps display order separate from grouping precedence', () => {
    expect(WATCHER_GROUPS).toEqual(['Needs you', 'Ready for review', 'Working', 'Landing', 'Quiet', 'Idle'])
    const landing = { source: 'github' as const, observedAt: centerTime, fresh: true }
    expect(project({ status: 'running', pullRequests: [openPr], requests: [{ id: 'q', kind: 'question', text: 'Question', options: [] }] }, { landing }).group).toBe('Needs you')
    expect(project({ status: 'error', pullRequests: [openPr] }, { landing }).group).toBe('Needs you')
    expect(project({ pullRequests: [openPr] }, { landing }).group).toBe('Landing')
    expect(project({ status: 'running', pullRequests: [openPr] }).group).toBe('Ready for review')
    expect(project({ status: 'running' }).group).toBe('Working')
    expect(project({}).group).toBe('Idle')
  })
  it('shows a failed native turn while its thread stands in error, until a later turn or recovery replaces it', () => {
    expect(project({ status: 'error', lastTurn: { id: 't', status: 'failed' } }).group).toBe('Needs you')
    // At rest again, the failure has ended on its host and the sidebar reads Done: nothing is left to clear (ADR-0092,
    // December 1, 2026). Its row still carries the failed ring.
    expect(project({ status: 'idle', lastTurn: { id: 't', status: 'failed' } }).group).toBe('Idle')
    expect(project({ lastTurn: { id: 't2', status: 'completed' } }).group).toBe('Idle')
    expect(project({ lastTurn: { id: 't2', status: 'running' }, status: 'running' }).group).toBe('Working')
  })
  it('leaves a failure a client has shown or the user dismissed out of Needs you, wherever its host is (ADR-0092, December 1, 2026)', () => {
    const failure = { failureId: 'f-1' }
    expect(project({ status: 'error', ...failure }).group).toBe('Needs you')
    expect(project({ status: 'error', ...failure, failureSeen: true }).group).toBe('Idle')
    expect(project({ status: 'error', lastTurn: { id: 't', status: 'failed' }, ...failure, failureSeen: true }).group).toBe('Idle')
    // A paired host's thread, as forge's, reads the same mark its host published.
    expect(project({ status: 'error', hostId: 'forge', remoteHost: true, ...failure, failureSeen: true }).group).toBe('Idle')
    // It goes back to the group it would stand in without the failure.
    expect(project({ status: 'error', ...failure, failureSeen: true, pullRequests: [openPr] }).group).toBe('Ready for review')
    // A request is still the user's to answer, seen or not (ADR-0004).
    expect(project({ status: 'error', ...failure, failureSeen: true, requests: [{ id: 'q', kind: 'question', text: 'Question', options: [] }] }).group).toBe('Needs you')
    expect(project({ status: 'error', ...failure, failureSeen: true, requests: [{ id: 'p', kind: 'permission', text: 'Permission', options: [] }] }).group).toBe('Needs you')
  })
  it('uses confirmed live background work and monitoring, never assistant prose', () => {
    expect(project({ backgroundWork: [{ id: centerHostId, type: 'workflow', label: 'Task' }] }).group).toBe('Working')
    expect(project({ monitoring: [{ id: centerHostId, label: 'Watch' }] }).group).toBe('Working')
    expect(project({ messages: [{ id: 'm', role: 'assistant', text: 'Approved, merging and working forever', createdAt: centerTime }] }).group).toBe('Idle')
  })
  it('requires fresh progress and connection clocks for Quiet, including the exact threshold', () => {
    const old = new Date(now - WATCHER_QUIET_MS).toISOString()
    expect(project({ status: 'running' }, { connectedAt: old, lastProgressAt: old }).group).toBe('Quiet')
    expect(project({ status: 'running' }, { connectedAt: old, lastProgressAt: new Date(now - WATCHER_QUIET_MS + 1).toISOString() }).group).toBe('Working')
    expect(project({ status: 'running', updatedAt: old }, { connectedAt: centerTime, lastProgressAt: old }).group).toBe('Working')
    expect(project({ status: 'running', updatedAt: old }).group).toBe('Working')
    expect(project({ status: 'running' }, { lastProgressAt: old }).group).toBe('Working')
    expect(project({ status: 'running' }, { connectedAt: old, lastProgressAt: old, fresh: false }).group).toBe('Working')
  })
  it('marks a disconnected host stale without inventing failure or quietness', () => {
    const old = new Date(now - WATCHER_QUIET_MS).toISOString()
    const row = project({ status: 'running', clientConnected: false }, { connectedAt: old, lastProgressAt: old })
    expect(row).toMatchObject({ group: 'Working', available: false, freshness: 'stale', observedAt: centerTime })
    expect(project({ clientConnected: false, pullRequests: [openPr] }).group).toBe('Ready for review')
    expect(project({ clientConnected: false, status: 'error', lastTurn: { id: 't', status: 'failed' } }).group).toBe('Needs you')
  })
  it('does not treat stale, future or unavailable landing evidence as current', () => {
    for (const observation of [{ fresh: false, landing: { source: 'github' as const, observedAt: centerTime, fresh: true } },
      { landing: { source: 'github' as const, observedAt: centerTime, fresh: false } },
      { landing: { source: 'user-landing-action' as const, observedAt: new Date(now + 1).toISOString(), fresh: true } }]) {
      expect(project({ pullRequests: [openPr] }, observation).group).toBe('Ready for review')
    }
    expect(project({ clientConnected: false, pullRequests: [openPr] }, { landing: { source: 'github', observedAt: centerTime, fresh: true } }).group).toBe('Ready for review')
  })
  it('keeps settled and archived history reachable and excludes current/retired centers', () => {
    expect(project({ settledAt: centerTime, status: 'error' }).group).toBe('Idle')
    expect(project({ archivedAt: centerTime, status: 'running' }).group).toBe('Idle')
    expect(project({ workspaceSettledAt: centerTime }).group).toBe('Idle')
    // Workspace organization alone does not suppress requests that still need the user.
    expect(project({ workspaceSettledAt: centerTime, status: 'error', requests: [{ id: 'q', kind: 'question', text: 'Question', options: [] }] }).group).toBe('Needs you')
    expect(project({ workspaceSettledAt: centerTime, requests: [{ id: 'p', kind: 'permission', text: 'Permission', options: [] }] }).group).toBe('Needs you')
    const threads = [thread(), thread({ id: 'current', kind: 'watcher' }), thread({ id: 'old', kind: 'watcher-history' })]
    expect(watcherOverview({ host: { ...EMPTY_AGENT_HOST, connected: true, threads } }, now).map(row => row.thread.id)).toEqual(['worker'])
  })
  it('leaves an error or failed turn in a settled thread out of Needs you, and keeps it there for unsettled ones', () => {
    // As reported: a delegated Muse thread that answered its briefs, settled, and at rest in error, as builds before #1174
    // held a Muse thread whose model Muse had not confirmed. Nothing there waits on the user.
    const reported = { delegatedBy: 'delegator', workspaceSettledAt: centerTime, status: 'error' as const, lastTurn: { id: 't', status: 'completed' as const } }
    expect(project(reported).group).toBe('Idle')
    expect(project({ ...reported, status: 'idle', lastTurn: { id: 't', status: 'failed' } }).group).toBe('Idle')
    // Nor does it move to another group that settling already leaves.
    expect(project({ ...reported, pullRequests: [openPr] }, { landing: { source: 'github', observedAt: centerTime, fresh: true } }).group).toBe('Idle')
    expect(project({ ...reported, workspaceSettledAt: undefined }).group).toBe('Needs you')
    expect(project({ delegatedBy: 'delegator', status: 'error', lastTurn: { id: 't', status: 'failed' } }).group).toBe('Needs you')
    // A settled project settles its threads, on the project's own host only.
    const settledProject = { ...EMPTY_AGENT_HOST, connected: true, threads: [thread({ status: 'error' })],
      projects: [{ id: 'project', hostId: centerHostId, title: 'Project', path: '/project', workspaceSettledAt: centerTime }] }
    expect(watcherOverview({ host: settledProject }, now)[0]!.group).toBe('Idle')
    expect(watcherOverview({ host: { ...settledProject, projects: [{ ...settledProject.projects[0]!, hostId: 'other-host' }] } }, now)[0]!.group).toBe('Needs you')
  })
  it('never puts a prototype under Needs you on its own: the question card that links it does (ADR-0108, November 6, 2026)', () => {
    const prototypeReady = { source: 'reply:m-1', pages: [{ token: 'p'.repeat(32), kind: 'file' as const, name: 'x.html', start: 'x.html' }] }
    expect(project({ prototypeReady }).group).toBe('Idle')
    expect(project({ prototypeReady, pullRequests: [openPr] }).group).toBe('Ready for review')
    expect(project({ prototypeReady, status: 'running' }).group).toBe('Working')
    expect(project({ prototypeReady, requests: [{ id: 'q', kind: 'question', text: 'Which take?', options: [] }] }).group).toBe('Needs you')
  })
  it('qualifies identical IDs on different hosts and reads no user marks', () => {
    expect(watcherObservationKey(thread())).not.toBe(watcherObservationKey(thread({ hostId: '22222222-2222-4222-8222-222222222222' })))
    expect(project({ finishedUnread: true }).thread.finishedUnread).toBe(true)
    expect(project({}).freshness).toBe('unknown')
  })
})
