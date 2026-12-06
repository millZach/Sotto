// @vitest-environment node
/**
 * Deterministic property tests for `src/main/agents/followups.ts`.
 *
 * Targets historical bug classes in `FollowupStore` queue ordering, wake-up
 * positioning (leading restart vs trailing PR wake-ups vs isolated hidden
 * wake-ups), `parseFollowupStore` retired-news stripping (`69c8877f0`,
 * `0d6d6131f`), `followupDigest` canonical identity, `pause` / `releaseWatcherPause`
 * / Watcher post-stop send preservation (`b74320ce4`, `SBB-2950-L1`),
 * `requeueAtHead` stale-command safety (`#1408`), `dropFailedResume` (`#1187`),
 * and `moveUserPrompts` order, cap bypass, and unconfirmed retention (`#1735`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  FollowupStore,
  followupDigest,
  isWaitingWakeUp,
  parseFollowupStore,
  type QueuedFollowup,
} from '../../../../src/main/agents/followups'
import {
  isAnyRestartNews,
  isCoordinationNews,
  isCoordinationOnlyWakeUp,
  isDelegationNews,
  isDelegationOnlyWakeUp,
  isHiddenWakeUp,
  isWatcherNews,
  isWatcherOnlyWakeUp,
  queuedWakeUpText,
  type WakeUpNews,
} from '../../../../src/main/agents/wakeUp'
import { assertProperty, createRng, seededUuid } from '../../shared/seededProperty'

const ISO = '2026-12-06T12:00:00.000Z'
const HOST_ID = '00000000-0000-4000-8000-000000000001'
const RETIRED_WATCHER_KINDS = ['to-do-added', 'to-do-checked', 'prototype-ready', 'prototype-closed'] as const
const ACTIVE_WATCHER_KINDS = ['turn-finished', 'needs-user', 'turn-failed', 'quiet'] as const

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sotto-followups-prop-'))
  tempDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const wordWakeUp = (news: readonly WakeUpNews[]): string => queuedWakeUpText(news, { tool: true }) || 'wake-up'

function makePrNews(prNumber: number): WakeUpNews {
  return {
    pullRequest: { url: `https://github.com/millZach/Sotto/pull/${prNumber}`, number: prNumber, title: `PR ${prNumber}` },
    startedBy: 'agent',
    head: 'aaaa1111',
    changes: [{ kind: 'checks-passed', count: 1, required: true }],
    ended: null,
  }
}

const isWaitingRestart = (item: Pick<QueuedFollowup, 'wakeUp' | 'status' | 'news'>): boolean =>
  isWaitingWakeUp(item) && (item.news ?? []).some(isAnyRestartNews)

function assertQueueOrderingInvariants(
  items: readonly Readonly<QueuedFollowup>[],
  threadId: string,
  label: string,
  expected: {
    readonly delegation: boolean
    readonly coordination: boolean
    readonly restart: boolean
    readonly prNumbers: ReadonlySet<number>
  },
): void {
  const mine = items.filter(item => item.threadId === threadId)
  const restartIndices = mine
    .map((item, index) => (isWaitingRestart(item) ? index : -1))
    .filter(index => index >= 0)
  // Exact restart wake-up presence, and when present it must lead the thread's queue.
  expect(restartIndices.length, `${label}: exact restart wake-up count`).toBe(expected.restart ? 1 : 0)
  if (restartIndices.length === 1) {
    expect(restartIndices[0], `${label}: restart wake-up leads queue`).toBe(0)
  }

  // Exact set of active PR numbers waiting in the thread's wake-ups.
  const actualPrNumbers = new Set<number>()
  for (const item of mine) {
    if (!item.wakeUp) continue
    for (const part of item.news ?? []) {
      if ('pullRequest' in part) actualPrNumbers.add(part.pullRequest.number)
    }
  }
  expect(actualPrNumbers, `${label}: exact waiting PR numbers`).toEqual(expected.prNumbers)

  // Every waiting non-restart wake-up sits after every user/non-wake-up item in the thread's queue.
  let seenTrailingWakeUp = false
  for (const item of mine) {
    if (isWaitingRestart(item)) continue
    if (isWaitingWakeUp(item)) {
      seenTrailingWakeUp = true
    } else {
      expect(seenTrailingWakeUp, `${label}: user item after trailing wake-up`).toBe(false)
    }
  }

  // Hidden wake-up buckets stay isolated: watcher-only, delegation-only, and coordination-only never mix with visible news.
  expect(mine.filter(isWatcherOnlyWakeUp).length, `${label}: <= 1 watcher wake-up`).toBeLessThanOrEqual(1)
  expect(mine.filter(isDelegationOnlyWakeUp).length, `${label}: exact delegation bucket`).toBe(expected.delegation ? 1 : 0)
  expect(mine.filter(isCoordinationOnlyWakeUp).length, `${label}: exact coordination bucket`).toBe(expected.coordination ? 1 : 0)
  for (const item of mine.filter(candidate => !isHiddenWakeUp(candidate))) {
    expect(
      (item.news ?? []).some(news => isWatcherNews(news) || isDelegationNews(news) || isCoordinationNews(news)),
      `${label}: visible wake-up must not absorb hidden news`,
    ).toBe(false)
  }
}

describe('followups property tests', () => {
  it('strips retired to-do and prototype news without losing active items or non-zero omitted Watcher summaries (69c8877f0, 0d6d6131f)', () => {
    interface StoredCase {
      readonly raw: unknown
      readonly expectedItemIds: readonly string[]
      readonly expectedWatcherByItem: ReadonlyMap<string, { readonly eventIds: readonly string[]; readonly omitted: number }>
      readonly expectedPrByItem: ReadonlyMap<string, WakeUpNews>
    }

    assertProperty<StoredCase>({
      name: 'parseFollowupStore retired news migration invariants',
      seed: 0x69c8_877f,
      trials: 120,
      generate: (rng) => {
        const itemCount = rng.int(1, 5)
        const items: unknown[] = []
        const expectedItemIds: string[] = []
        const expectedWatcherByItem = new Map<string, { readonly eventIds: readonly string[]; readonly omitted: number }>()
        const expectedPrByItem = new Map<string, WakeUpNews>()

        for (let index = 0; index < itemCount; index++) {
          const id = seededUuid(rng, index + 1)
          const base = {
            id,
            threadId: `thread-${rng.int(1, 3)}`,
            draftId: seededUuid(rng, 50 + index),
            text: `msg-${index}`,
            attachments: [],
            status: 'queued',
            createdAt: ISO,
            updatedAt: ISO,
          }
          const kind = rng.pick(['user', 'todo-only', 'todo-plus-pr', 'watcher-mixed', 'watcher-all-retired'] as const)
          if (kind === 'user') {
            items.push(base)
            expectedItemIds.push(id)
          } else if (kind === 'todo-only') {
            items.push({ ...base, wakeUp: true, news: [{ source: 'to-do', ids: ['t1'] }] })
          } else if (kind === 'todo-plus-pr') {
            const prNews = makePrNews(index + 10)
            items.push({ ...base, wakeUp: true, news: [{ source: 'to-do', ids: ['t1'] }, prNews] })
            expectedItemIds.push(id)
            expectedPrByItem.set(id, prNews)
          } else {
            const omitted = rng.pick([0, 0, 3, 7] as const)
            const retiredCount = rng.int(1, 3)
            const activeCount = kind === 'watcher-all-retired' ? 0 : rng.int(1, 3)
            const events: { id: string; kind: string; requestId: string; target: { hostId: string; threadId: string }; generation: number; observedAt: string }[] = []
            for (let r = 0; r < retiredCount; r++) {
              events.push({
                id: `ret-${index}-${r}`,
                kind: rng.pick(RETIRED_WATCHER_KINDS),
                requestId: seededUuid(rng, 100 + r),
                target: { hostId: HOST_ID, threadId: 't-1' },
                generation: 1,
                observedAt: ISO,
              })
            }
            for (let a = 0; a < activeCount; a++) {
              events.push({
                id: `act-${index}-${a}`,
                kind: rng.pick(ACTIVE_WATCHER_KINDS),
                requestId: seededUuid(rng, 200 + a),
                target: { hostId: HOST_ID, threadId: 't-1' },
                generation: 1,
                observedAt: ISO,
              })
            }
            const shuffled = rng.shuffle(events)
            const keptEventIds = shuffled
              .filter(event => !(RETIRED_WATCHER_KINDS as readonly string[]).includes(event.kind))
              .map(event => event.id)
            items.push({
              ...base,
              wakeUp: true,
              news: [{
                source: 'watcher',
                watcher: { hostId: HOST_ID, threadId: 'watcher-1' },
                events: shuffled,
                omitted,
              }],
            })
            if (activeCount > 0 || omitted > 0) {
              expectedItemIds.push(id)
              expectedWatcherByItem.set(id, { eventIds: keptEventIds, omitted })
            }
          }
        }
        return { raw: { items, receipts: [] }, expectedItemIds, expectedWatcherByItem, expectedPrByItem }
      },
      check: ({ raw, expectedItemIds, expectedWatcherByItem, expectedPrByItem }) => {
        const parsed = parseFollowupStore(raw)
        expect(parsed.items.map(item => item.id)).toEqual(expectedItemIds)
        for (const item of parsed.items) {
          const expectedPr = expectedPrByItem.get(item.id)
          if (expectedPr) {
            expect(item.news).toEqual([expectedPr])
          }
          const expectedWatcher = expectedWatcherByItem.get(item.id)
          if (!expectedWatcher) continue
          const watcherPart = item.news?.find(part => 'source' in part && part.source === 'watcher')
          expect(watcherPart).toBeDefined()
          // Surviving events preserve their original relative order and `omitted` count verbatim.
          const actualIds = watcherPart && 'events' in watcherPart ? watcherPart.events.map(e => e.id) : []
          expect(actualIds).toEqual(expectedWatcher.eventIds)
          expect(watcherPart && 'omitted' in watcherPart ? watcherPart.omitted : -1).toBe(expectedWatcher.omitted)
        }
      },
    })
  })

  it('computes canonical followupDigest invariant to text trimming and absent vs empty skills/files/attachments', () => {
    interface DigestCase {
      readonly text: string
      readonly leftPad: string
      readonly rightPad: string
      readonly skills: { name: string; path: string }[]
      readonly files: { path: string }[]
    }

    assertProperty<DigestCase>({
      name: 'followupDigest canonical trimming and optional empty array equivalence',
      seed: 0xd19e_5701,
      trials: 120,
      generate: (rng) => {
        const skillId = rng.int(1, 5)
        const fileId = rng.int(1, 5)
        return {
          text: rng.stringFrom(['a', 'b', 'c', '1', '2', 'é', ' '], 1, 16).trim() || 'x',
          leftPad: rng.pick(['', ' ', '\t', '  \n'] as const),
          rightPad: rng.pick(['', ' ', '\n', '\t '] as const),
          skills: rng.bool() ? [] : [{ name: `skill-${skillId}`, path: `skills/skill-${skillId}/SKILL.md` }],
          files: rng.bool() ? [] : [{ path: `src/f${fileId}.ts` }],
        }
      },
      check: ({ text, leftPad, rightPad, skills, files }) => {
        const trimmed = followupDigest({ text, skills, files })
        const padded = followupDigest({ text: `${leftPad}${text}${rightPad}`, skills, files })
        expect(padded).toBe(trimmed)

        // Undefined skills/files/attachments match empty arrays for backward-compatible digest identity.
        expect(followupDigest({ text, skills: undefined, files: undefined, attachments: undefined })).toBe(
          followupDigest({ text, skills: [], files: [], attachments: [] }),
        )

        // Different trimmed text or non-empty skills/files change the digest.
        expect(followupDigest({ text: `${text}!`, skills, files })).not.toBe(trimmed)
        if (skills.length > 0) expect(followupDigest({ text, skills: [], files })).not.toBe(trimmed)
        if (files.length > 0) expect(followupDigest({ text, skills, files: [] })).not.toBe(trimmed)
      },
    })
  })

  it('preserves queue ordering, hidden wake-up isolation, stale-steer safety (#1408), and failed-resume positioning (#1187) across randomized command sequences', async () => {
    const seed = 0x1408_1187
    const rng = createRng(seed)
    let restartOnlyDrops = 0
    let mixedResumeDrops = 0

    for (let trial = 0; trial < 12; trial++) {
      const store = new FollowupStore(makeTempDir())
      const threadId = 'thread-main'
      let draftCounter = 0
      const expectedPrNumbers = new Set<number>()
      let hasRestart = false

      // Seed a mix of user prompts, optional initial PR wake-up (omitted on odd trials so restart-only drops run),
      // hidden wake-ups, and optional restart wake-up.
      const userCount = rng.int(2, 4)
      for (let u = 0; u < userCount; u++) {
        await store.enqueue({ threadId, draftId: seededUuid(rng, 1000 + trial * 100 + ++draftCounter), text: `user-${u}`, attachments: [] })
      }
      if (trial % 2 === 0) {
        const prNum = rng.int(1, 3)
        await store.queueWakeUp(threadId, makePrNews(prNum), wordWakeUp)
        expectedPrNumbers.add(prNum)
      }
      const hasDelegation = rng.bool(0.75)
      if (hasDelegation) {
        await store.queueWakeUp(threadId, {
          source: 'delegation',
          items: [{ delegationId: seededUuid(rng, 10 + trial), threadId: 'sub-1', outcome: 'answered' }],
        }, wordWakeUp)
      }
      const hasCoordination = rng.bool(0.75)
      if (hasCoordination) {
        await store.queueWakeUp(threadId, {
          source: 'coordination',
          items: [{ exchangeId: seededUuid(rng, 30 + trial), threadId: 'peer-1', outcome: 'answered' }],
        }, wordWakeUp)
      }
      if (trial % 2 === 1 || rng.bool(0.8)) {
        await store.queueWakeUp(threadId, { source: 'restart', since: ISO, resumes: 1 }, wordWakeUp)
        hasRestart = true
      }
      assertQueueOrderingInvariants(store.peek().items, threadId, `seed=${seed} trial=${trial} init`, {
        delegation: hasDelegation,
        coordination: hasCoordination,
        restart: hasRestart,
        prNumbers: expectedPrNumbers,
      })

      // Run randomized operations checking invariants after every step.
      for (let step = 0; step < 9; step++) {
        const label = `seed=${seed} trial=${trial} step=${step}`
        const op = step === 0 && trial % 2 === 1
          ? 'drop-failed-resume'
          : rng.pick(['enqueue', 'pr-news', 'withdraw-pr', 'restart-news', 'reorder-without-hidden', 'claim-and-requeue', 'drop-failed-resume'] as const)
        const current = store.peek().items.filter(item => item.threadId === threadId)

        if (op === 'enqueue') {
          const draftId = seededUuid(rng, 1000 + trial * 100 + ++draftCounter)
          const text = `extra-${step}`
          await store.enqueue({ threadId, draftId, text, attachments: [] })
          // Idempotent repeat of the same draftId + equivalent trimmed digest is a no-op; different content is rejected.
          await store.enqueue({ threadId, draftId, text: `  ${text}  `, attachments: [] })
          await expect(store.enqueue({ threadId, draftId, text: `${text}-mutated`, attachments: [] }), `${label}: draft conflict refused`).rejects.toThrow(/already belongs/u)
        } else if (op === 'pr-news') {
          const prNum = rng.int(1, 4)
          await store.queueWakeUp(threadId, makePrNews(prNum), wordWakeUp)
          expectedPrNumbers.add(prNum)
        } else if (op === 'withdraw-pr') {
          const prNum = rng.int(1, 4)
          await store.withdrawWakeUp(threadId, `https://GITHUB.COM/MILLZACH/SOTTO/pull/${prNum}/files`, wordWakeUp)
          expectedPrNumbers.delete(prNum)
          const after = store.peek().items.filter(item => item.threadId === threadId)
          for (const item of after) {
            for (const part of item.news ?? []) {
              if ('pullRequest' in part) {
                expect(part.pullRequest.number, `${label}: PR #${prNum} withdrawn via canonical URL`).not.toBe(prNum)
              }
            }
          }
        } else if (op === 'restart-news') {
          const news: WakeUpNews = rng.bool()
            ? { source: 'restart', since: ISO, resumes: rng.int(1, 3) }
            : { source: 'limit-restart', provider: 'claude', since: ISO, restarts: rng.int(1, 3) }
          await store.queueWakeUp(threadId, news, wordWakeUp)
          hasRestart = true
        } else if (op === 'reorder-without-hidden') {
          const visible = current.filter(item => !isHiddenWakeUp(item))
          const hiddenIds = current.filter(isHiddenWakeUp).map(item => item.id)
          const nonWaitingIds = new Set(visible.filter(item => !isWaitingWakeUp(item)).map(item => item.id))
          const shuffledIds = rng.shuffle(visible.map(item => item.id))
          await store.reorder(threadId, shuffledIds)
          const after = store.peek().items.filter(item => item.threadId === threadId)
          for (const hiddenId of hiddenIds) {
            expect(after.some(item => item.id === hiddenId), `${label}: hidden preserved`).toBe(true)
          }
          // Non-wake-up items must appear in the exact relative order requested by `shuffledIds`.
          expect(
            after.filter(item => nonWaitingIds.has(item.id)).map(item => item.id),
            `${label}: requested user order applied`,
          ).toEqual(shuffledIds.filter(id => nonWaitingIds.has(id)))
        } else if (op === 'claim-and-requeue') {
          // Pick a non-head user item (if any) to verify `claim(..., 'send')` rejects non-head sends,
          // then steer-claim it (and on half the steps settle to 'uncertain') to verify `#1408` stale commandId no-op
          // + valid commandId requeue behind leading restart from both 'dispatching' and 'uncertain'.
          const userItems = current.filter(item => !item.wakeUp && item.status === 'queued')
          const nonHead = userItems.find(item => item.id !== current[0]?.id)
          if (nonHead) {
            await expect(store.claim(nonHead.id, 'send'), `${label}: non-head send refused`).rejects.toThrow(/no longer ready/u)
            await store.claim(nonHead.id, 'steer')
            const claimed = store.peek().items.find(item => item.id === nonHead.id)!
            expect(claimed.status, label).toBe('dispatching')
            const commandId = claimed.commandId!
            const testUncertain = rng.bool()
            if (testUncertain) {
              await store.settle(nonHead.id, 'uncertain', 'Uncertain steer delivery')
            }
            const expectedBefore = testUncertain ? 'uncertain' : 'dispatching'
            const orderBeforeStale = store.peek().items.filter(item => item.threadId === threadId).map(item => item.id)
            // Stale commandId must leave both status AND queue order completely untouched (#1408).
            await store.requeueAtHead(nonHead.id, seededUuid(rng, 999))
            expect(store.peek().items.find(item => item.id === nonHead.id)?.status, `${label}: stale commandId status`).toBe(expectedBefore)
            expect(store.peek().items.filter(item => item.threadId === threadId).map(item => item.id), `${label}: stale commandId order`).toEqual(orderBeforeStale)
            // Matching commandId moves it to head behind only a leading restart wake-up.
            await store.requeueAtHead(nonHead.id, commandId)
            const after = store.peek().items.filter(item => item.threadId === threadId)
            const hasLeadingRestart = isWaitingRestart(after[0]!)
            expect(after[hasLeadingRestart ? 1 : 0]?.id, `${label}: requeued at head`).toBe(nonHead.id)
            expect(after[hasLeadingRestart ? 1 : 0]?.status, label).toBe('queued')
          }
        } else {
          // `#1187`: dropFailedResume removes restart-only wake-up or moves remaining PR news to the end as 'failed',
          // preserving the surviving PR payload and re-wording without stale resume text, both waiting and claimed.
          const restartItem = current.find(isWaitingRestart)
          if (restartItem) {
            const survivingBefore = (restartItem.news ?? []).filter(news => !isAnyRestartNews(news))
            if (current[0]?.id === restartItem.id && restartItem.status === 'queued' && rng.bool()) {
              await store.claim(restartItem.id, 'send')
            }
            await store.dropFailedResume(restartItem.id, wordWakeUp, 'Provider failed')
            hasRestart = false
            const after = store.peek().items.filter(item => item.threadId === threadId)
            const remaining = after.find(item => item.id === restartItem.id)
            if (survivingBefore.length === 0) {
              restartOnlyDrops++
              expect(remaining, `${label}: restart-only dropped`).toBeUndefined()
            } else {
              mixedResumeDrops++
              expect(remaining?.status, `${label}: remaining news marked failed`).toBe('failed')
              expect(remaining?.news, `${label}: surviving PR payload preserved`).toEqual(survivingBefore)
              expect(remaining?.text, `${label}: text re-worded without stale resume note`).toBe(wordWakeUp(survivingBefore))
              expect(after.at(-1)?.id, `${label}: moved to end of thread queue`).toBe(restartItem.id)
            }
          }
        }

        assertQueueOrderingInvariants(store.peek().items, threadId, label, {
          delegation: hasDelegation,
          coordination: hasCoordination,
          restart: hasRestart,
          prNumbers: expectedPrNumbers,
        })
      }
    }
    expect(restartOnlyDrops).toBeGreaterThan(0)
    expect(mixedResumeDrops).toBeGreaterThan(0)
  })

  it('enforces pause/releaseWatcherPause cross-thread isolation (b74320ce4, SBB-2950-L1) and moveUserPrompts append order and unconfirmed retention (#1735)', async () => {
    const seed = 0x2950_1735
    const rng = createRng(seed)

    // Vary queue shapes (extra user prompt count, pre-existing destination prompts, and sibling Watcher pauses).
    for (let trial = 0; trial < 4; trial++) {
      const store = new FollowupStore(makeTempDir())
      const fromThread = 'watcher-old'
      const toThread = 'watcher-new'
      const thirdThread = 'watcher-third'
      const siblingThread = 'watcher-sibling'
      const label = `seed=${seed} trial=${trial}`
      const stopTurnId = `turn-${trial}`

      const manualPausedDraftId = seededUuid(rng, 300 + trial * 20 + 1)
      const secondUserDraftId = seededUuid(rng, 300 + trial * 20 + 2)
      const watcherPausedDraftId = seededUuid(rng, 300 + trial * 20 + 3)
      const delegationHeldDraftId = seededUuid(rng, 300 + trial * 20 + 4)
      const dispatchingDraftId = seededUuid(rng, 300 + trial * 20 + 5)
      const stoppedTurnWatcherDraftId = seededUuid(rng, 300 + trial * 20 + 6)
      const otherTurnWatcherDraftId = seededUuid(rng, 300 + trial * 20 + 7)
      const siblingWatcherPausedDraftId = seededUuid(rng, 300 + trial * 20 + 8)

      // Pre-populate destination with 0..2 existing prompts to verify moved items append in order.
      const existingDestDraftIds = Array.from({ length: trial % 3 }, (_, i) => seededUuid(rng, 700 + trial * 10 + i))
      for (const [idx, draftId] of existingDestDraftIds.entries()) {
        await store.enqueue({ threadId: toThread, draftId, text: `existing-dest-${idx}`, attachments: [] })
      }

      // Seed a sibling thread paused by Watcher to verify `releaseWatcherPause(fromThread)` never touches other threads.
      await store.enqueue({ threadId: siblingThread, draftId: siblingWatcherPausedDraftId, text: 'sibling-user', attachments: [] })
      await store.pause(siblingThread, 'Sibling watcher stop', 'watcher')

      // 1. Pause & releaseWatcherPause isolation (`b74320ce4`, `SBB-2950-L1`):
      //    Give `secondUserDraftId` the same `resumeAfterTurnId: stopTurnId` to verify ordinary user prompts STILL pause.
      await store.enqueue({ threadId: fromThread, draftId: manualPausedDraftId, text: 'user-one', attachments: [] })
      await store.enqueue({ threadId: fromThread, draftId: secondUserDraftId, text: 'user-two', attachments: [], resumeAfterTurnId: stopTurnId })
      await store.enqueue({
        threadId: fromThread,
        draftId: stoppedTurnWatcherDraftId,
        text: 'watcher-after-stop',
        attachments: [],
        watcherOperationId: seededUuid(rng, 400 + trial),
        resumeAfterTurnId: stopTurnId,
      })
      await store.enqueue({
        threadId: fromThread,
        draftId: otherTurnWatcherDraftId,
        text: 'watcher-other',
        attachments: [],
        watcherOperationId: seededUuid(rng, 500 + trial),
        resumeAfterTurnId: 'turn-other',
      })
      await store.queueWakeUp(fromThread, makePrNews(1), wordWakeUp)
      await store.queueWakeUp(fromThread, {
        source: 'delegation',
        items: [{ delegationId: seededUuid(rng, 600 + trial), threadId: 'sub-9', outcome: 'answered' }],
      }, wordWakeUp)

      // Manual/stop pause with `after = stopTurnId`: pauses user prompts (even with matching `resumeAfterTurnId`),
      // PR wake-up, and other-turn Watcher send, but NEVER pauses hidden wake-ups OR Watcher sends targeting
      // `resumeAfterTurnId === stopTurnId` (SBB-2950-L1).
      await store.pause(fromThread, 'Paused after turn', undefined, stopTurnId)
      const afterManualPause = store.peek().items.filter(item => item.threadId === fromThread)
      expect(afterManualPause.find(i => i.draftId === manualPausedDraftId)?.status, label).toBe('paused')
      expect(afterManualPause.find(i => i.draftId === secondUserDraftId)?.status, `${label}: user prompt with matching turnId still pauses`).toBe('paused')
      expect(afterManualPause.find(i => i.draftId === stoppedTurnWatcherDraftId)?.status, `${label}: SBB-2950-L1`).toBe('queued')
      expect(afterManualPause.find(i => i.draftId === otherTurnWatcherDraftId)?.status, label).toBe('paused')
      expect(afterManualPause.find(isDelegationOnlyWakeUp)?.status, `${label}: hidden never pauses`).toBe('queued')

      // Enqueue fresh user prompts, then Watcher-pause: pauseUserPrompts converts only held watcher-paused prompts to
      // manual pause (leaving existing manual pauses' errors untouched), and releaseWatcherPause releases ONLY this
      // thread's remaining watcher-paused items.
      await store.enqueue({ threadId: fromThread, draftId: watcherPausedDraftId, text: 'user-three', attachments: [] })
      await store.enqueue({ threadId: fromThread, draftId: delegationHeldDraftId, text: 'user-four', attachments: [] })
      await store.pause(fromThread, 'Watcher stop', 'watcher')
      expect(store.peek().items.find(i => i.draftId === watcherPausedDraftId)?.pausedBy, label).toBe('watcher')
      expect(store.peek().items.find(i => i.draftId === delegationHeldDraftId)?.pausedBy, label).toBe('watcher')
      expect(store.peek().items.find(i => i.draftId === stoppedTurnWatcherDraftId)?.status, `${label}: watcher pause skips watcherOperationId`).toBe('queued')
      await store.pauseUserPrompts(fromThread, 'Delegation went ahead', item => item.draftId === manualPausedDraftId || item.draftId === delegationHeldDraftId)
      expect(store.peek().items.find(i => i.draftId === delegationHeldDraftId)?.pausedBy, `${label}: pauseUserPrompts clears pausedBy`).toBeUndefined()
      expect(store.peek().items.find(i => i.draftId === delegationHeldDraftId)?.error, `${label}: pauseUserPrompts rewrites watcher pause error`).toBe('Delegation went ahead')
      expect(store.peek().items.find(i => i.draftId === manualPausedDraftId)?.error, `${label}: pauseUserPrompts preserves manual pause error`).toBe('Paused after turn')

      await store.releaseWatcherPause(fromThread)
      const afterRelease = store.peek().items.filter(item => item.threadId === fromThread)
      expect(afterRelease.find(i => i.draftId === watcherPausedDraftId)?.status, `${label}: watcher-paused released`).toBe('queued')
      expect(afterRelease.find(i => i.draftId === delegationHeldDraftId)?.status, `${label}: converted manual pause stays paused`).toBe('paused')
      expect(afterRelease.find(i => i.draftId === manualPausedDraftId)?.status, `${label}: manual pause stays paused`).toBe('paused')
      const siblingAfterRelease = store.peek().items.find(i => i.draftId === siblingWatcherPausedDraftId)
      expect(siblingAfterRelease?.status, `${label}: sibling thread watcher pause untouched`).toBe('paused')
      expect(siblingAfterRelease?.pausedBy, `${label}: sibling pausedBy preserved`).toBe('watcher')

      // 2. `moveUserPrompts` (`#1735`): appends ONLY non-dispatching user prompts in order after destination's existing items,
      //    preserves `unconfirmed` across two moves, and leaves wake-ups, Watcher sends, and dispatching items behind.
      const watcherPausedId = afterRelease.find(i => i.draftId === watcherPausedDraftId)!.id
      await store.claim(watcherPausedId, 'steer')
      await store.settle(watcherPausedId, 'uncertain', 'Uncertain send')
      await store.enqueue({ threadId: fromThread, draftId: dispatchingDraftId, text: 'sending', attachments: [] })
      const dispatchingId = store.peek().items.find(i => i.draftId === dispatchingDraftId)!.id
      await store.claim(dispatchingId, 'steer')

      const expectedMovedDrafts = [manualPausedDraftId, secondUserDraftId, watcherPausedDraftId, delegationHeldDraftId]
      const moved1 = await store.moveUserPrompts(fromThread, toThread, 'Moved to new Watcher', 'May have arrived')
      expect(moved1.map(m => m.draftId), label).toEqual(expectedMovedDrafts)
      expect(moved1.find(m => m.draftId === watcherPausedDraftId)?.unconfirmed, `${label}: uncertain marked unconfirmed`).toBe(true)
      expect(moved1.find(m => m.draftId === manualPausedDraftId)?.unconfirmed, label).toBe(false)
      expect(
        store.peek().items.filter(i => i.threadId === toThread).map(i => i.draftId),
        `${label}: moved prompts append after existing destination items`,
      ).toEqual([...existingDestDraftIds, ...expectedMovedDrafts])

      // Wake-ups, Watcher sends, and dispatching item stayed on `fromThread`.
      const remainingOnOld = store.peek().items.filter(i => i.threadId === fromThread)
      expect(remainingOnOld.some(i => i.draftId === dispatchingDraftId), label).toBe(true)
      expect(remainingOnOld.some(i => i.draftId === stoppedTurnWatcherDraftId), label).toBe(true)
      expect(remainingOnOld.some(isDelegationOnlyWakeUp), label).toBe(true)
      expect(remainingOnOld.some(i => expectedMovedDrafts.includes(i.draftId)), label).toBe(false)

      // Second replacement (`toThread -> thirdThread`) still preserves `unconfirmed` (#1735).
      const moved2 = await store.moveUserPrompts(toThread, thirdThread, 'Moved again', 'May have arrived')
      expect(moved2.map(m => m.draftId), label).toEqual([...existingDestDraftIds, ...expectedMovedDrafts])
      expect(moved2.find(m => m.draftId === watcherPausedDraftId)?.unconfirmed, `${label}: unconfirmed survives second move`).toBe(true)
      expect(store.peek().items.filter(i => i.threadId === thirdThread).every(i => i.status === 'paused'), label).toBe(true)
    }
  })
})
