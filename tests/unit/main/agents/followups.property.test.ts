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
  isCoordinationOnlyWakeUp,
  isDelegationOnlyWakeUp,
  isHiddenWakeUp,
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

function assertQueueOrderingInvariants(items: readonly Readonly<QueuedFollowup>[], threadId: string, label: string): void {
  const mine = items.filter(item => item.threadId === threadId)
  const restartIndices = mine
    .map((item, index) => (isWaitingWakeUp(item) && (item.news ?? []).some(isAnyRestartNews) ? index : -1))
    .filter(index => index >= 0)
  // At most one waiting restart wake-up per thread, and if present it must lead the thread's queue.
  expect(restartIndices.length, `${label}: single restart wake-up`).toBeLessThanOrEqual(1)
  if (restartIndices.length === 1) {
    expect(restartIndices[0], `${label}: restart wake-up leads queue`).toBe(0)
  }

  // Every waiting non-restart wake-up sits after every user/non-wake-up item in the thread's queue.
  let seenTrailingWakeUp = false
  for (const item of mine) {
    const isLeadingRestart = isWaitingWakeUp(item) && (item.news ?? []).some(isAnyRestartNews)
    if (isLeadingRestart) continue
    if (isWaitingWakeUp(item)) {
      seenTrailingWakeUp = true
    } else {
      expect(seenTrailingWakeUp, `${label}: user item after trailing wake-up`).toBe(false)
    }
  }

  // Hidden wake-up buckets stay isolated: watcher-only, delegation-only, and coordination-only never mix.
  expect(mine.filter(isWatcherOnlyWakeUp).length, `${label}: <= 1 watcher wake-up`).toBeLessThanOrEqual(1)
  expect(mine.filter(isDelegationOnlyWakeUp).length, `${label}: <= 1 delegation wake-up`).toBeLessThanOrEqual(1)
  expect(mine.filter(isCoordinationOnlyWakeUp).length, `${label}: <= 1 coordination wake-up`).toBeLessThanOrEqual(1)
}

describe('followups property tests', () => {
  it('strips retired to-do and prototype news without losing active items or non-zero omitted Watcher summaries (69c8877f0, 0d6d6131f)', () => {
    interface StoredCase {
      readonly raw: unknown
      readonly expectedItemIds: readonly string[]
      readonly expectedEventIdsByItem: ReadonlyMap<string, readonly string[]>
    }

    assertProperty<StoredCase>({
      name: 'parseFollowupStore retired news migration invariants',
      seed: 0x69c8_877f,
      trials: 120,
      generate: (rng) => {
        const itemCount = rng.int(1, 5)
        const items: unknown[] = []
        const expectedItemIds: string[] = []
        const expectedEventIdsByItem = new Map<string, string[]>()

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
            items.push({ ...base, wakeUp: true, news: [{ source: 'to-do', ids: ['t1'] }, makePrNews(index + 10)] })
            expectedItemIds.push(id)
          } else {
            const omitted = rng.pick([0, 0, 3] as const)
            const retiredCount = rng.int(1, 3)
            const activeCount = kind === 'watcher-all-retired' ? 0 : rng.int(1, 3)
            const events: unknown[] = []
            const keptEventIds: string[] = []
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
              const eventId = `act-${index}-${a}`
              keptEventIds.push(eventId)
              events.push({
                id: eventId,
                kind: rng.pick(ACTIVE_WATCHER_KINDS),
                requestId: seededUuid(rng, 200 + a),
                target: { hostId: HOST_ID, threadId: 't-1' },
                generation: 1,
                observedAt: ISO,
              })
            }
            items.push({
              ...base,
              wakeUp: true,
              news: [{
                source: 'watcher',
                watcher: { hostId: HOST_ID, threadId: 'watcher-1' },
                events: rng.shuffle(events),
                omitted,
              }],
            })
            if (activeCount > 0 || omitted > 0) {
              expectedItemIds.push(id)
              expectedEventIdsByItem.set(id, keptEventIds)
            }
          }
        }
        return { raw: { items, receipts: [] }, expectedItemIds, expectedEventIdsByItem }
      },
      check: ({ raw, expectedItemIds, expectedEventIdsByItem }) => {
        const parsed = parseFollowupStore(raw)
        expect(parsed.items.map(item => item.id)).toEqual(expectedItemIds)
        for (const item of parsed.items) {
          const expectedEvents = expectedEventIdsByItem.get(item.id)
          if (!expectedEvents) continue
          const watcherPart = item.news?.find(part => 'source' in part && part.source === 'watcher')
          expect(watcherPart).toBeDefined()
          const actualIds = watcherPart && 'events' in watcherPart ? watcherPart.events.map(e => e.id).sort() : []
          expect(actualIds).toEqual([...expectedEvents].sort())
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

    for (let trial = 0; trial < 12; trial++) {
      const store = new FollowupStore(makeTempDir())
      const threadId = 'thread-main'
      let draftCounter = 0

      // Seed a mix of user prompts, PR wake-up, hidden wake-ups, and optional restart wake-up.
      const userCount = rng.int(2, 4)
      for (let u = 0; u < userCount; u++) {
        await store.enqueue({ threadId, draftId: seededUuid(rng, 1000 + trial * 100 + ++draftCounter), text: `user-${u}`, attachments: [] })
      }
      await store.queueWakeUp(threadId, makePrNews(rng.int(1, 3)), wordWakeUp)
      if (rng.bool(0.7)) {
        await store.queueWakeUp(threadId, {
          source: 'delegation',
          items: [{ delegationId: seededUuid(rng, 10 + trial), threadId: 'sub-1', outcome: 'answered' }],
        }, wordWakeUp)
      }
      if (rng.bool(0.7)) {
        await store.queueWakeUp(threadId, {
          source: 'coordination',
          items: [{ exchangeId: seededUuid(rng, 30 + trial), threadId: 'peer-1', outcome: 'answered' }],
        }, wordWakeUp)
      }
      if (rng.bool(0.8)) {
        await store.queueWakeUp(threadId, { source: 'restart', since: ISO, resumes: 1 }, wordWakeUp)
      }
      assertQueueOrderingInvariants(store.peek().items, threadId, `seed=${seed} trial=${trial} init`)

      // Run randomized operations checking invariants after every step.
      for (let step = 0; step < 9; step++) {
        const label = `seed=${seed} trial=${trial} step=${step}`
        const op = rng.pick(['enqueue', 'pr-news', 'withdraw-pr', 'restart-news', 'reorder-without-hidden', 'claim-and-requeue', 'drop-failed-resume'] as const)
        const current = store.peek().items.filter(item => item.threadId === threadId)

        if (op === 'enqueue') {
          const draftId = seededUuid(rng, 1000 + trial * 100 + ++draftCounter)
          const text = `extra-${step}`
          await store.enqueue({ threadId, draftId, text, attachments: [] })
          // Idempotent repeat of the same draftId + equivalent trimmed digest is a no-op; different content is rejected.
          await store.enqueue({ threadId, draftId, text: `  ${text}  `, attachments: [] })
          await expect(store.enqueue({ threadId, draftId, text: `${text}-mutated`, attachments: [] }), `${label}: draft conflict refused`).rejects.toThrow(/already belongs/u)
        } else if (op === 'pr-news') {
          await store.queueWakeUp(threadId, makePrNews(rng.int(1, 4)), wordWakeUp)
        } else if (op === 'withdraw-pr') {
          const prNum = rng.int(1, 4)
          await store.withdrawWakeUp(threadId, `https://GITHUB.COM/MILLZACH/SOTTO/pull/${prNum}/files`, wordWakeUp)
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
        } else if (op === 'reorder-without-hidden') {
          const visible = current.filter(item => !isHiddenWakeUp(item))
          const hiddenIds = current.filter(isHiddenWakeUp).map(item => item.id)
          const shuffledIds = rng.shuffle(visible.map(item => item.id))
          await store.reorder(threadId, shuffledIds)
          const after = store.peek().items.filter(item => item.threadId === threadId)
          for (const hiddenId of hiddenIds) {
            expect(after.some(item => item.id === hiddenId), `${label}: hidden preserved`).toBe(true)
          }
        } else if (op === 'claim-and-requeue') {
          // Pick a non-head user item (if any) to verify `claim(..., 'send')` rejects non-head sends,
          // then steer-claim it and verify `#1408` stale commandId no-op + valid commandId requeue behind leading restart.
          const userItems = current.filter(item => !item.wakeUp && item.status === 'queued')
          const nonHead = userItems.find(item => item.id !== current[0]?.id)
          if (nonHead) {
            await expect(store.claim(nonHead.id, 'send'), `${label}: non-head send refused`).rejects.toThrow(/no longer ready/u)
            await store.claim(nonHead.id, 'steer')
            const claimed = store.peek().items.find(item => item.id === nonHead.id)!
            expect(claimed.status, label).toBe('dispatching')
            const commandId = claimed.commandId!
            // Stale commandId must leave the dispatching item untouched (#1408).
            await store.requeueAtHead(nonHead.id, seededUuid(rng, 999))
            expect(store.peek().items.find(item => item.id === nonHead.id)?.status, `${label}: stale commandId no-op`).toBe('dispatching')
            // Matching commandId moves it to head behind only a leading restart wake-up.
            await store.requeueAtHead(nonHead.id, commandId)
            const after = store.peek().items.filter(item => item.threadId === threadId)
            const hasLeadingRestart = isWaitingWakeUp(after[0]!) && (after[0]!.news ?? []).some(isAnyRestartNews)
            expect(after[hasLeadingRestart ? 1 : 0]?.id, `${label}: requeued at head`).toBe(nonHead.id)
            expect(after[hasLeadingRestart ? 1 : 0]?.status, label).toBe('queued')
          }
        } else {
          // `#1187`: dropFailedResume removes restart-only wake-up or moves remaining PR news to the end as 'failed'.
          const restartItem = current.find(item => isWaitingWakeUp(item) && (item.news ?? []).some(isAnyRestartNews))
          if (restartItem) {
            const hadNonRestart = (restartItem.news ?? []).some(news => !isAnyRestartNews(news))
            await store.dropFailedResume(restartItem.id, wordWakeUp, 'Provider failed')
            const after = store.peek().items.filter(item => item.threadId === threadId)
            const remaining = after.find(item => item.id === restartItem.id)
            if (!hadNonRestart) {
              expect(remaining, `${label}: restart-only dropped`).toBeUndefined()
            } else {
              expect(remaining?.status, `${label}: remaining news marked failed`).toBe('failed')
              expect((remaining?.news ?? []).some(isAnyRestartNews), `${label}: restart stripped`).toBe(false)
              expect(after.at(-1)?.id, `${label}: moved to end of thread queue`).toBe(restartItem.id)
            }
          }
        }

        assertQueueOrderingInvariants(store.peek().items, threadId, label)
      }
    }
  })

  it('enforces pause/releaseWatcherPause isolation (b74320ce4, SBB-2950-L1) and moveUserPrompts transfer/unconfirmed retention (#1735)', async () => {
    const seed = 0x2950_1735
    const rng = createRng(seed)

    for (let trial = 0; trial < 10; trial++) {
      const store = new FollowupStore(makeTempDir())
      const fromThread = 'watcher-old'
      const toThread = 'watcher-new'
      const thirdThread = 'watcher-third'
      const label = `seed=${seed} trial=${trial}`
      const stopTurnId = `turn-${trial}`

      const dU1 = seededUuid(rng, 300 + trial * 10 + 1)
      const dU2 = seededUuid(rng, 300 + trial * 10 + 2)
      const dU3 = seededUuid(rng, 300 + trial * 10 + 3)
      const dDispatch = seededUuid(rng, 300 + trial * 10 + 4)
      const dWSame = seededUuid(rng, 300 + trial * 10 + 5)
      const dWOther = seededUuid(rng, 300 + trial * 10 + 6)

      // 1. Pause & releaseWatcherPause isolation (`b74320ce4`, `SBB-2950-L1`):
      //    Seed a user prompt, a visible PR wake-up, a hidden delegation wake-up,
      //    a Watcher send for `stopTurnId`, and a Watcher send for another turn.
      await store.enqueue({ threadId: fromThread, draftId: dU1, text: 'user-one', attachments: [] })
      await store.enqueue({ threadId: fromThread, draftId: dU2, text: 'user-two', attachments: [] })
      await store.enqueue({
        threadId: fromThread,
        draftId: dWSame,
        text: 'watcher-after-stop',
        attachments: [],
        watcherOperationId: seededUuid(rng, 400 + trial),
        resumeAfterTurnId: stopTurnId,
      })
      await store.enqueue({
        threadId: fromThread,
        draftId: dWOther,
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

      // Manual/stop pause with `after = stopTurnId`: pauses user prompts, PR wake-up, and other-turn Watcher send,
      // but NEVER pauses hidden wake-ups OR Watcher sends targeting `resumeAfterTurnId === stopTurnId` (SBB-2950-L1).
      await store.pause(fromThread, 'Paused after turn', undefined, stopTurnId)
      const afterManualPause = store.peek().items.filter(item => item.threadId === fromThread)
      expect(afterManualPause.find(i => i.draftId === dU1)?.status, label).toBe('paused')
      expect(afterManualPause.find(i => i.draftId === dWSame)?.status, `${label}: SBB-2950-L1`).toBe('queued')
      expect(afterManualPause.find(i => i.draftId === dWOther)?.status, label).toBe('paused')
      expect(afterManualPause.find(isDelegationOnlyWakeUp)?.status, `${label}: hidden never pauses`).toBe('queued')

      // Enqueue fresh u-3 and u-4, then Watcher-pause: pauseUserPrompts converts only held user prompts to manual pause,
      // and releaseWatcherPause releases ONLY remaining watcher-paused items, not manual pauses.
      const dU4 = seededUuid(rng, 300 + trial * 10 + 7)
      await store.enqueue({ threadId: fromThread, draftId: dU3, text: 'user-three', attachments: [] })
      await store.enqueue({ threadId: fromThread, draftId: dU4, text: 'user-four', attachments: [] })
      await store.pause(fromThread, 'Watcher stop', 'watcher')
      expect(store.peek().items.find(i => i.draftId === dU3)?.pausedBy, label).toBe('watcher')
      expect(store.peek().items.find(i => i.draftId === dU4)?.pausedBy, label).toBe('watcher')
      expect(store.peek().items.find(i => i.draftId === dWSame)?.status, `${label}: watcher pause skips watcherOperationId`).toBe('queued')
      await store.pauseUserPrompts(fromThread, 'Delegation went ahead', item => item.draftId === dU1 || item.draftId === dU4)
      expect(store.peek().items.find(i => i.draftId === dU4)?.pausedBy, `${label}: pauseUserPrompts clears pausedBy`).toBeUndefined()
      expect(store.peek().items.find(i => i.draftId === dU4)?.error, `${label}: pauseUserPrompts rewrites watcher pause error`).toBe('Delegation went ahead')
      expect(store.peek().items.find(i => i.draftId === dU1)?.error, `${label}: pauseUserPrompts preserves manual pause error`).toBe('Paused after turn')
      await store.releaseWatcherPause(fromThread)
      const afterRelease = store.peek().items.filter(item => item.threadId === fromThread)
      expect(afterRelease.find(i => i.draftId === dU3)?.status, `${label}: watcher-paused released`).toBe('queued')
      expect(afterRelease.find(i => i.draftId === dU4)?.status, `${label}: converted manual pause stays paused`).toBe('paused')
      expect(afterRelease.find(i => i.draftId === dU1)?.status, `${label}: manual pause stays paused`).toBe('paused')

      // 2. `moveUserPrompts` (`#1735`): moves ONLY non-dispatching user prompts in order, preserves `unconfirmed` across two moves,
      //    leaves wake-ups, Watcher sends, and dispatching items behind.
      const u3Id = afterRelease.find(i => i.draftId === dU3)!.id
      await store.claim(u3Id, 'steer')
      await store.settle(u3Id, 'uncertain', 'Uncertain send')
      await store.enqueue({ threadId: fromThread, draftId: dDispatch, text: 'sending', attachments: [] })
      const dispatchingId = store.peek().items.find(i => i.draftId === dDispatch)!.id
      await store.claim(dispatchingId, 'steer')

      const moved1 = await store.moveUserPrompts(fromThread, toThread, 'Moved to new Watcher', 'May have arrived')
      expect(moved1.map(m => m.draftId), label).toEqual([dU1, dU2, dU3, dU4])
      expect(moved1.find(m => m.draftId === dU3)?.unconfirmed, `${label}: uncertain marked unconfirmed`).toBe(true)
      expect(moved1.find(m => m.draftId === dU1)?.unconfirmed, label).toBe(false)

      // Wake-ups, Watcher sends, and dispatching item stayed on `fromThread`.
      const remainingOnOld = store.peek().items.filter(i => i.threadId === fromThread)
      expect(remainingOnOld.some(i => i.draftId === dDispatch), label).toBe(true)
      expect(remainingOnOld.some(i => i.draftId === dWSame), label).toBe(true)
      expect(remainingOnOld.some(isDelegationOnlyWakeUp), label).toBe(true)
      expect(remainingOnOld.some(i => i.draftId === dU1 || i.draftId === dU2 || i.draftId === dU3 || i.draftId === dU4), label).toBe(false)

      // Second replacement (`toThread -> thirdThread`) still preserves `unconfirmed` on `u-3` (#1735).
      const moved2 = await store.moveUserPrompts(toThread, thirdThread, 'Moved again', 'May have arrived')
      expect(moved2.map(m => m.draftId), label).toEqual([dU1, dU2, dU3, dU4])
      expect(moved2.find(m => m.draftId === dU3)?.unconfirmed, `${label}: unconfirmed survives second move`).toBe(true)
      expect(store.peek().items.filter(i => i.threadId === thirdThread).every(i => i.status === 'paused'), label).toBe(true)
    }
  })
})
