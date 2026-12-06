// @vitest-environment node
/**
 * Deterministic property tests for Watcher room ordering, incremental delta
 * reconstruction, structural sharing, and resync state machine in
 * `src/shared/watcherRoom.ts` and `src/shared/watcherRoomChanges.ts` (#1450, #1759).
 */
import { describe, expect, it } from 'vitest'
import {
  applyWatcherRoomUpdate,
  newerWatcherRoom,
  type WatcherRoomChange,
  type WatcherRoomHeld,
  type WatcherRoomListChange,
  type WatcherRoomPatch,
  type WatcherRoomResult,
  type WatcherRoomState,
  type WatcherRoomUpdate,
} from '../../../src/shared/watcherRoom'
import { isWatcherRoomChange, trustedWatcherRoom, watcherRoomChanges } from '../../../src/shared/watcherRoomChanges'
import { assertProperty, seededUuid, type SeededRng } from './seededProperty'

const HOST_ID = '00000000-0000-4000-8000-000000000001'
const WATCHER_TARGET = { hostId: HOST_ID, threadId: 'watcher-main' }
const BASE_MS = Date.parse('2026-12-06T12:00:00.000Z')

function makeRow(rng: SeededRng, index: number, requestIds: readonly string[]): WatcherRoomState['watchedThreads'][number] {
  const target = { hostId: HOST_ID, threadId: `thread-${index}` }
  const participation = requestIds
    .filter(() => rng.bool(0.5))
    .map(requestId => ({
      requestId,
      target,
      startedBy: rng.pick(['user', 'watcher'] as const),
      generation: 1,
      state: rng.pick(['participating', 'taken-over', 'relinquished'] as const),
      promptCount: 0,
      ...(rng.bool(0.3) ? { automationStopped: true as const } : {}),
    }))
  return {
    target,
    title: `Thread ${index}`,
    status: rng.pick(['idle', 'running', 'error', 'unavailable'] as const),
    connected: rng.bool(0.8),
    settled: rng.bool(0.2),
    backgroundWorkCount: rng.int(0, 3),
    waitsOn: [],
    participation,
    ...(rng.bool(0.4) ? { watched: rng.bool() } : {}),
  }
}

function makeRoom(
  rng: SeededRng,
  options: { readonly sequence?: number; readonly observedAtMs: number; readonly rowCount?: number },
): WatcherRoomState {
  const reqIdA = seededUuid(rng, 1)
  const reqIdB = seededUuid(rng, 2)
  const createdAt = new Date(BASE_MS).toISOString()
  const stateA = rng.pick(['active', 'closed', 'stopped'] as const)
  const stateB = rng.pick(['active', 'closed', 'stopped'] as const)
  const requests: WatcherRoomState['requests'] = [
    {
      id: reqIdA,
      watcher: WATCHER_TARGET,
      state: stateA,
      createdAt,
      closedAt: stateA === 'active' ? null : createdAt,
      rootUserMessageId: 'msg-a',
      participants: [],
    },
    {
      id: reqIdB,
      watcher: WATCHER_TARGET,
      state: stateB,
      createdAt,
      closedAt: stateB === 'active' ? null : createdAt,
      rootUserMessageId: 'msg-b',
      participants: [],
    },
  ]
  const rowCount = options.rowCount ?? rng.int(1, 5)
  const watchedThreads = Array.from({ length: rowCount }, (_, i) => makeRow(rng, i, [reqIdA, reqIdB]))
  return {
    current: null,
    currentOptions: null,
    history: [],
    requests,
    watchedThreads,
    receipts: [],
    recoveryNotice: rng.bool(0.3) ? `Notice ${rng.int(1, 9)}` : null,
    observedAt: new Date(options.observedAtMs).toISOString(),
    creationStopped: false,
    newWatcher: 'available',
    ...(options.sequence !== undefined ? { sequence: options.sequence } : {}),
  }
}

describe('watcherRoom property tests', () => {
  it('orders rooms by build sequence when both carry one, falls back to observedAt otherwise, and breaks ties in favor of next (#1450)', () => {
    interface OrderCase {
      readonly current: WatcherRoomState
      readonly next: WatcherRoomState
    }

    assertProperty<OrderCase>({
      name: 'newerWatcherRoom sequence-first and timestamp-fallback ordering',
      seed: 0x1450_0001,
      trials: 160,
      generate: (rng) => {
        const currentSeq = rng.bool(0.65) ? rng.int(0, 20) : undefined
        const nextSeq = rng.bool(0.65) ? rng.int(0, 20) : undefined
        const currentMs = BASE_MS + rng.int(0, 10) * 1_000
        const nextMs = BASE_MS + rng.int(0, 10) * 1_000
        return {
          current: makeRoom(rng, { ...(currentSeq !== undefined ? { sequence: currentSeq } : {}), observedAtMs: currentMs, rowCount: 1 }),
          next: makeRoom(rng, { ...(nextSeq !== undefined ? { sequence: nextSeq } : {}), observedAtMs: nextMs, rowCount: 1 }),
        }
      },
      check: ({ current, next }) => {
        expect(newerWatcherRoom(null, next)).toBe(next)
        const winner = newerWatcherRoom(current, next)
        if (current.sequence !== undefined && next.sequence !== undefined) {
          const expected = current.sequence > next.sequence ? current : next
          expect(winner).toBe(expected)
        } else {
          const expected = Date.parse(current.observedAt) > Date.parse(next.observedAt) ? current : next
          expect(winner).toBe(expected)
        }
      },
    })
  })

  it('reconstructs incremental deltas matching a full-room oracle, preserves === identity of untouched lists/rows, and rejects base mismatches and gaps (#1450, #1759)', () => {
    interface DeltaStep {
      readonly op: 'scalar' | 'patch-row' | 'grow-rows' | 'shrink-rows' | 'remove-optional' | 'whole'
      readonly notice: string | null
      readonly rowIndex: number
      readonly newStatus: 'idle' | 'running' | 'error' | 'unavailable'
      readonly appendedTitle: string
      readonly nextObservedAt: string
    }

    interface DeltaSequenceCase {
      readonly initial: WatcherRoomState
      readonly steps: readonly DeltaStep[]
    }

    assertProperty<DeltaSequenceCase>({
      name: 'applyWatcherRoomUpdate reconstruction, structural sharing, and malformed delta rejection',
      seed: 0x1450_1759,
      trials: 100,
      generate: (rng) => {
        const initial = makeRoom(rng, { sequence: 1, observedAtMs: BASE_MS, rowCount: rng.int(2, 4) })
        const steps: DeltaStep[] = Array.from({ length: rng.int(2, 8) }, (_, stepIdx) => ({
          op: rng.pick(['scalar', 'patch-row', 'grow-rows', 'shrink-rows', 'remove-optional', 'whole'] as const),
          notice: rng.bool(0.5) ? `notice-${stepIdx}` : null,
          rowIndex: rng.int(0, 3),
          newStatus: rng.pick(['idle', 'running', 'error', 'unavailable'] as const),
          appendedTitle: `Appended ${stepIdx}`,
          nextObservedAt: new Date(BASE_MS + (stepIdx + 1) * 1_000).toISOString(),
        }))
        return { initial, steps }
      },
      check: ({ initial, steps }) => {
        let held: WatcherRoomHeld = applyWatcherRoomUpdate(null, { revision: 1, base: null, room: initial })!
        let oracle: WatcherRoomState = structuredClone(initial)
        expect(held).not.toBeNull()
        expect(held.room).toEqual(oracle)

        let revision = 1
        for (const step of steps) {
          const prevHeld = held
          const prevSnapshot = structuredClone(prevHeld.room)
          const nextRev = revision + 1
          const baseMeta = { revision: nextRev, base: revision } as const
          const stepHeader = { observedAt: step.nextObservedAt, sequence: nextRev }
          let update: WatcherRoomUpdate

          if (step.op === 'whole') {
            const fresh: WatcherRoomState = {
              ...structuredClone(oracle),
              ...stepHeader,
              recoveryNotice: step.notice,
              creationStopped: false,
              newWatcher: 'available',
            }
            update = { revision: nextRev, base: null, room: fresh }
            oracle = fresh
          } else if (step.op === 'scalar') {
            update = { ...baseMeta, room: { ...stepHeader, recoveryNotice: step.notice, creationStopped: true } }
            oracle = { ...oracle, ...stepHeader, recoveryNotice: step.notice, creationStopped: true }
          } else if (step.op === 'remove-optional') {
            update = { ...baseMeta, room: stepHeader, removed: ['creationStopped', 'newWatcher'] }
            const copy: Record<string, unknown> = { ...oracle, ...stepHeader }
            delete copy.creationStopped
            delete copy.newWatcher
            oracle = copy as WatcherRoomState
          } else if (step.op === 'patch-row' && oracle.watchedThreads.length > 0) {
            const idx = step.rowIndex % oracle.watchedThreads.length
            const targetRow = oracle.watchedThreads[idx]!
            const nestedWait = { id: `req-${nextRev}`, kind: 'question' as const, openTarget: targetRow.target }
            const patch: WatcherRoomPatch = {
              set: { status: step.newStatus },
              lists: { waitsOn: { length: 1, at: [[0, nestedWait]] } },
            }
            const listChange: WatcherRoomListChange = {
              length: oracle.watchedThreads.length,
              at: [],
              patch: [[idx, patch]],
            }
            update = { ...baseMeta, room: stepHeader, lists: { watchedThreads: listChange } }
            oracle = {
              ...oracle,
              ...stepHeader,
              watchedThreads: oracle.watchedThreads.map((row, i) => (
                i === idx ? { ...row, status: step.newStatus, waitsOn: [nestedWait] } : row
              )),
            }
          } else if (step.op === 'grow-rows') {
            const appended: WatcherRoomState['watchedThreads'][number] = {
              target: { hostId: HOST_ID, threadId: `appended-${nextRev}` },
              title: step.appendedTitle,
              status: 'idle',
              connected: true,
              settled: false,
              backgroundWorkCount: 0,
              waitsOn: [],
              participation: [],
            }
            const nextLen = oracle.watchedThreads.length + 1
            update = {
              ...baseMeta,
              room: stepHeader,
              lists: { watchedThreads: { length: nextLen, at: [[nextLen - 1, appended]] } },
            }
            oracle = { ...oracle, ...stepHeader, watchedThreads: [...oracle.watchedThreads, appended] }
          } else {
            const nextLen = Math.max(0, oracle.watchedThreads.length - 1)
            update = { ...baseMeta, room: stepHeader, lists: { watchedThreads: { length: nextLen, at: [] } } }
            oracle = { ...oracle, ...stepHeader, watchedThreads: oracle.watchedThreads.slice(0, nextLen) }
          }

          expect(isWatcherRoomChange(update)).toBe(true)
          const applied = applyWatcherRoomUpdate(prevHeld, update)
          expect(applied).not.toBeNull()
          expect(applied!.revision).toBe(nextRev)
          expect(applied!.room).toEqual(oracle)
          // Applying an update must never mutate the previous room in place.
          expect(prevHeld.room).toEqual(prevSnapshot)
          if (step.op === 'remove-optional') {
            expect('creationStopped' in applied!.room).toBe(false)
            expect('newWatcher' in applied!.room).toBe(false)
          }

          // Structural sharing: untouched lists keep exact === identity; surviving rows on resize and untouched siblings/children on patch keep === identity.
          if (update.base !== null) {
            expect(applied!.room.requests).toBe(prevHeld.room.requests)
            expect(applied!.room.receipts).toBe(prevHeld.room.receipts)
            if (!update.lists?.watchedThreads) {
              expect(applied!.room.watchedThreads).toBe(prevHeld.room.watchedThreads)
            } else if (step.op === 'patch-row' && prevHeld.room.watchedThreads.length > 0) {
              const patchedIdx = step.rowIndex % prevHeld.room.watchedThreads.length
              expect(applied!.room.watchedThreads[patchedIdx]!.target).toBe(prevHeld.room.watchedThreads[patchedIdx]!.target)
              expect(applied!.room.watchedThreads[patchedIdx]!.participation).toBe(prevHeld.room.watchedThreads[patchedIdx]!.participation)
              for (let i = 0; i < prevHeld.room.watchedThreads.length; i++) {
                if (i !== patchedIdx) expect(applied!.room.watchedThreads[i]).toBe(prevHeld.room.watchedThreads[i])
              }
            } else if (step.op === 'grow-rows' || step.op === 'shrink-rows') {
              const sharedCount = Math.min(prevHeld.room.watchedThreads.length, applied!.room.watchedThreads.length)
              for (let i = 0; i < sharedCount; i++) {
                expect(applied!.room.watchedThreads[i]).toBe(prevHeld.room.watchedThreads[i])
              }
            }
          }

          held = applied!
          revision = nextRev
        }

        // Malformed updates must be refused cleanly with `null`:
        const applyLists = (lists: NonNullable<WatcherRoomUpdate['lists']>) =>
          applyWatcherRoomUpdate(held, { revision: revision + 1, base: revision, room: {}, lists })
        // 1. Base mismatch or non-null base with null held state.
        expect(applyWatcherRoomUpdate(null, { revision: revision + 1, base: revision, room: {} })).toBeNull()
        expect(applyWatcherRoomUpdate(held, { revision: revision + 1, base: revision + 99, room: {} })).toBeNull()
        // 2. Growing a list without filling every new slot (single missing slot, OR duplicate writes to the same new index).
        const curLen = held.room.watchedThreads.length
        const sampleRow = held.room.watchedThreads[0] ?? {
          target: { hostId: HOST_ID, threadId: 't-fill' }, title: 'Fill', status: 'idle',
          connected: true, settled: false, backgroundWorkCount: 0, waitsOn: [], participation: [],
        }
        expect(applyLists({ watchedThreads: { length: curLen + 2, at: [[curLen + 1, sampleRow]] } })).toBeNull()
        expect(applyLists({ watchedThreads: { length: curLen + 2, at: [[curLen, sampleRow], [curLen, sampleRow]] } })).toBeNull()
        // 3. Negative length, negative index, upper out-of-bounds index, or patching a non-record element.
        expect(applyLists({ watchedThreads: { length: -1, at: [] } })).toBeNull()
        expect(applyLists({ watchedThreads: { length: curLen, at: [[-1, sampleRow]] } })).toBeNull()
        expect(applyLists({ watchedThreads: { length: curLen, at: [[curLen, sampleRow]] } })).toBeNull()
        expect(applyLists({ history: { length: 1, at: [[0, 'not-a-record']], patch: [[0, { set: { id: 'x' } }]] } })).toBeNull()
      },
    })
  })

  it('coalesces pre-whole resync reads, applies valid deltas after a whole room without re-reading, and schedules one follow-up read for a post-whole gap in watcherRoomChanges', async () => {
    const baseRoom: WatcherRoomState = {
      current: null, currentOptions: null, history: [], requests: [], watchedThreads: [], receipts: [],
      recoveryNotice: null, observedAt: new Date(BASE_MS).toISOString(), sequence: 1,
    }
    const wholeRoom2: WatcherRoomState = { ...baseRoom, observedAt: new Date(BASE_MS + 2_000).toISOString(), sequence: 2 }
    expect(trustedWatcherRoom.safeParse(baseRoom).success).toBe(true)
    expect(trustedWatcherRoom.safeParse({ observedAt: 123, watchedThreads: [] }).success).toBe(false)
    expect(trustedWatcherRoom.safeParse(null).success).toBe(false)

    // Scenario A: pre-whole gap coalescing (no redundant read after resolving) + valid delta after whole room (no read).
    {
      let emit: ((change: WatcherRoomChange) => void) | null = null
      let unsubCalls = 0
      const pendingGets: ((res: WatcherRoomResult) => void)[] = []
      const subscribe = watcherRoomChanges({
        onChanged: (listener) => { emit = listener; return () => { unsubCalls++; emit = null } },
        get: () => new Promise<WatcherRoomResult>(resolve => { pendingGets.push(resolve) }),
      })
      const received: WatcherRoomState[] = []
      const off = subscribe(state => received.push(state))

      // Two gaps before any whole room -> coalesced into a single get(), with zero follow-up read after it resolves.
      emit!({ revision: 5, base: 4, room: { recoveryNotice: 'gap-1' } })
      emit!({ revision: 6, base: 5, room: { recoveryNotice: 'gap-2' } })
      expect(pendingGets).toHaveLength(1)
      pendingGets[0]!({ status: 'ok', state: baseRoom })
      await Promise.resolve()
      await Promise.resolve()
      expect(received).toHaveLength(1)
      expect(pendingGets).toHaveLength(1)

      // Whole room installs revision 10; a valid delta from base 10 applies directly without calling get().
      emit!({ revision: 10, base: null, room: wholeRoom2 })
      emit!({ revision: 11, base: 10, room: { recoveryNotice: 'delta-applied', observedAt: new Date(BASE_MS + 3_000).toISOString(), sequence: 3 } })
      expect(pendingGets).toHaveLength(1)
      expect(received.at(-1)?.recoveryNotice).toBe('delta-applied')
      expect(received.at(-1)?.sequence).toBe(3)

      // Double-unsubscribing is idempotent and tears down source subscription once.
      off()
      off()
      expect(unsubCalls).toBe(1)
    }

    // Scenario B: a whole update arrives mid-read followed by a gap -> schedules exactly one follow-up read (`again ||= whole`).
    {
      let emit: ((change: WatcherRoomChange) => void) | null = null
      const pendingGets: ((res: WatcherRoomResult) => void)[] = []
      const subscribe = watcherRoomChanges({
        onChanged: (listener) => { emit = listener; return () => { emit = null } },
        get: () => new Promise<WatcherRoomResult>(resolve => { pendingGets.push(resolve) }),
      })
      const received: WatcherRoomState[] = []
      const off = subscribe(state => received.push(state))

      emit!({ revision: 5, base: 4, room: { recoveryNotice: 'initial-gap' } })
      expect(pendingGets).toHaveLength(1)
      emit!({ revision: 10, base: null, room: wholeRoom2 })
      expect(received).toHaveLength(1)
      emit!({ revision: 12, base: 11, room: { recoveryNotice: 'gap-after-whole' } })
      expect(pendingGets).toHaveLength(1)

      pendingGets[0]!({ status: 'ok', state: baseRoom })
      await Promise.resolve()
      await Promise.resolve()
      expect(pendingGets).toHaveLength(2)
      pendingGets[1]!({ status: 'ok', state: wholeRoom2 })
      await Promise.resolve()
      expect(received).toHaveLength(3)
      off()
    }
  })
})
