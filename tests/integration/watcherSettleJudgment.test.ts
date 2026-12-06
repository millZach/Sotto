// @vitest-environment node
// Watcher decides when a watched thread is finished (October 29, 2026). Sotto never settles one by itself; settle_thread
// refuses what Sotto can see is unfinished, and while Settle without asking is off, a settle the user has not agreed to.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WatcherService } from '../../src/main/agents/watcher'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import { toldAtStart } from '../../src/main/agents/babysitNews'
import { GitHubRateLimited } from '../../src/main/agents/git/github'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentThread } from '../../src/shared/agents'
import { workspaceFixture } from '../fixtures/workspaceFixture'
import { agentControlFixture } from '../fixtures/agentControlFixture'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function fixture(on = true, babysittingRetired = false, pullRequestState?: (url: string) => Promise<{ state: 'open' | 'closed' | 'merged'; headRefName: string; headRefOid: string | null }>, crossMachine = false) {
  const workspace = await workspaceFixture()
  cleanups.push(workspace.remove)
  const f = await agentControlFixture({ directory: workspace.root, host: workspace.host, credentialOptions: { mode: 'unavailable' },
    control: { watcherEnabled: true, historyEnabled: () => true } })
  const setting = { on }
  const service = new WatcherService({ directory: f.root, host: workspace.host, control: f.control, historyEnabled: () => true,
    ordinaryBatch: { quietMs: 50, maxMs: 200 }, settleWithoutAsking: () => setting.on, settledLookAfterMs: 0, ...crossMachine ? { crossMachine: true } : {}, ...babysittingRetired ? { babysittingRetired } : {}, ...pullRequestState ? { pullRequestState } : {} })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); f.control.dispose(); await f.control.closed(); await workspace.stop() })
  await f.control.start(); await f.control.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  const model = f.control.watcherSnapshot().models.find(item => item.providerId === 'codex')!
  const project = f.control.watcherSnapshot().projects.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const watcherId = service.state().current!.target.threadId
  const native = (threadId: string): AgentThread => workspace.adapters.codex.state.threads.find(thread => thread.id === workspace.registry.byThread(threadId)!.sessionId)!
  const emit = async () => { workspace.adapters.codex.emit(); await f.control.commandShell({ type: 'refresh', provider: 'codex' }) }
  const endTurn = async (threadId: string) => {
    const thread = native(threadId)
    thread.messages.push({ id: randomUUID(), role: 'assistant', text: 'Synthetic reply', createdAt: new Date().toISOString() })
    thread.lastTurn = { id: thread.messages.findLast(message => message.role === 'user')?.id ?? randomUUID(), status: 'completed' }
    thread.status = 'idle'
    await emit()
  }
  /** A thread the user started and sent one turn, handed to Watcher with Watch. */
  const watched = async () => {
    const threadId = randomUUID()
    expect((await f.control.commandShell({ type: 'create-thread', threadId, projectId: project.id, modelId: model.id,
      title: 'Synthetic worker', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
    expect((await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Synthetic work' })).error).toBeNull()
    const target = { hostId: f.control.hostId()!, threadId }
    expect(await service.watchThread({ target })).toMatchObject({ status: 'ok' })
    return target
  }
  const thread = (threadId: string) => f.control.watcherSnapshot().threads.find(item => item.id === threadId)!
  const settled = (threadId: string) => Boolean(thread(threadId).workspaceSettledAt)
  const watching = (threadId: string) => (f.control.watcherRecords.copy().watches ?? []).some(watch => watch.target.threadId === threadId)
  /** Watcher is told the thread's news in a turn of its own: that turn starts, and then ends. */
  const watcherHears = async () => {
    await vi.waitFor(() => expect(native(watcherId).status).toBe('running'), { timeout: 15_000 })
    await endTurn(watcherId)
  }
  /** The user's own message to Watcher, which opens the request settle_thread names. */
  const request = async () => {
    const before = service.state().requests.length
    expect((await f.control.commandShell({ type: 'manual-send', threadId: watcherId, draftId: randomUUID(), text: 'Synthetic Watcher user request' })).error).toBeNull()
    // Watcher records the request once it sees the message, which on a busy machine is after the send returns.
    await vi.waitFor(() => expect(service.state().requests.length).toBeGreaterThan(before), { timeout: 15_000 })
    return service.state().requests.at(-1)!.id
  }
  const settle = async (requestId: string, target: { hostId: string; threadId: string }, extra: Record<string, unknown> = {}) =>
    (await tools.call(watcherId, 'settle_thread', { requestId, retryKey: randomUUID(), target, ...extra })).structuredContent as { status: string; code?: string; message?: string }
  const links = workspace.host as unknown as { linkPullRequestRecord(threadId: string, pullRequest: { number: number; url: string; title: string; state: string }, source: string): unknown }
  /** The branch's own pull request on the thread's record, as a Git read left it. */
  const branchRead = async (threadId: string, pullRequest: { url: string; number: number; title: string; state: 'open' | 'closed' | 'merged'; draft: boolean }) => {
    const stored = workspace.host as unknown as { threadById(id: string): AgentThread | undefined; touched(thread: AgentThread): AgentThread }
    const current = stored.threadById(threadId)!
    stored.touched(current).worktree = { mode: 'shared', status: 'ready', path: workspace.root, repositoryRoot: workspace.root, branch: 'fix/synthetic', baseCommit: 'fixture', git: { isRepository: true, branch: 'fix/synthetic', upstream: 'origin/fix/synthetic', hasRemote: true,
      defaultBranch: 'main', isDefaultBranch: false, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0, aheadOfDefault: 1, pullRequest, fetchedAt: null, readAt: new Date().toISOString() } } as AgentThread['worktree']
    await emit()
  }
  return { ...f, workspace, service, tools, setting, native, emit, endTurn, watched, thread, settled, watching, watcherHears, watcherId, request, settle, links, branchRead }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
/** Sotto starts again over the same coordinator: a new Watcher reads its saved record and told news back. */
async function restarted(f: Fixture): Promise<WatcherService> {
  f.service.close(); await f.tools.close()
  const again = new WatcherService({ directory: f.root, host: f.workspace.host, control: f.control, historyEnabled: () => true, ordinaryBatch: { quietMs: 50, maxMs: 200 }, settledLookAfterMs: 0 })
  const tools = new WatcherToolServer(again)
  f.workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { again.close(); await tools.close() })
  await again.recover()
  return again
}
/** Waits for the next settle look of `service` to run to its end, so a test knows it looked. */
async function nextSettleLook(service: WatcherService, emit: () => Promise<void>): Promise<void> {
  const looks = vi.spyOn(service as unknown as { endSettledWatches(): Promise<void> }, 'endSettledWatches')
  try {
    await emit()
    await vi.waitFor(() => expect(looks).toHaveBeenCalled(), { timeout: 15_000 })
    await looks.mock.results.at(-1)!.value
  } finally { looks.mockRestore() }
}

it('never settles a finished watched thread by itself, whatever the setting says', async () => {
  const f = await fixture(), target = await f.watched()
  await f.endTurn(target.threadId)
  // Done by every fact Sotto can see, and Watcher has heard so and rests: still Watcher's to judge.
  await f.watcherHears()
  f.service.settingsChanged()
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(f.settled(target.threadId)).toBe(false)
  expect(f.watching(target.threadId)).toBe(true)
})

it('settles without asking while the setting is on, and stops watching what it settled', async () => {
  const f = await fixture(), target = await f.watched()
  const requestId = await f.request()
  await f.endTurn(target.threadId)
  // The look that ends a settled thread's watch runs at once here, and waits for this settle to finish first.
  expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
  expect(f.settled(target.threadId)).toBe(true)
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false))
})

it('refuses a settle the user has not agreed to while the setting is off, and takes one they agreed to', async () => {
  const f = await fixture(false), target = await f.watched()
  const requestId = await f.request()
  await f.endTurn(target.threadId)
  const refused = await f.settle(requestId, target)
  expect(refused).toMatchObject({ status: 'refused', code: 'ASK_USER_FIRST' })
  expect(refused.message).toContain('ask_user')
  expect(f.settled(target.threadId)).toBe(false)
  // userAgreed is true or absent: anything else is refused as the schema refuses any wrong argument.
  expect(await f.settle(requestId, target, { userAgreed: false })).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' })
  expect(await f.settle(requestId, target, { userAgreed: true })).toMatchObject({ status: 'ok' })
  expect(f.settled(target.threadId)).toBe(true)
  // The agreement is this computer's alone: the operation it recorded is the call without it.
  const operation = f.control.watcherRecords.copy().operations.findLast(item => item.action === 'settle')!
  expect(JSON.stringify(operation)).not.toContain('userAgreed')
})

it('says in read_state whether Watcher may settle without asking, and lists no pending settles', async () => {
  const f = await fixture()
  const read = async () => (await f.tools.call(f.watcherId, 'read_state', {})).structuredContent as Record<string, unknown>
  expect(await read()).toMatchObject({ settleWithoutAsking: true })
  f.setting.on = false
  const off = await read()
  expect(off).toMatchObject({ settleWithoutAsking: false })
  expect(off).not.toHaveProperty('pendingSettles')
})

it.each(['merged', 'closed'] as const)('without a GitHub reader, refuses recorded open and settles recorded %s without a stale-read retry loop', async state => {
  const f = await fixture(), target = await f.watched()
  const pullRequest = { url: 'https://github.com/example/synthetic/pull/7', number: 7, title: 'Synthetic change', state: 'open' }
  f.links.linkPullRequestRecord(target.threadId, pullRequest, 'agent')
  const requestId = await f.request()
  await f.endTurn(target.threadId)
  // Agreeing does not lift what Sotto can see: an open pull request holds the settle either way.
  const refused = await f.settle(requestId, target, { userAgreed: true })
  expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: false })
  expect(refused.message).toContain(pullRequest.url)
  expect(refused.message).toContain(target.threadId)
  expect(refused.message).toContain('Wait for it to merge or close')
  expect(refused.message).not.toMatch(/stale-open|Read it again|Try again/)
  expect(await f.settle(requestId, target)).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: false })
  expect(f.settled(target.threadId)).toBe(false)
  f.links.linkPullRequestRecord(target.threadId, { ...pullRequest, state }, 'agent')
  await f.emit()
  expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
})

it('refuses to settle a thread that babysits a pull request it never linked, until Restart stopped threads retires babysitting', async () => {
  for (const retired of [false, true]) {
    const f = await fixture(true, retired), target = await f.watched(), requestId = await f.request()
    // Babysitting is Sotto's own record on the thread; one started on a pull request another agent opened is no link.
    const startedAt = new Date().toISOString()
    await f.workspace.host.changeBabysitting(target.threadId, () => [{ url: 'https://github.com/example/synthetic/pull/9', number: 9,
      startedBy: 'agent', startedAt, told: toldAtStart(startedAt) }])
    await f.endTurn(target.threadId)
    expect(await f.settle(requestId, target)).toMatchObject(retired ? { status: 'ok' } : { status: 'refused', code: 'THREAD_BUSY' })
  }
})

it('refuses to settle a thread while a thread it delegated to has an open pull request', async () => {
  const f = await fixture(), parent = await f.watched(), child = await f.watched(), requestId = await f.request()
  await f.workspace.host.setDelegatedBy(child.threadId, parent.threadId)
  expect(await f.service.unwatchThread({ target: child }, undefined, 'watcher')).toMatchObject({ status: 'ok' })
  const pullRequest = { url: 'https://github.com/example/synthetic/pull/11', number: 11, title: 'Synthetic delegated change', state: 'open' }
  f.links.linkPullRequestRecord(child.threadId, pullRequest, 'agent')
  await f.endTurn(child.threadId); await f.endTurn(parent.threadId)
  await vi.waitFor(() => expect(f.thread(child.threadId).delegatedBy).toBe(parent.threadId))
  expect(await f.settle(requestId, parent)).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
  f.links.linkPullRequestRecord(child.threadId, { ...pullRequest, state: 'closed' }, 'agent')
  await f.emit()
  expect(await f.settle(requestId, parent)).toMatchObject({ status: 'ok' })
})

describe('a settle asks GitHub before an open pull request holds it (#2019)', () => {
  const url = 'https://github.com/example/synthetic/pull/2004'
  const pullRequest = { url, number: 2004, title: 'Synthetic change', state: 'open' as const, draft: false }
  const answer = (state: 'open' | 'closed' | 'merged') => ({ state, headRefName: 'fix/synthetic', headRefOid: 'a'.repeat(40) })

  it('settles a thread whose branch record still says open after its pull request merged, and brings the record up to date', async () => {
    const ask = vi.fn(async () => answer('merged'))
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    await f.branchRead(target.threadId, pullRequest)
    await f.endTurn(target.threadId)
    expect(f.thread(target.threadId).pullRequests ?? []).toEqual([])
    expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask).toHaveBeenCalledWith(url)
    await vi.waitFor(() => expect(f.thread(target.threadId).worktree?.git?.pullRequest?.state).toBe('merged'))
  })

  it('names a pull request GitHub confirms open distinctly from an unread or stale record', async () => {
    const ask = vi.fn(async () => answer('open'))
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    await f.branchRead(target.threadId, pullRequest)
    await f.endTurn(target.threadId)
    const refused = await f.settle(requestId, target)
    expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(refused.message).toContain('confirmed-open')
    expect(refused.message).toContain(url)
    expect(refused.message).toContain(target.threadId)
    expect(f.settled(target.threadId)).toBe(false)
  })

  it('refuses plainly while GitHub cannot be read, and settles once it can', async () => {
    const ask = vi.fn<(asked: string) => Promise<ReturnType<typeof answer>>>().mockRejectedValueOnce(new Error('gh is not signed in')).mockResolvedValue(answer('merged'))
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    f.links.linkPullRequestRecord(target.threadId, { ...pullRequest }, 'agent')
    await f.endTurn(target.threadId)
    const refused = await f.settle(requestId, target) as { status: string; code?: string; message?: string; retryable?: boolean }
    expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: true })
    expect(refused.message).toContain('unread pull request')
    expect(refused.message).toContain(url)
    expect(refused.message).not.toContain('confirmed-open')
    expect(refused.message).not.toContain('in a minute')
    expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
  })

  it('keeps GitHub’s one-hour rate-limit retry time in an unread refusal', async () => {
    const ask = vi.fn(async () => { throw new GitHubRateLimited(Date.now() + 60 * 60_000) })
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    f.links.linkPullRequestRecord(target.threadId, { ...pullRequest }, 'agent')
    await f.endTurn(target.threadId)
    const refused = await f.settle(requestId, target)
    expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: true })
    expect(refused.message).toContain('unread pull request')
    expect(refused.message).toContain('Try again in about an hour.')
    expect(refused.message).not.toContain('in a minute')
    expect(f.settled(target.threadId)).toBe(false)
  })

  it('asks once about a pull request that is both linked and the branch’s own, and lets one GitHub says closed through', async () => {
    const ask = vi.fn(async () => answer('closed'))
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    f.links.linkPullRequestRecord(target.threadId, { ...pullRequest }, 'agent')
    await f.branchRead(target.threadId, pullRequest)
    await f.endTurn(target.threadId)
    expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('tells Watcher of a merge it read even when another pull request refuses the settle, since the moved record leaves Watcher’s reads', async () => {
    const otherUrl = 'https://github.com/example/synthetic/pull/2006'
    const ask = vi.fn(async (asked: string) => answer(asked === otherUrl ? 'open' : 'merged'))
    const f = await fixture(true, false, ask), target = await f.watched(), requestId = await f.request()
    f.links.linkPullRequestRecord(target.threadId, { ...pullRequest, url: otherUrl, number: 2006 }, 'agent')
    await f.branchRead(target.threadId, pullRequest)
    await f.endTurn(target.threadId)
    const observed = vi.spyOn(f.service, 'pullRequestObserved')
    expect(await f.settle(requestId, target)).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(observed).toHaveBeenCalledTimes(1)
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ url, state: 'merged', availability: 'available' }))
    await vi.waitFor(() => expect(f.workspace.host.openPullRequestUrls(target.threadId)).toEqual([otherUrl]))
  })

  it('asks about a babysat pull request and a delegated thread’s too, and refuses on the one still open', async () => {
    const childUrl = 'https://github.com/example/synthetic/pull/2005'
    const ask = vi.fn(async (asked: string) => answer(asked === childUrl ? 'open' : 'merged'))
    const f = await fixture(true, false, ask), parent = await f.watched(), child = await f.watched(), requestId = await f.request()
    await f.workspace.host.setDelegatedBy(child.threadId, parent.threadId)
    expect(await f.service.unwatchThread({ target: child }, undefined, 'watcher')).toMatchObject({ status: 'ok' })
    const startedAt = new Date().toISOString()
    await f.workspace.host.changeBabysitting(parent.threadId, () => [{ url, number: 2004, startedBy: 'agent', startedAt, told: toldAtStart(startedAt) }])
    f.links.linkPullRequestRecord(child.threadId, { ...pullRequest, url: childUrl, number: 2005 }, 'agent')
    await f.endTurn(child.threadId); await f.endTurn(parent.threadId)
    await vi.waitFor(() => expect(f.thread(child.threadId).delegatedBy).toBe(parent.threadId))
    const refused = await f.settle(requestId, parent)
    expect(refused).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(refused.message).toContain(childUrl)
    expect(refused.message).toContain(`Delegated thread “Synthetic worker” (${child.threadId})`)
    ask.mockImplementation(async () => answer('merged'))
    expect(await f.settle(requestId, parent)).toMatchObject({ status: 'ok' })
  })
})

it.each(['request', 'background', 'unknown', 'monitor'] as const)('names the blocking descendant and exact %s field', async field => {
  const f = await fixture(), parent = await f.watched(), child = await f.watched(), requestId = await f.request()
  await f.workspace.host.setDelegatedBy(child.threadId, parent.threadId)
  await f.endTurn(child.threadId); await f.endTurn(parent.threadId)
  const current = f.thread(child.threadId)
  const snapshot = f.control.watcherSnapshot.bind(f.control)
  const fields: Partial<AgentThread> = field === 'request' ? { requests: [{ id: 'synthetic-card', kind: 'question', text: 'Synthetic question', options: [] }] }
    : field === 'background' ? { backgroundWork: [{ id: 'synthetic-task', type: 'command', label: 'Synthetic task', startedAt: new Date().toISOString() }] }
      : field === 'unknown' ? { subagentSummary: { total: 1, working: 0, completed: 0, failed: 0, interrupted: 0, unknown: 1 } }
        : { monitoring: [{ id: 'synthetic-monitor', label: 'Synthetic monitor' }] }
  // Keep the fixture's provider read real; put the field on the coordinator view at the check, as live adapters do.
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const read = snapshot()
    return { ...read, threads: read.threads.map(thread => thread.id === child.threadId ? { ...current, ...fields } : thread) }
  })
  const refused = await f.settle(requestId, parent)
  expect(refused).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  expect(refused.message).toContain(child.threadId)
  expect(refused.message).toContain(field === 'request' ? 'requests[synthetic-card].kind=question' : field === 'background' ? 'backgroundWork[synthetic-task]'
    : field === 'unknown' ? 'subagentSummary.unknown=1' : 'monitoring[synthetic-monitor]')
})

it('stops watching a thread the user settles, and restoring it does not watch it again (October 28, 2026)', async () => {
  const f = await fixture(false), target = await f.watched()
  await f.endTurn(target.threadId)
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  // Not the user's Stop watching: Watcher may watch it again when the user asks, without the user handing it back.
  expect(f.control.watcherRecords.copy().userUnwatches ?? []).toEqual([])
  expect((await f.control.commandShell({ type: 'restore-thread', threadId: target.threadId })).error).toBeNull()
  await f.emit(); await new Promise(resolve => setTimeout(resolve, 100))
  expect(f.watching(target.threadId)).toBe(false)
})

// December 5, 2026: the user settled two watched threads, one with its pull request still open. Their watches ended without
// a word, the READY TO MERGE left the merge train, and Watcher's next send was refused as if someone had unwatched them.
it('tells Watcher when the user’s settle ends a watch, naming the open pull request that left the merge train', async () => {
  const f = await fixture(false), target = await f.watched()
  f.links.linkPullRequestRecord(target.threadId, { url: 'https://github.com/example/synthetic/pull/7', number: 7, title: 'Synthetic change', state: 'open' }, 'agent')
  await f.endTurn(target.threadId)
  await f.watcherHears()
  const told = vi.spyOn(f.control, 'deliverWakeUp')
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  // The open pull request wakes Watcher by itself.
  await vi.waitFor(() => expect(told.mock.calls.flatMap(([, news]) => 'events' in news ? news.events : []).find(event => event.kind === 'watch-ended'))
    .toMatchObject({ target, openPullRequests: [7], requestId: '00000000-0000-0000-0000-000000000000' }), { timeout: 15_000 })
  await f.watcherHears()
  // Its next automatic action says the thread was settled and how to take it back.
  const requestId = await f.request()
  const refused = (await f.tools.call(f.watcherId, 'send_to_thread', { requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Synthetic next step' })).structuredContent as { status: string; message?: string }
  expect(refused).toMatchObject({ status: 'refused' })
  expect(refused.message).toContain('This thread was settled, so its watch ended')
  expect(refused.message).toContain('watch_thread')
})

it('says nothing more of a watch Watcher’s own settle ended', async () => {
  const f = await fixture(), target = await f.watched()
  const requestId = await f.request()
  await f.endTurn(target.threadId)
  const ended = vi.spyOn(f.service.wakes, 'watchEndedEvent')
  expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
  // The look that ended the watch has finished: whatever it would tell, it has.
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false))
  await vi.waitFor(() => expect((f.service as unknown as { endingSettled: boolean }).endingSettled).toBe(false))
  expect(ended).not.toHaveBeenCalled()
  expect(f.service.wakes.news().some(event => event.kind === 'watch-ended')).toBe(false)
})

// SBB-2994-N2: Watcher's settle is timed by this computer's clock and the thread's settle by its host's. A host whose clock
// ran behind put the thread's settle before Watcher's, and Watcher was told its own settle as the user's.
it('says nothing of Watcher’s own settle when the thread’s host clock runs behind', async () => {
  const f = await fixture(), target = await f.watched()
  const requestId = await f.request()
  await f.endTurn(target.threadId)
  const watchedAt = Date.parse(f.control.watcherRecords.copy().watches!.find(watch => watch.target.threadId === target.threadId)!.createdAt)
  const snapshot = f.control.watcherSnapshot.bind(f.control)
  // The host says the thread was settled a moment after the watch began: before this computer's time for Watcher's settle.
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const read = snapshot()
    return { ...read, threads: read.threads.map(thread => thread.id === target.threadId && thread.workspaceSettledAt ? { ...thread, workspaceSettledAt: new Date(watchedAt + 1).toISOString() } : thread) }
  })
  const ended = vi.spyOn(f.service.wakes, 'watchEndedEvent')
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(await f.settle(requestId, target)).toMatchObject({ status: 'ok' })
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false))
  await vi.waitFor(() => expect((f.service as unknown as { endingSettled: boolean }).endingSettled).toBe(false))
  expect(ended).not.toHaveBeenCalled()
})

// SBB-2996-N2: a settle of Watcher's made well after the user's own settle of a thread, as one seen late from a paired
// host, is not the settle that ended the watch, so the user's settle is still news.
it('still tells Watcher of the user’s settle when its own settle came well after it', async () => {
  const f = await fixture(), other = await f.watched(), target = await f.watched()
  const requestId = await f.request()
  await f.endTurn(other.threadId); await f.endTurn(target.threadId)
  expect(await f.settle(requestId, other)).toMatchObject({ status: 'ok' })
  await vi.waitFor(() => expect(f.watching(other.threadId)).toBe(false))
  // Watcher's settle of this thread, accepted ten minutes after the user's below: more than any clock's slack.
  await f.control.watcherRecords.update(record => {
    const settle = record.operations.findLast(operation => operation.action === 'settle')!
    record.operations.push({ ...structuredClone(settle), id: randomUUID(), retryKey: randomUUID(), target, createdAt: new Date(Date.now() + 10 * 60_000).toISOString() })
  })
  const ended = vi.spyOn(f.service.wakes, 'watchEndedEvent')
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  expect(ended).toHaveBeenCalledWith(expect.any(String), target, [])
})

// SBB-2994-N1: the record was saved without the watch while its news waited in memory, so a quit before the news went
// lost it for good: nothing observes a watch that is gone.
it('saves a watch’s end with the told news, so Watcher still hears it after a restart', async () => {
  const f = await fixture(false), target = await f.watched()
  await f.endTurn(target.threadId)
  await f.watcherHears()
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  // No pull request is open, so it rides: nothing has told Watcher yet, and it is on disk.
  const saved = async () => (JSON.parse(await readFile(join(f.root, 'watcher-told.json'), 'utf8')) as { events: { kind: string; target: { threadId: string } }[] }).events
  await vi.waitFor(async () => expect((await saved()).filter(event => event.kind === 'watch-ended').map(event => event.target.threadId)).toEqual([target.threadId]))
  const again = await restarted(f)
  expect(again.wakes.news().filter(event => event.kind === 'watch-ended').map(event => event.target)).toEqual([target])
  // A send whose result is unknown tells it again, so it stays saved until that one is told.
  const ended = again.wakes.news().filter(event => event.kind === 'watch-ended')
  again.wakeUpSettled(ended, 'unknown')
  await new Promise(resolve => setTimeout(resolve, 50))
  expect((await saved()).filter(event => event.kind === 'watch-ended')).toHaveLength(1)
  // Told, it leaves the file.
  again.wakeUpSettled(ended, 'told')
  await vi.waitFor(async () => expect((await saved()).some(event => event.kind === 'watch-ended')).toBe(false))
})

// SBB-2996-L1: a quit between remembering a watch's end as told and removing its saved copy left the copy for good; once
// its ID aged out of the told list, a restart told it again.
it('removes at restart the saved copy of a watch’s end already told', async () => {
  const f = await fixture(false), target = await f.watched()
  await f.endTurn(target.threadId)
  await f.watcherHears()
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  const saved = async () => (JSON.parse(await readFile(join(f.root, 'watcher-told.json'), 'utf8')) as { events: { id: string; kind: string }[] }).events.filter(event => event.kind === 'watch-ended')
  await vi.waitFor(async () => expect(await saved()).toHaveLength(1))
  const [ended] = await saved()
  // Told and remembered, and Sotto quit before the copy went.
  await f.control.watcherRecords.update(record => { record.wakeEventIds = [...record.wakeEventIds ?? [], ended!.id] })
  const again = await restarted(f)
  await vi.waitFor(async () => expect(await saved()).toEqual([]))
  expect(again.wakes.news().some(event => event.kind === 'watch-ended')).toBe(false)
})

// The invariant behind December 5, 2026 (#2994): Sotto's own background work never ends a watch on a thread whose pull
// request is still open without telling Watcher. Refreshes, a reconnect that lists no threads for a moment and a restart
// leave the watch and its READY TO MERGE alone; only the user's settle ends it, and Watcher hears that it did.
it('never ends a watch on a thread with an open pull request silently, through refreshes, a reconnect and a restart', async () => {
  const f = await fixture(false), target = await f.watched()
  f.links.linkPullRequestRecord(target.threadId, { url: 'https://github.com/example/synthetic/pull/7', number: 7, title: 'Synthetic change', state: 'open' }, 'agent')
  await f.endTurn(target.threadId)
  await f.service.threadReady(target, { pullRequest: 'https://github.com/example/synthetic/pull/7', head: 'a'.repeat(40) })
  const fenced = () => (f.control.watcherRecords.copy().watchFences ?? []).some(fence => fence.target?.threadId === target.threadId)
  const intact = () => {
    expect(f.watching(target.threadId)).toBe(true)
    expect(fenced()).toBe(false)
    expect(f.control.watcherRecords.copy().readyPullRequests?.map(item => item.target.threadId)).toEqual([target.threadId])
  }
  for (let refresh = 0; refresh < 3; refresh++) await nextSettleLook(f.service, f.emit)
  intact()
  // A reconnect: the provider is connecting and lists none of its threads for a moment. Its thread index answers from
  // that list, so only the connecting state keeps the look from reading the thread as gone.
  const snapshot = f.control.watcherSnapshot.bind(f.control)
  const connecting = vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const read = snapshot()
    return { ...read, threads: read.threads.filter(thread => thread.id !== target.threadId), providers: (read.providers ?? []).map(provider => ({ ...provider, connection: 'connecting' as const })) }
  })
  const realIndex = f.control.hostThreadsOf.bind(f.control)
  const index = vi.spyOn(f.control, 'hostThreadsOf').mockImplementation(() => {
    const real = realIndex(snapshot())!
    return new Proxy(real, { get: (view, name) => {
      if (name === 'thread') return (id: string) => id === target.threadId ? undefined : real.thread(id)
      const value = Reflect.get(view, name) as unknown
      return typeof value === 'function' ? (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(real, args) : value
    } })
  })
  await nextSettleLook(f.service, f.emit)
  connecting.mockRestore(); index.mockRestore()
  await nextSettleLook(f.service, f.emit)
  intact()
  // A restart: the record is read back, and nothing is ended for it.
  const again = await restarted(f)
  await nextSettleLook(again, f.emit)
  intact()
  // Only the user's settle ends it, and Watcher hears so, with the pull request that left the merge train.
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(fenced()).toBe(true), { timeout: 15_000 })
  await vi.waitFor(() => expect(again.wakes.news().find(event => event.kind === 'watch-ended' && event.target.threadId === target.threadId))
    .toMatchObject({ openPullRequests: [7] }), { timeout: 15_000 })
})

// SBB-2996-L1: the saved copy of a watch's end went only with a hidden wake-up's outcome, so news dropped because the
// thread was watched again stayed on disk and a later restart told it.
it('forgets a saved watch’s end once the thread is watched again', async () => {
  const f = await fixture(false), target = await f.watched()
  await f.endTurn(target.threadId)
  await f.watcherHears()
  expect((await f.control.commandShell({ type: 'settle-thread', threadId: target.threadId })).error).toBeNull()
  await vi.waitFor(() => expect(f.watching(target.threadId)).toBe(false), { timeout: 15_000 })
  const saved = async () => (JSON.parse(await readFile(join(f.root, 'watcher-told.json'), 'utf8')) as { events: { kind: string }[] }).events.filter(event => event.kind === 'watch-ended')
  await vi.waitFor(async () => expect(await saved()).toHaveLength(1))
  expect((await f.control.commandShell({ type: 'restore-thread', threadId: target.threadId })).error).toBeNull()
  expect(await f.service.watchThread({ target })).toMatchObject({ status: 'ok' })
  f.service.wakes.observe()
  await vi.waitFor(async () => expect(await saved()).toEqual([]), { timeout: 15_000 })
  expect(f.service.wakes.news().some(event => event.kind === 'watch-ended')).toBe(false)
})

it('keeps the watch the user gives a thread that is already settled', async () => {
  const f = await fixture(false), threadId = randomUUID()
  const model = f.control.watcherSnapshot().models.find(item => item.providerId === 'codex')!, project = f.control.watcherSnapshot().projects.find(item => item.providerId === 'codex')!
  expect((await f.control.commandShell({ type: 'create-thread', threadId, projectId: project.id, modelId: model.id,
    title: 'Synthetic worker', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  expect((await f.control.commandShell({ type: 'settle-thread', threadId })).error).toBeNull()
  expect(await f.service.watchThread({ target: { hostId: f.control.hostId()!, threadId } })).toMatchObject({ status: 'ok' })
  await f.emit(); await new Promise(resolve => setTimeout(resolve, 100))
  expect(f.watching(threadId)).toBe(true)
})

// #2323: a Claude thread held for good by a roster row whose ending Sotto missed. Claude Code's live report of its own
// background work and monitors is what holds a Claude thread, and the refusal names each by its label; a Codex roster
// still holds a Codex thread.
it.each([
  ['a Claude thread with an unknown roster row and no live work', { providerId: 'claude', subagentSummary: { total: 3, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 1 } }, undefined],
  ['a Codex thread with an unknown roster row', { subagentSummary: { total: 3, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 1 } },
    'This thread still has background work: 1 agent still working or not known to have ended. Stop it explicitly before settling.'],
  ['a Claude thread with live background work and a monitor', { providerId: 'claude', subagentSummary: { total: 1, working: 0, completed: 0, failed: 0, interrupted: 0, unknown: 1 },
    backgroundWork: [{ id: 'synthetic-task', type: 'subagent', label: 'Synthetic audit', startedAt: new Date().toISOString() }], monitoring: [{ id: 'synthetic-monitor', label: 'Synthetic watch' }] },
    'This thread still has background work: 1 background task (“Synthetic audit”), 1 monitor (“Synthetic watch”). Stop it explicitly before settling.'],
] as const)('settles or names what holds %s', async (_, fields, refusal) => {
  const f = await fixture(), target = await f.watched(), requestId = await f.request()
  await f.endTurn(target.threadId)
  // The fixture's thread runs on the fake Codex; Claude is connected too so the thread read as Claude's is connected.
  await f.control.commandShell({ type: 'connect', provider: 'claude' })
  const snapshot = f.control.watcherSnapshot.bind(f.control)
  vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => {
    const read = snapshot()
    return { ...read, threads: read.threads.map(thread => thread.id === target.threadId ? { ...thread, ...fields } as AgentThread : thread) }
  })
  const result = await f.settle(requestId, target)
  if (refusal) expect(result).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING', message: refusal })
  else expect(result).toMatchObject({ status: 'ok' })
})

it('refuses settle_thread when a cross-machine delegated child on a paired host is still running (#1726)', async () => {
  const f = await fixture(true, false, undefined, true), parent = await f.watched(), requestId = await f.request()
  await f.endTurn(parent.threadId)
  const FORGE = '22222222-2222-4222-8222-222222222222'
  let childStatus: AgentThread['status'] = 'running'
  const remoteSnapshot = (): AgentHostSnapshot => ({
    ...EMPTY_AGENT_HOST,
    hostId: FORGE,
    name: 'forge',
    connected: true,
    models: [],
    projects: [{ id: 'proj', title: 'Sotto', path: '/srv/sotto' }],
    threads: [{
      id: 'forge-check',
      hostId: FORGE,
      projectId: 'proj',
      title: 'Verify Slice 20c on forge',
      modelId: 'codex:gpt',
      providerId: 'codex',
      status: childStatus,
      delegatedBy: `relay:desktop-a:${parent.threadId}`,
      requests: [],
      messages: [],
      clientConnected: true,
    } as AgentThread],
  })
  f.service.useRemoteHosts({
    hosts: () => [{
      hostId: FORGE, name: 'forge', clientId: 'desktop-a', facts: false, origins: false, control: true, reads: true,
      standingWatch: true, workSettled: true, outcomes: true, checks: false, muse: false, cursor: false, connected: true,
      permissionCeiling: 'full-access',
    }],
    snapshot: id => id === FORGE ? remoteSnapshot() : undefined,
    read: async () => ({
      status: 'ok',
      target: { hostId: FORGE, threadId: 'forge-check' },
      messages: [],
      waitsOn: [],
      activities: [],
      evidence: [],
      historyEpoch: 'epoch-1',
      firstPosition: null,
      lastPosition: null,
      nextPosition: null,
      truncated: false,
      earlierAvailable: false,
      observedAt: new Date().toISOString(),
    }),
    control: async () => ({ status: 'ok' }),
    subscribe: () => () => undefined,
  })
  // While the delegated thread on forge is running, Watcher refuses settle_thread on the laptop parent.
  const refused = await f.settle(requestId, parent)
  expect(refused).toMatchObject({ status: 'refused', code: 'BACKGROUND_WORK_RUNNING' })
  expect(refused.message).toContain('forge-check')
  expect(f.settled(parent.threadId)).toBe(false)
  // Once the remote delegated child finishes, settle_thread succeeds.
  childStatus = 'idle'
  expect(await f.settle(requestId, parent)).toMatchObject({ status: 'ok' })
  expect(f.settled(parent.threadId)).toBe(true)
})
