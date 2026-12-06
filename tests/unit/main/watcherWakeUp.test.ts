// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { EMPTY_AGENT_HOST, type AgentThread, type AgentHostSnapshot } from '../../../src/shared/agents'
import { WATCHER_AT_REST_AGAIN_MS, WATCHER_AT_REST_MS, WATCHER_QUIET_MS, watcherObservationKey, watcherOverview } from '../../../src/shared/watcherOverview'
import { WATCHER_BATCH_MAX_MS, WATCHER_BATCH_MS, WATCHER_NEWS_REPLY_CHARS, WATCHER_ORDINARY_BATCH_MAX_MS, WATCHER_ORDINARY_BATCH_MS, WATCHER_UNWATCHED_REQUEST_ID, type WatcherNews } from '../../../src/shared/watcherNews'
import type { WatcherRecord } from '../../../src/shared/watcher'
import { WatcherWakeUp, WAKE_UP_TRIES, WATCHER_OBSERVE_MS, WATCHER_WAKE_STALL_MS, WATCHER_WAKE_WATCH_MS, watcherDelegationOwners, type WatcherWakeDiagnostic, type WatcherWakeOptions } from '../../../src/main/agents/watcherWakeUp'
import { WatcherEvidenceStore, observationDigest } from '../../../src/main/agents/watcherEvidence'
import { RESTART_SUMMARY, foldWatcherEvents, foldWatcherNews, watcherNewsText, watcherPullRequestWords, watcherReplyBefore, watcherReplyStart, watcherWakeUpsAsShown, WATCHER_WAKE_UP_PROMPT } from '../../../src/main/agents/watcherNews'
import { RESUME_NOTE } from '../../../src/shared/restartResume'
import { watcherBriefTurnIsNewest, watcherLatestTurnMessageId, watcherNewestTurnReply, watcherNewestTurnSaidMore } from '../../../src/main/agents/watcherOutcomes'
import { queuedWakeUpText, wakeUpText, watcherNewsAsks, watcherWakeUpNote } from '../../../src/main/agents/wakeUp'
import type { BabysitNews } from '../../../src/main/agents/babysitNews'
import { centerTarget, centerTime, watcherRecordFixture } from '../../fixtures/watcher'
import { WATCHER_SYSTEM_PROMPT } from '../../../src/main/agents/watcherPrompt'

const cleanups: (() => void)[] = []
/** Most tests here are about what news says and when it may go; the ordinary batch's own timing has its own tests. */
const SHORT_BATCH = { quietMs: WATCHER_BATCH_MS, maxMs: WATCHER_BATCH_MAX_MS }
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
function fixture(start = true, progress?: WatcherWakeOptions['progress'], options: Partial<WatcherWakeOptions> = {}) {
  let clock = Date.parse('2026-10-11T10:00:00Z')
  const timers = new Set<{ at: number; callback: () => void }>()
  const record = watcherRecordFixture()
  // An ordinary delivered receipt for Watcher's own send, which is no news to it.
  record.operations[0]!.deliveryState = 'accepted'
  const thread: AgentThread = { id: centerTarget.threadId, providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker',
    status: 'running', lastTurn: { id: 'turn-1', status: 'running' }, messages: [], requests: [] }
  const snapshot: AgentHostSnapshot = { ...structuredClone(EMPTY_AGENT_HOST), connected: true, hostId: centerTarget.hostId,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true }, threads: [thread], projects: [{ id: 'project', title: 'Project', path: 'synthetic' }] }
  const canDeliver = vi.fn(() => true)
  const delivered: WatcherNews[] = [], prune = vi.fn(async () => undefined), failed = vi.fn()
  const deliver = vi.fn(async (news: WatcherNews) => { delivered.push(structuredClone(news)) })
  const remember = vi.fn(async (ids: string[]) => { record.wakeEventIds = [...record.wakeEventIds ?? [], ...ids] })
  const wakes = new WatcherWakeUp({ now: () => clock, snapshot: () => snapshot, record: () => record, prune,
    schedule: (callback, delay) => { const timer = { at: clock + delay, callback }; timers.add(timer); return () => { timers.delete(timer) } },
    deliver, remember, failed, canDeliver, ...progress ? { progress } : {},
    ordinaryBatch: SHORT_BATCH, ...options })
  cleanups.push(() => wakes.close())
  if (start) wakes.start()
  // How many timers have run, so a test can see a pass that keeps running at one instant; such a run stops at 1,000.
  let fired = 0
  const advance = async (ms: number) => {
    const end = clock + ms
    while (true) {
      const timer = [...timers].sort((a, b) => a.at - b.at).find(timer => timer.at <= end)
      if (!timer || fired > 1_000) break
      fired++
      clock = timer.at; timers.delete(timer); timer.callback(); await wakes.drained()
    }
    clock = end; await wakes.drained()
  }
  /** News that wakes Watcher on its own: GitHub's read of the thread's linked pull request's checks. */
  const checks = (state: 'passed' | 'failed' | 'pending' = 'failed') => {
    thread.pullRequests ??= [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
    wakes.pullRequest({ url: prUrl, head: 'head', observedAt: new Date(clock).toISOString(), availability: 'available', checks: state, checkCount: 1 })
  }
  return { canDeliver, wakes, record, snapshot, thread, timers, delivered, deliver, remember, failed, advance, checks, now: () => clock, scheduled: () => fired }
}
const prUrl = 'https://github.com/synthetic/project/pull/9'
/** The same checks read as a paired host reports it, which needs no link in the roster and so survives a restart's first observation. */
function pairedChecks(wakes: WatcherWakeUp, state: 'passed' | 'failed', at: number): void {
  wakes.pairedEvidence(centerTarget.hostId, [{ id: 'paired-checks', target: centerTarget, source: 'github', url: prUrl, headId: 'head',
    observedAt: new Date(at).toISOString(), freshness: 'fresh', availability: 'available', fact: state === 'failed' ? 'checks-failed' : 'checks-passed',
    checksState: state, checkCount: 1 }])
}

it('looks over the threads at most every WATCHER_OBSERVE_MS while one streams, and once more after the last update', async () => {
  let streamed = 0
  const looked = vi.fn(() => String(streamed)), after = vi.fn()
  const f = fixture(true, looked)
  await f.advance(WATCHER_OBSERVE_MS); looked.mockClear()
  f.wakes.observeSoon(after)
  expect(looked).toHaveBeenCalledTimes(1)
  // A streaming burst: every 16 ms the thread moves on, but no turn, request card, background work or connection does.
  for (let update = 0; update < 10; update++) { streamed++; f.wakes.observeSoon(after); await f.advance(16) }
  expect(looked).toHaveBeenCalledTimes(1)
  expect(after).not.toHaveBeenCalled()
  await f.advance(WATCHER_OBSERVE_MS)
  expect(looked).toHaveBeenCalledTimes(2)
  expect(after).toHaveBeenCalledTimes(1)
  // Nothing owed once the burst is over: no pass looks again by itself.
  await f.advance(WATCHER_OBSERVE_MS * 4)
  expect(looked).toHaveBeenCalledTimes(2)
})

it('aggregates angle progress on the lead and holds its planning finish until synthesis', async () => {
  let pending = true
  const f = fixture(true, undefined, { swarmPending: () => pending })
  f.thread.swarm = { id: randomUUID(), leadThreadId: f.thread.id, count: 8, done: 5, failed: 1, queued: 2, synthesisDone: false }
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
  f.wakes.observe()
  await f.advance(WATCHER_BATCH_MAX_MS)
  // Progress wakes no one by itself (#2226): it waits for news that does, here the lead's synthesis finishing.
  expect(f.delivered).toEqual([])
  const progress = f.wakes.news().filter(event => event.kind === 'swarm-progress')
  expect(progress).toHaveLength(1)
  expect(watcherNewsText({ source: 'watcher', watcher: centerTarget, events: progress, omitted: 0 })).toContain('5 of 8 angles done, 1 failed, 2 queued')
  pending = false
  f.thread.swarm = { ...f.thread.swarm, done: 7, failed: 1, queued: 0, synthesisDone: true }
  f.thread.lastTurn = { id: 'synthesis', status: 'completed' }
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const events = f.delivered.flatMap(news => news.events)
  expect(f.delivered).toHaveLength(1)
  expect(events.filter(event => event.kind === 'turn-finished')).toHaveLength(1)
  expect(events.filter(event => event.kind === 'swarm-progress')).toHaveLength(1)
  expect(watcherNewsText(f.delivered[0]!)).toContain('7 of 8 angles done, 1 failed, 0 queued')
})

it('looks at once when a turn finishes or a request card arrives between two looks', async () => {
  const f = fixture(), after = vi.fn()
  await f.advance(WATCHER_OBSERVE_MS)
  f.wakes.observeSoon(after)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
  f.wakes.observeSoon(after)
  expect(f.wakes.news().map(event => event.kind)).toContain('turn-finished')
  f.thread.requests.push({ id: 'question', kind: 'question', text: 'private question', options: [] })
  f.wakes.observeSoon(after)
  expect(f.wakes.news().map(event => event.kind)).toContain('needs-user')
  expect(after).not.toHaveBeenCalled()
})

it('tells Watcher nothing of a prototype on its own: the question card that links it is the news (ADR-0108, November 6, 2026)', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
  const page = { token: 't'.repeat(32), kind: 'file' as const, name: 'greeting.html', start: 'greeting.html' }
  f.thread.prototypeReady = { source: 'reply:reply-1', pages: [page] }
  f.wakes.observe()
  expect(f.wakes.news().map(event => event.kind)).toEqual(['turn-finished'])
  f.thread.requests = [{ id: 'question', kind: 'question', text: 'Which one?', options: [], pages: [page] }]
  f.thread.prototypeReady = { source: 'request:question', pages: [page] }
  f.wakes.observe()
  expect(f.wakes.news().map(event => event.kind)).toEqual(['turn-finished', 'needs-user'])
})

it('looks at once when the Watcher record is replaced, and owes nothing once closed', async () => {
  let record = watcherRecordFixture()
  record.operations[0]!.deliveryState = 'accepted'
  const looked = vi.fn(() => 'same'), after = vi.fn()
  const f = fixture(true, looked, { record: () => record })
  await f.advance(WATCHER_OBSERVE_MS); f.wakes.observeSoon(after); looked.mockClear()
  // A receipt that needs Watcher arrives as a new record: the pass runs now, not when the window is up.
  record = structuredClone(record); record.operations[0]!.deliveryState = 'failed'
  f.wakes.observeSoon(after)
  expect(looked).toHaveBeenCalledTimes(1)
  expect(f.wakes.news().map(event => event.kind)).toContain('delivery-changed')
  // A streaming update owes a pass; closing cancels it.
  f.wakes.observeSoon(after)
  f.wakes.close()
  await f.advance(WATCHER_OBSERVE_MS * 2)
  expect(looked).toHaveBeenCalledTimes(1)
  expect(after).not.toHaveBeenCalled()
})

it('looks at a thread Watcher does not watch only when Watcher reads', async () => {
  const looked: string[] = []
  const f = fixture(false, target => { looked.push(target.threadId); return 'same' })
  f.snapshot.threads.push({ ...f.thread, id: 'unwatched', lastTurn: { id: 'other-turn', status: 'running' } })
  f.wakes.start()
  for (let pass = 0; pass < 3; pass++) { await f.advance(WATCHER_OBSERVE_MS * 40); f.wakes.observe() }
  expect(looked).toEqual(Array(4).fill(centerTarget.threadId))
  // Its turn ending is no news to anyone, so no pass looks at it; Watcher's read does.
  const observed = () => f.wakes.observations.get(watcherObservationKey(f.snapshot.threads[1]!))?.observedAt
  expect(observed()).toBeUndefined()
  f.snapshot.threads[1]!.status = 'idle'; f.snapshot.threads[1]!.lastTurn = { id: 'other-turn', status: 'completed' }
  f.wakes.observeSoon(() => undefined)
  expect(observed()).toBeUndefined()
  f.wakes.observeAll()
  expect(observed()).toBe(new Date(f.now()).toISOString())
  expect(f.wakes.news().filter(event => event.target.threadId === 'unwatched')).toEqual([])
})

it('starts a thread that has just become watched from its facts as they are, and tells what changes after', async () => {
  const f = fixture(), url = 'https://github.com/synthetic/project/pull/41', later = { hostId: centerTarget.hostId, threadId: 'later' }
  const thread: AgentThread = { ...f.thread, id: 'later', lastTurn: { id: 'later-turn', status: 'running' },
    pullRequests: [{ url, number: 41, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }] }
  f.snapshot.threads.push(thread)
  const checks = (state: 'failed' | 'passed') => f.wakes.pullRequest({ url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: state, checkCount: 1 })
  // GitHub's read of its pull request, and a new link, while no one watches it.
  checks('failed'); f.wakes.observe()
  thread.pullRequests = [...thread.pullRequests!, { url: url.replace('/41', '/42'), number: 42, title: 'Second synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  f.wakes.observe()
  f.record.requests[0]!.participants.push({ target: later, requestId: f.record.requests[0]!.id, startedBy: 'user', generation: 0, state: 'participating', promptCount: 0 })
  f.wakes.observe(); await f.advance(5_000)
  const told = () => f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed' && event.target.threadId === 'later')
  expect(told()).toEqual([])
  checks('passed'); f.wakes.observe(); await f.advance(5_000)
  expect(told()).toHaveLength(1)
})

it('starts a thread watched while disconnected from its facts once it connects', async () => {
  const f = fixture(), url = 'https://github.com/synthetic/project/pull/44', target = { hostId: centerTarget.hostId, threadId: 'away' }
  const thread: AgentThread = { ...f.thread, id: 'away', clientConnected: false, lastTurn: { id: 'away-turn', status: 'running' },
    worktree: { mode: 'shared', status: 'ready', branch: 'feature', baseBranch: 'main', git: { isRepository: true, branch: 'feature', upstream: null,
      hasRemote: true, defaultBranch: 'main', isDefaultBranch: false, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0,
      aheadOfDefault: null, pullRequest: { url, number: 44, title: 'Synthetic pull request', state: 'merged', draft: false },
      readAt: centerTime, fetchedAt: null } } }
  f.snapshot.threads.push(thread)
  f.wakes.observe()
  f.record.requests[0]!.participants.push({ target, requestId: f.record.requests[0]!.id, startedBy: 'user', generation: 0, state: 'participating', promptCount: 0 })
  f.wakes.observe()
  // It connects with the pull request it merged long ago: that is where it stands, not news.
  thread.clientConnected = true
  f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed' && event.target.threadId === 'away')).toEqual([])
})

it('tells what a watched thread that appears after a restart brings, as one on a host that reconnects', async () => {
  const f = fixture(false), url = 'https://github.com/synthetic/project/pull/43', later = { hostId: centerTarget.hostId, threadId: 'late' }
  f.record.requests[0]!.participants.push({ target: later, requestId: f.record.requests[0]!.id, startedBy: 'user', generation: 0, state: 'participating', promptCount: 0 })
  f.wakes.start()
  // Its pull request merged while this computer could not see it; the host's Git read says so as the thread appears.
  f.snapshot.threads.push({ ...f.thread, id: 'late', lastTurn: { id: 'late-turn', status: 'running' },
    worktree: { mode: 'shared', status: 'ready', branch: 'feature', baseBranch: 'main', git: { isRepository: true, branch: 'feature', upstream: null,
      hasRemote: true, defaultBranch: 'main', isDefaultBranch: false, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0,
      aheadOfDefault: null, pullRequest: { url, number: 43, title: 'Synthetic pull request', state: 'merged', draft: false },
      readAt: new Date(f.now()).toISOString(), fetchedAt: null } } })
  f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed' && event.target.threadId === 'late')).toHaveLength(1)
})

it('never marks an unwatched thread Quiet from two reads, and gives its own last activity', async () => {
  const f = fixture(), activityAt = '2026-10-11T09:00:00.000Z'
  f.snapshot.threads.push({ ...f.thread, id: 'unwatched', updatedAt: activityAt, lastTurn: { id: 'other-turn', status: 'running' } })
  f.wakes.observeAll(); await f.advance(WATCHER_QUIET_MS + 60_000); f.wakes.observeAll()
  const observed = f.wakes.observations.get(watcherObservationKey(f.snapshot.threads[1]!))!
  expect(observed.connectedAt).toBe(observed.observedAt)
  expect(observed.lastProgressAt).toBe(activityAt)
  expect(watcherOverview({ host: f.snapshot }, f.now(), f.wakes.observations).find(row => row.thread.id === 'unwatched')?.group).toBe('Working')
})

it('lets a read that takes the place of an owed pass publish what it found', async () => {
  let streamed = 0
  const f = fixture(true, () => String(streamed)), after = vi.fn()
  await f.advance(WATCHER_OBSERVE_MS); f.wakes.observeSoon(after)
  streamed++; f.wakes.observeSoon(after)
  f.wakes.observeAll()
  expect(after).toHaveBeenCalledTimes(1)
  await f.advance(WATCHER_OBSERVE_MS * 2)
  expect(after).toHaveBeenCalledTimes(1)
})

it('batches for two seconds and never delays a sustained burst past five seconds', async () => {
  const f = fixture()
  for (let n = 0; n < 5; n++) {
    f.thread.requests.push({ id: `question-${n}`, kind: 'question', text: 'private question', options: [] })
    f.wakes.observe(); await f.advance(1_000)
    expect(f.delivered).toHaveLength(n === 4 ? 1 : 0)
  }
  expect(f.delivered[0]!.events.filter(event => event.kind === 'needs-user')).toHaveLength(5)
  expect(JSON.stringify(f.delivered)).not.toContain('private question')
  f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered).toHaveLength(1)
})

it('folds the newest truth, drops answered questions and lets failure replace finish', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  f.thread.requests = [{ id: 'permission', kind: 'permission', text: 'private token', options: [] }]; f.wakes.observe()
  await f.advance(1_000)
  f.thread.requests = []; f.thread.lastTurn!.status = 'failed'; f.thread.status = 'error'; f.wakes.observe()
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.events.map(event => event.kind)).toContain('turn-failed')
  expect(f.delivered[0]!.events.map(event => event.kind)).not.toContain('turn-finished')
  expect(f.delivered[0]!.events.map(event => event.kind)).not.toContain('needs-user')
})

// November 10-11, 2026 (#1152): Vellum, waiting on a queued GitHub macOS runner, and the onboarding thread, waiting on a Sol
// review, were called quiet beside their held finish. Zach's pick: the held finish's line is the one check.
it('sends no quiet news for a thread whose turn ended and that only waits on its background work or monitoring (#1152)', async () => {
  const f = fixture()
  f.thread.backgroundWork = [backgroundTask(1)]; f.thread.monitoring = [monitor(1)]
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
  f.wakes.observe(); await f.advance(WATCHER_QUIET_MS + WATCHER_BATCH_MS)
  const events = f.delivered.flatMap(news => news.events)
  expect(events.filter(event => event.kind === 'quiet')).toEqual([])
  // Its finish, held for that work, goes by itself after the same twenty minutes, and says the thread is idle.
  expect(events.filter(event => event.kind === 'turn-finished').map(event => event.backgroundWorkCount)).toEqual([2])
  expect(f.wakes.heldMinutes(events.find(event => event.kind === 'turn-finished')!)).toBe(20)
})

it('has one cancellable quiet deadline per episode, ignores republished shells and resets on real progress', async () => {
  const f = fixture()
  expect(f.timers.size).toBe(1)
  await f.advance(WATCHER_QUIET_MS - 1)
  f.wakes.observe()
  await f.advance(1 + 2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(1)
  expect(f.timers.size).toBe(0)
  f.wakes.observe(); await f.advance(WATCHER_QUIET_MS * 2)
  expect(f.delivered).toHaveLength(1)
  f.thread.messages.push({ id: 'message-2', role: 'assistant', text: 'private worker output', createdAt: new Date(f.now()).toISOString() })
  f.wakes.observe(); expect(f.timers.size).toBe(1)
  await f.advance(WATCHER_QUIET_MS + 2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(2)
})

it('starts a fresh twenty-minute episode on reconnect and never infers quiet or failure from disconnection', async () => {
  const f = fixture()
  await f.advance(WATCHER_QUIET_MS - 1)
  f.snapshot.connected = false; f.wakes.observe()
  expect(f.timers.size).toBe(0)
  await f.advance(WATCHER_QUIET_MS * 2)
  f.snapshot.connected = true; f.wakes.observe()
  await f.advance(WATCHER_QUIET_MS - 1)
  expect(f.delivered).toHaveLength(0)
  await f.advance(2_001)
  expect(f.delivered[0]!.events.map(event => event.kind)).toEqual(['quiet'])
})

it.each(['stop', 'retire', 'takeover', 'settle', 'answer'] as const)('prunes stale %s news at batching and dispatch validation', async change => {
  const f = fixture()
  f.thread.requests = [{ id: 'card', kind: 'permission', text: 'private command arguments', options: [] }]; f.wakes.observe()
  await f.advance(2_000)
  const event = f.delivered[0]!.events.find(event => event.kind === 'needs-user')!
  expect(f.wakes.due(event)).toBe(true)
  if (change === 'stop') { f.record.requests[0]!.state = 'stopped'; f.record.requests[0]!.closedAt = new Date(f.now()).toISOString() }
  if (change === 'retire') f.record.current = null
  if (change === 'takeover') { f.record.requests[0]!.participants[0]!.generation++; f.record.requests[0]!.participants[0]!.state = 'taken-over' }
  if (change === 'settle') f.thread.workspaceSettledAt = new Date(f.now()).toISOString()
  if (change === 'answer') f.thread.requests = []
  expect(f.wakes.due(event)).toBe(false)
  f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered.flatMap(news => news.events).filter(item => item.kind === 'needs-user')).toHaveLength(1)
})

it('withdraws an unqueued question answered during batching and stops all owned deadlines on close', async () => {
  const f = fixture()
  f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  f.thread.requests = []; f.wakes.observe()
  await f.advance(2_000); expect(f.delivered).toHaveLength(0)
  f.wakes.close(); expect(f.timers.size).toBe(0)
})

it('reconciles durable event IDs without replaying a terminal observation after restart', async () => {
  const f = fixture(); f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  await f.advance(2_000); f.wakes.close()
  const delivered = vi.fn(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, deliver: delivered,
    now: f.now, prune: async () => undefined, remember: async () => undefined, schedule: callback => { callback(); return () => undefined } })
  recovered.start(); await recovered.drained(); recovered.close()
  expect(delivered).not.toHaveBeenCalled()
})

it('bounds targets, UTF-8 news and omitted counts without copying worker prose', () => {
  const f = fixture(); f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  const event = f.wakes.news()[0]!
  const events = Array.from({ length: 100 }, (_, n) => ({ ...event, id: String(n), target: { ...centerTarget, threadId: `${n}-${'界'.repeat(160)}` } }))
  const news = foldWatcherNews(undefined, { source: 'watcher', watcher: f.record.current!.target, events, omitted: 0 })
  expect(new Set(news.events.map(event => event.target.threadId)).size).toBe(50)
  expect(news.omitted).toBe(50)
  expect(Buffer.byteLength(watcherNewsText(news))).toBeLessThanOrEqual(16 * 1_024)
  expect(watcherNewsText(news)).toContain('omitted')
})

it('puts each owning thread\'s request identity in the actual bounded provider news', () => {
  const f = fixture(); f.thread.requests = [{ id: 'card', kind: 'question', text: 'private worker question', options: [] }]; f.wakes.observe()
  const event = f.wakes.news()[0]!
  const text = watcherNewsText({ source: 'watcher', watcher: f.record.current!.target, events: [event], omitted: 0 })
  expect(text).toContain(`Use requestId ${event.requestId} for this thread`)
  expect(text).toContain(JSON.stringify(event.target))
  expect(text).not.toContain('private worker question')
})

it('fits combined sources within the provider message limit and preserves babysitting-only wording', () => {
  const f = fixture(); f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  const news: WatcherNews = { source: 'watcher', watcher: f.record.current!.target, omitted: 0,
    events: Array.from({ length: 100 }, (_, n) => ({ ...f.wakes.news()[0]!, id: String(n) })) }
  const prs: BabysitNews[] = Array.from({ length: 50 }, (_, n) => ({ pullRequest: { number: n + 1, title: 't'.repeat(500),
    url: `https://github.com/o/r/pull/${n + 1}/${'x'.repeat(1_800)}` }, startedBy: 'user', head: null, ended: null,
    changes: [{ kind: 'checks-failed', checks: Array.from({ length: 25 }, () => ({ name: 'n'.repeat(500), status: 'failure', url: `https://github.com/${'x'.repeat(1_800)}` })) }] }))
  expect(queuedWakeUpText(prs, { tool: true })).toBe(wakeUpText(prs, { tool: true }))
  const mixed = queuedWakeUpText([...prs, news], { tool: true })
  expect(mixed.length).toBeLessThanOrEqual(100_000)
  expect(mixed).toContain('Pull request #1')
  // Watcher's news goes beside the message, never in it; a wake-up of nothing else sends Sotto's short message.
  expect(mixed).not.toContain('Sotto saw changes')
  expect(watcherWakeUpNote([...prs, news])).toBe(watcherNewsText(news))
  expect(queuedWakeUpText([news], { tool: true })).toBe(WATCHER_WAKE_UP_PROMPT)
  expect(watcherWakeUpNote(prs)).toBeUndefined()
})


it('reschedules quiet from a completed plan step at minute nineteen without copying the plan text', async () => {
  const f = fixture()
  f.thread.activities = [{ id: 'plan', turnId: 'turn-1', sequence: 0, kind: 'plan', status: 'running', title: 'Private plan',
    steps: [{ text: 'private step contents', status: 'running' }] }]
  f.wakes.observe()
  await f.advance(19 * 60_000)
  f.thread.activities[0]!.steps![0]!.status = 'completed'
  f.wakes.observe()
  await f.advance(60_000 + 2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(0)
  await f.advance(WATCHER_QUIET_MS - 60_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(1)
  expect(JSON.stringify(f.delivered)).not.toContain('private step contents')
})


it('wakes for failed, passed and failed evidence on one head, while repeated reads remain quiet', async () => {
  const f = fixture(), url = 'https://github.com/o/r/pull/1'
  f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
  for (const checks of ['failed', 'passed', 'failed'] as const) {
    f.wakes.pullRequest({ url, head: 'same-head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks, checkCount: 1 })
    await f.advance(2_000)
  }
  const events = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')
  expect(events).toHaveLength(3)
  expect(new Set(events.map(event => event.id)).size).toBe(3)
  expect(f.wakes.due(events[0]!)).toBe(false)
  f.wakes.pullRequest({ url, head: 'same-head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'failed', checkCount: 1 })
  await f.advance(2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')).toHaveLength(3)
})

it.each(['workspace', 'thread', 'project'] as const)('keeps standing PR news after %s settlement until unwatch, while request-only news stays withdrawn', async settlement => {
  for (const standing of [false, true]) {
    const f = fixture(false), url = 'https://github.com/synthetic/project/pull/87', watchId = randomUUID(), stamp = new Date(f.now()).toISOString()
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'completed-before-settlement', status: 'completed' }
    f.thread.pullRequests = [{ url, number: 87, title: 'Synthetic standing pull request', state: 'open', draft: false, source: 'linked', linkedAt: stamp }]
    if (settlement === 'workspace') f.thread.workspaceSettledAt = stamp
    if (settlement === 'thread') f.thread.settledAt = stamp
    if (settlement === 'project') f.snapshot.projects[0]!.workspaceSettledAt = stamp
    if (standing) f.record.watches = [{ id: watchId, target: centerTarget, createdAt: stamp, generation: 0 }]
    f.wakes.start()
    f.wakes.pullRequest({ url, head: 'standing-head', observedAt: stamp, availability: 'available', checks: 'failed', checkCount: 1 })
    await f.advance(2_000)
    const event = f.delivered.flatMap(news => news.events).find(item => item.kind === 'evidence-changed')
    if (!standing) { expect(event).toBeUndefined(); continue }
    expect(event).toMatchObject({ requestId: watchId, target: centerTarget })
    expect(f.wakes.due(event!)).toBe(true)
    f.record.watches = []; f.wakes.observe()
    expect(f.wakes.due(event!)).toBe(false)
  }
})

it('restores the latest evidence occurrence without replaying it or suppressing a later return to an old state', async () => {
  const f = fixture()
  for (const state of ['failed', 'passed', 'failed'] as const) { pairedChecks(f.wakes, state, f.now()); await f.advance(2_000) }
  expect(f.delivered).toHaveLength(3)
  f.wakes.close()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined
  const deliver = vi.fn<(news: WatcherNews) => Promise<void>>(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, deliver, now: f.now,
    prune: async () => undefined, remember: async () => undefined, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  recovered.start(); pairedChecks(recovered, 'failed', f.now()); await recovered.drained()
  expect(deliver).not.toHaveBeenCalled()
  pairedChecks(recovered, 'passed', f.now()); await recovered.drained()
  pairedChecks(recovered, 'failed', f.now()); await recovered.drained()
  expect(deliver).toHaveBeenCalledTimes(2)
})


it('keeps the same evidence due when unchanged native facts move around a checkpoint fact', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'checkpoint', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 1 })
  await f.advance(2_000)
  const event = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  expect(f.wakes.due(event)).toBe(true)
  f.wakes.observe()
  expect(f.wakes.due(event)).toBe(true)
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
})

it('keeps a legacy evidence ID valid only for its reconciled occurrence', async () => {
  const f = fixture()
  pairedChecks(f.wakes, 'failed', f.now()); await f.advance(2_000)
  const current = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  const legacyId = observationDigest([current.kind, current.requestId, current.target, current.generation, current.evidenceIds])
  const legacy = { ...current, id: legacyId }
  f.record.wakeEventIds = [legacyId]; f.wakes.close()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined
  const deliver = vi.fn<(news: WatcherNews) => Promise<void>>(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, deliver, now: f.now,
    prune: async () => undefined, remember: async () => undefined, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  recovered.start(); pairedChecks(recovered, 'failed', f.now()); await recovered.drained()
  expect(deliver).not.toHaveBeenCalled()
  expect(recovered.due(legacy)).toBe(true)
  pairedChecks(recovered, 'passed', f.now()); await recovered.drained()
  pairedChecks(recovered, 'failed', f.now()); await recovered.drained()
  expect(recovered.due(legacy)).toBe(false)
  expect(deliver).toHaveBeenCalledTimes(2)
})


it('keeps undelivered pull request news pending through save failures without needing another observation', async () => {
  const f = fixture()
  f.deliver.mockRejectedValueOnce(new Error('synthetic save failure')).mockRejectedValueOnce(new Error('synthetic save failure'))
  f.checks()
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(0)
  await f.advance(6_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.deliver).toHaveBeenCalledTimes(3)
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
  await f.advance(10_000)
  expect(f.deliver).toHaveBeenCalledTimes(3)
})

it('retries event-ID persistence after a saved wake-up without queueing the news twice', async () => {
  const f = fixture()
  f.remember.mockRejectedValueOnce(new Error('synthetic metadata save failure'))
  f.checks()
  await f.advance(4_000)
  expect(f.deliver).toHaveBeenCalledTimes(1)
  expect(f.remember).toHaveBeenCalledTimes(2)
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
})

it.each(['stopped', 'answered'] as const)('withdraws %s news before retrying a failed queue save', async change => {
  const f = fixture()
  f.deliver.mockRejectedValueOnce(new Error('synthetic save failure'))
  if (change === 'answered') {
    f.thread.requests = [{ id: 'card', kind: 'question', text: 'private question', options: [] }]; f.wakes.observe()
  } else f.checks()
  await f.advance(2_000)
  if (change === 'answered') f.thread.requests = []
  else f.record.requests[0]!.participants[0]!.automationStopped = true
  f.wakes.observe()
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(0)
  expect(f.deliver).toHaveBeenCalledTimes(1)
})

it('folds newer evidence into a failed save retry instead of retaining its older truth', async () => {
  const f = fixture()
  f.deliver.mockImplementationOnce(async () => { f.checks('passed'); throw new Error('synthetic save failure') })
  f.checks('failed')
  await f.advance(4_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.events[0]!.revision).toBe(observationDigest(f.wakes.evidence.read(centerTarget).map(fact => fact.id).sort()))
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
})

it.each([0, 20])('retains the bounded pending batch after a failed save and %s stopped participants', async stopped => {
  const f = fixture(), request = f.record.requests[0]!, participant = request.participants[0]!
  f.thread.status = 'idle'; f.thread.lastTurn = undefined
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const targets = [centerTarget]
  for (let n = 1; n < 60; n++) {
    const target = { ...centerTarget, threadId: 'overflow-' + n }
    targets.push(target)
    f.snapshot.threads.push({ ...f.thread, id: target.threadId })
    request.participants.push({ ...participant, target })
  }
  f.deliver.mockRejectedValueOnce(new Error('synthetic save failure'))
  // One read of the pull request every thread links: news for each of them.
  f.checks()
  await f.advance(2_000)
  expect(f.deliver.mock.calls[0]![0].events).toHaveLength(50)
  expect(f.deliver.mock.calls[0]![0].omitted).toBe(10)
  for (const item of request.participants.slice(0, stopped)) item.automationStopped = true
  if (stopped) f.wakes.observe()
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.omitted).toBe(Math.max(0, targets.length - stopped - 50))
  expect(f.delivered[0]!.events.map(event => event.target)).toEqual(targets.slice(stopped, stopped + 50))
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
})


it('keeps owning-host checkpoint causes without starting a master or a wake-up deadline', async () => {
  const f = fixture(false)
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'synthetic-checkpoint', observedAt: new Date(f.now()).toISOString(),
    availability: 'unavailable', reason: 'capture-unavailable' })
  expect(f.wakes.evidence.read(centerTarget)).toEqual([expect.objectContaining({ target: centerTarget, source: 'checkpoint', reason: 'capture-unavailable' })])
  expect(f.wakes.ready()).toBe(false)
  expect(f.timers.size).toBe(0)
  await f.advance(30_000)
  expect(f.delivered).toHaveLength(0)
  expect(f.wakes.news()).toHaveLength(0)
})


it('resets the quiet deadline from paired progress while an unchanged digest stays quiet', async () => {
  let fingerprint = 'a'.repeat(64)
  const f = fixture(true, () => fingerprint)
  await f.advance(19 * 60_000)
  fingerprint = 'b'.repeat(64); f.wakes.observe()
  await f.advance(60_000 + 2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(0)
  f.wakes.observe()
  await f.advance(WATCHER_QUIET_MS - 60_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')).toHaveLength(1)
})

it.each(['thread', 'project'] as const)('keeps remote quiet news on its host when %s IDs collide', async collision => {
  const f = fixture(false), remoteHost = '55555555-5555-4555-8555-555555555555'
  f.thread.hostId = remoteHost
  f.record.requests[0]!.participants[0]!.target = { hostId: remoteHost, threadId: f.thread.id }
  const localProjectId = collision === 'project' ? f.thread.projectId : 'local-project'
  f.snapshot.projects = [
    { id: localProjectId, hostId: centerTarget.hostId, title: 'Local settled project', path: 'local', workspaceSettledAt: new Date(f.now()).toISOString() },
    { id: f.thread.projectId, hostId: remoteHost, title: 'Remote project', path: 'remote' }
  ]
  f.snapshot.threads.unshift({ ...f.thread, id: collision === 'thread' ? f.thread.id : 'local-worker', hostId: centerTarget.hostId,
    projectId: localProjectId, status: 'idle', lastTurn: { id: 'local-turn', status: 'completed' } })
  f.wakes.start()
  await f.advance(WATCHER_QUIET_MS + 2_000)
  const quiet = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')
  expect(quiet.map(event => event.target)).toEqual([{ hostId: remoteHost, threadId: f.thread.id }])
})

function gitFixture(f: ReturnType<typeof fixture>) {
  const git = { isRepository: true, branch: 'main', upstream: null, hasRemote: false,
    defaultBranch: 'main', isDefaultBranch: true, dirty: true, changedFiles: 2, insertions: 4, deletions: 1,
    ahead: 0, behind: 0, aheadOfDefault: null, pullRequest: null, readAt: centerTime, fetchedAt: null as string | null }
  f.thread.worktree = { mode: 'shared', status: 'ready', branch: 'main', baseBranch: 'main', git }
  const move = (change: Partial<typeof git>) => { Object.assign(git, change, { readAt: new Date(f.now()).toISOString() }); f.wakes.observe() }
  return { git, move }
}
const kinds = (news: WatcherNews | undefined) => news?.events.map(event => event.kind)

it('holds Git, working-copy and checkpoint changes through a running turn and tells them once, with its end', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  // Each tool call moves the working copy while the turn runs. None of it wakes Watcher.
  for (const [n, change] of [{ changedFiles: 3 }, { insertions: 5 }, { deletions: 2 }, { branch: 'topic' }, { ahead: 1 }, { behind: 1 }].entries()) {
    move(change)
    f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: `capture-${n}`, observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: n })
    await f.advance(30_000)
  }
  expect(f.delivered).toHaveLength(0)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  await f.advance(5_000)
  expect(f.delivered).toHaveLength(1)
  expect(kinds(f.delivered[0])).toEqual(['turn-finished', 'evidence-changed'])
  const told = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  expect(told.revision).toBe(observationDigest(f.wakes.evidence.read(centerTarget).map(fact => fact.id).sort()))
  expect(f.wakes.due(told)).toBe(true)
  // A checkpoint that lands while its turn's end is still waiting rides with it.
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe()
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'capture-end', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 9 })
  await f.advance(5_000)
  expect(f.delivered).toHaveLength(2)
  expect(kinds(f.delivered[1])).toEqual(['turn-finished', 'evidence-changed'])
})

it('drops held working-copy changes that come back to what Watcher was told, and never wakes for them while a thread rests', async () => {
  const f = fixture(), { git, move } = gitFixture(f)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  await f.advance(5_000)
  expect(kinds(f.delivered[0])).toEqual(['turn-finished', 'evidence-changed'])
  // Resting: a background fetch, then a change of its own. Neither is news on its own.
  git.fetchedAt = new Date(f.now()).toISOString(); move({})
  move({ changedFiles: 4 }); await f.advance(60_000)
  move({ changedFiles: 2 }); await f.advance(60_000)
  expect(f.delivered).toHaveLength(1)
  // The next turn moves files and puts them back: its end is told alone, since nothing differs from what Watcher knows.
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  move({ changedFiles: 7 }); await f.advance(30_000)
  move({ changedFiles: 2 }); await f.advance(30_000)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe()
  await f.advance(5_000)
  expect(f.delivered).toHaveLength(2)
  expect(kinds(f.delivered[1])).toEqual(['turn-finished'])
  // A change made while resting is told with the next turn's end.
  move({ changedFiles: 5 }); await f.advance(60_000)
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-3', status: 'running' }; f.wakes.observe()
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-3', status: 'completed' }; f.wakes.observe()
  await f.advance(5_000)
  expect(kinds(f.delivered[2])).toEqual(['turn-finished', 'evidence-changed'])
})

it('holds a Git-backed turn end for the read its finish starts, and tells what that read found in the same wake-up', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  // The workspace reads the working copy after the turn's work settles, which lands after the two-second batch.
  await f.advance(2_500)
  expect(f.delivered).toHaveLength(0)
  move({ changedFiles: 9, insertions: 40 })
  await f.advance(5_000)
  expect(f.delivered.map(kinds)).toEqual([['turn-finished', 'evidence-changed']])
  const told = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  expect(told.revision).toBe(observationDigest(f.wakes.evidence.read(centerTarget).map(fact => fact.id).sort()))
  // A change after that is the thread at rest, told with its next turn's end, never alone. Short of the idle clock's
  // twenty minutes, which is news of its own.
  move({ changedFiles: 11 }); await f.advance(WATCHER_AT_REST_MS - 10_000)
  expect(f.delivered).toHaveLength(1)
  // A thread with no Git working copy has no read to wait for: its turn end goes after the usual batch.
  delete f.thread.worktree
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe()
  await f.advance(2_000)
  expect(f.delivered).toHaveLength(2)
})

it('wakes at once for a pull request change during a running turn, and tells it again as it stands if it was withdrawn as the working copy moved', async () => {
  let waking = false
  const f = fixture(true, undefined, { wakeUpQueued: () => waking }), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.checks('failed'); await f.advance(2_000)
  expect(kinds(f.delivered[0])).toEqual(['evidence-changed'])
  // Watcher is busy, so that news waits in its hidden wake-up, which never changes. The working copy moving saves nothing.
  waking = true
  move({ changedFiles: 6 }); await f.advance(30_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.wakes.due(f.delivered[0]!.events[0]!)).toBe(false)
  // The wake-up is withdrawn, its news no longer true as it stood: the pull request's news is told again, as it stands now.
  waking = false; f.wakes.settled(f.delivered[0]!.events, 'withdrawn'); await f.advance(2_000)
  expect(f.delivered.map(kinds)).toEqual([['evidence-changed'], ['evidence-changed']])
  expect(f.wakes.due(f.delivered[1]!.events[0]!)).toBe(true)
  expect(f.wakes.needsAttention(f.delivered[1]!.events)).toBe(true)
  // Once it has gone, the working copy moving is held again.
  f.wakes.settled(f.delivered[1]!.events, 'told')
  move({ changedFiles: 8 }); await f.advance(30_000)
  expect(f.delivered).toHaveLength(2)
})

it.each([
  ['an ordinary delivered receipt', { deliveryState: 'accepted' }, false],
  ['a failed receipt', { deliveryState: 'failed' }, true],
  ['a refused receipt', { deliveryState: 'failed', refusalCode: 'PROVIDER_UNAVAILABLE' }, true],
  ['an uncertain receipt', { deliveryState: 'uncertain' }, true],
  ['a receipt whose thread creation is uncertain', { deliveryState: 'accepted', creationUncertain: true }, true],
] as const)('lets %s wake Watcher only when the send did not plainly go', async (_name, receipt, wakes) => {
  const f = fixture(false)
  Object.assign(f.record.operations[0]!, receipt)
  f.wakes.start(); await f.advance(2_000)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'delivery-changed')).toHaveLength(wakes ? 1 : 0)
})

it('holds unavailable-recipient news without deadlines and resumes the unchanged news when available', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.canDeliver.mockReturnValue(false)
  f.checks()
  await f.advance(10 * 60_000)
  expect(f.deliver).not.toHaveBeenCalled()
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.timers.size).toBe(0)
  f.canDeliver.mockReturnValue(true); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
})

it('keeps its news and evidence through passes while this computer has no host ID, and tells them once it is back (#1129)', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.canDeliver.mockReturnValue(false)
  f.checks()
  const evidence = f.wakes.evidence.read(centerTarget).map(fact => fact.id)
  expect(evidence).not.toHaveLength(0)
  // As while Sotto starts: the snapshot names no host while a pass and the news timers run.
  const hostId = f.snapshot.hostId
  delete f.snapshot.hostId
  expect(() => f.wakes.observe()).not.toThrow()
  await f.advance(10 * 60_000)
  expect(f.deliver).not.toHaveBeenCalled()
  expect(f.wakes.evidence.read(centerTarget).map(fact => fact.id)).toEqual(evidence)
  f.snapshot.hostId = hostId
  f.canDeliver.mockReturnValue(true); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.events.map(event => event.kind)).toContain('evidence-changed')
})

it.each(['deliver', 'remember'] as const)('backs off %s failures, caps automatic attempts and retains news for event-driven recovery', async failing => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  const calls: number[] = []
  f[failing].mockImplementation(async () => { calls.push(f.now()); throw new Error('synthetic save failure') })
  f.checks()
  const began = f.now()
  await f.advance(30 * 60_000)
  expect(calls.map(at => at - began)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 124_000, 184_000])
  expect(f.timers.size).toBe(0)
  f.wakes.observe(); await f.advance(10 * 60_000)
  expect(calls).toHaveLength(8)
  f.deliver.mockImplementation(async news => { f.delivered.push(structuredClone(news)) })
  f.remember.mockImplementation(async ids => { f.record.wakeEventIds = ids })
  f.canDeliver.mockReturnValue(false); f.wakes.observe()
  f.canDeliver.mockReturnValue(true); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.record.wakeEventIds).toEqual(f.delivered[0]!.events.map(event => event.id))
})

it('holds news if the recipient becomes unavailable during queue admission', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.deliver.mockImplementationOnce(async () => { f.canDeliver.mockReturnValue(false); throw new Error('Watcher is unavailable.') })
  f.checks()
  await f.advance(60_000)
  expect(f.deliver).toHaveBeenCalledTimes(1)
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.timers.size).toBe(0)
  f.canDeliver.mockReturnValue(true); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
})

it('does not shorten persistence backoff when fresh evidence or shell observations arrive', async () => {
  const f = fixture(), attempts: number[] = [], began = f.now()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.deliver.mockImplementation(async () => { attempts.push(f.now() - began); throw new Error('synthetic save failure') })
  f.checks('failed'); await f.advance(5_000)
  f.checks('passed'); f.wakes.observe(); await f.advance(2_999)
  expect(attempts).toEqual([2_000, 4_000])
  await f.advance(1)
  expect(attempts).toEqual([2_000, 4_000, 8_000])
  expect(f.deliver.mock.calls[2]![0].events[0]!.revision).toBe(observationDigest(f.wakes.evidence.read(centerTarget).map(fact => fact.id).sort()))
})

it('owns no quiet deadline for an unwatched same-ID thread on another host', () => {
  const f = fixture()
  f.snapshot.threads.unshift({ ...f.thread, hostId: '55555555-5555-4555-8555-555555555555' })
  f.wakes.observe()
  expect(f.timers.size).toBe(1)
})

it.each(['idle', 'question', 'disconnected'] as const)('uses the watched host at quiet expiry even when another same-ID thread is %s', async state => {
  const f = fixture()
  const other = { ...f.thread, hostId: '55555555-5555-4555-8555-555555555555' }
  if (state === 'idle') { other.status = 'idle'; other.lastTurn = undefined }
  if (state === 'question') other.requests = [{ id: 'other-card', kind: 'question', text: 'private other-host question', options: [] }]
  if (state === 'disconnected') other.clientConnected = false
  f.snapshot.threads.unshift(other); f.wakes.observe()
  await f.advance(WATCHER_QUIET_MS + 2_000)
  const quiet = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')
  expect(quiet.map(event => event.target)).toEqual([centerTarget])
})

it('keeps remote same-ID participants out of this host provider residency and quiet deadlines', () => {
  const f = fixture()
  f.record.requests[0]!.participants[0]!.target = { ...centerTarget, hostId: '55555555-5555-4555-8555-555555555555' }
  f.wakes.observe()
  expect(f.wakes.watchedThreadIds(centerTarget.hostId)).toEqual([])
  expect(f.timers.size).toBe(0)
})

it('does not wake for alternating surface and babysitting reads of unchanged GitHub facts', async () => {
  const f = fixture(), url = 'https://github.com/o/r/pull/1'
  f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
  for (let n = 0; n < 6; n++) {
    f.wakes.pullRequest({ url, head: 'same-head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: 'open',
      checks: 'passed', checkCount: 1, ...(n % 2 ? {} : { reviewApproved: true, autoMerge: true }) })
    await f.advance(2_000)
  }
  expect(f.delivered).toHaveLength(1)
  expect(f.wakes.evidence.read(centerTarget).some(item => item.githubReviewApproved === true)).toBe(true)
  expect(f.wakes.evidence.read(centerTarget).some(item => item.fact === 'auto-merge-observed')).toBe(true)
})

it.each([true, false])('retains waiting checkpoint news during incomplete restart observations with saved metadata %s', async savedMetadata => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  const checkpoint = (changedFiles: number) => ({ threadId: f.thread.id, checkpointId: 'saved-capture',
    observedAt: new Date(f.now()).toISOString(), availability: 'available' as const, changedFiles })
  f.wakes.checkpoint(checkpoint(1)); await f.advance(2_000)
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  if (!savedMetadata) f.record.wakeEventIds = []
  f.wakes.close()
  const retained: boolean[] = [], deliver = vi.fn<(news: WatcherNews) => Promise<void>>(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver, remember: async () => undefined,
    prune: async () => { retained.push(recovered.due(saved)) }, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  recovered.start(); await recovered.drained()
  expect(retained).toEqual([true])
  expect(deliver).not.toHaveBeenCalled()
  recovered.checkpoint(checkpoint(1)); await recovered.drained()
  expect(recovered.due(saved)).toBe(true)
  expect(deliver).not.toHaveBeenCalled()
  recovered.checkpoint(checkpoint(2)); await recovered.drained()
  expect(recovered.due(saved)).toBe(false)
  // A thread's own facts keep no queued news current by themselves. Withdrawn, the turn end goes again with them as they stand.
  expect(deliver).not.toHaveBeenCalled()
  recovered.settled(f.delivered.flatMap(news => news.events), 'withdrawn'); await recovered.drained()
  expect(deliver).toHaveBeenCalledTimes(1)
  expect(deliver.mock.calls[0]![0].events.map(event => event.kind)).toEqual(['turn-finished', 'evidence-changed'])
  expect(recovered.due(deliver.mock.calls[0]![0].events[1]!)).toBe(true)
})

it('invalidates an explicitly unlinked PR during incomplete evidence recovery', async () => {
  const f = fixture(), url = 'https://github.com/o/r/pull/1'
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'
  f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
  f.wakes.observe()
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'capture', observedAt: new Date(f.now()).toISOString(), availability: 'available' })
  await f.advance(2_000); f.wakes.close()
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver: async () => undefined, remember: async () => undefined,
    prune: async () => undefined, schedule: () => () => undefined })
  cleanups.push(() => recovered.close())
  recovered.start()
  expect(recovered.due(saved)).toBe(true)
  f.thread.pullRequests = []; recovered.observe()
  expect(recovered.due(saved)).toBe(false)
})

it('keeps waiting checkpoint news through recovery of a full evidence projection', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'
  f.thread.pullRequests = Array.from({ length: 50 }, (_, n) => ({ url: 'https://github.com/o/r/pull/' + (n + 1), number: n + 1,
    title: 'Synthetic pull request', state: 'open' as const, draft: false, source: 'linked' as const, linkedAt: new Date(f.now()).toISOString() }))
  f.wakes.observe()
  for (const pr of f.thread.pullRequests) f.wakes.pullRequest({ url: pr.url, head: 'head', observedAt: new Date(f.now()).toISOString(),
    availability: 'available', state: 'open', checks: 'passed', reviewApproved: true, autoMerge: true })
  const checkpoint = (changedFiles: number) => ({ threadId: f.thread.id, checkpointId: 'capture',
    observedAt: new Date(f.now()).toISOString(), availability: 'available' as const, changedFiles })
  f.wakes.checkpoint(checkpoint(1)); await f.advance(2_000); f.wakes.close()
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  expect(saved.evidenceIds).toHaveLength(100)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver: async () => undefined, remember: async () => undefined,
    prune: async () => undefined, schedule: () => () => undefined })
  cleanups.push(() => recovered.close())
  recovered.start()
  expect(recovered.due(saved)).toBe(true)
  recovered.checkpoint(checkpoint(1))
  for (const pr of f.thread.pullRequests) recovered.pullRequest({ url: pr.url, head: 'head', observedAt: new Date(f.now()).toISOString(),
    availability: 'available', state: 'open', checks: 'passed', reviewApproved: true, autoMerge: true })
  expect(recovered.due(saved)).toBe(true)
  recovered.checkpoint(checkpoint(2))
  expect(recovered.due(saved)).toBe(false)
})

it('invalidates newly linked PR news during incomplete recovery', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'capture', observedAt: new Date(f.now()).toISOString(), availability: 'available' })
  await f.advance(2_000); f.wakes.close()
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver: async () => undefined, remember: async () => undefined,
    prune: async () => undefined, schedule: () => () => undefined })
  cleanups.push(() => recovered.close())
  recovered.start(); expect(recovered.due(saved)).toBe(true)
  f.thread.pullRequests = [{ url: 'https://github.com/o/r/pull/1', number: 1, title: 'Synthetic pull request',
    state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
  recovered.observe()
  expect(recovered.due(saved)).toBe(false)
})

it('supersedes waiting news when a newer saved checkpoint loads after its referenced capture', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn!.status = 'completed'; f.wakes.observe()
  const read = { threadId: f.thread.id, checkpointId: 'saved-capture', observedAt: new Date(f.now()).toISOString(), availability: 'available' as const, changedFiles: 1 }
  f.wakes.checkpoint(read); await f.advance(2_000); f.wakes.close()
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver: async () => undefined, remember: async () => undefined,
    prune: async () => undefined, schedule: () => () => undefined })
  cleanups.push(() => recovered.close())
  recovered.start(); expect(recovered.due(saved)).toBe(true)
  recovered.restoreCheckpoint({ ...read, checkpointId: 'unreferenced-older-capture' })
  expect(recovered.evidence.read(centerTarget).some(item => item.source === 'checkpoint')).toBe(false)
  recovered.restoreCheckpoint(read)
  expect(recovered.due(saved)).toBe(true)
  recovered.checkpoint({ ...read, checkpointId: 'newest-capture', changedFiles: 2 })
  expect(recovered.due(saved)).toBe(false)
})

it('keeps independent paired GitHub facts on their host and replaces only the changed fact', async () => {
  const f = fixture(false), remoteHost = '55555555-5555-4555-8555-555555555555'
  const target = { hostId: remoteHost, threadId: f.thread.id }, owner = new WatcherEvidenceStore()
  f.thread.hostId = remoteHost
  f.record.requests[0]!.participants[0]!.target = target
  f.snapshot.threads.unshift({ ...f.thread, hostId: centerTarget.hostId })
  const read = { url: 'https://github.com/o/r/pull/1', head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available' as const }
  owner.pullRequest(target, { ...read, state: 'open', checks: 'passed', checkCount: 1, reviewApproved: true, autoMerge: true })
  f.wakes.start()
  f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now()))
  await f.advance(2_000)
  const facts = () => f.wakes.evidence.read(target, true, f.now())
  expect(facts()).toEqual(expect.arrayContaining([
    expect.objectContaining({ target, checksState: 'passed' }),
    expect.objectContaining({ target, githubReviewApproved: true }),
    expect.objectContaining({ target, githubAutoMergeEnabled: true }),
    expect.objectContaining({ target, pullRequestState: 'open' })
  ]))
  expect(f.wakes.evidence.read(centerTarget)).toEqual([])
  const newsCount = f.delivered.length
  f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now())); await f.advance(2_000)
  expect(f.delivered).toHaveLength(newsCount)
  owner.pullRequest(target, { ...read, observedAt: new Date(f.now()).toISOString(), checks: 'failed' })
  f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now())); await f.advance(2_000)
  expect(facts().filter(fact => fact.checksState !== undefined)).toEqual([expect.objectContaining({ checksState: 'failed' })])
  expect(facts().some(fact => fact.githubReviewApproved === true)).toBe(true)
  expect(facts().some(fact => fact.githubAutoMergeEnabled === true)).toBe(true)
  expect(f.delivered.flatMap(news => news.events).every(event => event.target.hostId === remoteHost)).toBe(true)
})

it('supersedes partially restored paired news only when a known owning-host fact changes', async () => {
  const f = fixture(false), remoteHost = '55555555-5555-4555-8555-555555555555'
  const target = { hostId: remoteHost, threadId: f.thread.id }, owner = new WatcherEvidenceStore()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined
  f.thread.hostId = remoteHost
  f.record.requests[0]!.participants[0]!.target = target
  f.snapshot.threads.unshift({ ...f.thread, hostId: centerTarget.hostId })
  const capture = { threadId: f.thread.id, checkpointId: 'retained-capture', observedAt: new Date(f.now()).toISOString(), availability: 'available' as const, changedFiles: 1 }
  owner.checkpoint(target, capture)
  owner.pullRequest(target, { url: 'https://github.com/o/r/pull/1', head: 'head', observedAt: capture.observedAt, availability: 'available', checks: 'passed' })
  f.wakes.start(); f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now())); await f.advance(2_000)
  const saved = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  f.wakes.close()
  const deliver = vi.fn<(news: WatcherNews) => Promise<void>>(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => f.delivered.flatMap(news => news.events), deliver, remember: async () => undefined,
    prune: async () => undefined, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  recovered.start()
  recovered.restoreCheckpoint(capture)
  expect(recovered.evidence.read(centerTarget)).toEqual([])
  expect(recovered.due(saved)).toBe(true)
  recovered.pairedEvidence(remoteHost, owner.read(target, true, f.now()).filter(fact => fact.source === 'checkpoint'))
  await recovered.drained()
  expect(recovered.due(saved)).toBe(true)
  expect(deliver).not.toHaveBeenCalled()
  owner.checkpoint(target, { ...capture, checkpointId: 'new-capture', changedFiles: 2 })
  recovered.pairedEvidence(remoteHost, owner.read(target, true, f.now()).filter(fact => fact.source === 'checkpoint'))
  await recovered.drained()
  expect(recovered.due(saved)).toBe(false)
  // Its wake-up never changes: withdrawn, the pull request's news is told again as it stands, still needing Watcher.
  expect(deliver).not.toHaveBeenCalled()
  recovered.settled(f.delivered.flatMap(news => news.events), 'withdrawn'); await recovered.drained()
  expect(deliver).toHaveBeenCalledTimes(1)
  expect(deliver.mock.calls[0]![0].events.every(event => event.target.hostId === remoteHost)).toBe(true)
  expect(recovered.needsAttention(deliver.mock.calls[0]![0].events)).toBe(true)
})

it('removes paired PR facts and Landing only after the connected owning roster explicitly unlinks it', async () => {
  const f = fixture(false), remoteHost = '55555555-5555-4555-8555-555555555555'
  const target = { hostId: remoteHost, threadId: f.thread.id }, owner = new WatcherEvidenceStore()
  const url = 'https://github.com/o/r/pull/1', linkedAt = new Date(f.now()).toISOString()
  f.thread.hostId = remoteHost; f.thread.status = 'idle'; f.thread.lastTurn = undefined
  f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic PR', state: 'open', draft: false, source: 'linked', linkedAt }]
  f.record.requests[0]!.participants[0]!.target = target
  const localTwin = { ...structuredClone(f.thread), hostId: centerTarget.hostId }
  f.snapshot.threads.unshift(localTwin)
  owner.pullRequest(target, { url, head: 'head', observedAt: linkedAt, availability: 'available', state: 'open', checks: 'passed', reviewApproved: true, autoMerge: true })
  f.wakes.start(); f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now())); f.wakes.observe()
  f.wakes.pullRequest({ url, head: 'head', observedAt: linkedAt, availability: 'available', checks: 'passed', reviewApproved: true, autoMerge: true })
  await f.advance(2_000)
  const saved = f.delivered.flatMap(news => news.events).findLast(event => event.kind === 'evidence-changed')!
  const facts = () => f.wakes.evidence.read(target, true, f.now())
  const group = () => watcherOverview({ host: f.snapshot }, f.now(), f.wakes.observations).find(row => row.thread === f.thread)!.group
  expect(group()).toBe('Landing')
  f.wakes.pairedEvidence(remoteHost, []); f.wakes.observe()
  expect(facts().some(fact => fact.githubReviewApproved)).toBe(true)
  expect(facts().some(fact => fact.githubAutoMergeEnabled)).toBe(true)
  expect(f.wakes.due(saved)).toBe(true)
  // A disconnected shell is not confirmation of removal, even if its links are absent.
  f.thread.clientConnected = false; f.thread.pullRequests = []
  f.wakes.pairedEvidence(remoteHost, []); f.wakes.observe()
  expect(facts().some(fact => fact.githubAutoMergeEnabled)).toBe(true)
  f.thread.clientConnected = true; f.wakes.observe()
  expect(facts().filter(fact => fact.source === 'github')).toEqual([])
  expect(group()).toBe('Idle')
  expect(f.wakes.due(saved)).toBe(false)
  expect(f.wakes.evidence.read(centerTarget, true, f.now()).some(fact => fact.githubAutoMergeEnabled)).toBe(true)
  await f.advance(2_000)
  expect(f.delivered.at(-1)!.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'evidence-changed', target })]))
})

describe('a paired host that still reports a pull request its thread no longer links', () => {
  const remoteHost = '55555555-5555-4555-8555-555555555555', url = 'https://github.com/o/r/pull/1'
  /** A thread on a paired host, parked on a question, whose host's facts still hold a pull request from a branch it has left. */
  function parked() {
    const f = fixture(false), target = { hostId: remoteHost, threadId: f.thread.id }, owner = new WatcherEvidenceStore()
    f.thread.hostId = remoteHost; f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.thread.requests = [{ id: 'question', kind: 'question', text: 'private question', options: [] }]
    f.record.requests[0]!.participants[0]!.target = target
    const reconcile = () => { f.wakes.pairedEvidence(remoteHost, owner.read(target, true, f.now())); f.wakes.observe() }
    const evidenceLines = () => f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')
    return { f, target, owner, reconcile, evidenceLines }
  }

  it.each([
    ['checks that passed', { state: 'open', checks: 'passed', checkCount: 1 }],
    ['a merge', { state: 'merged' }],
  ] as const)('does not wake Watcher on each reconcile for %s, and drops the fact from its reads', async (_name, said) => {
    const { f, target, owner, reconcile, evidenceLines } = parked()
    owner.pullRequest(target, { url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', ...said })
    f.wakes.start(); await f.advance(2_000)
    for (let round = 0; round < 6; round++) {
      reconcile(); await f.advance(2_000)
      for (const news of f.delivered.splice(0)) { f.wakes.settled(news.events, 'told'); expect(news.events.filter(event => event.kind === 'evidence-changed')).toEqual([]) }
      expect(f.wakes.evidence.read(target, true, f.now()).filter(fact => fact.source === 'github')).toEqual([])
    }
    expect(evidenceLines()).toEqual([])
  })

  it('tells its facts again once the thread links it again', async () => {
    const { f, target, owner, reconcile } = parked()
    owner.pullRequest(target, { url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: 'open', checks: 'passed' })
    f.wakes.start(); reconcile(); await f.advance(2_000)
    f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic PR', state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
    f.wakes.observe()
    owner.pullRequest(target, { url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'failed' })
    reconcile(); await f.advance(2_000)
    const line = f.delivered.flatMap(news => news.events).find(event => event.kind === 'evidence-changed')!
    expect(line).toBeDefined()
    expect(watcherPullRequestWords(f.wakes.untoldAttention(target), f.thread)).toBe('Pull request #1: checks failed on its newest commit.')
  })

  it('still wakes Watcher when a pull request its thread links fails its checks', async () => {
    const { f, target, owner, reconcile } = parked()
    f.thread.pullRequests = [{ url, number: 1, title: 'Synthetic PR', state: 'open', draft: false, source: 'linked', linkedAt: new Date(f.now()).toISOString() }]
    f.wakes.start(); await f.advance(2_000)
    for (const news of f.delivered.splice(0)) f.wakes.settled(news.events, 'told')
    owner.pullRequest(target, { url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: 'open', checks: 'failed' })
    reconcile(); await f.advance(2_000)
    const [news] = f.delivered
    expect(news!.events.map(event => event.kind)).toEqual(['evidence-changed'])
    expect(watcherPullRequestWords(f.wakes.untoldAttention(target), f.thread)).toBe('Pull request #1: checks failed on its newest commit.')
    // Told once: the same read again is no news.
    f.wakes.settled(news!.events, 'told'); f.delivered.length = 0
    reconcile(); await f.advance(2_000)
    expect(f.delivered).toEqual([])
  })
})

it('stops treating restored news as unknown once its facts are read, so an unlink after that names nothing and wakes no one', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.checks('failed'); await f.advance(2_000)
  const saved = f.delivered.flatMap(news => news.events)
  expect(saved.map(event => event.kind)).toContain('evidence-changed')
  f.wakes.close()
  const deliver = vi.fn<(news: WatcherNews) => Promise<void>>(async () => undefined)
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    restoredEvents: () => saved, deliver, remember: async () => undefined, prune: async () => undefined, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  recovered.start()
  recovered.pullRequest({ url: prUrl, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'failed', checkCount: 1 })
  delete f.thread.pullRequests; recovered.observe(); await recovered.drained()
  recovered.settled(saved, 'withdrawn'); await recovered.drained()
  expect(deliver).not.toHaveBeenCalled()
})

it('does not wake Watcher with no pull request fact to name when a thread lets go of its link while the news waits', async () => {
  const f = fixture()
  f.thread.status = 'idle'; f.thread.lastTurn = undefined; f.wakes.observe()
  f.checks('passed')
  delete f.thread.pullRequests; f.wakes.observe()
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  // The working copy moving later is still only bookkeeping.
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'later', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 1 })
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
})

it('shows Watcher’s conversation without Sotto’s news for it, by the host’s record of its wake-ups and never by text alone', () => {
  const f = fixture(); f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  const news = watcherNewsText({ source: 'watcher', watcher: f.record.current!.target, events: f.wakes.news(), omitted: 0 })
  const message = (id: string, text: string, wakeUp = true) => ({ id, role: 'user' as const, text, createdAt: centerTime, ...wakeUp ? { wakeUp: true as const } : {} })
  const reply = { id: 'reply', role: 'assistant' as const, text: news, createdAt: centerTime }
  const babysitting = message('babysitting', 'Sotto is babysitting a pull request for this thread, and it needs you.')
  const messages = [
    message('now', WATCHER_WAKE_UP_PROMPT), // This build's wake-up for Watcher.
    message('grok', `${WATCHER_WAKE_UP_PROMPT}\n\n[${news}]`), // Grok Build's, with the news on its one line.
    message('earlier', news), // An earlier build's, with the news in the message.
    message('resumed', `${RESUME_NOTE}\n\n${news}`), // An earlier build's resume note with news after it.
    babysitting, reply,
    message('typed', news, false), message('typed-prompt', WATCHER_WAKE_UP_PROMPT, false), // The user's own words, whatever they say.
  ]
  const shown = watcherWakeUpsAsShown(messages)
  expect(shown.map(item => [item.id, item.text])).toEqual([['resumed', RESUME_NOTE], ['babysitting', babysitting.text], ['reply', news],
    ['typed', news], ['typed-prompt', WATCHER_WAKE_UP_PROMPT]])
  expect(watcherWakeUpsAsShown([babysitting, reply])).toEqual([babysitting, reply])
  const plain = [reply]
  expect(watcherWakeUpsAsShown(plain)).toBe(plain)
})

const backgroundTask = (n: number) => ({ id: randomUUID(), label: `Background task ${n}`, type: 'subagent' as const })
const monitor = (n: number) => ({ id: randomUUID(), label: `Watch ${n}` })
/** The projection a Codex `subAgentActivity` roster gives the thread: its running agents and the roster's working count. */
function codexSubAgents(thread: AgentThread, working: number): void {
  thread.subagentSummary = { total: 2, working, completed: 2 - working, failed: 0, interrupted: 0, unknown: 0 }
  thread.activities = [{ id: 'assignment', turnId: 'turn-1', sequence: 0, kind: 'subagent', title: 'explorer', status: working ? 'running' : 'completed',
    agents: Array.from({ length: 2 }, (_, n) => ({ id: `agent-${n}`, title: `agent-${n}`, status: n < working ? 'running' : 'completed' })) }]
}
// Turn evidence rides beside these and is not what they prove.
const turnKinds = (delivered: readonly WatcherNews[]) => delivered.flatMap(news => news.events).map(event => event.kind).filter(kind => kind !== 'evidence-changed')
const finish = (thread: AgentThread) => { thread.status = 'idle'; thread.lastTurn = { id: 'turn-1', status: 'completed' } }

it.each([
  ['Claude background tasks', (thread: AgentThread, count: number) => { thread.providerId = 'claude'; thread.backgroundWork = Array.from({ length: count }, (_, n) => backgroundTask(n)) }],
  ['Codex subAgentActivity', (thread: AgentThread, count: number) => codexSubAgents(thread, count)],
  ['monitoring', (thread: AgentThread, count: number) => { thread.monitoring = Array.from({ length: count }, (_, n) => monitor(n)) }],
] as const)('says once when a finished turn\'s %s reach zero', async (_, work) => {
  const f = fixture()
  work(f.thread, 2); finish(f.thread); f.wakes.observe()
  await f.advance(2_000)
  // A finish whose work still runs waits for that work to settle (#1190).
  expect(f.delivered).toEqual([])
  expect(f.wakes.news().find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(2)
  work(f.thread, 1); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toEqual([])
  work(f.thread, 0); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  const finished = f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!
  expect(finished.backgroundWorkCount).toBe(2)
  const settled = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'work-settled')
  expect(settled).toEqual([expect.objectContaining({ target: centerTarget, turnId: 'turn-1', backgroundWorkCount: 0, requestId: finished.requestId })])
  // One wake-up, and the work-settled line says the turn is done for both.
  expect(watcherNewsText(f.delivered[0]!)).toContain('so the turn is done')
  expect(watcherNewsText(f.delivered[0]!)).not.toContain('the turn is not done until')
  // Once per turn: work that starts and ends again in the same finished turn says nothing more.
  work(f.thread, 2); f.wakes.observe(); work(f.thread, 0); f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered).filter(kind => kind === 'work-settled')).toHaveLength(1)
  expect(JSON.stringify(f.delivered)).not.toMatch(/Background task|Watch \d|explorer/u)
})

it('says nothing more for a finished turn that had no background work', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
  expect(f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(0)
  expect(watcherNewsText(f.delivered[0]!)).not.toContain('work-settled')
})

it('waits for the background work of a turn that failed too', async () => {
  const f = fixture()
  f.thread.backgroundWork = [backgroundTask(1)]; f.thread.status = 'error'; f.thread.lastTurn = { id: 'turn-1', status: 'failed' }; f.wakes.observe()
  await f.advance(2_000)
  f.thread.backgroundWork = []; f.wakes.observe(); await f.advance(2_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-failed', 'work-settled'])
})

it('counts background work and the roster\'s working sub-agents once where they overlap', async () => {
  const f = fixture()
  f.thread.backgroundWork = [backgroundTask(1), backgroundTask(2)]; codexSubAgents(f.thread, 2); f.thread.monitoring = [monitor(1)]
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  expect(f.wakes.news().find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(3)
})

it('wakes no one for a held busy finish once a new turn begins, owes it no work-settled news, and carries it with the next finish', async () => {
  const f = fixture()
  f.thread.backgroundWork = [backgroundTask(1)]; finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.thread.backgroundWork = []; f.wakes.observe()
  await f.advance(2_000)
  // The thread is working again, so its old finish wakes no one (#2434).
  expect(f.delivered).toEqual([])
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe(); await f.advance(2_000)
  // The next turn's finish wakes Watcher, and the first rides with it in the same wake-up.
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind !== 'evidence-changed').map(event => [event.kind, event.turnId]))
    .toEqual([['turn-finished', 'turn-1'], ['turn-finished', 'turn-2']])
})

function restarted(f: ReturnType<typeof fixture>, restoredEvents?: WatcherWakeOptions['restoredEvents']) {
  f.wakes.close()
  const delivered: WatcherNews[] = []
  const recovered = new WatcherWakeUp({ ordinaryBatch: SHORT_BATCH, snapshot: () => f.snapshot, record: () => f.record, canDeliver: () => true, now: f.now,
    deliver: async news => { delivered.push(structuredClone(news)) }, prune: async () => undefined, ...restoredEvents ? { restoredEvents } : {},
    remember: async ids => { f.record.wakeEventIds = [...f.record.wakeEventIds ?? [], ...ids] }, schedule: callback => { callback(); return () => undefined } })
  cleanups.push(() => recovered.close())
  return { recovered, delivered }
}

it('does not repeat work-settled news after a restart', async () => {
  const f = fixture()
  codexSubAgents(f.thread, 2); finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  codexSubAgents(f.thread, 0); f.wakes.observe(); await f.advance(2_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished', 'work-settled'])
  const { recovered, delivered } = restarted(f)
  recovered.start(); await recovered.drained()
  codexSubAgents(f.thread, 2); recovered.observe(); codexSubAgents(f.thread, 0); recovered.observe(); await recovered.drained()
  expect(delivered).toEqual([])
})

it('keeps a busy finish owed its work-settled news across a restart', async () => {
  const f = fixture()
  f.thread.providerId = 'claude'; f.thread.backgroundWork = [backgroundTask(1), backgroundTask(2)]; finish(f.thread)
  // A question goes at once and takes the busy finish with it.
  f.thread.requests = [{ id: 'question', kind: 'question', text: 'private question', options: [] }]; f.wakes.observe()
  await f.advance(2_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished', 'needs-user'])
  const { recovered, delivered } = restarted(f)
  f.thread.backgroundWork = []; f.thread.requests = []
  recovered.start(); await recovered.drained()
  expect(turnKinds(delivered)).toEqual(['work-settled'])
  recovered.observe(); await recovered.drained()
  expect(turnKinds(delivered)).toEqual(['work-settled'])
})

it('gives no work-settled news after a restart for a turn that finished with none', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  const { recovered, delivered } = restarted(f)
  recovered.start(); recovered.observe(); await recovered.drained()
  expect(delivered).toEqual([])
})

it('reads a queued busy finish after a restart as owed its work-settled news', async () => {
  const f = fixture()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe()
  const queued = f.wakes.news()
  expect(queued.map(event => event.kind)).toContain('turn-finished')
  f.thread.monitoring = []
  const { recovered, delivered } = restarted(f, () => queued)
  recovered.start(); await recovered.drained()
  expect(turnKinds(delivered)).toEqual(['work-settled'])
})

it('keeps a turn unsettled while a restart has left its sub-agents unknown', async () => {
  const f = fixture()
  codexSubAgents(f.thread, 2); finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  const { recovered, delivered } = restarted(f)
  // A restart cannot see how running sub-agents ended, so the roster holds them as unknown, not finished.
  f.thread.subagentSummary = { total: 2, working: 0, completed: 0, failed: 0, interrupted: 0, unknown: 2 }
  recovered.start(); recovered.observe(); await recovered.drained()
  expect(turnKinds(delivered)).toEqual([])
  f.thread.subagentSummary = { total: 2, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 0 }
  recovered.observe(); recovered.observe(); await recovered.drained()
  // The finish was held for its work before the restart, so it is told now, with its work-settled news.
  expect(turnKinds(delivered)).toEqual(['turn-finished', 'work-settled'])
})

it('reads a turn that finishes while a restart has left sub-agents unknown as not done, and settles it once they end', async () => {
  const f = fixture()
  // A restart cannot see how running sub-agents ended; a turn finishing beside them is not done until they resolve.
  f.thread.subagentSummary = { total: 2, working: 0, completed: 0, failed: 0, interrupted: 0, unknown: 2 }
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  expect(f.wakes.news().find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(2)
  f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered).toEqual([])
  f.thread.subagentSummary = { total: 2, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 0 }
  f.wakes.observe(); f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered.map(news => news.events.map(event => event.kind).filter(kind => kind !== 'evidence-changed'))).toEqual([['turn-finished', 'work-settled']])
  expect(f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(2)
})

// #2323: a Claude roster row whose ending Sotto missed (a launch failure stamped before its start, or a background agent's
// notification the stream never delivered) went unknown on restart and held the thread for good. Claude Code's own live
// report is what says its work runs; a Codex roster is still that report for Codex.
it.each([
  ['claude', 0, ['turn-finished']],
  ['codex', 1, []],
] as const)('reads a %s finish beside an unknown roster row and no live background work with a work count of %i', async (provider, count, kinds) => {
  const f = fixture()
  f.thread.providerId = provider
  f.thread.subagentSummary = { total: 3, working: 0, completed: 2, failed: 0, interrupted: 0, unknown: 1 }
  finish(f.thread); f.wakes.observe(); await f.advance(10_000)
  expect(f.wakes.news().find(event => event.kind === 'turn-finished')!.backgroundWorkCount ?? 0).toBe(count)
  expect(turnKinds(f.delivered)).toEqual(kinds)
})

it('owes nothing for work that starts after a finish was delivered as done', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(0)
  // Work seen on the same finished turn after Watcher heard it was done does not reopen it.
  f.thread.monitoring = [monitor(1)]; f.wakes.observe(); await f.advance(2_000)
  f.thread.monitoring = []; f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
})

it('holds work-settled news when work starts again before delivery and sends it once after the final zero', async () => {
  const f = fixture()
  f.thread.providerId = 'claude'; f.thread.backgroundWork = [backgroundTask(1), backgroundTask(2)]; finish(f.thread); f.wakes.observe()
  await f.advance(2_000)
  f.thread.backgroundWork = []; f.wakes.observe(); await f.advance(500)
  // Inside the batch window the turn's work starts again, so "the turn is done" would be false.
  f.thread.backgroundWork = [backgroundTask(3), backgroundTask(4)]; f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered)).toEqual([])
  f.thread.backgroundWork = []; f.wakes.observe(); await f.advance(2_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished', 'work-settled'])
  f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished', 'work-settled'])
})

it('gives no work-settled news for a paired host that does not report its work counts', async () => {
  const f = fixture(true, undefined, { reportsWork: () => hostId => hostId !== centerTarget.hostId })
  f.thread.providerId = 'claude'; f.thread.backgroundWork = [backgroundTask(1), backgroundTask(2)]; finish(f.thread); f.wakes.observe()
  await f.advance(2_000)
  // Missing counts are unknown, not none running: the finish carries no count and claims nothing about the work.
  const finished = f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!
  expect(finished).not.toHaveProperty('backgroundWorkCount')
  delete f.thread.backgroundWork; f.wakes.observe(); await f.advance(10_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
  expect(watcherNewsText(f.delivered[0]!)).not.toContain('work-settled')
})

it('holds what a finished turn’s background work changes for its work-settled news, and wakes Watcher once for it', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.thread.providerId = 'claude'; f.thread.backgroundWork = [backgroundTask(1)]; finish(f.thread); f.wakes.observe()
  await f.advance(5_000)
  // The finish waits for the work it left running (#1190).
  expect(f.delivered).toEqual([])
  // The turn's background work edits files. None of it wakes Watcher.
  for (const change of [{ changedFiles: 3 }, { insertions: 9 }, { deletions: 4 }, { ahead: 1 }]) { move(change); await f.advance(30_000) }
  expect(f.delivered).toEqual([])
  // The work ends: one wake-up says the turn is done and carries what the work changed.
  f.thread.backgroundWork = []; f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.map(kinds).map(list => [...list ?? []].sort())).toEqual([['evidence-changed', 'turn-finished', 'work-settled']])
  const told = f.delivered[0]!.events.find(event => event.kind === 'evidence-changed')!
  expect(told.revision).toBe(observationDigest(f.wakes.evidence.read(centerTarget).map(fact => fact.id).sort()))
  f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered).toHaveLength(1)
  // Its words travel beside Sotto's short message and never in it.
  expect(queuedWakeUpText([f.delivered[0]!], { tool: false })).toBe(WATCHER_WAKE_UP_PROMPT)
  expect(watcherWakeUpNote([f.delivered[0]!])).toContain('so the turn is done')
})

it('tells a busy finish once its monitoring ends, with what its turn changed, in one wake-up', async () => {
  const f = fixture(); gitFixture(f)
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe(); await f.advance(5_000)
  f.thread.monitoring = []; f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.map(kinds).map(list => [...list ?? []].sort())).toEqual([['evidence-changed', 'turn-finished', 'work-settled']])
})

it('names the operation a finished turn answers on its finish and work-settled news, as an identity only', async () => {
  const operationId = randomUUID()
  const answers = vi.fn((target: { threadId: string }, thread: AgentThread) => target.threadId === thread.id ? operationId : undefined)
  const f = fixture(true, undefined, { answers })
  f.thread.backgroundWork = [backgroundTask(1)]; finish(f.thread); f.wakes.observe()
  await f.advance(2_000)
  f.thread.backgroundWork = []; f.wakes.observe(); await f.advance(2_000)
  const events = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'turn-finished' || event.kind === 'work-settled')
  expect(events.map(event => [event.kind, event.operationId])).toEqual([['turn-finished', operationId], ['work-settled', operationId]])
  expect(watcherNewsText(f.delivered[0]!)).toContain(`This turn answers operation ${operationId}.`)
  expect(answers).toHaveBeenCalledWith(centerTarget, expect.objectContaining({ id: f.thread.id }), expect.objectContaining({ operations: expect.any(Array) }))
})

it('names no operation for a turn no brief of Watcher\'s began', async () => {
  const f = fixture(true, undefined, { answers: () => undefined })
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  const finished = f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!
  expect(finished.operationId).toBeUndefined()
  expect(watcherNewsText(f.delivered[0]!)).not.toContain('answers operation')
})

it('tells news afresh once its wake-up is let go with its send unknown, and only what is still true', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
  f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered).toHaveLength(1)
  // The queue let that wake-up go without knowing whether it was sent; it is never sent twice, so its news is told anew.
  f.wakes.settled(f.delivered[0]!.events, 'unknown'); await f.advance(2_000)
  expect(f.delivered).toHaveLength(2)
  expect(f.delivered[1]!.events.map(event => [event.kind, event.turnId])).toEqual([['turn-finished', 'turn-1']])
  // News that is no longer true stays untold: the thread has started its next turn.
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }
  f.wakes.settled(f.delivered[1]!.events, 'unknown'); await f.advance(10_000)
  expect(f.delivered).toHaveLength(2)
})

it('tries news observed afresh after unknown sends a bounded number of times, then only with news that needs Watcher', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  for (let miss = 1; miss < WAKE_UP_TRIES; miss++) { f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(2_000) }
  expect(f.delivered).toHaveLength(WAKE_UP_TRIES)
  // The last try missed too: what it held is observed afresh, and waits.
  f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(60_000)
  expect(f.delivered).toHaveLength(WAKE_UP_TRIES)
  f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered.map(kinds).at(-1)!.sort()).toEqual(['needs-user', 'turn-finished'])
  // One that reaches Watcher starts the count again.
  f.wakes.settled(f.delivered.at(-1)!.events, 'told')
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  finish(f.thread); f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe(); await f.advance(2_000)
  f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(2_000)
  expect(turnKinds(f.delivered.slice(-2))).toEqual(['turn-finished', 'turn-finished'])
})

it('keeps news that comes while Watcher’s hidden wake-up exists for the next one, and holds a failed one’s news for news that needs Watcher or its rest', async () => {
  let waking = false
  const f = fixture(true, undefined, { wakeUpQueued: () => waking })
  const watcher: AgentThread = { ...structuredClone(f.thread), id: f.record.current!.target.threadId, kind: 'watcher', title: 'Watcher', status: 'idle', lastTurn: { id: 'w-1', status: 'completed' } }
  f.snapshot.threads.push(watcher)
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(1)
  // It is being sent when a question comes: the question waits, saving nothing, and folds into nothing.
  waking = true
  f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered).toHaveLength(1)
  // The send surely did not go. The question is news it did not carry, so the next goes with both.
  waking = false; f.wakes.settled(f.delivered[0]!.events, 'failed'); await f.advance(2_000)
  expect(f.delivered).toHaveLength(2)
  expect(f.delivered[1]!.events.map(event => event.kind).sort()).toEqual(['needs-user', 'turn-finished'])
  // That one fails with nothing new beside it: its news waits for Watcher to come to rest.
  f.wakes.settled(f.delivered[1]!.events, 'failed'); await f.advance(60_000)
  expect(f.delivered).toHaveLength(2)
  watcher.status = 'running'; watcher.lastTurn = { id: 'w-2', status: 'running' }; f.wakes.observe(); await f.advance(10_000)
  watcher.status = 'idle'; watcher.lastTurn = { id: 'w-2', status: 'completed' }; f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(3)
  // That made the third miss in a row: past the bound, Watcher's rest makes no more, and only news that needs it does.
  expect(WAKE_UP_TRIES).toBe(3)
  f.wakes.settled(f.delivered.at(-1)!.events, 'failed')
  watcher.status = 'running'; f.wakes.observe(); watcher.status = 'idle'; f.wakes.observe(); await f.advance(60_000)
  expect(f.delivered).toHaveLength(3)
  f.thread.requests.push({ id: 'card-2', kind: 'question', text: 'secret', options: [] }); f.wakes.observe(); await f.advance(2_000)
  expect(f.delivered).toHaveLength(4)
  // A thread's own facts are no such news: they never make one by themselves.
  f.wakes.settled(f.delivered.at(-1)!.events, 'failed')
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'capture', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 4 })
  await f.advance(60_000)
  expect(f.delivered).toHaveLength(4)
})

it('lets a Git read hold only its own thread’s turn end, never a question beside it', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  await f.advance(500)
  f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  // The question goes with the usual batch; the finish waits for its Git read.
  await f.advance(2_000)
  expect(f.delivered.map(kinds)).toEqual([['needs-user']])
  await f.advance(3_000)
  expect(f.delivered.map(kinds)).toEqual([['needs-user'], ['turn-finished', 'evidence-changed']])
  // Finishes four seconds apart each wait for their own read, and a question among them still goes within the batch.
  f.thread.requests = []; f.wakes.observe()
  for (const [n, turn] of ['turn-2', 'turn-3', 'turn-4'].entries()) {
    f.thread.status = 'running'; f.thread.lastTurn = { id: turn, status: 'running' }; f.wakes.observe()
    f.thread.status = 'idle'; f.thread.lastTurn = { id: turn, status: 'completed' }; move({ changedFiles: n + 3 })
    if (n === 1) f.thread.requests = [{ id: 'card-2', kind: 'question', text: 'secret', options: [] }]
    f.wakes.observe()
    if (n === 1) { await f.advance(2_000); expect(f.delivered.at(-1)!.events.map(event => event.requestCardId)).toContain('card-2'); await f.advance(2_000) }
    else await f.advance(4_000)
  }
})

it('never wakes Watcher mid-turn when a Git read only sees a pull request’s link again', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  // GitHub's read of the linked pull request's checks wakes Watcher, once.
  f.checks('failed'); await f.advance(2_000)
  f.wakes.observe(); await f.advance(5_000)
  const told = f.delivered.length
  expect(told).toBeGreaterThan(0)
  // The worker's tool calls move the working copy; each Git read sees the same link, which is no news.
  for (const change of [{ changedFiles: 3 }, { insertions: 9 }, { deletions: 1 }, { ahead: 1 }]) { move(change); await f.advance(30_000) }
  expect(f.delivered).toHaveLength(told)
  expect(f.wakes.evidence.read(centerTarget).find(fact => fact.source === 'github' && fact.fact === 'pull-request-observed')).toMatchObject({ availability: 'available' })
})
it('counts a pull request’s change as needing Watcher, and a thread’s own facts as not', async () => {
  const f = fixture(), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.checks('failed'); await f.advance(2_000)
  const checks = f.delivered.at(-1)!.events
  expect(checks.map(event => event.kind)).toEqual(['evidence-changed'])
  expect(f.wakes.needsAttention(checks)).toBe(true)
  // The thread's own record of the link is read on its next observation, as part of that same pull request's news.
  f.wakes.observe(); await f.advance(5_000)
  const count = f.delivered.length
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; move({ changedFiles: 7 }); f.wakes.observe()
  await f.advance(5_000)
  expect(f.delivered).toHaveLength(count + 1)
  const own = f.delivered.at(-1)!.events.filter(event => event.kind === 'evidence-changed')
  expect(own).toHaveLength(1)
  expect(f.wakes.needsAttention(own)).toBe(false)
  expect(f.wakes.needsAttention(f.delivered.at(-1)!.events)).toBe(true)
})

it('tells quiet and pull request news afresh once their wake-up is let go with its send unknown, as a restart does', async () => {
  const f = fixture()
  await f.advance(WATCHER_QUIET_MS + 2_000)
  const quiet = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'quiet')
  expect(quiet).toHaveLength(1)
  f.checks('failed'); await f.advance(2_000)
  const checks = f.delivered.at(-1)!.events.filter(event => event.kind === 'evidence-changed')
  expect(checks).toHaveLength(1)
  const told = f.delivered.length
  // Nothing about the thread changes; only the wake-up that carried this news was let go.
  f.wakes.settled([...quiet, ...checks], 'unknown'); await f.advance(2_000)
  const again = f.delivered.slice(told).flatMap(news => news.events)
  expect(again.filter(event => event.kind === 'quiet')).toHaveLength(1)
  expect(again.filter(event => event.kind === 'evidence-changed')).toHaveLength(1)
  expect(f.wakes.needsAttention(again)).toBe(true)
})

it('keeps a retry that news needing Watcher earns while a wake-up is being saved, for the next wake-up (review P2)', async () => {
  let waking = false
  const f = fixture(true, undefined, { wakeUpQueued: () => waking })
  finish(f.thread); f.wakes.observe(); await f.advance(2_000)
  // That one missed, with nothing new beside it: the next needs news that needs Watcher.
  waking = true; f.wakes.settled(f.delivered[0]!.events, 'failed'); waking = false
  f.thread.requests = [{ id: 'card-1', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  // While that question's wake-up is being saved, a second question comes.
  const saving = deferredPromise()
  f.deliver.mockImplementationOnce(async news => { f.delivered.push(structuredClone(news)); await saving.promise })
  const flushed = f.advance(2_000)
  await vi.waitFor(() => expect(f.delivered).toHaveLength(2))
  f.thread.requests.push({ id: 'card-2', kind: 'question', text: 'secret', options: [] }); f.wakes.observe()
  saving.resolve(); await flushed
  waking = true
  await f.advance(10_000)
  expect(f.delivered).toHaveLength(2)
  // The first question's wake-up misses too. The second question is news it did not carry, so it makes the next.
  waking = false; f.wakes.settled(f.delivered[1]!.events, 'failed'); await f.advance(2_000)
  expect(f.delivered).toHaveLength(3)
  expect(f.delivered[2]!.events.map(event => event.requestCardId).filter(Boolean).sort()).toEqual(['card-1', 'card-2'])
})
function deferredPromise() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }

it('never sends a thread’s own facts alone when the news beside them went stale while their batch waited its turn (review P2)', async () => {
  const f = fixture()
  // A question's wake-up is being saved, so the next batch waits behind it.
  const saving = deferredPromise()
  f.deliver.mockImplementationOnce(async news => { f.delivered.push(structuredClone(news)); await saving.promise })
  f.thread.requests = [{ id: 'card', kind: 'question', text: 'secret', options: [] }]; f.wakes.observe()
  const first = f.advance(2_000)
  await vi.waitFor(() => expect(f.delivered).toHaveLength(1))
  // Meanwhile the turn ends with its working copy changed, and that batch is taken and waits its turn.
  finish(f.thread); f.wakes.observe()
  f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'capture', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 3 })
  const second = f.advance(2_000)
  // Before it goes, the thread starts its next turn: the finish is no longer true, and the facts beside it wake no one.
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  saving.resolve(); await first; await second; await f.advance(10_000)
  expect(f.delivered.slice(1).map(news => news.events.map(event => event.kind))).toEqual([])
  // They ride with the turn's next end, the question having been told already.
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }; f.wakes.observe()
  await f.advance(2_000)
  expect(f.delivered.at(-1)!.events.map(event => event.kind).sort()).toEqual(['evidence-changed', 'turn-finished'])
})

it('never wakes Watcher with a thread’s own facts alone, while its hidden wake-up is on its way or after it was told', async () => {
  let waking = false
  const f = fixture(true, undefined, { wakeUpQueued: () => waking }), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.checks('failed'); await f.advance(2_000)
  // The thread's own record of the link is read on its next observation, as part of that same pull request's news.
  f.wakes.observe(); await f.advance(5_000)
  f.delivered.splice(0, f.delivered.length - 1)
  expect(f.delivered.map(kinds)).toEqual([['evidence-changed']])
  // The worker's tool calls move the working copy while that wake-up is sent, and after it is told. None of it wakes Watcher.
  waking = true
  for (const change of [{ changedFiles: 3 }, { insertions: 9 }]) { move(change); await f.advance(30_000) }
  waking = false; f.wakes.settled(f.delivered[0]!.events, 'told')
  for (const change of [{ deletions: 1 }, { ahead: 1 }]) { move(change); await f.advance(30_000) }
  expect(f.delivered).toHaveLength(1)
  // They ride with the turn's end.
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.map(kinds)).toEqual([['evidence-changed'], ['turn-finished', 'evidence-changed']])
  expect(f.wakes.needsAttention(f.delivered[1]!.events.filter(event => event.kind === 'evidence-changed'))).toBe(false)
})

it('works out news only for watched threads', async () => {
  const f = fixture(), { move } = gitFixture(f)
  // A thread no request or watch names: its facts stay current, and no news is worked out for it.
  const other: AgentThread = { ...structuredClone(f.thread), id: 'unwatched', title: 'Unwatched' }
  f.snapshot.threads.push(other)
  const digest = vi.spyOn(f.wakes.evidence, 'digest')
  for (let n = 0; n < 5; n++) { other.messages = [{ id: `m-${n}`, role: 'assistant', text: 'x', createdAt: centerTime }]; f.wakes.observe() }
  expect(digest.mock.calls.filter(([target]) => target.threadId === 'unwatched')).toEqual([])
  void move
})

it('keeps a failed pull request’s news needing Watcher where a thread’s own facts replaced it, though it is no news that came since', async () => {
  let waking = false
  const f = fixture(true, undefined, { wakeUpQueued: () => waking }), { move } = gitFixture(f)
  f.wakes.observe(); await f.advance(2_000)
  f.checks('failed'); await f.advance(2_000)
  f.wakes.observe(); await f.advance(5_000)
  f.delivered.splice(0, f.delivered.length - 1)
  const pullRequest = f.delivered[0]!.events
  // While its wake-up is sent, the worker's turn ends and its working copy moves: the turn end carries the thread's facts.
  waking = true
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  move({ changedFiles: 6 }); await f.advance(5_000)
  expect(f.delivered).toHaveLength(1)
  // The send failed: the pull request's news goes back, and the facts that replaced it carry it.
  waking = false; f.wakes.settled(pullRequest, 'failed'); await f.advance(5_000)
  expect(f.delivered.map(news => kinds(news)!.sort())).toEqual([['evidence-changed'], ['evidence-changed', 'turn-finished']])
  const replaced = f.delivered[1]!.events.find(event => event.kind === 'evidence-changed')!
  expect(replaced.id).not.toBe(pullRequest[0]!.id)
  expect(f.wakes.needsAttention([replaced])).toBe(true)
  // The turn's end was the news that came since; with it told, the same facts failing again wait for Watcher.
  f.wakes.settled(f.delivered[1]!.events, 'failed'); await f.advance(60_000)
  expect(f.delivered).toHaveLength(2)
})
it('rechecks a batch of news with a fixed number of snapshot and record reads, whatever its size (#1023)', async () => {
  const reads = async (size: number) => {
    const count = { snapshots: 0, records: 0 }
    const own: { snapshot?: AgentHostSnapshot; record?: WatcherRecord } = {}
    let counting = false
    const f = fixture(false, undefined, { snapshot: () => { if (counting) count.snapshots++; return own.snapshot! },
      record: () => { if (counting) count.records++; return own.record! } })
    own.snapshot = f.snapshot; own.record = f.record; f.wakes.start()
    for (let n = 0; n < size; n++) f.thread.requests.push({ id: `question-${n}`, kind: 'question', text: 'Synthetic question', options: [] })
    f.wakes.observe()
    counting = true; await f.advance(2_000); counting = false
    expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'needs-user')).toHaveLength(size)
    return count
  }
  expect(await reads(24)).toEqual(await reads(2))
})

// #1190: quieter news.
const realBatch = { ordinaryBatch: { quietMs: WATCHER_ORDINARY_BATCH_MS, maxMs: WATCHER_ORDINARY_BATCH_MAX_MS } }
const question = (id = 'question') => ({ id, kind: 'question' as const, text: 'private question', options: [] })
function secondWorker(f: ReturnType<typeof fixture>, threadId = 'worker-2'): AgentThread {
  const thread: AgentThread = { ...structuredClone(f.thread), id: threadId, title: 'Second' }
  f.snapshot.threads.push(thread)
  f.record.requests[0]!.participants.push({ target: { ...centerTarget, threadId }, requestId: f.record.requests[0]!.id, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1 })
  return thread
}

it('sends ordinary news that comes close together as one wake-up, twenty seconds after the last of it', async () => {
  const f = fixture(true, undefined, realBatch), second = secondWorker(f)
  finish(f.thread); f.wakes.observe()
  await f.advance(10_000)
  expect(f.delivered).toEqual([])
  second.status = 'idle'; second.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  await f.advance(WATCHER_ORDINARY_BATCH_MS - 1)
  expect(f.delivered).toEqual([])
  await f.advance(1)
  expect(f.delivered.map(news => news.events.filter(event => event.kind === 'turn-finished').map(event => event.target.threadId).sort())).toEqual([['worker', 'worker-2']])
})

it('never holds ordinary news longer than a minute after the first of it, however much keeps coming', async () => {
  const f = fixture(true, undefined, realBatch)
  finish(f.thread); f.wakes.observe()
  // A new commit's checks passing every fifteen seconds: ordinary news that wakes Watcher, which keeps the trailing wait
  // from ending by itself. Comments moving would not: they only ride with news that wakes it (#2226).
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const passed = (n: number) => f.wakes.pullRequest({ url: prUrl, head: `head-${n}`, observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'passed', checkCount: 1 })
  passed(0)
  for (const n of [1, 2, 3]) { await f.advance(15_000); passed(n) }
  await f.advance(WATCHER_ORDINARY_BATCH_MAX_MS - 45_000 - 1)
  expect(f.delivered).toEqual([])
  await f.advance(1)
  expect(f.delivered).toHaveLength(1)
  expect(kinds(f.delivered[0])?.sort()).toEqual(['evidence-changed', 'turn-finished'])
})

it('sends a question within seconds, and the ordinary news waiting beside it goes with it', async () => {
  const f = fixture(true, undefined, realBatch)
  finish(f.thread); f.wakes.observe()
  await f.advance(5_000)
  f.thread.requests.push(question()); f.wakes.observe()
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.map(news => kinds(news)?.sort())).toEqual([['needs-user', 'turn-finished']])
})

it('tells a finish whose work never settles once it has waited twenty minutes, while the work keeps making progress', async () => {
  const f = fixture()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe()
  for (let minute = 1; minute < 20; minute++) {
    await f.advance(60_000)
    f.thread.messages.push({ id: `progress-${minute}`, role: 'assistant', text: 'still watching', createdAt: new Date(f.now()).toISOString() }); f.wakes.observe()
  }
  expect(f.delivered).toEqual([])
  await f.advance(60_000 + WATCHER_BATCH_MS)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
  expect(f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!.backgroundWorkCount).toBe(1)
})

it('wakes Watcher for a pull request only when its checks fail, every check passes or it merges, and lets the rest ride (#2226, #2432)', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  let settled = 0
  /** Each wake-up a read makes reaches Watcher, so what it carried is told. */
  const read = async (said: Partial<Parameters<WatcherWakeUp['pullRequest']>[0]>) => {
    f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', ...said })
    await f.advance(WATCHER_BATCH_MS)
    for (const news of f.delivered.slice(settled)) f.wakes.settled(news.events, 'told')
    settled = f.delivered.length; await f.wakes.drained()
    return f.delivered.length
  }
  // Checks starting, a check count growing and a new head ride along: no wake-up of their own.
  expect(await read({ checks: 'pending', checkCount: 1 })).toBe(0)
  expect(await read({ checks: 'pending', checkCount: 4 })).toBe(0)
  expect(await read({ head: 'h2', checks: 'pending', checkCount: 4 })).toBe(0)
  expect(await read({ head: 'h2', checks: 'failed', checkCount: 4 })).toBe(1)
  // The required checks passing while others run rides, since the merge train waits for every check (#2432); every check
  // passing on that commit wakes Watcher, once.
  expect(await read({ head: 'h2', checks: 'pending', checkCount: 4, requiredPassed: true })).toBe(1)
  expect(await read({ head: 'h2', checks: 'passed', checkCount: 4 })).toBe(2)
  expect(await read({ head: 'h2', checks: 'passed', checkCount: 4 })).toBe(2)
  // A conflict, approval, a review asking for changes and comments moving wake no one: they ride with what does.
  expect(await read({ head: 'h2', checks: 'passed', conflicting: false })).toBe(2)
  expect(await read({ head: 'h2', checks: 'passed', conflicting: true })).toBe(2)
  expect(await read({ head: 'h2', checks: 'passed', reviewApproved: true })).toBe(2)
  expect(await read({ head: 'h2', changesRequested: true })).toBe(2)
  expect(await read({ head: 'h2', remarks: 'comments:1' })).toBe(2)
  expect(await read({ head: 'h2', remarks: 'comments:2' })).toBe(2)
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toBe(
    'Pull request #9: approved; conflicts with its base branch; a review asks for changes; its comments or reviews changed; read them on GitHub.')
  // A new commit's checks passing wakes Watcher again, and what waited goes with it.
  expect(await read({ head: 'h3', checks: 'passed', checkCount: 4 })).toBe(3)
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toBeUndefined()
  expect(await read({ head: 'h3', state: 'merged' })).toBe(4)
})

it('lets a closed pull request ride with the next news that wakes Watcher (#2226)', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'pending', checkCount: 1 })
  await f.advance(WATCHER_BATCH_MAX_MS)
  f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: 'closed' })
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered.map(news => kinds(news)?.sort())).toEqual([['evidence-changed', 'turn-finished']])
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toBe('Pull request #9: closed without merging.')
})

it('lets comments that wait ride with a question that comes in the same pass as a Git change (#2226)', async () => {
  const f = fixture(), { git } = gitFixture(f)
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const read = (remarks: string) => f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', remarks })
  read('comments:1'); read('comments:2'); await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  // One pass sees the working copy move and a question appear: the question's news leaves the comments' out of date.
  Object.assign(git, { changedFiles: 5, readAt: new Date(f.now()).toISOString() })
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered.map(news => kinds(news)?.sort())).toEqual([['evidence-changed', 'needs-user']])
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toContain('its comments or reviews changed')
})

it('keeps a card in the note when the riding news before it would fill the note (#2226)', async () => {
  const f = fixture()
  const restarted = Array.from({ length: 49 }, (_, n): AgentThread => ({ id: `restarted-${n}`, providerId: 'claude', projectId: 'project', modelId: 'model',
    title: `Restarted ${n}`, status: 'running', lastTurn: { id: `turn-${n}`, status: 'running' }, messages: [], requests: [] }))
  f.snapshot.threads.push(...restarted)
  f.wakes.threadsRestarted('claude', restarted.map(thread => ({ hostId: centerTarget.hostId, threadId: thread.id })))
  await f.advance(WATCHER_BATCH_MAX_MS)
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const text = watcherNewsText(f.delivered[0]!)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1_024)
  expect(text).toContain('This thread waits on the user to answer its request')
})

it('puts what wakes Watcher ahead of news that rides, and keeps what one wake-up has no room for (#2226)', async () => {
  const f = fixture()
  // A usage limit's reset restarts more threads than one wake-up's news names: news that only rides.
  const restarted = Array.from({ length: 60 }, (_, n): AgentThread => ({ id: `restarted-${n}`, providerId: 'claude', projectId: 'project', modelId: 'model',
    title: `Restarted ${n}`, status: 'running', lastTurn: { id: `turn-${n}`, status: 'running' }, messages: [], requests: [] }))
  f.snapshot.threads.push(...restarted)
  f.wakes.threadsRestarted('claude', restarted.map(thread => ({ hostId: centerTarget.hostId, threadId: thread.id })))
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toHaveLength(1)
  expect(kinds(f.delivered[0])).toContain('needs-user')
  const first = f.delivered[0]!.events.filter(event => event.kind === 'threads-restarted').length
  expect(first).toBeLessThan(60)
  // What did not fit waits for the next news that wakes Watcher.
  expect(f.wakes.news().filter(event => event.kind === 'threads-restarted').length).toBeGreaterThanOrEqual(60 - first)
  f.wakes.settled(f.delivered[0]!.events, 'told'); await f.wakes.drained()
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const told = new Set(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'threads-restarted').map(event => event.target.threadId))
  expect(told.size).toBe(60)
})

describe('news that rides with the user’s own message to Watcher (#2226)', () => {
  const waitingComments = async (f: ReturnType<typeof fixture>) => {
    f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
    for (const remarks of ['comments:1', 'comments:2']) f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', remarks })
    await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered).toEqual([])
  }

  it('takes what waits, tells it once the message went, and no wake-up carries it again', async () => {
    const f = fixture()
    await waitingComments(f)
    const riding = f.wakes.takeRiding(centerTarget)!
    expect(kinds(riding.news)).toEqual(['evidence-changed'])
    expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toContain('its comments or reviews changed')
    expect(f.wakes.takeRiding(centerTarget)).toBeUndefined()
    riding.told()
    expect(f.wakes.untoldAttention(centerTarget).size).toBe(0)
    finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered.map(kinds)).toEqual([['turn-finished']])
  })

  it('puts it back when the message never went, so it rides with the next wake-up', async () => {
    const f = fixture()
    await waitingComments(f)
    f.wakes.takeRiding(centerTarget)!.back()
    finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered.map(news => kinds(news)?.sort())).toEqual([['evidence-changed', 'turn-finished']])
    expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toContain('its comments or reviews changed')
  })

  it('makes its pull request news again when it went out of date before the message failed to go', async () => {
    const f = fixture()
    await waitingComments(f)
    const riding = f.wakes.takeRiding(centerTarget)!
    // A check count moving while the send is tried leaves the taken evidence out of date.
    f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'pending', checkCount: 2 })
    riding.back()
    finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(kinds(f.delivered.at(-1))?.sort()).toEqual(['evidence-changed', 'turn-finished'])
    expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toContain('its comments or reviews changed')
  })

  it('leaves a thread’s riding news for its own news that wakes Watcher, and takes nothing that wakes it', async () => {
    const f = fixture()
    await waitingComments(f)
    f.thread.requests.push(question()); f.wakes.observe()
    expect(f.wakes.takeRiding(centerTarget)).toBeUndefined()
  })
})

it('tells Watcher of a receipt only when it says something a tool’s answer did not', async () => {
  const f = fixture(), operation = f.record.operations[0]!
  operation.deliveryState = 'failed'; operation.refusalCode = 'THREAD_BUSY'
  // The tool's answer was this refusal: no news of it.
  f.wakes.toldReceipt(operation); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toEqual([])
  // A send that later turns out uncertain is news.
  operation.deliveryState = 'uncertain'; delete operation.refusalCode; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.map(kinds)).toEqual([['delivery-changed']])
})

it('tells a turn’s end once when its thread takes part in several requests, and not again under a newer one', async () => {
  const f = fixture(), first = f.record.requests[0]!
  const another = (rootUserMessageId: string): WatcherRecord['requests'][number] => {
    const id = randomUUID()
    return { ...structuredClone(first), id, rootUserMessageId, participants: first.participants.map(item => ({ ...item, requestId: id })) }
  }
  const second = another('root-2')
  f.record.requests.push(second)
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'turn-finished').map(event => event.requestId)).toEqual([second.id])
  f.record.requests.push(another('root-3')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
})

it('tells a delegated thread’s question as news of the watched thread that delegated it, and nothing else of it', async () => {
  const f = fixture()
  const child: AgentThread = { ...structuredClone(f.thread), id: 'delegated', title: 'Delegated', delegatedBy: f.thread.id, status: 'idle', lastTurn: { id: 'child-turn', status: 'completed' } }
  f.snapshot.threads.push(child)
  // Even watched itself, the delegated thread is its delegating thread's to see through.
  f.record.requests[0]!.participants.push({ target: { ...centerTarget, threadId: child.id }, requestId: f.record.requests[0]!.id, startedBy: 'user', generation: 0, state: 'participating', promptCount: 0 })
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toEqual([])
  child.requests.push(question('child-question')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  const card = f.delivered.flatMap(news => news.events)
  expect(card).toEqual([expect.objectContaining({ kind: 'needs-user', target: centerTarget, delegatedThreadId: child.id, requestCardId: 'child-question' })])
  expect(watcherNewsText(f.delivered[0]!)).toContain('A thread this one delegated to, delegated, has a question for the user. Open that thread to answer it.')
  // Answered on the delegated thread, the card is no longer due.
  child.requests = []
  expect(f.wakes.dueAll(card)).toEqual([false])
})

it('carries the start of the newest turn’s own reply, in the worker’s words, cut at five hundred characters', () => {
  const thread: AgentThread = { id: 'worker', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle',
    lastTurn: { id: 'turn-1', status: 'completed', messageId: 'brief' }, requests: [], messages: [
      { id: 'brief', role: 'user', text: 'Do the thing', createdAt: centerTime },
      { id: 'reply', role: 'assistant', text: 'é'.repeat(WATCHER_NEWS_REPLY_CHARS + 20), createdAt: centerTime }] }
  const long = watcherReplyStart(thread, 'turn-1', watcherNewestTurnReply(thread))!
  expect(long).toContain(`Its reply begins, in the worker's words: "${'é'.repeat(WATCHER_NEWS_REPLY_CHARS)}"`)
  // The rest is read_operation's for a turn that answers an operation, and read_thread's for one that does not.
  expect(long).toContain('(cut; read_thread has the rest)')
  expect(watcherReplyStart(thread, 'turn-1', watcherNewestTurnReply(thread), true)).toContain('(cut; read_operation has the rest)')
  expect(watcherReplyStart(thread, 'turn-1', watcherNewestTurnReply(thread), true, true)).toContain('(cut; read_thread has the rest)')
  // A reply given whole says so: that is what lets Watcher act on it without reading the thread (#1419).
  thread.messages[1]!.text = 'Done. PR #12 is open.'
  expect(watcherReplyStart(thread, 'turn-1', watcherNewestTurnReply(thread))).toBe('Its whole reply, in the worker\'s words: "Done. PR #12 is open.".')
  expect(watcherReplyStart(thread, 'turn-0', watcherNewestTurnReply(thread))).toBeUndefined()
  expect(watcherReplyStart({ ...thread, status: 'running' }, 'turn-1', watcherNewestTurnReply(thread))).toBeUndefined()
  // A steer's turn that failed before it replied carries no reply: the one above it is the turn before's.
  const steered: AgentThread = { ...thread, status: 'error', lastTurn: { id: 'turn-2', status: 'failed', messageId: 'steer' }, messages: [
    { id: 'brief', role: 'user', text: 'Do the thing', createdAt: centerTime },
    { id: 'steer', role: 'user', text: 'Also this', createdAt: centerTime },
    { id: 'reply', role: 'assistant', text: 'Done with the thing.', createdAt: centerTime, turnMessageId: 'brief' }] }
  expect(watcherNewestTurnReply(steered)).toBeUndefined()
})

it('calls a reply its last message, not the whole turn, when the turn said more before it (#1434)', () => {
  const thread: AgentThread = { id: 'worker', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle',
    lastTurn: { id: 'turn-1', status: 'completed', messageId: 'brief' }, requests: [], messages: [
      { id: 'brief', role: 'user', text: 'Do the thing', createdAt: centerTime },
      { id: 'reply-1', role: 'assistant', text: 'Findings: the cache is stale.', createdAt: centerTime },
      { id: 'reply-2', role: 'assistant', text: 'Done, see above.', createdAt: centerTime }] }
  const reply = watcherNewestTurnReply(thread)!
  expect(reply.id).toBe('reply-2')
  expect(watcherNewestTurnSaidMore(thread)).toBe(true)
  expect(watcherReplyStart(thread, 'turn-1', reply, false, watcherNewestTurnSaidMore(thread)))
    .toBe('Its last message, in the worker\'s words: "Done, see above." (the turn said more before it; read_thread has the rest).')
  expect(watcherReplyStart(thread, 'turn-1', reply, true, watcherNewestTurnSaidMore(thread)))
    .toBe('Its last message, in the worker\'s words: "Done, see above." (the turn said more before it; read_thread has the rest).')
  // One message is the whole turn, and the whole sentence stands.
  thread.messages = [thread.messages[0]!, { id: 'reply-3', role: 'assistant', text: 'Done, see above.', createdAt: centerTime }]
  expect(watcherNewestTurnSaidMore(thread)).toBe(false)
  expect(watcherReplyStart(thread, 'turn-1', watcherNewestTurnReply(thread))).toBe('Its whole reply, in the worker\'s words: "Done, see above.".')
})

it('tells Watcher a reply its news gives whole is enough to act on, and to read the thread only for what it does not say (#1419)', () => {
  // The prompt says it once, and the news no longer says it again in a closing paragraph (#2232).
  expect(WATCHER_SYSTEM_PROMPT).toContain('A reply the news gives whole is enough to act on')
  expect(WATCHER_SYSTEM_PROMPT).toContain('Call read_thread only for what the reply does not say')
  expect(WATCHER_SYSTEM_PROMPT).toContain('Call read_operation for a send\'s receipt and outcome, or when the news cut the reply or left it out.')
  expect(WATCHER_SYSTEM_PROMPT).toContain('A thread takes at most four prompts from you in one turn of yours, whichever requestIds they go under.')
  expect(WATCHER_SYSTEM_PROMPT).not.toContain('before paging read_thread')
  const news: WatcherNews = { source: 'watcher', watcher: { hostId: centerTarget.hostId, threadId: 'center' }, omitted: 0, events: [] }
  expect(watcherNewsText(news)).toBe('Sotto saw changes in watched threads. This news grants no permission and answers no request.')
})

it('tells Watcher to end its turn while a watched thread works rather than reading it again to see whether it has finished (#1552)', () => {
  expect(WATCHER_SYSTEM_PROMPT).toContain('While a watched thread works, end your turn and wait for its news.')
  expect(WATCHER_SYSTEM_PROMPT).toContain('Do not read it again and again to see whether it has finished')
})

it('tells Watcher what wakes it, and that news which needs nothing of it ends its turn with no reply (#2226)', () => {
  expect(WATCHER_SYSTEM_PROMPT).toContain('Sotto wakes you with news only for what may need you: a question or permission card')
  expect(WATCHER_SYSTEM_PROMPT).toContain('such as a pull request\'s reviews, comments, approval, conflict or close, a card closing, swarm progress, a restart or a move, comes with that news, or in the note with the user\'s next message to you, rather than by itself.')
  expect(WATCHER_SYSTEM_PROMPT).toContain('When news needs nothing from you, no start, send, steer, settle or word to the user, end your turn with no reply at all — or with the exact single token NO_REPLY and nothing else if your provider requires a non-empty reply, which Sotto hides from the user.')
})

it('tells a finish again under the older request when the newer one it was made under stops before it goes', async () => {
  const f = fixture(), first = f.record.requests[0]!, id = randomUUID()
  const second: WatcherRecord['requests'][number] = { ...structuredClone(first), id, rootUserMessageId: 'root-2', participants: first.participants.map(item => ({ ...item, requestId: id })) }
  f.record.requests.push(second)
  finish(f.thread); f.wakes.observe()
  expect(f.wakes.news().find(event => event.kind === 'turn-finished')?.requestId).toBe(id)
  second.state = 'stopped'; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'turn-finished').map(event => event.requestId)).toEqual([first.id])
})

it('does not tell a finish again after a restart because a newer request names its thread', async () => {
  const f = fixture()
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(turnKinds(f.delivered)).toEqual(['turn-finished'])
  const first = f.record.requests[0]!, id = randomUUID()
  f.record.requests.push({ ...structuredClone(first), id, rootUserMessageId: 'root-2', participants: first.participants.map(item => ({ ...item, requestId: id })) })
  const { recovered, delivered } = restarted(f)
  recovered.start(); recovered.observe(); await recovered.drained()
  expect(turnKinds(delivered)).toEqual([])
})

it('keeps a busy finish owed its work-settled news when its thread moves to a standing watch', async () => {
  const f = fixture()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  f.record.watches = [{ id: randomUUID(), target: centerTarget, createdAt: centerTime, generation: 0 }]; f.wakes.observe()
  f.thread.monitoring = []; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(turnKinds(f.delivered)).toContain('work-settled')
})

it('tells a ripe busy finish even after a wake-up before it missed', async () => {
  const f = fixture()
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  f.thread.requests = []
  f.wakes.settled(f.delivered[0]!.events, 'failed'); await f.wakes.drained()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe()
  for (let minute = 1; minute < 20; minute++) {
    await f.advance(60_000)
    f.thread.messages.push({ id: `progress-${minute}`, role: 'assistant', text: 'still watching', createdAt: new Date(f.now()).toISOString() }); f.wakes.observe()
  }
  await f.advance(60_000 + WATCHER_BATCH_MS)
  expect(f.delivered.at(-1)!.events.map(event => event.kind)).toContain('turn-finished')
})

it('does not wake Watcher for checks that failed and went back to running before the news went', async () => {
  const f = fixture()
  f.checks('failed'); await f.advance(500); f.checks('pending'); await f.advance(WATCHER_BATCH_MS * 3)
  expect(f.delivered).toEqual([])
})

it('tells a delegated thread’s cards whatever the watched thread above it is doing, each its own', async () => {
  const f = fixture()
  f.thread.clientConnected = false
  const child = (id: string, delegatedBy: string): AgentThread => {
    const thread: AgentThread = { ...structuredClone(f.thread), id, title: id, delegatedBy, clientConnected: true, status: 'running', requests: [] }
    f.snapshot.threads.push(thread)
    return thread
  }
  // Two delegated threads on their own app servers can each have a card of the same ID, and one delegated in turn.
  const a = child('a', f.thread.id), b = child('b', f.thread.id), c = child('c', 'b')
  for (const thread of [a, b, c]) thread.requests.push(question('rpc:1'))
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  const cards = f.delivered.flatMap(news => news.events)
  expect(cards.map(event => [event.kind, event.target.threadId, event.delegatedThreadId]).sort()).toEqual([
    ['needs-user', 'worker', 'a'], ['needs-user', 'worker', 'b'], ['needs-user', 'worker', 'c']])
})

it('drops a delegated thread’s waiting news once the thread that delegated it is watched', async () => {
  const f = fixture(), parent = secondWorker(f, 'parent')
  // Only the delegated thread is watched at first: its finish waits in the batch.
  f.record.requests[0]!.participants = f.record.requests[0]!.participants.filter(item => item.target.threadId !== 'parent')
  f.thread.delegatedBy = parent.id
  finish(f.thread); f.wakes.observe()
  expect(f.wakes.news().map(event => event.kind)).toContain('turn-finished')
  f.record.requests[0]!.participants.push({ target: { ...centerTarget, threadId: parent.id }, requestId: f.record.requests[0]!.id, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1 })
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MS * 3)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.target.threadId === f.thread.id)).toEqual([])
})

it('leaves a busy finish waiting when other ordinary news goes', async () => {
  const f = fixture(), second = secondWorker(f)
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe()
  second.status = 'idle'; second.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS * 3)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'turn-finished').map(event => event.target.threadId)).toEqual(['worker-2'])
  expect(f.wakes.news().some(event => event.kind === 'turn-finished' && event.target.threadId === 'worker')).toBe(true)
})

it('sends ordinary news at its minute cap while a late Git-backed finish waits for its own read', async () => {
  const f = fixture(true, undefined, realBatch), second = secondWorker(f)
  gitFixture(f)
  second.status = 'idle'; second.lastTurn = { id: 'turn-1', status: 'completed' }; f.wakes.observe()
  // Passing checks: ordinary news. Checks that newly fail go in the short batch, as a failure does.
  for (const state of ['passed', 'pending', 'passed'] as const) { await f.advance(15_000); f.checks(state) }
  await f.advance(14_000)
  finish(f.thread); f.wakes.observe()
  await f.advance(WATCHER_ORDINARY_BATCH_MAX_MS - 59_000)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.events.some(event => event.kind === 'turn-finished' && event.target.threadId === 'worker-2')).toBe(true)
  expect(f.delivered[0]!.events.some(event => event.kind === 'turn-finished' && event.target.threadId === 'worker')).toBe(false)
})

it('ignores a late pull request read that is older than the one Sotto holds', () => {
  const store = new WatcherEvidenceStore(), url = prUrl
  store.pullRequest(centerTarget, { url, head: 'h2', observedAt: '2026-10-19T10:00:02.000Z', availability: 'available', conflicting: false })
  store.pullRequest(centerTarget, { url, head: 'h1', observedAt: '2026-10-19T10:00:01.000Z', availability: 'available', conflicting: true })
  expect([...store.attentionByPullRequest(centerTarget).values()].flatMap(kinds => [...kinds])).not.toContain('conflicting')
})

// November 10, 2026 (#2432): #2408's news said its required checks passed while both iPhone journeys still ran, and Watcher
// had to hold the merge by hand. Zach's pick: the train waits for every check.
it('says nothing of the required checks passing until every check has finished, which wakes Watcher', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const read = (said: Partial<Parameters<WatcherWakeUp['pullRequest']>[0]>) =>
    f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', checkCount: 5, ...said })
  read({ checks: 'pending', requiredPassed: true, pendingChecks: { required: 0, optional: 2 } })
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(0)
  expect(watcherPullRequestWords(f.wakes.evidence.attentionByPullRequest(centerTarget), f.thread)).toBeUndefined()
  read({ checks: 'passed', requiredPassed: true })
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
})

// Review of #2443: an optional check that failed early was told, and nothing woke Watcher once the rest finished.
it('wakes Watcher once every check has finished with the required ones passing, after an optional one failed early', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const read = (said: Partial<Parameters<WatcherWakeUp['pullRequest']>[0]>) =>
    f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', checkCount: 5, ...said })
  read({ checks: 'failed', requiredPassed: false, pendingChecks: { required: 2, optional: 1 } })
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  f.wakes.settled(f.delivered[0]!.events, 'told'); await f.wakes.drained()
  read({ checks: 'failed', requiredPassed: true, pendingChecks: { required: 0, optional: 1 } })
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  read({ checks: 'failed', requiredPassed: true })
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(2)
  expect(watcherPullRequestWords(f.wakes.evidence.attentionByPullRequest(centerTarget), f.thread)).toContain('every check finished on its newest commit and its required checks passed, but an optional check did not')
})

it('says a busy finish once beside its work-settled news, and lets Sotto’s detail give way before any event', () => {
  const event = (kind: 'turn-finished' | 'work-settled', id: string) => ({ id, kind, requestId: randomUUID(), target: centerTarget, generation: 0,
    observedAt: centerTime, turnId: 'turn-1', backgroundWorkCount: kind === 'turn-finished' ? 2 : 0 })
  const news: WatcherNews = { source: 'watcher', watcher: { hostId: centerTarget.hostId, threadId: 'center' }, omitted: 0,
    events: [event('turn-finished', 'finish'), event('work-settled', 'settled')] }
  const text = watcherNewsText(news, item => item.kind === 'work-settled' ? 'Its reply is, in the worker\'s words: "Done.".' : undefined)
  expect(text).not.toContain('The foreground turn finished')
  expect(text).toContain('so the turn is done. This is not review or merge approval. Its reply is, in the worker\'s words: "Done.". Use requestId')
  const crowded = watcherNewsText(news, () => 'x'.repeat(20_000))
  expect(crowded).toContain('so the turn is done.')
  expect(crowded).not.toContain('xxx')
})

it('wakes Watcher again when checks fail again on the same commit after it was told of the first failure', async () => {
  const f = fixture()
  f.checks('failed'); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  f.wakes.settled(f.delivered[0]!.events, 'told'); await f.wakes.drained()
  f.checks('pending'); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  f.checks('failed'); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(2)
})

it('ends a required-checks pass when the pull request moves to another commit', () => {
  const store = new WatcherEvidenceStore()
  // Every check finished, the required ones passing and an optional one not (#2432): only then is the pass a fact.
  store.pullRequest(centerTarget, { url: prUrl, head: 'h1', observedAt: '2026-10-19T10:00:01.000Z', availability: 'available', checks: 'failed', requiredPassed: true })
  expect([...store.attentionByPullRequest(centerTarget).values()].flatMap(kinds => [...kinds])).toContain('required-passed')
  store.pullRequest(centerTarget, { url: prUrl, head: 'h2', observedAt: '2026-10-19T10:00:02.000Z', availability: 'available', checks: 'unknown', conflicting: false })
  expect([...store.attentionByPullRequest(centerTarget).values()].flatMap(kinds => [...kinds])).not.toContain('required-passed')
})

it('gives no reply for a newest turn Sotto cannot place, never the turn before’s', () => {
  const thread = { id: 'worker', providerId: 'claude', projectId: 'project', modelId: 'model', title: 'Worker', status: 'error', requests: [],
    lastTurn: { id: 'self-turn', status: 'failed' },
    activities: [{ id: 'turn-activity', turnId: 'brief', sequence: 0, kind: 'turn', title: 'Turn', status: 'completed' }],
    messages: [{ id: 'brief', role: 'user', text: 'Do the thing', createdAt: centerTime },
      { id: 'reply', role: 'assistant', text: 'Done with the thing.', createdAt: centerTime }] } as unknown as AgentThread
  expect(watcherNewestTurnReply(thread)).toBeUndefined()
  expect(watcherNewestTurnReply({ ...thread, status: 'idle', lastTurn: { id: 'brief', status: 'completed' } })?.id).toBe('reply')
})

it('lets queued news of a conflict go no more once the conflict has cleared', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'pending', conflicting: false })
  await f.advance(WATCHER_BATCH_MS)
  f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now() + 1).toISOString(), availability: 'available', checks: 'pending', conflicting: true })
  // A conflict rides with news that wakes Watcher (#2226), here a finish. The wake-up is made and waits in Watcher's
  // queue while Watcher is busy.
  await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')).toEqual([])
  finish(f.thread); f.wakes.observe()
  await f.advance(WATCHER_BATCH_MS)
  const queued = f.delivered.at(-1)!.events.filter(event => event.kind === 'evidence-changed')
  expect(queued).toHaveLength(1)
  expect(f.wakes.dueAll(queued)).toEqual([true])
  f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now() + 2).toISOString(), availability: 'available', checks: 'pending', conflicting: false })
  expect(f.wakes.dueAll(queued)).toEqual([false])
})

it('sends news of checks that newly fail within seconds, as it sends a failed turn', async () => {
  const f = fixture(true, undefined, realBatch)
  f.checks('failed'); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.map(kinds)).toEqual([['evidence-changed']])
})

it('carries words only for what a pull request says that Watcher has not been told', async () => {
  const f = fixture()
  f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
  const read = (said: Partial<Parameters<WatcherWakeUp['pullRequest']>[0]>, at: number) =>
    f.wakes.pullRequest({ url: prUrl, head: 'h1', observedAt: new Date(f.now() + at).toISOString(), availability: 'available', ...said })
  read({ remarks: 'comments:1' }, 0); read({ remarks: 'comments:2' }, 1); await f.advance(WATCHER_BATCH_MS)
  // Comments moving wake no one (#2226): their words go with the turn's end.
  expect(f.delivered).toEqual([])
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(kinds(f.delivered[0])?.sort()).toEqual(['evidence-changed', 'turn-finished'])
  expect(f.delivered).toHaveLength(1)
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toContain('its comments or reviews changed')
  f.wakes.settled(f.delivered.at(-1)!.events, 'told'); await f.wakes.drained()
  // Told: a later turn's end does not tell it again.
  expect(watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread)).toBeUndefined()
})

it('finds the topmost watched thread of a long delegation chain', () => {
  const threads = Array.from({ length: 10 }, (_, n) => ({ id: `t${n}`, ...n ? { delegatedBy: `t${n - 1}` } : {} }) as AgentThread)
  const key = (id: string) => JSON.stringify([centerTarget.hostId, id])
  const owners = watcherDelegationOwners({ hostId: centerTarget.hostId, threads }, new Set([key('t0'), key('t5')]))
  expect(owners.get(key('t9'))).toBe(key('t0'))
  expect(owners.get(key('t5'))).toBe(key('t0'))
})

it('records a delegated thread’s card for Watcher’s pane on the delegated thread, where it stands', () => {
  const event = (delegatedThreadId?: string) => ({ id: randomUUID(), kind: 'needs-user' as const, requestId: randomUUID(), target: centerTarget, generation: 0,
    observedAt: centerTime, requestCardId: 'rpc:1', requestCardKind: 'question' as const, ...delegatedThreadId ? { delegatedThreadId } : {} })
  const news: WatcherNews = { source: 'watcher', watcher: { hostId: centerTarget.hostId, threadId: 'center' }, omitted: 0, events: [event(), event('delegated')] }
  expect(watcherNewsAsks([news]).map(ask => ask.target)).toEqual([centerTarget, { hostId: centerTarget.hostId, threadId: 'delegated' }])
})

it('carries a held busy finish whose thread moved on with the next wake, even after a wake-up before it missed', async () => {
  const f = fixture()
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  f.thread.requests = []
  f.wakes.settled(f.delivered[0]!.events, 'failed'); await f.wakes.drained()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  // Moved on, it wakes no one by itself (#2434), and rides with the next news that does.
  expect(f.delivered).toHaveLength(1)
  f.thread.requests.push(question('later')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.at(-1)!.events.find(event => event.kind === 'turn-finished')?.turnId).toBe('turn-1')
})

it('lets a moved-on busy finish ride with any wake, ordinary ones too (#2434)', async () => {
  const f = fixture(), second = secondWorker(f)
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toEqual([])
  // Another thread's ordinary finish wakes Watcher, and the moved-on finish goes with it.
  finish(second); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(1)
  expect(f.delivered[0]!.events.filter(event => event.kind === 'turn-finished').map(event => `${event.target.threadId} ${event.turnId}`).sort())
    .toEqual([`${f.thread.id} turn-1`, `${second.id} turn-1`].sort())
})

it('sets no deadline for a moved-on busy finish, so no pass runs again and again once twenty minutes are past (#2434)', async () => {
  const f = fixture()
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  const before = f.scheduled()
  // Twenty quiet minutes of the new turn wake Watcher for that, and the finish rides with it; the passes stay few.
  await f.advance(WATCHER_QUIET_MS + WATCHER_BATCH_MS)
  expect(f.scheduled() - before).toBeLessThan(50)
  expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'turn-finished').map(event => event.turnId)).toEqual(['turn-1'])
})

it('says a busy finish waits for work-settled news only unless its thread begins another turn', () => {
  const news: WatcherNews = { source: 'watcher', watcher: { hostId: centerTarget.hostId, threadId: 'center' }, omitted: 0, events: [{ id: 'finish', kind: 'turn-finished',
    requestId: randomUUID(), target: centerTarget, generation: 0, observedAt: centerTime, turnId: 'turn-1', backgroundWorkCount: 1 }] }
  expect(watcherNewsText(news)).toContain('Sotto sends work-settled news for it when that work ends, unless the thread begins another turn first.')
})

it('lets a held finish earn its retry again when a wake-up that went without it missed', async () => {
  const f = fixture(), second = secondWorker(f)
  gitFixture(f)
  // A busy finish waits for its thread's Git read, and its thread begins another turn: it rides with the next wake (#2434).
  f.thread.monitoring = [monitor(1)]; finish(f.thread); f.wakes.observe()
  f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }; f.wakes.observe()
  // A question elsewhere goes first, without the finish still held for its Git read, and that wake-up misses.
  second.requests.push(question('other')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  const first = f.delivered.at(-1)!
  expect(first.events.some(event => event.kind === 'turn-finished')).toBe(false)
  second.requests = []
  f.wakes.settled(first.events, 'failed'); await f.wakes.drained()
  f.wakes.observe(); await f.advance(10_000)
  expect(f.delivered.at(-1)).toBe(first)
  second.requests.push(question('again')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered.at(-1)!.events.find(event => event.kind === 'turn-finished')?.turnId).toBe('turn-1')
})

it('keeps a brief’s turn the newest when a steer is read into it, so the brief has not moved on', () => {
  const thread = { id: 'worker', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle', requests: [],
    lastTurn: { id: 'native-turn', status: 'completed', messageId: 'brief' },
    activities: [{ id: 'turn', turnId: 'brief', sequence: 0, kind: 'turn', title: 'Turn', status: 'completed' }],
    messages: [{ id: 'brief', role: 'user', text: 'Do it', createdAt: centerTime }, { id: 'steer', role: 'user', text: 'Also this', createdAt: centerTime },
      { id: 'reply', role: 'assistant', text: 'Done.', createdAt: centerTime }] } as unknown as AgentThread
  expect(watcherLatestTurnMessageId(thread)).toBe('brief')
})

it('knows a brief’s turn is no longer newest once its provider starts one of its own, but not for a steer', () => {
  const base = { id: 'worker', providerId: 'claude', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle', requests: [],
    activities: [{ id: 'turn', turnId: 'brief', sequence: 0, kind: 'turn', title: 'Turn', status: 'completed' }],
    messages: [{ id: 'brief', role: 'user', text: 'Do it', createdAt: centerTime }, { id: 'steer', role: 'user', text: 'Also this', createdAt: centerTime },
      { id: 'reply', role: 'assistant', text: 'Done.', createdAt: centerTime }] }
  const thread = (lastTurn: AgentThread['lastTurn']) => ({ ...base, lastTurn }) as unknown as AgentThread
  expect(watcherBriefTurnIsNewest(thread({ id: 'brief', status: 'completed', messageId: 'brief' }), 'brief')).toBe(true)
  // Claude Code reporting background work in a turn of its own, with no user message behind it.
  expect(watcherBriefTurnIsNewest(thread({ id: 'self-turn', status: 'running' }), 'brief')).toBe(false)
})

describe('#1263: held finishes say they were released, and the same facts are not told twice', () => {
  const merged = (f: ReturnType<typeof fixture>) => {
    f.thread.pullRequests ??= [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime }]
    f.wakes.pullRequest({ url: prUrl, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: 'merged', checks: 'passed', checkCount: 1 })
  }

  it('says a finish held twenty minutes was held, that its thread is idle, and how its reply begins', async () => {
    const f = fixture()
    f.thread.monitoring = [monitor(1)]; finish(f.thread)
    f.thread.messages = [{ id: 'brief', role: 'user', text: 'Synthetic brief', createdAt: centerTime }, { id: 'reply', role: 'assistant', text: 'Synthetic review is under way in the background.', createdAt: centerTime }]
    f.thread.activities = [{ id: 'turn-1-record', turnId: 'brief', sequence: 0, kind: 'turn', title: 'Turn completed', status: 'completed' }]
    f.thread.lastTurn = { id: 'brief', status: 'completed' }
    f.wakes.observe()
    await f.advance(WATCHER_QUIET_MS + WATCHER_BATCH_MS)
    expect(turnKinds(f.delivered)).toContain('turn-finished')
    const held = (event: WatcherNews['events'][number]) => f.wakes.heldMinutes(event)
    const text = watcherNewsText(f.delivered[0]!, event => watcherReplyStart(f.thread, event.turnId, watcherNewestTurnReply(f.thread)), held)
    expect(text).toContain('Held 20 minutes, thread idle.')
    expect(text).toContain('Its whole reply, in the worker\'s words: "Synthetic review is under way in the background."')
    expect(text).not.toContain('Sotto sends work-settled news for it when that work ends')
    // A finish told sooner, with a question, is not said to have been held.
    expect(f.wakes.heldMinutes({ ...f.delivered[0]!.events.find(event => event.kind === 'turn-finished')!, observedAt: new Date(f.now()).toISOString() })).toBeUndefined()
  })

  it('does not tell a merged pull request again after a wake-up that carried it is let go with its send unknown', async () => {
    const f = fixture()
    finish(f.thread); f.wakes.observe()
    merged(f); await f.advance(WATCHER_BATCH_MS)
    const count = f.delivered.length
    f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(2_000)
    // The turn's end is told afresh, as a restart would, but the pull request it carried is not.
    expect(f.delivered.slice(count).flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')).toEqual([])
    expect(f.delivered.slice(count).map(news => watcherNewsText(news)).join('\n')).not.toContain('merged')
  })

  it('still tells failed checks again after a wake-up that carried them is let go with its send unknown', async () => {
    const f = fixture()
    f.checks('failed'); await f.advance(2_000)
    const count = f.delivered.length
    f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(2_000)
    const again = f.delivered.slice(count).flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')
    expect(again).toHaveLength(1)
    expect(f.wakes.needsAttention(again)).toBe(true)
  })

  it.each([['THREAD_TAKEN_OVER', 0], ['THREAD_BUSY', 1]] as const)('sends receipt news for a Watcher send refused with %s only when the user did not cause it (%i)', async (refusalCode, count) => {
    const f = fixture(false)
    Object.assign(f.record.operations[0]!, { deliveryState: 'failed', refusalCode })
    f.wakes.start(); await f.advance(2_000)
    // The user's own message took the thread over; a busy thread is also an ordinary running turn, and that failure is news.
    expect(f.delivered.flatMap(news => news.events).filter(event => event.kind === 'delivery-changed')).toHaveLength(count)
  })

  it('tells the thread\'s own facts afresh after an unknown send, without telling its merged pull request again', async () => {
    const f = fixture()
    finish(f.thread); f.wakes.observe()
    merged(f)
    f.wakes.checkpoint({ threadId: f.thread.id, checkpointId: 'synthetic-checkpoint', observedAt: new Date(f.now()).toISOString(), availability: 'available', changedFiles: 2 })
    await f.advance(WATCHER_BATCH_MS)
    const count = f.delivered.length
    f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.advance(2_000)
    const again = f.delivered.slice(count).flatMap(news => news.events)
    // The turn's end is told again with the working copy it left; the merge it carried is not news again.
    expect(again.map(event => event.kind).sort()).toEqual(['evidence-changed', 'turn-finished'])
    expect(f.wakes.untoldAttention(centerTarget).size).toBe(0)
  })
})

// October 24, 2026: Watcher kept telling the user a card waited on them after they had answered it, since nothing said so.
describe('news that a card or prototype no longer waits on the user', () => {
  const card = (id = 'card', kind: 'question' | 'permission' = 'permission') => ({ id, kind, text: 'synthetic private command', options: [] })
  const events = (f: ReturnType<typeof fixture>) => f.delivered.flatMap(news => news.events)
  /** A closing wakes no one by itself (#2226): it goes with news that does, here a turn of the thread's that ends. */
  const turnEnds = async (f: ReturnType<typeof fixture>, id: string) => {
    const before = f.delivered.length
    f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered).toHaveLength(before)
    f.thread.status = 'idle'; f.thread.lastTurn = { id, status: 'completed' }; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  }

  it('tells Watcher the user answered a card it was told of, and carries none of the answer', async () => {
    const f = fixture()
    f.thread.requests = [card()]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(kinds(f.delivered[0])).toEqual(['needs-user'])
    // The coordinator says the user's answer is going; the provider then takes the card away.
    f.wakes.answering(centerTarget, 'card', 'user')
    f.thread.requests = []; await turnEnds(f, 'turn-2')
    const closed = events(f).filter(event => event.kind === 'request-closed')
    expect(closed).toEqual([expect.objectContaining({ target: centerTarget, requestCardId: 'card', requestCardKind: 'permission', answeredByUser: true })])
    const text = watcherNewsText(f.delivered.at(-1)!)
    expect(text).toContain('The user answered this thread’s permission request, so it no longer waits on them for it. This news carries none of their answer and approves nothing.')
    expect(text).not.toContain('synthetic private command')
    // Told once: the card staying closed is no news again.
    f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(events(f).filter(event => event.kind === 'request-closed')).toHaveLength(1)
  })

  it('says plainly when a card closed without an answer Sotto saw, and when an answer that did not go is undone', async () => {
    const f = fixture()
    f.thread.requests = [card('first', 'question'), card('second', 'question')]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    // An answer that failed is undone, so the card's later closing claims no answer.
    f.wakes.answering(centerTarget, 'first', 'user')()
    f.thread.requests = []; await turnEnds(f, 'turn-2')
    const closed = events(f).filter(event => event.kind === 'request-closed')
    expect(closed.map(event => [event.requestCardId, event.answeredByUser, event.endedWithoutAnswer])).toEqual([['first', undefined, undefined], ['second', undefined, undefined]])
    // Its turn still runs, so the user may have answered where Sotto does not see: the news says neither (#2230).
    const text = watcherNewsText(f.delivered.at(-1)!)
    expect(text).toContain('This thread’s question is no longer open, so it no longer waits on the user for it. Sotto cannot tell whether the user answered it')
    expect(text).toContain('do not tell the user they answered it.')
  })

  it('says a card ended without an answer when Sotto saw none and the thread\'s turn ended with it (#2230)', async () => {
    const f = fixture()
    f.thread.requests = [card('asked', 'question')]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    // The user stops the turn while the question waits: the card goes with it.
    f.thread.requests = []; f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'interrupted' }
    f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    // A closing wakes no one by itself (#2226): it goes with the thread's next turn end.
    expect(f.delivered).toHaveLength(1)
    await turnEnds(f, 'turn-2')
    expect(events(f).filter(event => event.kind === 'request-closed')).toEqual([expect.objectContaining({ requestCardId: 'asked', endedWithoutAnswer: true })])
    expect(events(f).find(event => event.kind === 'request-closed')).not.toHaveProperty('answeredByUser')
    expect(watcherNewsText(f.delivered.at(-1)!)).toContain('This thread’s question ended without an answer: its turn ended and Sotto saw no answer from the user. It no longer waits on them.')
  })

  it('says nothing of a card whose own news never went, or of one Sotto answered by sending a prototype’s question back', async () => {
    const f = fixture()
    f.thread.requests = [card('quick')]; f.wakes.observe()
    // Answered inside the batch: Watcher never heard of it, so its closing is no news either.
    f.thread.requests = []; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(events(f)).toEqual([])
    f.thread.requests = [card('sent-back', 'question')]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    f.wakes.answering(centerTarget, 'sent-back', 'sotto')
    f.thread.requests = []; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(events(f).map(event => event.kind)).toEqual(['needs-user'])
  })

  it('tells a delegated thread’s answered card as news of the watched thread that delegated it', async () => {
    const f = fixture()
    const child: AgentThread = { ...structuredClone(f.thread), id: 'delegated', title: 'Delegated', delegatedBy: f.thread.id, status: 'idle', lastTurn: { id: 'child-turn', status: 'completed' } }
    f.snapshot.threads.push(child)
    child.requests.push(question('child-question')); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    f.wakes.answering({ ...centerTarget, threadId: child.id }, 'child-question', 'user')
    child.requests = []; await turnEnds(f, 'turn-2')
    const closed = events(f).filter(event => event.kind === 'request-closed')
    expect(closed).toEqual([expect.objectContaining({ target: centerTarget, delegatedThreadId: child.id, requestCardId: 'child-question', answeredByUser: true })])
    expect(watcherNewsText(f.delivered.at(-1)!)).toContain('The user answered the question in delegated, a thread this one delegated to, so it no longer waits on them for it.')
    // A card that came back is open again, so its closing news is no longer due.
    child.requests.push(question('child-question'))
    expect(f.wakes.dueAll(closed)).toEqual([false])
  })

  it('takes back a claim the user answered when that answer did not go, even once the closing is made', async () => {
    const f = fixture()
    f.thread.requests = [card()]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    const undo = f.wakes.answering(centerTarget, 'card', 'user')
    f.thread.requests = []; f.wakes.observe()
    expect(f.wakes.news().find(event => event.kind === 'request-closed')).toMatchObject({ answeredByUser: true })
    undo(); await turnEnds(f, 'turn-2')
    const closed = events(f).find(event => event.kind === 'request-closed')!
    expect(closed).not.toHaveProperty('answeredByUser')
  })

  it('tells a card’s closing once Watcher heard of it, though the card changed since and its newer news never went', async () => {
    const f = fixture()
    f.thread.requests = [card()]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    f.thread.requests = [{ ...card(), text: 'synthetic revised command' }]; f.wakes.observe()
    f.thread.requests = []; await turnEnds(f, 'turn-2')
    expect(events(f).filter(event => event.kind === 'request-closed')).toHaveLength(1)
  })

  it('tells a closing again when the wake-up that carried it may not have gone', async () => {
    const f = fixture()
    f.thread.requests = [card()]; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
    f.wakes.settled(f.delivered[0]!.events, 'told')
    f.thread.requests = []; await turnEnds(f, 'turn-2')
    expect(kinds(f.delivered.at(-1))?.sort()).toEqual(['request-closed', 'turn-finished'])
    // Observed afresh, the closing goes again with its turn's end, which is still news that wakes Watcher.
    f.wakes.settled(f.delivered.at(-1)!.events, 'unknown'); await f.wakes.drained(); await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered.map(news => kinds(news)?.sort())).toEqual([['needs-user'], ['request-closed', 'turn-finished'], ['request-closed', 'turn-finished']])
  })
})

it('makes one merge fact and at most one wake-up from alternating open and merged reads of one merged pull request (#1146)', async () => {
  const f = fixture(), url = 'https://github.com/synthetic/project/pull/922'
  f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
  // Its link was last told open, long ago, and the branch's own Git read says merged, as on October 15 and 17.
  f.thread.pullRequests = [{ url, number: 922, title: 'Synthetic pull request', state: 'open', draft: false, source: 'created', linkedAt: centerTime }]
  const git = (at: number) => ({ isRepository: true, branch: 'topic', upstream: 'origin/topic', hasRemote: true, defaultBranch: 'main', isDefaultBranch: false,
    dirty: false, changedFiles: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0, aheadOfDefault: null,
    pullRequest: { url, number: 922, title: 'Synthetic pull request', state: 'merged' as const, draft: false }, readAt: new Date(at).toISOString(), fetchedAt: null })
  const worktree: NonNullable<AgentThread['worktree']> = { mode: 'independent', status: 'ready', branch: 'topic', baseBranch: 'main', git: git(f.now()) }
  f.thread.worktree = worktree
  f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
  const told = f.delivered.length
  const evidence = () => f.delivered.slice(told).flatMap(news => news.events).filter(event => event.kind === 'evidence-changed')
  for (let n = 0; n < 20; n++) {
    f.wakes.pullRequest({ url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state: n % 2 ? 'merged' : 'open', checks: 'unknown' })
    worktree.git = git(f.now()); f.wakes.observe()
    await f.advance(60_000)
  }
  expect(evidence().length).toBeLessThanOrEqual(1)
  expect(f.wakes.evidence.read(centerTarget).filter(item => item.fact === 'merge-observed')).toHaveLength(1)
  expect(f.wakes.evidence.read(centerTarget).filter(item => item.pullRequestState === 'open')).toHaveLength(0)
})

it('wakes once for a pull request Watcher saw open merging, and never for what GitHub says of it after (#1146)', async () => {
  const f = fixture(), url = 'https://github.com/synthetic/project/pull/31'
  f.thread.pullRequests = [{ url, number: 31, title: 'Synthetic pull request', state: 'open', draft: false, source: 'created', linkedAt: centerTime }]
  const read = (state: 'open' | 'merged', checks: 'passed' | 'unknown' | 'failed') =>
    f.wakes.pullRequest({ url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', state, checks, checkCount: 1 })
  read('open', 'passed'); await f.advance(WATCHER_BATCH_MS)
  const told = f.delivered.length
  read('merged', 'passed'); await f.advance(WATCHER_BATCH_MS)
  expect(f.delivered).toHaveLength(told + 1)
  for (const checks of ['unknown', 'failed', 'passed', 'unknown'] as const) { read(checks === 'failed' ? 'open' : 'merged', checks); await f.advance(120_000) }
  expect(f.delivered).toHaveLength(told + 1)
})

describe('a merge Watcher was told, when its pull request leaves the thread and comes back (#1495)', () => {
  const url = 'https://github.com/synthetic/project/pull/31', next = 'https://github.com/synthetic/project/pull/32'
  type BranchPullRequest = { url: string; number: number; state: 'open' | 'merged' | 'closed' }
  const topic = (state: BranchPullRequest['state']): BranchPullRequest => ({ url, number: 31, state })
  const following: BranchPullRequest = { url: next, number: 32, state: 'open' }
  /** A thread at rest whose pull requests it knows only through its branch, as one made with `gh pr create` is. */
  async function onBranch() {
    const f = fixture()
    finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MS)
    for (const news of f.delivered.splice(0)) f.wakes.settled(news.events, 'told')
    const on = (pullRequest: BranchPullRequest | null, changedFiles = 0) => {
      f.thread.worktree = { mode: 'independent', status: 'ready', branch: 'topic', baseBranch: 'main', git: { isRepository: true, branch: 'topic', upstream: 'origin/topic', hasRemote: true,
        defaultBranch: 'main', isDefaultBranch: false, dirty: false, changedFiles, insertions: 0, deletions: 0, ahead: 0, behind: 0, aheadOfDefault: null,
        pullRequest: pullRequest && { ...pullRequest, title: 'Synthetic pull request', draft: false }, readAt: new Date(f.now()).toISOString(), fetchedAt: null } }
      f.wakes.observe()
    }
    /** The wake-ups the news that waits makes, and what the pull request words said in them. */
    const told = async (outcome: 'told' | 'unknown' | 'failed' = 'told') => {
      await f.advance(WATCHER_BATCH_MS)
      const news = f.delivered.splice(0), said = news.length ? watcherPullRequestWords(f.wakes.untoldAttention(centerTarget), f.thread) : undefined
      for (const item of news) f.wakes.settled(item.events, outcome)
      await f.wakes.drained()
      return { wakeUps: news.length, said }
    }
    return { f, on, told }
  }
  const nothing = { wakeUps: 0, said: undefined }

  it.each([
    ['its branch is left and come back to', following],
    ['a Git read names no pull request for a moment, as during a rebase', null],
  ] as const)('tells it once however often %s', async (_name, away) => {
    const { on, told } = await onBranch()
    on(topic('open')); await told()
    on(topic('merged'))
    expect(await told()).toEqual({ wakeUps: 1, said: 'Pull request #31: merged.' })
    for (let round = 1; round <= 3; round++) {
      on(away, round); expect(await told()).toEqual(nothing)
      on(topic('merged'), round); expect(await told()).toEqual(nothing)
    }
  })

  it('keeps as many told merges as a thread can link and its branch’s own, letting the oldest go first', async () => {
    const { on, told } = await onBranch()
    const pullRequest = (number: number): BranchPullRequest => ({ url: `https://github.com/synthetic/project/pull/${number}`, number, state: 'merged' })
    let files = 0
    for (let number = 100; number < 152; number++) { on(pullRequest(number), ++files); expect((await told()).said).toBe(`Pull request #${number}: merged.`) }
    // Fifty-two told, so the newest fifty-one are kept.
    on(pullRequest(101), ++files); expect(await told()).toEqual(nothing)
    on(pullRequest(100), files + 1); expect((await told()).said).toBe('Pull request #100: merged.')
  })

  it.each(['told', 'unknown'] as const)('keeps it told through a wake-up that did not carry it, whose send was %s', async outcome => {
    const { f, on, told } = await onBranch()
    on(topic('open')); await told()
    on(topic('merged')); await told()
    on(following)
    f.wakes.pullRequest({ url: next, head: 'next', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'failed', checkCount: 1 })
    expect(await told(outcome)).toEqual({ wakeUps: 1, said: 'Pull request #32: checks failed on its newest commit.' })
    await told()
    on(topic('merged'), 1)
    expect(await told()).toEqual(nothing)
  })

  it('still tells a merge Watcher was not told, once, when it comes back', async () => {
    const { on, told } = await onBranch()
    on(topic('open')); await told()
    on(topic('merged')); on(following)
    expect(await told()).toEqual(nothing)
    on(topic('merged'))
    expect(await told()).toEqual({ wakeUps: 1, said: 'Pull request #31: merged.' })
    on(following); expect(await told()).toEqual(nothing)
    on(topic('merged')); expect(await told()).toEqual(nothing)
  })

  it('leaves a merge untold while the send that carried it failed', async () => {
    const { f, on, told } = await onBranch()
    on(topic('open')); await told()
    on(topic('merged'))
    expect(await told('failed')).toEqual({ wakeUps: 1, said: 'Pull request #31: merged.' })
    expect([...f.wakes.untoldAttention(centerTarget).values()].some(kinds => kinds.has('merged'))).toBe(true)
  })

  it('still tells failed checks again when they come back, as it did', async () => {
    const { f, on, told } = await onBranch()
    const failed = () => f.wakes.pullRequest({ url, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'failed', checkCount: 1 })
    on(topic('open')); await told()
    failed()
    expect((await told()).said).toBe('Pull request #31: checks failed on its newest commit.')
    on(following); await told()
    on(topic('open')); failed()
    expect((await told()).said).toBe('Pull request #31: checks failed on its newest commit.')
  })

  it('tells a close only with news that wakes Watcher, and again when it comes back (#2226)', async () => {
    const { f, on, told } = await onBranch()
    const turnEnds = async (id: string) => { f.thread.status = 'idle'; f.thread.lastTurn = { id, status: 'completed' }; f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS) }
    on(topic('open')); await told()
    on(topic('closed'))
    expect(await told()).toEqual(nothing)
    await turnEnds('turn-closed')
    expect((await told()).said).toBe('Pull request #31: closed without merging.')
    on(following); await told()
    on(topic('closed'), 1)
    expect(await told()).toEqual(nothing)
    await turnEnds('turn-closed-again')
    expect((await told()).said).toBe('Pull request #31: closed without merging.')
  })
})

it('tells Watcher of every thread a usage limit’s reset restarted, watched or not, in Sotto’s words (ADR-0144)', async () => {
  const f = fixture()
  const unwatched: AgentThread = { id: 'unwatched', providerId: 'claude', projectId: 'project', modelId: 'model', title: 'Elsewhere',
    status: 'running', lastTurn: { id: 'turn-2', status: 'running' }, messages: [], requests: [] }
  f.snapshot.threads.push(unwatched)
  f.wakes.threadsRestarted('claude', [centerTarget, { hostId: centerTarget.hostId, threadId: 'unwatched' }])
  const events = f.wakes.news().filter(event => event.kind === 'threads-restarted')
  expect(events).toHaveLength(2)
  expect(events.find(event => event.target.threadId === 'unwatched')!.requestId).toBe(WATCHER_UNWATCHED_REQUEST_ID)
  expect(events.find(event => event.target.threadId === centerTarget.threadId)!.requestId).not.toBe(WATCHER_UNWATCHED_REQUEST_ID)
  // A restart wakes no one by itself (#2226): it goes with news that does, here the watched thread's restarted turn ending.
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const told = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'threads-restarted')
  expect(told).toHaveLength(2)
  const text = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: told, omitted: 0 })
  expect(text).toContain('Sotto restarted 2 threads Claude Code’s usage limit had stopped, now that it has reset.')
  expect(text).toContain('No request of yours watches it')
  // Only a watched thread's line names a request to use for it.
  const unwatchedLine = text.split('\n').find(line => line.includes('"unwatched"'))!
  expect(unwatchedLine).not.toContain('Use requestId')
  // News of a thread that has since gone is no longer due.
  f.snapshot.threads = f.snapshot.threads.filter(item => item.id !== 'unwatched')
  expect(f.wakes.due(told.find(event => event.target.threadId === 'unwatched')!)).toBe(false)
})

it('tells Watcher of watched threads restarted for work left, and asks it for one summary of every restart (#2234)', async () => {
  const f = fixture()
  f.wakes.threadsRestarted('claude', [centerTarget], 'work-left')
  const events = f.wakes.news().filter(event => event.kind === 'threads-restarted')
  expect(events).toEqual([expect.objectContaining({ restartedBy: 'claude', restartCause: 'work-left' })])
  // It rides with the restarted turn's end (#2226).
  finish(f.thread); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const told = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'threads-restarted')
  const text = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: told, omitted: 0 })
  expect(text).toContain('Sotto restarted one watched thread whose last turn had ended with an error before it finished')
  expect(text).toContain('This thread’s last turn had ended with an error before it finished, so Sotto restarted it')
  expect(text).not.toContain('usage limit had stopped')
  expect(text.split(RESTART_SUMMARY)).toHaveLength(2)
  // A limit's restarts and work left in one wake: one summary for both.
  const limit = { ...told[0]!, id: 'limit', restartCause: undefined }
  const both = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: [...told, limit], omitted: 0 })
  expect(both.split(RESTART_SUMMARY)).toHaveLength(2)
  // Threads Sotto closed on and resumed are named in the same summary.
  const resumed = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: [{ ...told[0]!, id: 'resumed', restartCause: 'resumed' }], omitted: 0 })
  expect(resumed).toContain('Sotto restarted one thread that was working when Sotto closed.')
  expect(resumed).toContain('Sotto closed while this thread was working, so Sotto restarted it with its resume note when it opened again.')
  expect(resumed.split(RESTART_SUMMARY)).toHaveLength(2)
  // News with no restart asks for no summary.
  expect(watcherNewsText({ source: 'watcher', watcher: centerTarget, events: [], omitted: 0 })).not.toContain(RESTART_SUMMARY)
})

it('tells Watcher of each move the user made as it ends, watched or not, settled here or not (#1178)', async () => {
  const f = fixture()
  const forge = { hostId: randomUUID(), threadId: 'continued' }
  // Two moves of one thread before the news goes are two events: an earlier one given back, then the one that moved it.
  f.wakes.threadMoved({ moveId: randomUUID(), source: centerTarget, machine: 'studio', outcome: 'given-back' })
  f.wakes.threadMoved({ moveId: randomUUID(), source: centerTarget, movedTo: forge, machine: 'forge', outcome: 'moved' })
  f.wakes.threadMoved({ moveId: randomUUID(), source: { hostId: centerTarget.hostId, threadId: 'unwatched' }, machine: 'forge', outcome: 'given-back' })
  // A move wakes no one by itself (#2226): it goes with news that does, here a question.
  await f.advance(WATCHER_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  f.thread.requests.push(question()); f.wakes.observe(); await f.advance(WATCHER_BATCH_MAX_MS)
  const all = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'thread-moved')
  expect(all).toHaveLength(3)
  expect(all[0]).toMatchObject({ target: centerTarget, machine: 'studio', moveOutcome: 'given-back' })
  const told = all.slice(1)
  expect(told[0]).toMatchObject({ target: centerTarget, movedTo: forge, machine: 'forge', moveOutcome: 'moved' })
  expect(told[0]!.requestId).not.toBe(WATCHER_UNWATCHED_REQUEST_ID)
  expect(told[1]!.requestId).toBe(WATCHER_UNWATCHED_REQUEST_ID)
  const text = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: told, omitted: 0 })
  expect(text).toContain(`The user moved this thread to forge, and Sotto moved it: it continues there as ${JSON.stringify(forge)}`)
  expect(text).toContain('Your watch on it went to the new thread')
  expect(text).toContain('the move was given back before any thread was made there, so this one stays where it is and takes sends again.')
  expect(text.split('\n').find(line => line.includes('"unwatched"'))).not.toContain('Use requestId')
  // A settled source's news is still due: Watcher hears of the move whatever became of the thread here.
  f.snapshot.threads = []
  expect(f.wakes.due(told[0]!)).toBe(true)
})

it('tells Watcher once of a watch the user’s settle ended: by itself with an open pull request, riding without (December 5, 2026)', async () => {
  const f = fixture()
  const quiet = { hostId: centerTarget.hostId, threadId: 'settled-quiet' }
  const ended = (watchId: string, target: typeof centerTarget, open: number[]) => f.wakes.tellSaved([f.wakes.watchEndedEvent(watchId, target, open)!])
  ended('watch-quiet', quiet, [])
  await f.advance(WATCHER_ORDINARY_BATCH_MAX_MS)
  expect(f.delivered).toEqual([])
  const open = { hostId: centerTarget.hostId, threadId: 'settled-open' }
  ended('watch-open', open, [7, 9])
  ended('watch-open', open, [7, 9])
  await f.advance(WATCHER_ORDINARY_BATCH_MAX_MS)
  const told = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'watch-ended')
  expect(told).toHaveLength(2)
  expect(told.every(event => event.requestId === WATCHER_UNWATCHED_REQUEST_ID)).toBe(true)
  const text = watcherNewsText({ source: 'watcher', watcher: centerTarget, events: told, omitted: 0 })
  expect(text).toContain('Its pull requests #7, #9 are still open, and without the watch none of them is in the merge train.')
  expect(text).toContain('watch_thread takes the thread back')
  expect(text.split('\n').find(line => line.includes('"settled-quiet"'))).toContain('The user settled this thread, so Sotto ended your watch on it')
  expect(text).not.toContain('Use requestId')
  // Due while Watcher is there, whatever became of the thread.
  f.snapshot.threads = []
  expect(f.wakes.due(told[0]!)).toBe(true)
})

// SBB-2994-N4: the user unsettled the thread and Watcher watched it again before the news went, and it was then told it is
// refused a thread it watches.
it('drops a watch’s end from the news once the thread is watched again', async () => {
  const forgetSaved = vi.fn()
  const f = fixture(true, undefined, { forgetSaved })
  const quiet = { hostId: centerTarget.hostId, threadId: 'settled-then-watched' }
  const event = f.wakes.watchEndedEvent('watch-quiet', quiet, [])!
  expect(f.wakes.due(event)).toBe(true)
  f.wakes.tellSaved([event])
  f.record.watches = [...f.record.watches ?? [], { id: 'watch-again', target: quiet, createdAt: new Date().toISOString(), generation: 0 }]
  expect(f.wakes.due(event)).toBe(false)
  // News that wakes Watcher goes without it.
  f.wakes.tellSaved([f.wakes.watchEndedEvent('watch-open', { hostId: centerTarget.hostId, threadId: 'settled-open' }, [7])!])
  await f.advance(WATCHER_ORDINARY_BATCH_MAX_MS)
  const told = f.delivered.flatMap(news => news.events).filter(item => item.kind === 'watch-ended')
  expect(told.map(item => item.target.threadId)).toEqual(['settled-open'])
  // The dropped one is done with on disk too, so no restart tells it (SBB-2996-L1).
  expect(forgetSaved.mock.calls.flatMap(([ids]) => [...ids as Set<string>])).toContain(event.id)
  // A thread an open request still works with is watched too, standing watch or not.
  expect(f.wakes.due(f.wakes.watchEndedEvent('watch-center', centerTarget, [])!)).toBe(false)
})

// SBB-2996-L1: a watch's end told riding with the user's message left its saved copy, so a restart told it again.
it('forgets the saved copy of a watch’s end once it is told riding', () => {
  const forgetSaved = vi.fn()
  const f = fixture(true, undefined, { forgetSaved })
  const event = f.wakes.watchEndedEvent('watch-quiet', { hostId: centerTarget.hostId, threadId: 'settled-quiet' }, [])!
  f.wakes.tellSaved([event])
  const riding = f.wakes.takeRiding(f.record.current!.target)!
  expect(riding.news.events.map(item => item.id)).toContain(event.id)
  expect(forgetSaved).not.toHaveBeenCalled()
  riding.told()
  expect(forgetSaved).toHaveBeenCalledWith(new Set([event.id]))
})

// SBB-2996-L1: with nothing to ride, a watch's end the thread's new watch dropped and forgot on disk stayed in the wait,
// and rode the user's next message once that watch was gone.
it('lets a watch’s end its thread’s new watch dropped leave the wait when nothing rides', () => {
  const forgetSaved = vi.fn()
  const f = fixture(true, undefined, { forgetSaved })
  const quiet = { hostId: centerTarget.hostId, threadId: 'settled-then-watched' }
  const event = f.wakes.watchEndedEvent('watch-quiet', quiet, [])!
  f.wakes.tellSaved([event])
  f.record.watches = [...f.record.watches ?? [], { id: 'watch-again', target: quiet, createdAt: new Date().toISOString(), generation: 0 }]
  expect(f.wakes.takeRiding(f.record.current!.target)).toBeUndefined()
  expect(forgetSaved).toHaveBeenCalledWith(new Set([event.id]))
  f.record.watches = f.record.watches.filter(watch => watch.id !== 'watch-again')
  expect(f.wakes.takeRiding(f.record.current!.target)).toBeUndefined()
})

it('keeps telling the new Watcher of a thread the last one worked on for a request it inherited (#1735)', async () => {
  const f = fixture()
  // Watcher was replaced: the request that thread belongs to was made by the last conversation, which is history now.
  const last = f.record.current!
  f.record.history = [last]
  f.record.current = { ...last, target: { hostId: last.target.hostId, threadId: 'new-watcher' }, creationOperationId: randomUUID() }
  expect(f.record.requests[0]!.watcher).toEqual(last.target)
  f.checks('failed'); f.wakes.observe(); await f.advance(5_000)
  expect(f.delivered.flatMap(news => news.events).some(event => event.kind === 'evidence-changed' && event.target.threadId === centerTarget.threadId)).toBe(true)
})

describe('a thread’s message for Watcher (#2059)', () => {
  const told = (id: string, threadId = 't1', opened = false) => ({ id, kind: 'thread-told' as const, requestId: opened ? '11111111-1111-4111-8111-111111111111' : WATCHER_UNWATCHED_REQUEST_ID, target: { hostId: 'h', threadId },
    generation: 0, observedAt: '2026-11-02T21:40:00.000Z', told: { words: 'Synthetic words', opened } })
  it('names no requestId when it opened none and no request watches the thread', () => {
    const text = watcherNewsText({ source: 'watcher', watcher: { hostId: 'h', threadId: 'w' }, events: [told('e1')], omitted: 0 })
    expect(text).toContain('Sotto opened no request for this')
    expect(text).not.toContain('Use requestId')
  })
  it('names the request it opened', () => {
    const text = watcherNewsText({ source: 'watcher', watcher: { hostId: 'h', threadId: 'w' }, events: [told('e1', 't1', true)], omitted: 0 })
    expect(text).toContain('Use requestId 11111111-1111-4111-8111-111111111111 for what it asks.')
  })
  it('is what stays when news runs out of room', () => {
    const big = Array.from({ length: 200 }, (_, at) => ({ id: `n${at}`, kind: 'turn-finished' as const, requestId: '22222222-2222-4222-8222-222222222222', target: { hostId: 'h', threadId: `other-${at}` }, generation: 0, observedAt: '2026-11-02T21:40:00.000Z', turnId: `${at}` }))
    const text = watcherNewsText({ source: 'watcher', watcher: { hostId: 'h', threadId: 'w' }, events: [...big, told('e1')], omitted: 0 })
    expect(text).toContain('Synthetic words')
  })
  it('survives a takeover of its thread, before and after, and two stay two', () => {
    const takeover = { id: 'x', kind: 'taken-over' as const, requestId: '33333333-3333-4333-8333-333333333333', target: { hostId: 'h', threadId: 't1' }, generation: 0, observedAt: '2026-11-02T21:40:00.000Z' }
    expect(foldWatcherEvents([told('e1')], [takeover]).map(event => event.id)).toEqual(['e1', 'x'])
    expect(foldWatcherEvents([takeover], [told('e1')]).map(event => event.id)).toEqual(['x', 'e1'])
    expect(foldWatcherEvents([told('e1')], [told('e2')]).map(event => event.id)).toEqual(['e1', 'e2'])
    // So does a settle's end of its watch, saved until told like the thread's own words (SBB-2996-L1).
    const ended = { id: 'w1', kind: 'watch-ended' as const, requestId: '00000000-0000-0000-0000-000000000000', target: { hostId: 'h', threadId: 't1' }, generation: 0, observedAt: '2026-11-02T21:40:00.000Z' }
    expect(foldWatcherEvents([ended], [takeover]).map(event => event.id)).toEqual(['w1', 'x'])
    expect(foldWatcherEvents([takeover], [ended]).map(event => event.id)).toEqual(['x', 'w1'])
  })
  it('quotes what a finished turn said once another turn has begun, and nothing from before its own user message', () => {
    const user = (id: string, createdAt: string) => ({ id, role: 'user' as const, text: 'Synthetic ask', createdAt })
    const reply = (id: string, text: string, createdAt: string) => ({ id, role: 'assistant' as const, text, createdAt })
    const messages = [user('u1', '2026-11-02T21:40:14.000Z'), reply('a1', 'Watcher: Zach asks you to start a thread', '2026-11-02T21:40:47.000Z'), reply('a2', 'A later turn', '2026-11-02T21:43:30.000Z')]
    expect(watcherReplyBefore({ messages }, '2026-11-02T21:40:50.000Z')).toContain('"Watcher: Zach asks you to start a thread"')
    expect(watcherReplyBefore({ messages: [reply('a0', 'Earlier', '2026-11-02T21:39:00.000Z'), user('u1', '2026-11-02T21:40:14.000Z')] }, '2026-11-02T21:40:50.000Z')).toBeUndefined()
    expect(watcherReplyBefore({ messages: [] }, '2026-11-02T21:40:50.000Z')).toBeUndefined()
    expect(watcherReplyBefore({ messages }, 'not a time')).toBeUndefined()
  })
})

describe('at-rest news: the idle clock (#2307, #1152)', () => {
  const atRest = (f: ReturnType<typeof fixture>) => f.delivered.flatMap(news => news.events).filter(event => event.kind === 'at-rest')
  /** The worker's turn ends with its pull request open and its checks still running, as a lane's does after it pushes. */
  const rests = async (pullRequest = true) => {
    const f = fixture()
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    if (pullRequest) {
      f.thread.pullRequests = [{ url: prUrl, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'created', linkedAt: centerTime }]
      f.wakes.pullRequest({ url: prUrl, head: 'head', observedAt: new Date(f.now()).toISOString(), availability: 'available', checks: 'pending', checkCount: 1 })
    }
    f.wakes.observe(); await f.advance(WATCHER_ORDINARY_BATCH_MS)
    return f
  }

  it('wakes Watcher after twenty minutes at rest, then every twenty minutes while the thread stays at rest', async () => {
    const f = await rests()
    expect(atRest(f)).toHaveLength(0)
    await f.advance(WATCHER_AT_REST_MS - WATCHER_ORDINARY_BATCH_MS - 1)
    expect(atRest(f)).toHaveLength(0)
    await f.advance(1 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(1)
    expect(atRest(f)[0]!.turnId).toBe('turn-1')
    // The clock starts again at zero after each wake-up (Zach's pick on November 13, 2026).
    f.wakes.observe(); await f.advance(WATCHER_AT_REST_AGAIN_MS! - WATCHER_ORDINARY_BATCH_MS - 1)
    expect(atRest(f)).toHaveLength(1)
    await f.advance(1 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(2)
    f.wakes.observe(); await f.advance(WATCHER_AT_REST_AGAIN_MS! * 2)
    expect(atRest(f)).toHaveLength(4)
    expect(new Set(atRest(f).map(event => event.id)).size).toBe(4)
    expect(new Set(atRest(f).map(event => event.revision)).size).toBe(1)
  })

  it('runs the clock for a thread at rest with no pull request, and for one waiting on the user’s card', async () => {
    const f = await rests(false)
    await f.advance(WATCHER_AT_REST_MS)
    expect(atRest(f)).toHaveLength(1)
    const card = fixture()
    // A turn held by its question is at rest while it waits: no exemption for the user's card.
    card.thread.requests = [{ id: 'question', kind: 'question', text: 'private question', options: [] }]
    card.wakes.observe(); await card.advance(WATCHER_AT_REST_MS + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(card)).toHaveLength(1)
    await card.advance(WATCHER_AT_REST_AGAIN_MS!)
    expect(atRest(card)).toHaveLength(2)
  })

  it('runs no clock for a thread still working, one whose turn ended with background work running, or a settled one', async () => {
    const working = fixture()
    working.wakes.observe(); await working.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(working)).toHaveLength(0)
    // Its held finish's line is the one check for a wait on its own background work (#1152, November 11, 2026).
    const busy = fixture()
    busy.thread.status = 'idle'; busy.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    busy.thread.backgroundWork = [{ id: 'ci-watch', label: 'CI watch', type: 'command' }]
    busy.wakes.observe(); await busy.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(busy)).toHaveLength(0)
    const settled = fixture()
    settled.thread.status = 'idle'; settled.thread.lastTurn = { id: 'turn-1', status: 'completed' }; settled.thread.settledAt = centerTime
    settled.wakes.observe(); await settled.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(settled)).toHaveLength(0)
  })

  it('starts a new stretch when a settled thread is restored, and runs the clock for a restored thread with no turn record', async () => {
    const f = await rests(false)
    await f.advance(WATCHER_AT_REST_MS * 3)
    expect(atRest(f)).toHaveLength(3)
    f.thread.settledAt = new Date(f.now()).toISOString(); f.wakes.observe(); await f.advance(WATCHER_AT_REST_MS * 3)
    expect(atRest(f)).toHaveLength(3)
    // Restored with no progress of its own: the clock starts at zero then, under a stretch never told before.
    f.thread.settledAt = null; f.wakes.observe(); await f.advance(WATCHER_AT_REST_MS - 1)
    expect(atRest(f)).toHaveLength(3)
    await f.advance(1 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(4)
    expect(atRest(f)[3]!.revision).not.toBe(atRest(f)[0]!.revision)
    // A Claude Code thread restored after a restart holds its history without its last turn's record.
    const restored = fixture()
    restored.thread.status = 'idle'; delete restored.thread.lastTurn
    restored.thread.messages = [{ id: 'message-1', role: 'assistant', text: 'private worker output', createdAt: centerTime }]
    restored.wakes.observe(); await restored.advance(WATCHER_AT_REST_MS + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(restored)).toHaveLength(1)
    // A thread that has never worked has no clock.
    const unsent = fixture()
    unsent.thread.status = 'idle'; delete unsent.thread.lastTurn
    unsent.wakes.observe(); await unsent.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(unsent)).toHaveLength(0)
  })

  it('starts the clock at zero when the thread works again', async () => {
    const f = await rests(false)
    await f.advance(WATCHER_AT_REST_MS)
    expect(atRest(f)).toHaveLength(1)
    await f.advance(WATCHER_AT_REST_AGAIN_MS! / 2)
    f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }
    f.wakes.observe(); await f.advance(WATCHER_AT_REST_MS)
    expect(atRest(f)).toHaveLength(1)
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-2', status: 'completed' }
    f.wakes.observe(); await f.advance(WATCHER_AT_REST_MS - 1)
    expect(atRest(f)).toHaveLength(1)
    await f.advance(1 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(2)
    expect(atRest(f)[1]!.turnId).toBe('turn-2')
    expect(atRest(f)[1]!.revision).not.toBe(atRest(f)[0]!.revision)
  })

  it('waits again from new progress, and drops news that is no longer true before it goes', async () => {
    const f = await rests()
    await f.advance(WATCHER_AT_REST_MS / 2)
    f.thread.messages.push({ id: 'message-2', role: 'assistant', text: 'private worker output', createdAt: new Date(f.now()).toISOString() })
    f.wakes.observe(); await f.advance(WATCHER_AT_REST_MS / 2 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(0)
    await f.advance(WATCHER_AT_REST_MS / 2)
    expect(atRest(f)).toHaveLength(1)
    const event = atRest(f)[0]!
    expect(f.wakes.due(event)).toBe(true)
    f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }
    expect(f.wakes.due(event)).toBe(false)
  })

  it('words the line with where each open pull request stands, and grants nothing', () => {
    const text = watcherNewsText({ source: 'watcher', watcher: centerTarget, omitted: 0, events: [{ id: 'rest', kind: 'at-rest', requestId: randomUUID(),
      target: centerTarget, generation: 0, observedAt: centerTime, turnId: 'turn-1', revision: 'state' }] }, () => 'Its open pull requests: #9 (checks running).')
    expect(text).toContain('at rest for twenty minutes')
    expect(text).toContain('every twenty minutes while it stays at rest')
    expect(text).toContain('#9 (checks running)')
    expect(text).toContain('not review or merge approval')
  })

  it('suppresses 20-minute at-rest pings for a parked standing watch while PR events and cards still wake Watcher', async () => {
    const f = fixture()
    const watch = { id: randomUUID(), target: centerTarget, createdAt: centerTime, generation: 0, parked: true as const }
    f.record.watches = [watch]
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.wakes.observe()
    await f.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(f)).toHaveLength(0)
    // Pull request check failures and question cards still wake Watcher while parked.
    f.checks('failed')
    await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered.flatMap(news => news.events).some(event => event.kind === 'evidence-changed')).toBe(true)
    f.thread.requests = [{ id: 'card-1', kind: 'question', text: 'Pick an option', options: [] }]
    f.wakes.observe()
    await f.advance(WATCHER_BATCH_MAX_MS)
    expect(f.delivered.flatMap(news => news.events).some(event => event.kind === 'needs-user')).toBe(true)
    // Unparking starts the 20-minute idle clock again.
    f.record.watches = [{ id: watch.id, target: centerTarget, createdAt: centerTime, generation: 0 }]
    f.wakes.observe()
    await f.advance(WATCHER_AT_REST_MS + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(1)
  })

  it('treats a thread whose user card was just answered as resuming until running or grace expiry, and clears on undo', async () => {
    const f = fixture()
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    const undo = f.wakes.answering(centerTarget, 'card-1', 'user')
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(true)
    f.wakes.observe()
    await f.advance(5_000)
    // Inside the 10s grace window, resumingAfterAnswer holds; once grace passes, it clears.
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(true)
    await f.advance(5_000)
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(false)
    // Failed delivery undo clears it immediately; a running turn clears it on observe.
    const undoFailed = f.wakes.answering(centerTarget, 'card-2', 'user')
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(true)
    undoFailed()
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(false)
    f.wakes.answering(centerTarget, 'card-3', 'user')
    f.thread.status = 'running'; f.thread.lastTurn = { id: 'turn-2', status: 'running' }
    f.wakes.observe()
    expect(f.wakes.resumingAfterAnswer(centerTarget)).toBe(false)
    undo()
  })

  it('re-arms the 20-minute at-rest clock automatically after the 10s card-answer grace expires without another update', async () => {
    const f = fixture()
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.wakes.answering(centerTarget, 'card-grace', 'user')
    // Observe only once inside the 10s grace window, with no further host updates afterwards.
    f.wakes.observe()
    await f.advance(WATCHER_AT_REST_MS + 10_000 + WATCHER_ORDINARY_BATCH_MS)
    expect(atRest(f)).toHaveLength(1)
  })

  it('suppresses 20-minute at-rest pings for a request-only active watch marked parked', async () => {
    const f = fixture()
    f.record.watches = []
    f.record.requests[0]!.participants[0]!.parked = true
    f.thread.status = 'idle'; f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.wakes.observe()
    await f.advance(WATCHER_AT_REST_MS * 2)
    expect(atRest(f)).toHaveLength(0)
  })
})

// #2992: thirty hours of news that needed Watcher went untold on December 4 and 5, 2026, and nothing said why. The
// watchdog names what holds such news once it has waited WATCHER_WAKE_STALL_MS, once per change, and when it ends.
describe('the wake-up watchdog (#2992)', () => {
  const ended = (f: ReturnType<typeof fixture>, threadId = 'settled-open') => f.wakes.tellSaved([f.wakes.watchEndedEvent(`watch-${threadId}`, { hostId: centerTarget.hostId, threadId }, [7])!])
  it('says once that Watcher’s thread takes no news, and again when the news goes', async () => {
    const lines: WatcherWakeDiagnostic[] = []
    const f = fixture(true, undefined, { diagnostic: line => { lines.push(line) } })
    f.canDeliver.mockReturnValue(false)
    ended(f)
    await f.advance(WATCHER_WAKE_STALL_MS - WATCHER_WAKE_WATCH_MS)
    expect(lines).toEqual([])
    await f.advance(WATCHER_WAKE_WATCH_MS * 5)
    expect(lines).toEqual([expect.objectContaining({ event: 'watcher-wake-stalled', gate: 'cannot-deliver', waiting: 1, kinds: ['watch-ended'], misses: 0 })])
    expect(lines[0]!.waitedMs).toBeGreaterThanOrEqual(WATCHER_WAKE_STALL_MS)
    // Nothing in a line names a thread or a pull request.
    expect(JSON.stringify(lines)).not.toContain('settled-open')
    f.canDeliver.mockReturnValue(true); f.wakes.recheck()
    await f.advance(WATCHER_WAKE_WATCH_MS)
    expect(f.delivered.flatMap(news => news.events).map(event => event.kind)).toContain('watch-ended')
    expect(lines.at(-1)).toMatchObject({ event: 'watcher-wake-recovered', gate: 'cannot-deliver', waiting: 0 })
    expect(lines).toHaveLength(2)
  })
  it('counts news handed to Watcher’s queue as waiting until its wake-up leaves the queue', async () => {
    const lines: WatcherWakeDiagnostic[] = []
    let queued = false
    const f = fixture(true, undefined, { diagnostic: line => { lines.push(line) }, wakeUpQueued: () => queued })
    f.deliver.mockImplementation(async news => { f.delivered.push(structuredClone(news)); queued = true })
    ended(f)
    await f.advance(WATCHER_WAKE_STALL_MS + WATCHER_WAKE_WATCH_MS * 2)
    expect(f.delivered).toHaveLength(1)
    expect(lines).toEqual([expect.objectContaining({ event: 'watcher-wake-stalled', gate: 'wake-up-queued', waiting: 1, kinds: ['watch-ended'] })])
    queued = false; f.wakes.settled(f.delivered[0]!.events, 'told')
    await f.advance(WATCHER_WAKE_WATCH_MS)
    expect(lines.at(-1)).toMatchObject({ event: 'watcher-wake-recovered', gate: 'wake-up-queued', waiting: 0, lastOutcome: 'told' })
  })
  it('names a step of the wake-up lane that never finishes', async () => {
    const lines: WatcherWakeDiagnostic[] = []
    // Its own clock and timers: the lane never drains, so the fixture's advance, which waits on it, would wait for ever.
    let clock = Date.parse('2026-12-05T10:00:00Z')
    const timers: { at: number; callback: () => void }[] = []
    const f = fixture(true, undefined, { diagnostic: line => { lines.push(line) }, deliver: () => new Promise<void>(() => undefined), now: () => clock,
      schedule: (callback, delay) => { const timer = { at: clock + delay, callback }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer) >>> 0, 1) } } })
    const run = async (ms: number) => {
      const end = clock + ms
      for (;;) {
        const timer = timers.filter(item => item.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!timer) break
        timers.splice(timers.indexOf(timer), 1); clock = timer.at; timer.callback()
        await new Promise(resolve => setImmediate(resolve))
      }
      clock = end
    }
    ended(f)
    await run(WATCHER_WAKE_STALL_MS + WATCHER_WAKE_WATCH_MS * 2)
    expect(lines).toEqual([expect.objectContaining({ event: 'watcher-wake-stalled', gate: 'lane', step: 'deliver', waiting: 0 })])
    expect(lines[0]!.waitedMs).toBeGreaterThanOrEqual(WATCHER_WAKE_STALL_MS)
  })
})
