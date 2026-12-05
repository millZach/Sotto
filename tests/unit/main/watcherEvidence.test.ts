// @vitest-environment node
import { expect, it } from 'vitest'
import { type AgentThread } from '../../../src/shared/agents'
import type { WatcherEvidence } from '../../../src/shared/watcher'
import { WatcherEvidenceStore } from '../../../src/main/agents/watcherEvidence'
import { pullRequestObservation, type PullRequestFingerprint } from '../../../src/main/agents/git/githubBabysitReads'
import { watcherOpenPullRequests } from '../../../src/main/agents/watcherSlimReads'
import { centerTarget, centerTime } from '../../fixtures/watcher'

const url = 'https://github.com/o/r/pull/1'
const fingerprint: PullRequestFingerprint = { url, number: 1, title: 'private title', head: 'head-a', state: 'open', mergeable: 'unknown', base: 'main',
  status: 'private fingerprint', remarks: 'private remarks', checksRunning: false, reviewThreads: 0 }
it('publishes only sourced, bounded facts from GitHub and invalidates checks on a changed head or failed read', () => {
  const store = new WatcherEvidenceStore()
  const read = pullRequestObservation(fingerprint, { head: 'head-a', rateLimit: null, requiredChecks: null, checksComplete: true,
    checks: [{ name: 'private check command', context: 'private check command', status: 'success', required: true, url: null }], remarks: [] }, centerTime)
  store.pullRequest(centerTarget, read)
  expect(store.read(centerTarget).find(item => item.checksState)).toMatchObject({ source: 'github', target: centerTarget, headId: 'head-a', fact: 'checks-passed', checkCount: 1 })
  store.pullRequest(centerTarget, pullRequestObservation({ ...fingerprint, head: 'head-b' }, null, centerTime, read))
  expect(store.read(centerTarget).find(item => item.checksState)).toMatchObject({ headId: 'head-b', fact: 'pull-request-observed', reason: 'checks-unavailable' })
  expect(store.read(centerTarget)[0]!.checkCount).toBeUndefined()
  store.pullRequest(centerTarget, { url, head: 'head-b', observedAt: centerTime, availability: 'unavailable', reason: 'rate-limited' })
  expect(store.read(centerTarget).every(item => item.freshness === 'stale' && item.availability === 'unavailable' && item.reason === 'rate-limited')).toBe(true)
  expect(JSON.stringify(store.read(centerTarget))).not.toMatch(/private/)
})
it('does not infer passing checks from a zero-check or refused result, or a review from worker words', () => {
  for (const checks of [null, []]) {
    const read = pullRequestObservation(fingerprint, { head: 'head-a', rateLimit: null, requiredChecks: null, checksComplete: true, checks, remarks: [] }, centerTime)
    expect(read.checks).toBe('unknown')
  }
  const store = new WatcherEvidenceStore()
  const thread: AgentThread = { id: 'worker', projectId: 'project', title: 'Worker', modelId: 'model', status: 'idle', requests: [],
    messages: [{ id: 'claim', role: 'assistant', text: 'Tests passed, approved, merged', createdAt: centerTime }] }
  store.observeThread(thread, centerTarget, centerTime)
  expect(store.read(centerTarget)).toEqual([])
})
it('labels Git totals as working-copy facts and never attributes shared edits or unavailable captures to a turn', () => {
  const store = new WatcherEvidenceStore()
  const thread: AgentThread = { id: 'worker', projectId: 'project', modelId: 'model', title: 'Worker', status: 'error', requests: [], messages: [],
    lastTurn: { id: 'failed-turn', status: 'failed' }, activities: [{ id: 'native-error', turnId: 'wake-proof-turn', sequence: 0, kind: 'turn', status: 'failed', title: 'private provider body' }],
    worktree: { mode: 'shared', status: 'ready', branch: 'main', baseBranch: 'main', git: { isRepository: true, branch: 'main', upstream: null, hasRemote: false,
      defaultBranch: 'main', isDefaultBranch: true, dirty: true, changedFiles: 2, insertions: 4, deletions: 1, ahead: 0, behind: 0, aheadOfDefault: null,
      pullRequest: null, readAt: centerTime, fetchedAt: null } } }
  store.observeThread(thread, centerTarget, centerTime)
  const git = store.read(centerTarget).find(item => item.source === 'working-copy')!
  expect(git).toMatchObject({ changedFiles: 2, insertions: 4, deletions: 1 })
  expect(git.turnId).toBeUndefined()
  expect(store.read(centerTarget).find(item => item.source === 'native-turn')).toMatchObject({ failureCategory: 'provider-turn-failed', turnId: 'failed-turn' })
  store.checkpoint(centerTarget, { threadId: 'worker', checkpointId: 'checkpoint', observedAt: centerTime, turnId: 'failed-turn',
    changedFiles: 7, availability: 'unavailable', reason: 'shared-checkout' })
  expect(store.read(centerTarget).find(item => item.source === 'checkpoint')).toMatchObject({ availability: 'unavailable', reason: 'shared-checkout' })
  expect(store.read(centerTarget).find(item => item.source === 'checkpoint')!.changedFiles).toBeUndefined()
  expect(JSON.stringify(store.read(centerTarget))).not.toContain('private provider body')
  expect(store.read(centerTarget, false).every(item => item.availability === 'unavailable' && item.freshness === 'stale')).toBe(true)
})
it('bounds the retained projection and fingerprints facts rather than repeated read times', () => {
  const store = new WatcherEvidenceStore()
  expect(store.pullRequest(centerTarget, { url, head: 'a', observedAt: centerTime, availability: 'available', checks: 'unknown' })).toBe(true)
  expect(store.pullRequest(centerTarget, { url, head: 'a', observedAt: '2026-10-11T10:00:00Z', availability: 'available', checks: 'unknown' })).toBe(false)
  for (let n = 0; n < 200; n++) store.put(String(n), { source: 'checkpoint', target: centerTarget, observedAt: centerTime, freshness: 'fresh', availability: 'available', fact: 'files-changed' })
  expect(store.read(centerTarget)).toHaveLength(100)
})


it('reuses checks only for unrequested same-URL same-head details and never for refused or mismatched reads', () => {
  const previous = pullRequestObservation(fingerprint, { head: 'head-a', rateLimit: null, requiredChecks: null, checksComplete: true,
    checks: [{ name: 'build', context: 'build', status: 'success', required: true, url: null }], remarks: [] }, centerTime)
  const remarksOnly = { head: 'head-a', rateLimit: null, requiredChecks: null, checksComplete: true, checks: null, remarks: [] }
  expect(pullRequestObservation(fingerprint, remarksOnly, centerTime, previous, false)).toMatchObject({ checks: 'passed', checkCount: 1 })
  for (const read of [
    pullRequestObservation(fingerprint, remarksOnly, centerTime, previous, true),
    pullRequestObservation(fingerprint, { ...remarksOnly, head: 'other-head' }, centerTime, previous, false),
    pullRequestObservation(fingerprint, remarksOnly, centerTime, { ...previous, url: 'https://github.com/o/r/pull/2' }, false),
    pullRequestObservation(fingerprint, remarksOnly, centerTime, { ...previous, availability: 'unavailable' }, false),
  ]) {
    expect(read.checks).toBe('unknown')
    expect(read.checkCount).toBeUndefined()
  }
})

it('refreshes Git read and fetch times without changing fact identity', () => {
  const store = new WatcherEvidenceStore()
  const thread: AgentThread = { id: 'worker', projectId: 'project', modelId: 'model', title: 'Worker', status: 'running', requests: [], messages: [],
    worktree: { mode: 'shared', status: 'ready', branch: 'main', baseBranch: 'main', git: { isRepository: true, branch: 'main', upstream: null, hasRemote: false,
    defaultBranch: 'main', isDefaultBranch: true, dirty: true, changedFiles: 2, insertions: 4, deletions: 1,
    ahead: 0, behind: 0, aheadOfDefault: null, pullRequest: null, readAt: centerTime, fetchedAt: null } } }
  expect(store.observeThread(thread, centerTarget, centerTime)).toBe(true)
  const id = store.read(centerTarget)[0]!.id
  const stamp = '2026-10-12T10:00:00.000Z'
  thread.worktree!.git!.readAt = stamp
  thread.worktree!.git!.fetchedAt = stamp
  expect(store.observeThread(thread, centerTarget, stamp)).toBe(false)
  expect(store.read(centerTarget, true, Date.parse(stamp))).toMatchObject([{ id, observedAt: stamp, fetchedAt: stamp, freshness: 'fresh' }])
})

it('keeps approval and auto-merge evidence at their own time across checks-only readers', () => {
  const store = new WatcherEvidenceStore(), initial = '2026-10-12T10:00:00.000Z', later = '2026-10-12T10:06:00.000Z'
  store.pullRequest(centerTarget, { url, head: 'same-head', observedAt: initial, availability: 'available', state: 'open',
    checks: 'passed', checkCount: 1, reviewApproved: true, autoMerge: true })
  const ids = store.read(centerTarget).map(item => item.id).sort()
  expect(store.pullRequest(centerTarget, { url, head: 'same-head', observedAt: later, availability: 'available', state: 'open',
    checks: 'passed', checkCount: 1 })).toBe(false)
  const facts = store.read(centerTarget, true, Date.parse(later))
  expect(facts.find(item => item.githubReviewApproved === true)).toMatchObject({ observedAt: initial, freshness: 'stale' })
  expect(facts.find(item => item.fact === 'auto-merge-observed')).toMatchObject({ observedAt: initial, freshness: 'stale' })
  expect(facts.find(item => item.checksState === 'passed')).toMatchObject({ observedAt: later, freshness: 'fresh' })
  expect(facts.map(item => item.id).sort()).toEqual(ids)
  expect(store.pullRequest(centerTarget, { url, head: 'same-head', observedAt: later, availability: 'available', state: 'open',
    checks: 'passed', checkCount: 1, reviewApproved: true, autoMerge: true })).toBe(false)
  expect(store.pullRequest(centerTarget, { url, head: 'next-head', observedAt: later, availability: 'available', checks: 'pending' })).toBe(true)
  expect(store.read(centerTarget).some(item => item.githubReviewApproved !== undefined || item.fact === 'auto-merge-observed')).toBe(false)
})

it('keeps carried-forward checks at their own time, fresh only while a read of the same head is (December 5, 2026)', () => {
  const initial = pullRequestObservation(fingerprint, { head: fingerprint.head, rateLimit: null, requiredChecks: null, checksComplete: true,
    checks: [{ name: 'build', context: 'build', status: 'success', required: true, url: null }], remarks: [] }, centerTime)
  const later = '2026-10-12T10:00:00.000Z'
  const read = pullRequestObservation(fingerprint, { head: fingerprint.head, rateLimit: null, requiredChecks: null, checksComplete: true, checks: null, remarks: [] }, later, initial, false)
  const store = new WatcherEvidenceStore()
  store.pullRequest(centerTarget, initial); store.pullRequest(centerTarget, read)
  // The pass that carried them forward read the pull request on that head and found its checks' status unmoved, so they
  // stay as fresh as that read: aged by their own time alone, a merge train lost every pull request five minutes after
  // its checks finished, and GO MERGE was held for it.
  const checks = (now: number) => store.read(centerTarget, true, now).find(item => item.checksState === 'passed')
  expect(checks(Date.parse(later))).toMatchObject({ observedAt: centerTime })
  expect(checks(Date.parse(later))!.freshness).toBe('fresh')
  expect(checks(Date.parse(later) + 5 * 60_000 + 1)).toMatchObject({ freshness: 'stale' })
  // A read that names no head does not keep them fresh either: it does not say the commit is the same.
  const headless = new WatcherEvidenceStore()
  headless.pullRequest(centerTarget, { url, head: null, observedAt: centerTime, availability: 'available', state: 'open', checks: 'passed', checkCount: 1 })
  headless.pullRequest(centerTarget, { url, head: null, observedAt: later, checksObservedAt: centerTime, availability: 'available', state: 'open', checks: 'passed', checkCount: 1 })
  expect(headless.read(centerTarget, true, Date.parse(later)).some(item => item.checksState === 'passed' && item.freshness === 'fresh')).toBe(false)
  // A read of another head does not keep them fresh.
  const other = new WatcherEvidenceStore()
  other.pullRequest(centerTarget, initial); other.pullRequest(centerTarget, { url, head: 'head-b', observedAt: later, availability: 'available', state: 'open' })
  expect(other.read(centerTarget, true, Date.parse(later)).some(item => item.checksState === 'passed' && item.freshness === 'fresh')).toBe(false)
})

it('reads a paired host’s fresh facts of a pull request as fresh beside the link this computer never read (December 5, 2026)', () => {
  const now = Date.parse(centerTime), iso = (ms: number) => new Date(ms).toISOString(), head = 'head-a'
  const link = { url, number: 1, title: 'Synthetic', state: 'open' as const, draft: false, source: 'created' as const, linkedAt: iso(now - 3_600_000) }
  const thread = { id: centerTarget.threadId, projectId: 'p', modelId: 'm', title: 'T', status: 'idle', requests: [], messages: [], pullRequests: [link] } as unknown as AgentThread
  const store = new WatcherEvidenceStore(() => now)
  store.observeThread(thread, centerTarget, iso(now))
  // A link alone is not known fresh.
  expect(watcherOpenPullRequests([link], store.read(centerTarget, true, now))[0]!.summary.stale).toBe(true)
  const fact = (id: string, extra: Partial<WatcherEvidence> & Pick<WatcherEvidence, 'fact'>): WatcherEvidence => ({ id, target: centerTarget, source: 'github', observedAt: iso(now - 60_000), freshness: 'fresh',
    availability: 'available', url, headId: head, ...extra })
  store.paired(fact('a'.repeat(64), { fact: 'checks-passed', checksState: 'passed', checkCount: 3 }))
  store.paired(fact('b'.repeat(64), { fact: 'pull-request-observed', pullRequestState: 'open' }))
  expect(watcherOpenPullRequests([link], store.read(centerTarget, true, now))[0]!.summary.stale).toBeUndefined()
  expect(watcherOpenPullRequests([link], store.read(centerTarget, true, now + 6 * 60_000))[0]!.summary.stale).toBe(true)
  // A read that failed still says stale.
  store.paired(fact('c'.repeat(64), { fact: 'pull-request-observed', availability: 'unavailable', freshness: 'stale', reason: 'read-failed' }))
  expect(watcherOpenPullRequests([link], store.read(centerTarget, true, now))[0]!.summary.stale).toBe(true)
})

it('keeps explicit GitHub revocations and rejects late facts for an older head or field', () => {
  const store = new WatcherEvidenceStore(), initial = '2026-10-12T10:00:00.000Z', later = '2026-10-12T10:06:00.000Z'
  const full = { url, head: 'head-a', observedAt: initial, availability: 'available' as const, reviewApproved: true, autoMerge: true }
  store.pullRequest(centerTarget, full)
  expect(store.pullRequest(centerTarget, { ...full, observedAt: later, reviewApproved: false, autoMerge: false })).toBe(true)
  expect(store.pullRequest(centerTarget, full)).toBe(false)
  expect(store.read(centerTarget).find(item => item.githubReviewApproved !== undefined)).toMatchObject({ githubReviewApproved: false, observedAt: later })
  expect(store.read(centerTarget).find(item => item.githubAutoMergeEnabled !== undefined)).toMatchObject({ githubAutoMergeEnabled: false, observedAt: later })
  expect(store.pullRequest(centerTarget, { url, observedAt: later, head: 'head-b', availability: 'available' })).toBe(true)
  expect(store.pullRequest(centerTarget, full)).toBe(false)
  expect(store.read(centerTarget).every(item => item.headId === 'head-b')).toBe(true)
})

it('uses the same GitHub fact identities for equivalent URL spelling', () => {
  const store = new WatcherEvidenceStore()
  const read = { url, head: 'head-a', observedAt: centerTime, availability: 'available' as const, reviewApproved: true, autoMerge: true, checks: 'passed' as const }
  store.pullRequest(centerTarget, read)
  expect(store.pullRequest(centerTarget, { ...read, url: 'https://github.com/O/R/pull/1' })).toBe(false)
})

it('keeps fifty PRs quiet on identical reads while bounding the projection and surfacing real changes', () => {
  const store = new WatcherEvidenceStore()
  const read = (number: number) => ({ url: 'https://github.com/o/r/pull/' + number, head: 'head', observedAt: centerTime,
    availability: 'available' as const, state: 'open' as const, checks: 'passed' as const, checkCount: 1, reviewApproved: true, autoMerge: true })
  for (let n = 1; n <= 50; n++) store.pullRequest(centerTarget, read(n))
  const ids = store.read(centerTarget).map(item => item.id)
  for (let n = 1; n <= 50; n++) expect(store.pullRequest(centerTarget, { ...read(n), observedAt: '2026-10-12T12:00:00.000Z' })).toBe(false)
  expect(store.read(centerTarget).map(item => item.id)).toEqual(ids)
  expect(store.read(centerTarget)).toHaveLength(100)
  expect(store.pullRequest(centerTarget, { ...read(1), observedAt: '2026-10-12T12:01:00.000Z', checks: 'failed' })).toBe(true)
  expect(store.read(centerTarget).find(item => item.url === read(1).url && item.fact === 'checks-failed')).toBeDefined()
  expect(store.read(centerTarget)).toHaveLength(100)
})

it('never reads all checks as passed from a read that holds only some of them, though one failing still counts', () => {
  const check = (status: 'success' | 'failure') => ({ name: 'check', context: 'check', status, required: false, url: null })
  const partial = (status: 'success' | 'failure') => pullRequestObservation(fingerprint, { head: 'head-a', rateLimit: null, requiredChecks: null,
    checksComplete: false, checks: [check(status)], remarks: [] }, centerTime)
  expect(partial('success').checks).toBe('pending')
  expect(partial('failure').checks).toBe('failed')
})

const branchRead = (prUrl: string, readAt: string, state: 'open' | 'merged') => ({ isRepository: true, branch: 'topic', upstream: 'origin/topic', hasRemote: true,
  defaultBranch: 'main', isDefaultBranch: false, dirty: false, changedFiles: 0, insertions: 0, deletions: 0, ahead: 0, behind: 0, aheadOfDefault: null,
  pullRequest: { number: 922, title: 'Merged long ago', url: prUrl, state, draft: false }, readAt, fetchedAt: null })
const minutesLater = (minutes: number) => new Date(Date.parse(centerTime) + minutes * 60_000).toISOString()
it('keeps a merged pull request merged when its stored link or a late read still says open (#1146)', () => {
  const store = new WatcherEvidenceStore(), merged = 'https://github.com/o/r/pull/922'
  // The thread's link was last told open; the branch's own Git read says merged, as GitHub does.
  const thread: AgentThread = { id: 'worker', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle', requests: [], messages: [],
    pullRequests: [{ number: 922, url: merged, title: 'Merged long ago', state: 'open', draft: false, source: 'created', linkedAt: centerTime }],
    worktree: { mode: 'independent', status: 'ready', branch: 'topic', baseBranch: 'main', git: branchRead(merged, centerTime, 'merged') } }
  const states = () => store.read(centerTarget).filter(item => item.pullRequestState !== undefined).map(item => item.pullRequestState)
  store.observeThread(thread, centerTarget, centerTime)
  expect(states()).toEqual(['merged'])
  for (let minute = 1; minute <= 6; minute++) {
    // Every Git read sees the stale link again, and every other GitHub answer is an older one that says open.
    thread.worktree!.git = branchRead(merged, minutesLater(minute), 'merged')
    expect(store.observeThread(thread, centerTarget, minutesLater(minute))).toBe(false)
    store.pullRequest(centerTarget, { url: merged, head: 'head', observedAt: minutesLater(minute), availability: 'available', state: minute % 2 ? 'open' : 'merged' })
    expect(states()).toEqual(['merged'])
  }
  expect(store.read(centerTarget).filter(item => item.fact === 'merge-observed')).toHaveLength(1)
})
it('holds no attention for a link made to a pull request already merged, and tells one linked open merging once (#1146)', () => {
  const store = new WatcherEvidenceStore(), old = 'https://github.com/o/r/pull/8', seen = 'https://github.com/o/r/pull/7'
  const link = (prUrl: string, number: number, state: 'open' | 'merged') => ({ number, url: prUrl, title: 'Synthetic', state, draft: false, source: 'linked' as const, linkedAt: centerTime })
  const thread: AgentThread = { id: 'worker', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle', requests: [], messages: [],
    pullRequests: [link(old, 8, 'merged'), link(seen, 7, 'open')] }
  const read = (prUrl: string, state: 'open' | 'merged', checks: 'passed' | 'failed' | 'unknown', at = centerTime) =>
    store.pullRequest(centerTarget, { url: prUrl, head: 'head', observedAt: at, availability: 'available', state, checks, checkCount: 1 })
  store.observeThread(thread, centerTarget, centerTime)
  // Linked after it merged: neither the merge nor anything its checks say after is news.
  read(old, 'merged', 'passed'); read(old, 'merged', 'failed', minutesLater(1)); read(old, 'merged', 'unknown', minutesLater(2))
  expect(store.attention(centerTarget)).toEqual(new Set())
  read(seen, 'open', 'failed')
  expect([...store.attentionByPullRequest(centerTarget).values()]).toEqual([new Set(['checks-failed'])])
  read(seen, 'merged', 'passed', minutesLater(3))
  const merged = store.attention(centerTarget)
  expect([...store.attentionByPullRequest(centerTarget).values()]).toEqual([new Set(['merged'])])
  // A late read that says open, and checks that move after the merge, leave what Watcher is told as it was.
  for (const [minute, checks] of [[4, 'unknown'], [5, 'failed'], [6, 'passed']] as const) {
    read(seen, minute % 2 ? 'merged' : 'open', checks, minutesLater(minute))
    store.observeThread(thread, centerTarget, minutesLater(minute))
    expect(store.attention(centerTarget)).toEqual(merged)
  }
})
it('holds a closed pull request read open again within ten minutes, and takes a reopen after that (#1146)', () => {
  let clock = Date.parse(centerTime)
  const store = new WatcherEvidenceStore(() => clock), prUrl = 'https://github.com/o/r/pull/5'
  const read = (state: 'open' | 'closed') => store.pullRequest(centerTarget, { url: prUrl, head: 'head', observedAt: new Date(clock).toISOString(), availability: 'available', state })
  const state = () => store.read(centerTarget).find(item => item.pullRequestState !== undefined)?.pullRequestState
  read('open'); clock += 60_000; read('closed')
  const closed = store.attention(centerTarget)
  expect([...closed].some(fact => fact.includes('closed'))).toBe(true)
  clock += 60_000; read('open')
  expect(state()).toBe('closed')
  clock += 60_000; read('closed')
  expect(store.attention(centerTarget)).toEqual(closed)
  // Reopened for good: an open read ten minutes after the close is taken, and a close after that is not told twice.
  clock += 10 * 60_000; read('open')
  expect(state()).toBe('open')
  clock += 60_000; read('closed')
  expect(store.attention(centerTarget)).toEqual(closed)
})
it('keeps a pull request merged through a new commit’s read and a paired host’s older answer (#1146)', () => {
  const store = new WatcherEvidenceStore(), merged = 'https://github.com/o/r/pull/12'
  const states = () => store.read(centerTarget).filter(item => item.pullRequestState !== undefined).map(item => item.pullRequestState)
  store.pullRequest(centerTarget, { url: merged, head: 'head-a', observedAt: centerTime, availability: 'available', state: 'merged' })
  // A read of a new commit that says nothing of its state clears the old head's facts but not the merge.
  store.pullRequest(centerTarget, { url: merged, head: 'head-b', observedAt: minutesLater(1), availability: 'available', checks: 'unknown' })
  expect(states()).toEqual(['merged'])
  store.pullRequest(centerTarget, { url: merged, head: 'head-b', observedAt: minutesLater(2), availability: 'available', state: 'open' })
  expect(states()).toEqual(['merged'])
  // A paired host's read says open in its own slot: still merged.
  store.paired({ id: 'paired', target: centerTarget, source: 'github', observedAt: minutesLater(3), freshness: 'fresh', availability: 'available',
    url: merged, headId: 'head-b', fact: 'pull-request-observed', pullRequestState: 'open' })
  expect(states()).toEqual(['merged', 'merged'])
})
it('takes the newest reading across this host’s slot and a paired host’s when they disagree on a reopen (#1146)', () => {
  let clock = Date.parse(centerTime)
  const store = new WatcherEvidenceStore(() => clock), prUrl = 'https://github.com/o/r/pull/6'
  const at = () => new Date(clock).toISOString()
  const local = (state: 'open' | 'closed') => store.pullRequest(centerTarget, { url: prUrl, head: 'head', observedAt: at(), availability: 'available', state })
  const paired = (state: 'open' | 'closed') => store.paired({ id: `paired-${clock}`, target: centerTarget, source: 'github', observedAt: at(), freshness: 'fresh',
    availability: 'available', url: prUrl, headId: 'head', fact: 'pull-request-observed', pullRequestState: state })
  const kinds = () => [...store.attentionByPullRequest(centerTarget).values()].flatMap(set => [...set]).sort()
  local('open'); clock += 60_000; local('closed')
  expect(kinds()).toEqual(['closed'])
  // The paired host says open a minute after the close: an older answer, held closed in its slot as in this one.
  clock += 60_000; paired('open')
  expect(kinds()).toEqual(['closed'])
  // Reopened for good: the paired slot's open reading is newer than this slot's close, so its checks failing are news,
  // though this host's slot still says closed.
  clock += 10 * 60_000; paired('open')
  clock += 60_000; store.pullRequest(centerTarget, { url: prUrl, head: 'head', observedAt: at(), availability: 'available', checks: 'failed', checkCount: 1 })
  expect(store.read(centerTarget).filter(item => item.pullRequestState !== undefined).map(item => item.pullRequestState).sort()).toEqual(['closed', 'open'])
  expect(kinds()).toEqual(['checks-failed'])
  // This host's slot closing it again, newer still, ends it again, and is told as the close it already was.
  clock += 60_000; local('closed')
  expect(kinds()).toEqual(['closed'])
})
it('hands out a thread\'s read again until its facts change or the clock turns one stale', () => {
  const store = new WatcherEvidenceStore(), at = Date.parse(centerTime), other = { ...centerTarget, threadId: 'other-worker' }
  const github = { source: 'github' as const, observedAt: centerTime, freshness: 'fresh' as const, availability: 'available' as const, url, fact: 'pull-request-observed' as const }
  store.put('pr:github.com/o/r/pull/1', { ...github, target: centerTarget })
  store.put('turn', { target: centerTarget, source: 'native-turn', observedAt: centerTime, freshness: 'fresh', availability: 'available', fact: 'turn-finished', turnId: 'turn' })
  store.put('pr:github.com/o/r/pull/1', { ...github, target: other })
  const first = store.read(centerTarget, true, at)
  expect(Object.isFrozen(first) && first.every(item => Object.isFrozen(item))).toBe(true)
  // A thread with no facts reads the same empty list each time.
  const none = { ...centerTarget, threadId: 'no-facts' }
  expect(store.read(none, true, at)).toEqual([])
  expect(store.read(none, false, at)).toBe(store.read(none, true, at))
  expect(store.read(centerTarget, true, at + 60_000)).toBe(first)
  // Read connected and not, each keeps its own.
  const away = store.read(centerTarget, false, at)
  expect(away).not.toBe(first)
  expect(away.every(item => item.availability === 'unavailable')).toBe(true)
  expect(store.read(centerTarget, true, at)).toBe(first)
  // The pull request's fact is fresh up to five minutes after it was read, and stale after; the turn's never turns.
  expect(store.read(centerTarget, true, at + 5 * 60_000)).toBe(first)
  const stale = store.read(centerTarget, true, at + 5 * 60_000 + 1)
  expect(stale).not.toBe(first)
  expect(stale.map(item => [item.source, item.freshness])).toEqual([['github', 'stale'], ['native-turn', 'fresh']])
  expect(store.read(centerTarget, true, at + 60 * 60_000)).toBe(stale)
  // An earlier clock, as a caller with its own may pass, reads the fact fresh again.
  expect(store.read(centerTarget, true, at)[0]!.freshness).toBe('fresh')
  // A change to one thread's facts makes its read again and leaves another thread's.
  const before = store.read(other, true, at)
  store.put('turn', { target: centerTarget, source: 'native-turn', observedAt: centerTime, freshness: 'fresh', availability: 'available', fact: 'turn-failed', turnId: 'turn-2', failureCategory: 'provider-turn-failed' })
  expect(store.read(centerTarget, true, at).some(item => item.turnId === 'turn-2')).toBe(true)
  expect(store.read(other, true, at)).toBe(before)
  // A link the thread no longer has takes its facts with it.
  store.observeThread({ id: centerTarget.threadId, projectId: 'project', title: 'Worker', modelId: 'model', status: 'running', requests: [], messages: [] }, centerTarget, centerTime)
  expect(store.read(centerTarget, true, at).some(item => item.source === 'github')).toBe(false)
})
