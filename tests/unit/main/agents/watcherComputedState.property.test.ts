// @vitest-environment node
/**
 * Deterministic property tests for Watcher merge train, GO MERGE holds, and
 * stale-note detection in `src/main/agents/watcherComputedState.ts`
 * (#1274, #2102, #2229, #2431, #2432, `9325c0d4f`, `081d9b135`, `d8d7c4d11`).
 */
import { describe, expect, it } from 'vitest'
import { pullRequestKey } from '../../../../src/shared/gitPullRequests'
import { WATCHER_KEPT_UNTOUCHED_MS, type WatcherPullRequestSummary } from '../../../../src/shared/watcher'
import {
  mergeTrainChecksOf,
  mergeTurnHolds,
  watcherMergeHoldRunning,
  watcherMergeQueue,
  watcherStaleNotes,
  type BaseBranchChecks,
  type WatcherKnownPullRequest,
  type WatcherKnownThread,
  type WatcherOpenPullRequest,
} from '../../../../src/main/agents/watcherComputedState'
import { assertProperty, type SeededRng } from '../../shared/seededProperty'

const HOST_ID = '00000000-0000-4000-8000-000000000001'
const BASE_MS = Date.parse('2026-12-06T12:00:00.000Z')
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)

function makeOpenPr(
  rng: SeededRng,
  number: number,
  options: {
    readonly owner?: string
    readonly repo?: string
    readonly state?: WatcherPullRequestSummary['state']
    readonly stale?: boolean
    readonly draft?: boolean | undefined
    readonly checks?: WatcherPullRequestSummary['checks']
    readonly pending?: { readonly required: number; readonly optional: number } | undefined
    readonly ready?: boolean
    readonly previouslyPassed?: boolean
    readonly sinceOffsetMin?: number
    readonly readyOffsetMin?: number
  } = {},
): WatcherOpenPullRequest {
  const owner = options.owner ?? 'millZach'
  const repo = options.repo ?? 'Sotto'
  const url = `https://github.com/${owner}/${repo}/pull/${number}`
  const state = options.state ?? rng.pick(['open', 'open', 'open', 'merged', 'closed'] as const)
  const checks = 'checks' in options ? options.checks : rng.pick(['passed', 'failed', 'pending', 'unknown', undefined] as const)
  const stale = options.stale ?? rng.bool(0.15)
  const draft = 'draft' in options ? options.draft : rng.pick([false, false, false, true, undefined] as const)
  const pending = 'pending' in options
    ? options.pending
    : rng.bool(0.7)
      ? { required: rng.int(0, 2), optional: rng.int(0, 2) }
      : undefined
  const ready = options.ready ?? rng.bool(0.6)
  const head = rng.pick([HEAD_A, HEAD_B, undefined] as const)
  const readyHead = rng.pick([HEAD_A, HEAD_B] as const)
  const sinceMin = options.sinceOffsetMin ?? rng.int(0, 4)
  // Distinct `ready.at` vs `train.since` so sorting by `ready.at` instead of `inTrainSince` fails.
  const readyMin = options.readyOffsetMin ?? (sinceMin + rng.int(1, 20))
  const since = new Date(BASE_MS + sinceMin * 60_000).toISOString()
  const readyAt = new Date(BASE_MS + readyMin * 60_000).toISOString()
  return {
    summary: {
      number,
      url,
      state,
      ...(checks !== undefined ? { checks } : {}),
      ...(stale ? { stale: true } : {}),
    },
    draft,
    url,
    ...(checks === 'passed' ? { checksPassedAt: since } : {}),
    ...(head ? { head } : {}),
    ...(pending ? { pending } : {}),
    ...(options.previouslyPassed !== undefined ? { previouslyPassed: options.previouslyPassed } : { previouslyPassed: rng.bool(0.4) }),
    ...(ready ? { train: { since, ready: { head: readyHead, at: readyAt } } } : {}),
  }
}

describe('watcherComputedState property tests', () => {
  it('enforces mergeTrainChecksOf and watcherMergeQueue admission, oldest-first then PR-number ordering, onHead accuracy, and stale/draft/non-READY exclusion (#2229, #2432, #2102)', () => {
    interface TrainCase {
      readonly threads: readonly {
        readonly target: { readonly hostId: string; readonly threadId: string }
        readonly title: string
        readonly open: readonly WatcherOpenPullRequest[]
      }[]
    }

    assertProperty<TrainCase>({
      name: 'watcherMergeQueue admission, ordering, and field projection invariants',
      seed: 0x2229_2432,
      trials: 140,
      generate: (rng) => {
        // Guarantee a same-timestamp tie supplied in descending PR-number order (higher PR # first) with inverted ready.at,
        // plus a same-number PR (#201) in a different repository so both PR-number tie-breaks and cross-repo identity are verified.
        const tieThread = {
          target: { hostId: HOST_ID, threadId: 'thread-tie' },
          title: 'Tie workers',
          open: [
            makeOpenPr(rng, 205, { state: 'open', stale: false, draft: false, ready: true, sinceOffsetMin: 2, readyOffsetMin: 3 }),
            makeOpenPr(rng, 201, { state: 'open', stale: false, draft: false, ready: true, sinceOffsetMin: 2, readyOffsetMin: 15 }),
            makeOpenPr(rng, 201, { owner: 'millZach', repo: 'OtherRepo', state: 'open', stale: false, draft: false, ready: true, sinceOffsetMin: 1, readyOffsetMin: 20 }),
          ],
        }
        const prNumbers = rng.shuffle([101, 102, 103, 104, 105, 106, 107, 108, 109, 110])
        let cursor = 0
        const threadCount = rng.int(1, 4)
        const extraThreads = Array.from({ length: threadCount }, (_, t) => ({
          target: { hostId: HOST_ID, threadId: `thread-${t}` },
          title: `Worker ${t}`,
          open: Array.from({ length: rng.int(1, 2) }, () => makeOpenPr(rng, prNumbers[cursor++]!)),
        }))
        return { threads: [tieThread, ...extraThreads] }
      },
      check: ({ threads }) => {
        const queue = watcherMergeQueue(threads)

        // Build independent expected list of eligible PRs keyed by repository-qualified pullRequestKey.
        const eligible: WatcherOpenPullRequest[] = []
        for (const thread of threads) {
          for (const pr of thread.open) {
            const expectedChecks = pr.summary.checks === 'passed' || pr.summary.checks === 'failed'
              ? pr.summary.checks
              : pr.summary.checks === 'pending'
                ? pr.pending !== undefined && pr.pending.required + pr.pending.optional === 0 ? 'passed' : 'running'
                : 'unknown'
            expect(mergeTrainChecksOf(pr)).toBe(expectedChecks)

            if (pr.summary.state === 'open' && pr.summary.stale !== true && pr.draft === false && pr.train?.ready !== undefined) {
              eligible.push(pr)
            }
          }
        }

        // Exact admission count and order compared directly against inputs sorted by (train.since, pullRequest.number).
        const expectedSorted = [...eligible].sort(
          (a, b) => Date.parse(a.train!.since) - Date.parse(b.train!.since) || (a.summary.number ?? 0) - (b.summary.number ?? 0),
        )
        expect(queue.map(item => pullRequestKey(item.url!))).toEqual(expectedSorted.map(pr => pullRequestKey(pr.url!)))

        const queueByKey = new Map(queue.map(item => [pullRequestKey(item.url!)!, item]))
        for (const pr of eligible) {
          const item = queueByKey.get(pullRequestKey(pr.url!)!)
          expect(item).toBeDefined()
          expect(item!.inTrainSince).toBe(pr.train!.since)
          expect(item!.requiredChecks).toBe(mergeTrainChecksOf(pr))
          if (pr.head !== undefined) {
            expect(item!.readyToMerge.onHead).toBe(pr.head === pr.train!.ready!.head)
          } else {
            expect(item!.readyToMerge.onHead).toBeUndefined()
          }
          if (pr.summary.checks === 'passed' && pr.checksPassedAt) {
            expect(item!.checksPassedAt).toBe(pr.checksPassedAt)
          } else {
            expect(item!.checksPassedAt).toBeUndefined()
          }
        }
      },
    })
  })

  it('enforces mergeTurnHolds and watcherMergeHoldRunning same-repo scoping, self-exclusion across URL variants, optional-check holds, deduplication, and base-branch failure holds (#2229, #2431, #2432)', () => {
    const OPEN_NON_DRAFT = { state: 'open', stale: false, draft: false } as const

    interface HoldCase {
      readonly goingUrlVariant: string
      readonly base: BaseBranchChecks | undefined
      readonly open: readonly WatcherOpenPullRequest[]
    }

    assertProperty<HoldCase>({
      name: 'mergeTurnHolds repository isolation, self-exclusion, optional-check holds, and baseFailed',
      seed: 0x2431_2432,
      trials: 120,
      generate: (rng) => {
        const goingUrlVariant = rng.pick([
          'https://github.com/millZach/Sotto/pull/10',
          'https://GITHUB.COM/MILLZACH/SOTTO/pull/10/files',
          'https://github.com/millzach/sotto/pull/10#issuecomment-1',
        ] as const)
        const baseState = rng.pick(['passed', 'failed', 'pending', 'unknown', undefined] as const)
        const base: BaseBranchChecks | undefined = baseState
          ? { branch: 'main', head: HEAD_A, state: baseState }
          : undefined
        const open: WatcherOpenPullRequest[] = [
          // PR #10: self (running) — must never hold its own GO MERGE across URL variants.
          makeOpenPr(rng, 10, { ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 1, optional: 1 }, ready: true }),
          // PR #11: same repo, READY, required check running -> holds.
          makeOpenPr(rng, 11, { ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 1, optional: 0 }, ready: true }),
          // PR #12: same repo, READY, optional-only checks running -> holds (#2432).
          makeOpenPr(rng, 12, { ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 0, optional: 2 }, ready: true }),
          // PR #13: same repo, READY, early failure while optional check still running -> holds (#2432).
          makeOpenPr(rng, 13, { ...OPEN_NON_DRAFT, checks: 'failed', pending: { required: 0, optional: 1 }, ready: true }),
          // PR #14: same repo, READY, passed & nothing running -> does not hold.
          makeOpenPr(rng, 14, { ...OPEN_NON_DRAFT, checks: 'passed', pending: { required: 0, optional: 0 }, ready: true }),
          // PR #15: different repo name -> does not hold.
          makeOpenPr(rng, 15, { owner: 'millZach', repo: 'OtherRepo', ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 2, optional: 0 }, ready: true }),
          // PR #18: fork (different owner, same repo name) -> does not hold.
          makeOpenPr(rng, 18, { owner: 'forkOwner', repo: 'Sotto', ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 2, optional: 0 }, ready: true }),
          // PR #16: non-READY, previously passed, optional check re-running -> holds via watcherMergeHoldRunning.
          makeOpenPr(rng, 16, { ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 0, optional: 1 }, ready: false, previouslyPassed: true }),
          // PR #19: non-READY, previously passed, early check failed while optional check still running -> holds via watcherMergeHoldRunning.
          makeOpenPr(rng, 19, { ...OPEN_NON_DRAFT, checks: 'failed', pending: { required: 0, optional: 1 }, ready: false, previouslyPassed: true }),
          // PR #17: non-READY, never previously passed -> stays out of watcherMergeHoldRunning.
          makeOpenPr(rng, 17, { ...OPEN_NON_DRAFT, checks: 'pending', pending: { required: 2, optional: 0 }, ready: false, previouslyPassed: false }),
        ]
        return { goingUrlVariant, base, open }
      },
      check: ({ goingUrlVariant, base, open }) => {
        const threads = [{ target: { hostId: HOST_ID, threadId: 't-all' }, title: 'Train threads', open }]
        const queue = watcherMergeQueue(threads)
        const extra = watcherMergeHoldRunning(threads)
        expect(extra.map(c => c.pullRequest.number)).toEqual([16, 19])

        // Pass `extra` plus a distinct cloned object for PR #11 with a different URL casing/suffix to verify key-based deduplication.
        const item11 = queue.find(q => q.pullRequest.number === 11)!
        const clonedDup11 = { ...structuredClone(item11), url: 'https://GITHUB.COM/MILLZACH/SOTTO/pull/11/files' }
        const holds = mergeTurnHolds(queue, goingUrlVariant, base, [...extra, clonedDup11])

        // Holds include ONLY same-repo non-self running PRs (11, 12, 13 in queue order, then extra 16, 19).
        const expectedQueueOrder = queue
          .map(q => q.pullRequest.number!)
          .filter(num => num === 11 || num === 12 || num === 13)
        expect(holds.running.map(r => r.pullRequest.number)).toEqual([...expectedQueueOrder, 16, 19])
        if (base?.state === 'failed') {
          expect(holds.baseFailed).toEqual(base)
        } else {
          expect(holds.baseFailed).toBeUndefined()
        }
      },
    })
  })

  it('flags stale kept notes accurately for settled/unwatched threads, PR states, issues-list bare numbers, untouched age, and 6-reason capping (#1274)', () => {
    interface StaleNoteCase {
      readonly now: number
      readonly ageMs: number
      readonly closed: boolean
      readonly list: 'decisions' | 'rules' | 'issues'
      readonly hasLiveTitleTwin: boolean
      readonly hasOpenNumberTwin: boolean
    }

    assertProperty<StaleNoteCase>({
      name: 'watcherStaleNotes live-twin masking, issues-list bare-number guard, and untouched reason priority',
      seed: 0x1274_57a1,
      trials: 100,
      generate: (rng) => ({
        now: BASE_MS + 14 * 24 * 60 * 60 * 1_000,
        ageMs: rng.pick([1_000, WATCHER_KEPT_UNTOUCHED_MS - 1, WATCHER_KEPT_UNTOUCHED_MS, WATCHER_KEPT_UNTOUCHED_MS + 3 * 24 * 60 * 60 * 1_000] as const),
        closed: rng.bool(0.25),
        list: rng.pick(['decisions', 'rules', 'issues'] as const),
        hasLiveTitleTwin: rng.bool(),
        hasOpenNumberTwin: rng.bool(),
      }),
      check: ({ now, ageMs, closed, list, hasLiveTitleTwin, hasOpenNumberTwin }) => {
        const touchedAt = new Date(now - ageMs).toISOString()
        const threads: WatcherKnownThread[] = [
          { target: { hostId: HOST_ID, threadId: 't-settled-1' }, title: 'Fix CI', settled: true, watched: true },
          // Unwatched (but NOT settled) thread must flag `unwatched-thread: ...` when no live twin shares its title.
          { target: { hostId: HOST_ID, threadId: 't-unwatched-1' }, title: 'Release check', settled: false, watched: false },
          // Stand-in title "New thread" and short single-word title "Short" must never flag by title.
          { target: { hostId: HOST_ID, threadId: 't-stand' }, title: 'New thread', settled: true, watched: false },
          { target: { hostId: HOST_ID, threadId: 't-short' }, title: 'Short', settled: true, watched: false },
          // Optional live twin sharing "Fix CI" suppresses stale title match.
          ...(hasLiveTitleTwin ? [{ target: { hostId: HOST_ID, threadId: 't-live-twin' }, title: 'fix   ci', settled: false, watched: true }] : []),
        ]
        const prs: WatcherKnownPullRequest[] = [
          { url: 'https://github.com/millZach/Sotto/pull/55', number: 55, state: 'merged' },
          ...(hasOpenNumberTwin ? [{ url: 'https://github.com/millZach/Other/pull/55', number: 55, state: 'open' as const }] : []),
        ]
        const line = {
          id: 'note-1',
          text: 'Remember Fix CI, Release check, New thread, Short, and #55',
          touchedAt,
          ...(closed ? { closedAt: new Date(now).toISOString() } : {}),
        }
        // Fresh open note naming only live work must NEVER be flagged as stale.
        const freshLiveNote = {
          id: 'live-only',
          text: 'Keep watching active thread work',
          touchedAt: new Date(now - 60_000).toISOString(),
        }
        const kept = {
          decisions: list === 'decisions' ? [line, freshLiveNote] : [],
          rules: list === 'rules' ? [line, freshLiveNote] : [],
          issues: list === 'issues' ? [line, freshLiveNote] : [],
        }

        const result = watcherStaleNotes(kept, threads, prs, now)
        expect(result.some(entry => entry.id === 'live-only')).toBe(false)
        if (closed) {
          expect(result).toEqual([])
          return
        }

        const expectSettledReason = !hasLiveTitleTwin
        // In the `issues` list, bare `#55` is treated as an issue number and never flags as a PR; elsewhere it flags unless an open twin exists.
        const expectPrReason = list !== 'issues' && !hasOpenNumberTwin
        const expectUntouched = ageMs >= WATCHER_KEPT_UNTOUCHED_MS

        expect(result).toHaveLength(1)
        const reasons = result[0]!.reasons
        expect(reasons.length).toBeLessThanOrEqual(6)
        expect(reasons.some(r => r === 'settled-thread: Fix CI')).toBe(expectSettledReason)
        expect(reasons.some(r => r === 'unwatched-thread: Release check')).toBe(true)
        expect(reasons.some(r => r.includes('New thread') || r.includes('Short'))).toBe(false)
        expect(reasons.some(r => r === 'pr-merged: #55')).toBe(expectPrReason)
        expect(reasons.some(r => r.startsWith('untouched: '))).toBe(expectUntouched)
      },
    })

    // 6-reason cap both WITH and WITHOUT untouched age:
    // 1. Fresh 7-PR note (not untouched) caps strictly at 6 reasons via `.slice(0, 6)`.
    // 2. Old 7-PR note splices to 5 before appending `untouched: <N>d` as the 6th reason.
    const now = BASE_MS + 30 * 24 * 60 * 60 * 1_000
    const freshTime = new Date(now - 60_000).toISOString()
    const oldTime = new Date(now - WATCHER_KEPT_UNTOUCHED_MS - 2 * 24 * 60 * 60 * 1_000).toISOString()
    const sevenMerged: WatcherKnownPullRequest[] = Array.from({ length: 7 }, (_, i) => ({
      url: `https://github.com/millZach/Sotto/pull/${200 + i}`,
      number: 200 + i,
      state: 'merged',
    }))
    const sevenPrText = sevenMerged.map(p => `#${p.number}`).join(' ')
    const capped = watcherStaleNotes(
      {
        decisions: [
          { id: 'fresh-many', text: sevenPrText, touchedAt: freshTime },
          { id: 'old-many', text: sevenPrText, touchedAt: oldTime },
        ],
        rules: [],
        issues: [],
      },
      [],
      sevenMerged,
      now,
    )
    expect(capped).toHaveLength(2)
    expect(capped[0]!.id).toBe('fresh-many')
    expect(capped[0]!.reasons).toHaveLength(6)
    expect(capped[0]!.reasons.some(r => r.startsWith('untouched: '))).toBe(false)
    expect(capped[1]!.id).toBe('old-many')
    expect(capped[1]!.reasons).toHaveLength(6)
    expect(capped[1]!.reasons.at(-1)).toMatch(/^untouched: \d+d$/u)
  })
})
