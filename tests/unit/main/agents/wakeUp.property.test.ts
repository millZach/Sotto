// @vitest-environment node
/**
 * Deterministic property tests for `src/main/agents/wakeUp.ts`.
 *
 * Targets historical bug classes in wake-up news folding (`foldNews`,
 * `foldWakeUpNews`), section ordering (`d1539a8aa`, `311ce04ad`, `d8dd1ad3e`),
 * PR URL canonicalization, head-change stale-check clearing, check/remark/PR
 * caps (`WAKE_UP_NEWS_MAX`, `CHECKS_MAX`, `REMARKS_MAX`), `AGENT_TEXT_MAX`
 * fitting, single-line sanitization (`printable`), and hidden-wake-up isolation.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AGENT_TEXT_MAX } from '../../../../src/shared/agents'
import type { BabysitChange, BabysitCheckNews, BabysitNews, BabysitRemarkNews } from '../../../../src/main/agents/babysitNews'
import { pullRequestKey } from '../../../../src/shared/gitPullRequests'
import { WORK_LEFT_RESTART_NOTE } from '../../../../src/shared/limitRestart'
import { RESUME_NOTE } from '../../../../src/shared/restartResume'
import { WATCHER_WAKE_UP_PROMPT } from '../../../../src/main/agents/watcherNews'
import {
  WAKE_UP_NEWS_MAX,
  babysitNewsSchema,
  foldNews,
  foldWakeUpNews,
  isAnyRestartNews,
  isBabysitNews,
  isCoordinationNews,
  isDelegationNews,
  isHiddenWakeUp,
  isWatcherNews,
  limitRestartNoteFor,
  queuedWakeUpText,
  wakeUpNewsSchema,
  wakeUpText,
  type WakeUpNews,
} from '../../../../src/main/agents/wakeUp'
import { assertProperty, seededUuid, type SeededRng } from '../../shared/seededProperty'

const wakeUpNewsArraySchema = z.array(wakeUpNewsSchema)
const ISO = '2026-12-06T12:00:00.000Z'
const HOST_ID = '00000000-0000-4000-8000-000000000001'
const DELEGATION_IDS = [
  '00000001-0000-4000-8000-000000000001',
  '00000002-0000-4000-8000-000000000002',
  '00000003-0000-4000-8000-000000000003',
] as const
const COORDINATION_IDS = [
  '00000011-0000-4000-8000-000000000011',
  '00000012-0000-4000-8000-000000000012',
  '00000013-0000-4000-8000-000000000013',
] as const

function prUrlVariant(rng: SeededRng, owner: string, repo: string, number: number): string {
  const host = rng.bool(0.3) ? 'GITHUB.COM' : 'github.com'
  const casedOwner = rng.bool(0.4) ? owner.toUpperCase() : owner
  const casedRepo = rng.bool(0.4) ? repo.toUpperCase() : repo
  const suffix = rng.pick(['', '/', '/files', '/commits', '#issuecomment-99', '?w=1'] as const)
  return `https://${host}/${casedOwner}/${casedRepo}/pull/${number}${suffix}`
}

function makeBabysitNews(rng: SeededRng): BabysitNews {
  const prNumber = rng.int(1, 12)
  const changes: BabysitChange[] = []
  if (rng.bool(0.6)) {
    const checks: BabysitCheckNews[] = Array.from({ length: rng.int(1, 3) }, () => ({
      name: `check-${rng.int(1, 6)}`,
      status: rng.pick(['failure', 'cancelled', 'action-required'] as const),
      url: rng.bool(0.5) ? `https://github.com/millZach/Sotto/runs/${rng.int(1, 999)}` : null,
    }))
    changes.push({ kind: 'checks-failed', checks })
  }
  if (rng.bool(0.4)) {
    changes.push({ kind: 'checks-passed', count: rng.int(1, 10), required: rng.bool() })
  }
  if (rng.bool(0.5)) {
    const remarks: BabysitRemarkNews[] = Array.from({ length: rng.int(1, 3) }, () => ({
      kind: rng.pick(['comment', 'review', 'review-comment'] as const),
      author: rng.bool(0.85) ? `user-${rng.int(1, 5)}` : null,
      review: rng.pick(['approved', 'changes-requested', 'commented', 'dismissed', null] as const),
      path: rng.bool(0.5) ? `src/file-${rng.int(1, 4)}.ts` : null,
      url: rng.bool(0.5) ? `https://github.com/millZach/Sotto/pull/${prNumber}#r${rng.int(1, 99)}` : null,
      edited: rng.bool(),
    }))
    changes.push({ kind: 'remarks', remarks })
  }
  if (rng.bool(0.35)) {
    changes.push({ kind: 'conflicting', base: rng.pick(['main', 'release'] as const) })
  }
  const ended = rng.pick([null, null, null, 'merged', 'closed', 'comment-limit', 'unreadable'] as const)
  const unreadable = ended === 'unreadable' ? rng.pick(['sign-in', 'not-found', 'no-answer', 'answer'] as const) : undefined
  return {
    pullRequest: {
      url: prUrlVariant(rng, 'millZach', 'Sotto', prNumber),
      number: prNumber,
      title: rng.bool(0.8) ? `PR ${prNumber} title` : null,
    },
    startedBy: rng.pick(['agent', 'user'] as const),
    head: rng.pick(['aaaa1111', 'bbbb2222', null] as const),
    changes,
    ended,
    ...(unreadable ? { unreadable } : {}),
  }
}

function makeAnyWakeUpNews(rng: SeededRng): WakeUpNews {
  const kind = rng.pick(['restart', 'limit-restart', 'pull-request', 'watcher', 'delegation', 'coordination'] as const)
  switch (kind) {
    case 'restart':
      return { source: 'restart', since: ISO, resumes: rng.int(1, 3) }
    case 'limit-restart':
      return {
        source: 'limit-restart',
        provider: rng.pick(['claude', 'codex', 'grok', 'unknown-provider'] as const),
        since: ISO,
        restarts: rng.int(1, 3),
        ...(rng.bool(0.3) ? { cause: 'work-left' as const } : {}),
      }
    case 'pull-request':
      return makeBabysitNews(rng)
    case 'watcher':
      return {
        source: 'watcher',
        watcher: { hostId: HOST_ID, threadId: 'watcher-1' },
        events: [{
          id: `evt-${rng.int(1, 20)}`,
          kind: rng.pick(['turn-finished', 'needs-user', 'turn-failed', 'quiet'] as const),
          requestId: seededUuid(rng, rng.int(1, 5)),
          target: { hostId: HOST_ID, threadId: `thread-${rng.int(1, 5)}` },
          generation: rng.int(0, 5),
          observedAt: ISO,
        }],
        omitted: 0,
      }
    case 'delegation':
      return {
        source: 'delegation',
        items: [{
          delegationId: rng.pick(DELEGATION_IDS),
          threadId: `sub-${rng.int(1, 4)}`,
          outcome: rng.pick(['working', 'answered', 'failed', 'stopped'] as const),
        }],
      }
    case 'coordination':
      return {
        source: 'coordination',
        items: [{
          exchangeId: rng.pick(COORDINATION_IDS),
          threadId: `peer-${rng.int(1, 4)}`,
          outcome: rng.pick(['working', 'answered', 'failed', 'stopped'] as const),
        }],
      }
  }
}

function sectionIndex(item: WakeUpNews): number {
  if (isAnyRestartNews(item)) return 0
  if (isBabysitNews(item)) return 1
  if (isWatcherNews(item)) return 2
  if (isDelegationNews(item)) return 3
  return 4
}

describe('wakeUp property tests', () => {
  it('maintains canonical section order, single newest restart, deduplicated hidden buckets, and schema validity across arbitrary foldWakeUpNews sequences (d1539a8aa, 311ce04ad, d8dd1ad3e)', () => {
    interface FoldSequenceCase {
      readonly sequence: readonly WakeUpNews[]
    }

    assertProperty<FoldSequenceCase>({
      name: 'foldWakeUpNews canonical section ordering and cardinality invariants',
      seed: 0xd153_9a8a,
      trials: 120,
      generate: (rng) => ({
        sequence: Array.from({ length: rng.int(1, 14) }, () => makeAnyWakeUpNews(rng)),
      }),
      check: ({ sequence }) => {
        let folded: WakeUpNews[] = []
        let lastRestart: WakeUpNews | undefined
        const seenSources = new Set<'restart' | 'pull-request' | 'watcher' | 'delegation' | 'coordination'>()
        const expectedPrKeys: string[] = []
        const expectedDelegations = new Map<string, string>()
        const expectedCoordinations = new Map<string, string>()

        for (const incoming of sequence) {
          folded = foldWakeUpNews(folded, incoming)
          if (isAnyRestartNews(incoming)) {
            lastRestart = incoming
            seenSources.add('restart')
          } else if (isWatcherNews(incoming)) {
            seenSources.add('watcher')
          } else if (isDelegationNews(incoming)) {
            seenSources.add('delegation')
            for (const item of incoming.items) expectedDelegations.set(item.delegationId, item.outcome)
          } else if (isCoordinationNews(incoming)) {
            seenSources.add('coordination')
            for (const item of incoming.items) expectedCoordinations.set(item.exchangeId, item.outcome)
          } else {
            seenSources.add('pull-request')
            const key = pullRequestKey(incoming.pullRequest.url) ?? incoming.pullRequest.url
            if (!expectedPrKeys.includes(key)) expectedPrKeys.push(key)
          }

          // 1. Always schema-valid so followups.json can always reload it.
          expect(wakeUpNewsArraySchema.safeParse(folded).success).toBe(true)

          // 2. Non-decreasing canonical section order: restart -> pull-request -> watcher -> delegation -> coordination.
          for (let index = 1; index < folded.length; index++) {
            expect(sectionIndex(folded[index - 1]!)).toBeLessThanOrEqual(sectionIndex(folded[index]!))
          }

          // 3. Exact cardinality and folded payloads for every source.
          const restarts = folded.filter(isAnyRestartNews)
          const prs = folded.filter(isBabysitNews)
          const watchers = folded.filter(isWatcherNews)
          const delegations = folded.filter(isDelegationNews)
          const coordinations = folded.filter(isCoordinationNews)

          expect(restarts).toHaveLength(lastRestart ? 1 : 0)
          if (lastRestart) expect(restarts[0]).toEqual(lastRestart)
          expect(watchers).toHaveLength(seenSources.has('watcher') ? 1 : 0)
          expect(delegations).toHaveLength(seenSources.has('delegation') ? 1 : 0)
          if (delegations[0]) {
            expect(delegations[0].items.map(i => [i.delegationId, i.outcome])).toEqual([...expectedDelegations.entries()])
          }
          expect(coordinations).toHaveLength(seenSources.has('coordination') ? 1 : 0)
          if (coordinations[0]) {
            expect(coordinations[0].items.map(i => [i.exchangeId, i.outcome])).toEqual([...expectedCoordinations.entries()])
          }
          const prKeys = prs.map(pr => pullRequestKey(pr.pullRequest.url) ?? pr.pullRequest.url)
          expect(prKeys).toEqual(expectedPrKeys.slice(-WAKE_UP_NEWS_MAX))

          // 4. Hidden wake-up classifier derived directly from the generated source set (no predicate duplication).
          const wakeItem = { wakeUp: true as const, news: folded }
          const expectedHidden = seenSources.size === 1
            && (seenSources.has('watcher') || seenSources.has('delegation') || seenSources.has('coordination'))
          expect(isHiddenWakeUp(wakeItem)).toBe(expectedHidden)
          if (seenSources.size === 1 && seenSources.has('watcher')) {
            expect(queuedWakeUpText(folded, { tool: true })).toBe(WATCHER_WAKE_UP_PROMPT)
          }
        }
      },
    })
  })

  it('folds same-PR URL variants in place, drops stale checks only on head move, refreshes check order, and caps PRs at WAKE_UP_NEWS_MAX', () => {
    interface PrFoldCase {
      readonly earlierHead: string | null
      readonly laterHead: string | null
      readonly sameCheckName: string
      readonly oldCheckName: string
      readonly newCheckName: string
      readonly earlierEnded: BabysitNews['ended']
      readonly laterEnded: BabysitNews['ended']
      readonly totalDistinctPrs: number
    }

    assertProperty<PrFoldCase>({
      name: 'foldNews URL canonicalization, head-move check pruning, check recency, and PR cap',
      seed: 0x0061_f01d,
      trials: 100,
      generate: (rng) => ({
        earlierHead: rng.pick(['aaaa1111', 'bbbb2222', null] as const),
        laterHead: rng.pick(['aaaa1111', 'bbbb2222', null] as const),
        sameCheckName: `gate-${rng.int(1, 3)}`,
        oldCheckName: `lint-${rng.int(1, 3)}`,
        newCheckName: `build-${rng.int(1, 3)}`,
        earlierEnded: rng.pick([null, 'unreadable', 'closed'] as const),
        laterEnded: rng.pick([null, 'merged', 'unreadable'] as const),
        totalDistinctPrs: rng.int(WAKE_UP_NEWS_MAX + 1, WAKE_UP_NEWS_MAX + 10),
      }),
      check: ({ earlierHead, laterHead, sameCheckName, oldCheckName, newCheckName, earlierEnded, laterEnded, totalDistinctPrs }) => {
        const earlier: BabysitNews = {
          pullRequest: { url: 'https://github.com/millZach/Sotto/pull/42', number: 42, title: 'Original title' },
          startedBy: 'agent',
          head: earlierHead,
          changes: [
            {
              kind: 'checks-failed',
              checks: [
                { name: sameCheckName, status: 'failure', url: null },
                { name: oldCheckName, status: 'cancelled', url: null },
              ],
            },
            { kind: 'checks-passed', count: 3, required: true },
            { kind: 'remarks', remarks: [{ kind: 'comment', author: 'alice', review: null, path: null, url: null, edited: false }] },
            { kind: 'conflicting', base: 'main' },
          ],
          ended: earlierEnded,
          ...(earlierEnded === 'unreadable' ? { unreadable: 'no-answer' as const } : {}),
        }
        const later: BabysitNews = {
          pullRequest: { url: 'https://GITHUB.COM/MILLZACH/SOTTO/pull/42/files#diff-1', number: 42, title: null },
          startedBy: 'user',
          head: laterHead,
          changes: [
            {
              kind: 'checks-failed',
              checks: [
                { name: newCheckName, status: 'action-required', url: null },
                { name: sameCheckName, status: 'action-required', url: null },
              ],
            },
            { kind: 'remarks', remarks: [{ kind: 'review', author: 'bob', review: 'approved', path: null, url: null, edited: false }] },
          ],
          ended: laterEnded,
          ...(laterEnded === 'unreadable' ? { unreadable: 'sign-in' as const } : {}),
        }

        // Canonical URL variant folds into the existing single entry (preserving index 0).
        const merged = foldNews([earlier], later)
        expect(merged).toHaveLength(1)
        const result = merged[0]!

        // Title falls back to earlier non-null title; head falls back to earlier when later is null; ended/startedBy take later.
        expect(result.pullRequest.title).toBe('Original title')
        expect(result.head).toBe(laterHead ?? earlierHead)
        expect(result.startedBy).toBe('user')
        expect(result.ended).toBe(laterEnded)
        expect(result.unreadable).toBe(laterEnded === 'unreadable' ? 'sign-in' : undefined)

        // Remarks always append; conflicting stands when later has none.
        const remarks = result.changes.find(c => c.kind === 'remarks')
        expect(remarks?.kind === 'remarks' ? remarks.remarks.map(r => r.author) : []).toEqual(['alice', 'bob'])
        expect(result.changes.find(c => c.kind === 'conflicting')).toEqual({ kind: 'conflicting', base: 'main' })

        // Head move drops earlier checks-failed and checks-passed; same/null head keeps earlier checks and moves updated check to end.
        const headMoved = earlierHead !== null && laterHead !== null && earlierHead !== laterHead
        const failed = result.changes.find(c => c.kind === 'checks-failed')
        const failedNames = failed?.kind === 'checks-failed' ? failed.checks.map(c => c.name) : []
        const passed = result.changes.find(c => c.kind === 'checks-passed')
        if (headMoved) {
          expect(failedNames).toEqual([newCheckName, sameCheckName])
          expect(passed).toBeUndefined()
        } else {
          expect(failedNames).toEqual([oldCheckName, newCheckName, sameCheckName])
          expect(passed).toEqual({ kind: 'checks-passed', count: 3, required: true })
        }

        // PR list caps at WAKE_UP_NEWS_MAX keeping the newest PRs in first-seen order.
        let many: BabysitNews[] = []
        for (let num = 1; num <= totalDistinctPrs; num++) {
          many = foldNews(many, {
            pullRequest: { url: `https://github.com/millZach/Sotto/pull/${num}`, number: num, title: null },
            startedBy: 'agent',
            head: 'aaaa1111',
            changes: [],
            ended: null,
          })
        }
        expect(many).toHaveLength(WAKE_UP_NEWS_MAX)
        expect(many[0]!.pullRequest.number).toBe(totalDistinctPrs - WAKE_UP_NEWS_MAX + 1)
        expect(many.at(-1)!.pullRequest.number).toBe(totalDistinctPrs)
      },
    })

    // Per-PR check (CHECKS_MAX = 200) and remark (REMARKS_MAX = 1_200) caps keep the newest entries and stay schema-valid.
    const basePr = (changes: BabysitChange[]): BabysitNews => ({
      pullRequest: { url: 'https://github.com/millZach/Sotto/pull/99', number: 99, title: 'Cap check' },
      startedBy: 'agent',
      head: 'aaaa1111',
      changes,
      ended: null,
    })
    const firstChecks: BabysitCheckNews[] = Array.from({ length: 150 }, (_, i) => ({ name: `c-${i}`, status: 'failure', url: null }))
    const moreChecks: BabysitCheckNews[] = Array.from({ length: 80 }, (_, i) => ({ name: `c-${150 + i}`, status: 'failure', url: null }))
    const cappedChecks = foldNews([basePr([{ kind: 'checks-failed', checks: firstChecks }])], basePr([{ kind: 'checks-failed', checks: moreChecks }]))[0]!
    expect(babysitNewsSchema.safeParse(cappedChecks).success).toBe(true)
    const keptChecks = cappedChecks.changes.find(c => c.kind === 'checks-failed')
    expect(keptChecks?.kind === 'checks-failed' ? keptChecks.checks.length : 0).toBe(200)
    expect(keptChecks?.kind === 'checks-failed' ? keptChecks.checks[0]?.name : '').toBe('c-30')
    expect(keptChecks?.kind === 'checks-failed' ? keptChecks.checks.at(-1)?.name : '').toBe('c-229')

    const makeRemark = (i: number): BabysitRemarkNews => ({ kind: 'comment', author: `u-${i}`, review: null, path: null, url: null, edited: false })
    const firstRemarks = Array.from({ length: 700 }, (_, i) => makeRemark(i))
    const moreRemarks = Array.from({ length: 600 }, (_, i) => makeRemark(700 + i))
    const cappedRemarks = foldNews([basePr([{ kind: 'remarks', remarks: firstRemarks }])], basePr([{ kind: 'remarks', remarks: moreRemarks }]))[0]!
    expect(babysitNewsSchema.safeParse(cappedRemarks).success).toBe(true)
    const keptRemarks = cappedRemarks.changes.find(c => c.kind === 'remarks')
    expect(keptRemarks?.kind === 'remarks' ? keptRemarks.remarks.length : 0).toBe(1_200)
    expect(keptRemarks?.kind === 'remarks' ? keptRemarks.remarks[0]?.author : '').toBe('u-100')
    expect(keptRemarks?.kind === 'remarks' ? keptRemarks.remarks.at(-1)?.author : '').toBe('u-1299')
  })

  it('bounds wakeUpText and queuedWakeUpText to maxChars and strips control/newline injection from untrusted fields', () => {
    interface FormatCase {
      readonly prCount: number
      readonly checksPerPr: number
      readonly maxChars: number
      readonly tool: boolean
      readonly rawTitle: string
      readonly rawCheckName: string
      readonly rawAuthor: string
      readonly rawPath: string
    }

    const hostileTokens = ['a', 'Z', '0', ' ', '\n', '\r', '\t', '\x00', '\x07', '\x1b', '\x7f', '\u0085', '-'] as const

    assertProperty<FormatCase>({
      name: 'wakeUpText fitting bound and single-line printable sanitization',
      seed: 0x0bad_c0de,
      trials: 80,
      generate: (rng) => ({
        prCount: rng.int(1, 14),
        checksPerPr: rng.int(1, 30),
        maxChars: rng.pick([300, 600, 1_500, 4_000, AGENT_TEXT_MAX] as const),
        tool: rng.bool(),
        rawTitle: `T${rng.stringFrom(hostileTokens, 4, 24)}End`,
        rawCheckName: `C${rng.stringFrom(hostileTokens, 4, 24)}End`,
        rawAuthor: `U${rng.stringFrom(hostileTokens, 3, 16)}End`,
        rawPath: `src/${rng.stringFrom(hostileTokens, 3, 18)}.ts`,
      }),
      check: ({ prCount, checksPerPr, maxChars, tool, rawTitle, rawCheckName, rawAuthor, rawPath }) => {
        const items: BabysitNews[] = Array.from({ length: prCount }, (_, index) => ({
          pullRequest: {
            url: `https://github.com/millZach/Sotto/pull/${index + 1}`,
            number: index + 1,
            title: rawTitle,
          },
          startedBy: 'agent',
          head: '0123456789abcdef',
          changes: [
            {
              kind: 'checks-failed',
              checks: Array.from({ length: checksPerPr }, (_, c) => ({
                name: `${rawCheckName}-${c}`,
                status: 'failure' as const,
                url: null,
              })),
            },
            {
              kind: 'remarks',
              remarks: [{
                kind: 'review-comment',
                author: rawAuthor,
                review: null,
                path: rawPath,
                url: null,
                edited: false,
              }],
            },
          ],
          ended: null,
        }))

        const text = wakeUpText(items, { tool }, maxChars)
        expect(text.length).toBeLessThanOrEqual(maxChars)
        // Untrusted titles, check names, logins, and paths may never emit raw control chars (C0 except \n, or DEL/C1).
        // eslint-disable-next-line no-control-regex -- Verifying `printable` strips every control character.
        expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(text)).toBe(false)
        // With plenty of room, every PR header, check bullet, and remark bullet stays single-line (no injected newlines).
        const single = items.slice(0, 1)
        const full = wakeUpText(single, { tool }, AGENT_TEXT_MAX)
        const prSection = full.split('\n\n')[1]!
        const prLines = prSection.split('\n')
        const shownChecks = Math.min(checksPerPr, 25)
        const totalChanges = checksPerPr + 1
        const expectedLineCount = 1 + Math.min(totalChanges, 25) + (totalChanges > 25 ? 1 : 0)
        expect(prLines).toHaveLength(expectedLineCount)
        expect(prLines[0]).toContain('Pull request #1')
        expect(prLines[0]).toContain('https://github.com/millZach/Sotto/pull/1')
        for (let c = 0; c < shownChecks; c++) {
          expect(prLines[1 + c]).toMatch(/^- Check .+ failed$/u)
        }
        if (checksPerPr < 25) {
          expect(prLines[1 + checksPerPr]).toMatch(/^- .+ commented on src\/.+\.ts$/u)
        }

        // queuedWakeUpText with restart / limit-restart / work-left-restart never exceeds AGENT_TEXT_MAX and uses the exact opening note.
        const withRestart: WakeUpNews[] = [{ source: 'restart', since: ISO, resumes: 1 }, ...items]
        const queuedRestart = queuedWakeUpText(withRestart, { tool })
        expect(queuedRestart.length).toBeLessThanOrEqual(AGENT_TEXT_MAX)
        expect(queuedRestart.startsWith(RESUME_NOTE)).toBe(true)

        const withLimit: WakeUpNews[] = [{ source: 'limit-restart', provider: 'claude', since: ISO, restarts: 1 }, ...items]
        const queuedLimit = queuedWakeUpText(withLimit, { tool })
        expect(queuedLimit.length).toBeLessThanOrEqual(AGENT_TEXT_MAX)
        expect(queuedLimit.startsWith(limitRestartNoteFor('claude'))).toBe(true)

        const withWorkLeft: WakeUpNews[] = [{ source: 'limit-restart', provider: 'claude', since: ISO, restarts: 1, cause: 'work-left' }, ...items]
        const queuedWorkLeft = queuedWakeUpText(withWorkLeft, { tool })
        expect(queuedWorkLeft.length).toBeLessThanOrEqual(AGENT_TEXT_MAX)
        expect(queuedWorkLeft.startsWith(WORK_LEFT_RESTART_NOTE)).toBe(true)
      },
    })
  })
})
