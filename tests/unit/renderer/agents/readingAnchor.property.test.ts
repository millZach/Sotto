import { describe, expect, it } from 'vitest'

import type { AgentActivity } from '../../../../src/shared/agentActivity'
import type { AgentMessage, AgentThread } from '../../../../src/shared/agents'
import { revealLift } from '../../../../src/renderer/src/agents/readingPlace'
import { HELD_MESSAGES_MAX, readingWindow, type ReadingWindow } from '../../../../src/renderer/src/agents/readingWindow'
import { assertProperty, pickCoveringAll, type SeededRng } from '../../shared/seededProperty'

/**
 * Property tests for transcript turn-window retention and disclosure reveal-lift geometry
 * (src/renderer/src/agents/readingWindow.ts, src/renderer/src/agents/readingPlace.ts;
 * commits 6992c23d3, d512cc267, ef2577355, 71d1a4287).
 *
 * Historical bug classes covered:
 * - Main's sliding history window dropping turns above a reader who is scrolled above the end,
 *   throwing the viewport to another message on every Watcher news turn.
 * - Unbounded message retention when a reader never returns to the end (`HELD_MESSAGES_MAX`),
 *   or leaving a gap when main jumps past what was drawn or widens via "Show earlier".
 * - Stale `earlierAvailable` flipping on when the full history was still held from index 0.
 * - Running-turn activities surviving after a silent turn vanishes (working line outliving its turn)
 *   or duplicate turn activities when "Show earlier" re-introduces a held turn.
 * - Opening a fold lifting the control past the top of the viewport, or slicing another disclosure
 *   line in half at the top edge of the viewport.
 */

const REVEAL_TOP_GAP_PX = 4

function makeMessage(index: number): AgentMessage {
  return {
    id: `m-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Message ${index}`,
    createdAt: new Date(Date.UTC(2026, 10, 13, 9, 0, index)).toISOString(),
  }
}

function makeTurnActivities(turnIndex: number, status: AgentActivity['status'] = 'completed'): AgentActivity[] {
  return [
    {
      id: `turn-${turnIndex}`,
      turnId: `t-${turnIndex}`,
      afterMessageId: `m-${turnIndex}`,
      sequence: turnIndex * 2,
      kind: 'turn',
      status,
      title: `Turn ${turnIndex}`,
    },
    {
      id: `tool-${turnIndex}`,
      turnId: `t-${turnIndex}`,
      afterMessageId: `m-${turnIndex}`,
      sequence: turnIndex * 2 + 1,
      kind: 'tool',
      status: status === 'running' ? 'completed' : status,
      title: `tool_${turnIndex}`,
    },
  ]
}

function makeWindowThread(
  id: string,
  first: number,
  end: number,
  options: {
    readonly historyEpoch?: string | undefined
    readonly earlierAvailable?: boolean | undefined
    readonly activities?: AgentActivity[] | undefined
  } = {},
): AgentThread {
  const messages = Array.from({ length: Math.max(0, end - first) }, (_, offset) => makeMessage(first + offset))
  return {
    id,
    title: id,
    projectId: 'workshop',
    modelId: 'claude:opus',
    status: 'idle',
    requests: [],
    messages,
    ...(options.historyEpoch !== undefined ? { historyEpoch: options.historyEpoch } : {}),
    ...(options.earlierAvailable === true ? { earlierAvailable: true } : {}),
    ...(options.activities !== undefined ? { activities: options.activities } : {}),
  } as AgentThread
}

describe('readingWindow and revealLift properties', () => {
  it('maintains contiguous held messages, enforces HELD_MESSAGES_MAX, preserves earlierAvailable, and shares references on streaming chunks', () => {
    type StepKind =
      | 'same-ref'
      | 'stream-chunk'
      | 'slide-small'
      | 'slide-over-cap'
      | 'widen-partial'
      | 'widen-past-held'
      | 'jump-gap'
      | 'empty-messages'
      | 'switch-thread'
      | 'bump-epoch'
      | 'return-to-end'

    const allKinds: readonly StepKind[] = [
      'same-ref',
      'stream-chunk',
      'slide-small',
      'slide-over-cap',
      'widen-partial',
      'widen-past-held',
      'jump-gap',
      'empty-messages',
      'switch-thread',
      'bump-epoch',
      'return-to-end',
    ]
    const seen = new Set<StepKind>()

    interface WindowStep {
      readonly kind: StepKind
      readonly delta: number
      readonly reading: boolean
    }

    assertProperty<{ readonly startFirst: number; readonly initialEarlier: boolean; readonly steps: readonly WindowStep[] }>({
      name: 'readingWindow state-machine continuity, cap, earlierAvailable, and identity sharing',
      seed: 0x701c3301,
      trials: 90,
      generate: rng => {
        const stepCount = rng.int(4, 14)
        const steps: WindowStep[] = []
        for (let index = 0; index < stepCount; index++) {
          const kind = pickCoveringAll(rng, allKinds, seen)
          steps.push({
            kind,
            delta: rng.int(1, 6),
            reading: kind === 'return-to-end' ? false : rng.bool(0.85),
          })
        }
        return {
          startFirst: rng.bool(0.5) ? 0 : rng.int(4, 20),
          initialEarlier: rng.bool(0.5),
          steps,
        }
      },
      check: ({ startFirst, initialEarlier, steps }) => {
        let threadId = 'thread-a'
        let epochNum = 1
        let historyEpoch = `epoch-${epochNum}`
        let first = startFirst
        let end = startFirst + 12
        let activities: AgentActivity[] = makeTurnActivities(first)
        const source = makeWindowThread(threadId, first, end, {
          historyEpoch,
          earlierAvailable: initialEarlier,
          activities,
        })
        let current: ReadingWindow = readingWindow(null, source, true)
        expect(current.thread).toBe(source)
        expect(current.held).toBe(0)

        for (const step of steps) {
          const prev = current
          let nextSource: AgentThread
          let reading = step.reading

          if (step.kind === 'same-ref') {
            nextSource = prev.source
          } else if (step.kind === 'stream-chunk') {
            // Streaming chunk keeps the same first message and the exact same activities reference.
            end += 1
            nextSource = makeWindowThread(threadId, first, end, {
              historyEpoch,
              earlierAvailable: first > 0,
              activities: prev.source.activities,
            })
          } else if (step.kind === 'slide-small') {
            const advance = Math.min(step.delta, Math.max(1, end - first - 2))
            first += advance
            end += advance
            activities = makeTurnActivities(first)
            nextSource = makeWindowThread(threadId, first, end, {
              historyEpoch,
              earlierAvailable: true,
              activities,
            })
          } else if (step.kind === 'slide-over-cap') {
            // Walk step by step past HELD_MESSAGES_MAX so we test the exact boundary transition at 240 -> >240.
            let walk = prev
            let curFirst = first
            let curEnd = Math.max(end, curFirst + 12)
            while (walk.held < HELD_MESSAGES_MAX && curEnd - curFirst >= 4) {
              const bump = Math.min(20, HELD_MESSAGES_MAX - walk.held, curEnd - curFirst - 2)
              if (bump <= 0) break
              curFirst += bump
              curEnd += bump
              const s = makeWindowThread(threadId, curFirst, curEnd, { historyEpoch, earlierAvailable: true })
              const w = readingWindow(walk, s, true)
              expect(w.held).toBeLessThanOrEqual(HELD_MESSAGES_MAX)
              walk = w
            }
            if (walk.held === HELD_MESSAGES_MAX) {
              const pastFirst = curFirst + 2
              const pastEnd = curEnd + 2
              const past = makeWindowThread(threadId, pastFirst, pastEnd, { historyEpoch, earlierAvailable: true })
              const dropped = readingWindow(walk, past, true)
              expect(dropped.held).toBe(0)
              expect(dropped.thread).toBe(past)
              expect(dropped.work).toEqual([])
              current = dropped
              first = pastFirst
              end = pastEnd
              continue
            }
            nextSource = prev.source
          } else if (step.kind === 'widen-partial') {
            const back = prev.held > 1 ? Math.max(1, Math.floor(prev.held / 2)) : 0
            first = Math.max(0, first - back)
            activities = makeTurnActivities(first)
            nextSource = makeWindowThread(threadId, first, end, {
              historyEpoch,
              earlierAvailable: first > 0,
              activities,
            })
          } else if (step.kind === 'widen-past-held') {
            first = Math.max(0, first - prev.held - step.delta)
            activities = makeTurnActivities(first)
            nextSource = makeWindowThread(threadId, first, end, {
              historyEpoch,
              earlierAvailable: first > 0,
              activities,
            })
          } else if (step.kind === 'jump-gap') {
            first = end + step.delta + 5
            end = first + 10
            activities = makeTurnActivities(first)
            nextSource = makeWindowThread(threadId, first, end, {
              historyEpoch,
              earlierAvailable: true,
              activities,
            })
          } else if (step.kind === 'empty-messages') {
            nextSource = makeWindowThread(threadId, first, first, { historyEpoch })
          } else if (step.kind === 'switch-thread') {
            threadId = threadId === 'thread-a' ? 'thread-b' : 'thread-a'
            first = 0
            end = 10
            activities = makeTurnActivities(first)
            nextSource = makeWindowThread(threadId, first, end, { historyEpoch, activities })
          } else if (step.kind === 'bump-epoch') {
            epochNum += 1
            historyEpoch = `epoch-${epochNum}`
            nextSource = makeWindowThread(threadId, first, end, { historyEpoch, earlierAvailable: first > 0, activities })
          } else {
            reading = false
            nextSource = makeWindowThread(threadId, first, end, { historyEpoch, earlierAvailable: first > 0, activities })
          }

          const next = readingWindow(prev, nextSource, reading)

          // Oracle check against readingWindow's contract.
          if (prev.source === nextSource && (reading || prev.held === 0)) {
            expect(next).toBe(prev)
          } else {
            const firstMsg = nextSource.messages[0]
            const canCarry = reading
              && prev.source.id === nextSource.id
              && prev.source.historyEpoch === nextSource.historyEpoch
              && firstMsg !== undefined
            const matchAt = canCarry ? prev.thread.messages.findIndex(m => m.id === firstMsg.id) : -1

            if (!canCarry || matchAt <= 0 || matchAt > HELD_MESSAGES_MAX) {
              expect(next.held).toBe(0)
              expect(next.thread).toBe(nextSource)
              expect(next.work).toEqual([])
            } else {
              expect(next.held).toBe(matchAt)
              expect(next.source).toBe(nextSource)
              const expectedIds = [
                ...prev.thread.messages.slice(0, matchAt).map(m => m.id),
                ...nextSource.messages.map(m => m.id),
              ]
              expect(next.thread.messages.map(m => m.id)).toEqual(expectedIds)
              expect(new Set(expectedIds).size).toBe(expectedIds.length)

              // earlierAvailable follows what stood above the oldest held message, never main's slid flag.
              if (prev.thread.earlierAvailable === true) {
                expect(next.thread.earlierAvailable).toBe(true)
              } else {
                expect('earlierAvailable' in next.thread).toBe(false)
              }

              // Streaming chunk with unchanged activities keeps the exact activities reference.
              if (nextSource.activities === prev.source.activities && prev.held > 0 && matchAt === prev.held) {
                expect(next.thread.activities).toBe(prev.thread.activities)
              }
            }
          }

          current = next
          if (step.kind === 'empty-messages') {
            // Reset source window for subsequent steps after exercising empty messages.
            first = 0
            end = 10
            current = readingWindow(current, makeWindowThread(threadId, first, end, { historyEpoch, activities }), true)
          }
        }
      },
    })
    expect(seen.size).toBe(allKinds.length)
  })

  it('retains ended older turn work, drops vanished running turns, and deduplicates turns restored by Show earlier', () => {
    interface WorkScenario {
      readonly slideTurns: number
      readonly runningTurnIndices: readonly number[]
      readonly restoreTurns: number
    }

    assertProperty<WorkScenario>({
      name: 'readingWindow heldWork retention, running-turn exclusion, and Show earlier deduplication',
      seed: 0x701c3302,
      trials: 100,
      generate: rng => {
        const slideTurns = rng.int(2, 6)
        const runningTurnIndices: number[] = []
        for (let turn = 0; turn < slideTurns; turn++) {
          if (rng.bool(0.35)) runningTurnIndices.push(turn)
        }
        return {
          slideTurns,
          runningTurnIndices,
          restoreTurns: rng.int(1, slideTurns),
        }
      },
      check: ({ slideTurns, runningTurnIndices, restoreTurns }) => {
        const runningSet = new Set(runningTurnIndices)
        const windowTurns = 4
        const activitiesFor = (startTurn: number, endTurn: number, extras: readonly AgentActivity[] = []): AgentActivity[] => {
          const out: AgentActivity[] = []
          for (let turn = startTurn; turn < endTurn; turn++) {
            out.push(...makeTurnActivities(turn * 2, runningSet.has(turn) ? 'running' : 'completed'))
          }
          return [...out, ...extras]
        }

        let current = readingWindow(
          null,
          makeWindowThread('watcher', 0, windowTurns * 2, { activities: activitiesFor(0, windowTurns) }),
          true,
        )

        const expectedHeldCompleted = new Set<string>()
        for (let step = 1; step <= slideTurns; step++) {
          const evictedTurn = step - 1
          if (!runningSet.has(evictedTurn)) expectedHeldCompleted.add(`t-${evictedTurn * 2}`)
          // Inject high-sequence vanished turns (both running and completed) on odd steps, then drop them on the next step
          // to verify both `!running` and `record.sequence < oldest` exclusions independently.
          const transientExtras = step % 2 === 1
            ? [...makeTurnActivities(500 + step, 'running'), ...makeTurnActivities(600 + step, 'completed')]
            : []
          const nextSource = makeWindowThread('watcher', step * 2, (step + windowTurns) * 2, {
            earlierAvailable: true,
            activities: activitiesFor(step, step + windowTurns, transientExtras),
          })
          current = readingWindow(current, nextSource, true)

          // No running turn or newer-than-window vanished turn ever lingers in `work`.
          const workTurnIds = new Set(current.work.map(record => record.turnId))
          for (const runningIdx of runningSet) {
            expect(workTurnIds.has(`t-${runningIdx * 2}`)).toBe(false)
          }
          for (let prevStep = 1; prevStep < step; prevStep += 2) {
            expect(workTurnIds.has(`t-${500 + prevStep}`)).toBe(false)
            expect(workTurnIds.has(`t-${600 + prevStep}`)).toBe(false)
          }
          expect(workTurnIds).toEqual(expectedHeldCompleted)

          // No duplicate activity IDs in combined thread activities.
          const combinedIds = (current.thread.activities ?? []).map(record => record.id)
          expect(new Set(combinedIds).size).toBe(combinedIds.length)
        }

        // Now "Show earlier" widens back by `restoreTurns`, re-introducing previously held turns.
        const restoredStart = Math.max(0, slideTurns - restoreTurns)
        const restoredSource = makeWindowThread('watcher', restoredStart * 2, (slideTurns + windowTurns) * 2, {
          earlierAvailable: restoredStart > 0,
          activities: activitiesFor(restoredStart, slideTurns + windowTurns),
        })
        const afterRestore = readingWindow(current, restoredSource, true)
        const afterWorkTurns = new Set(afterRestore.work.map(record => record.turnId))

        // Restored turns must be removed from `work` so they appear once (from main's restored source).
        for (let turn = restoredStart; turn < slideTurns; turn++) {
          expect(afterWorkTurns.has(`t-${turn * 2}`)).toBe(false)
        }
        // Older completed turns still ahead of `restoredStart` remain held iff `restoredStart > 0`.
        if (restoredStart === 0) {
          expect(afterRestore.held).toBe(0)
          expect(afterRestore.work).toEqual([])
        } else {
          for (let turn = 0; turn < restoredStart; turn++) {
            expect(afterWorkTurns.has(`t-${turn * 2}`)).toBe(!runningSet.has(turn))
          }
        }
        const combinedAfterIds = (afterRestore.thread.activities ?? []).map(record => record.id)
        expect(new Set(combinedAfterIds).size).toBe(combinedAfterIds.length)
      },
    })
  })

  it('computes revealLift without pushing the pressed control above view top or slicing disclosure lines', () => {
    const liftModes = [
      'already-visible',
      'within-tolerance',
      'simple-lift',
      'clamped-to-control',
      'control-above-gap',
      'cut-line-cleared-past-top',
      'cut-line-tall-stops-short',
      'cut-line-short-keeps-end',
    ] as const
    type LiftMode = (typeof liftModes)[number]
    const seen = new Set<LiftMode>()

    interface LiftCase {
      readonly mode: LiftMode
      readonly view: { readonly top: number; readonly bottom: number }
      readonly control: { readonly top: number }
      readonly opened: { readonly top: number; readonly bottom: number }
      readonly lines: readonly { readonly top: number; readonly bottom: number }[]
    }

    assertProperty<LiftCase>({
      name: 'revealLift geometry, control-top guard, and disclosure-line anti-clipping',
      seed: 0x701c3303,
      trials: 160,
      generate: (rng: SeededRng) => {
        const mode = pickCoveringAll(rng, liftModes, seen)
        const viewTop = rng.int(40, 140)
        const viewHeight = rng.int(260, 700)
        const view = { top: viewTop, bottom: viewTop + viewHeight }

        if (mode === 'already-visible') {
          const controlTop = rng.int(view.top + 20, view.bottom - 60)
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 20, bottom: rng.int(controlTop + 24, view.bottom) },
            lines: [],
          }
        }
        if (mode === 'within-tolerance') {
          const controlTop = rng.int(view.top + 40, view.bottom - 40)
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 20, bottom: view.bottom + rng.next() * 0.5 },
            lines: [],
          }
        }
        if (mode === 'control-above-gap') {
          const controlTop = view.top + rng.int(-30, REVEAL_TOP_GAP_PX)
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 20, bottom: view.bottom + rng.int(20, 200) },
            lines: [],
          }
        }
        if (mode === 'simple-lift') {
          const hidden = rng.int(10, 100)
          const controlTop = view.top + REVEAL_TOP_GAP_PX + hidden + rng.int(20, 120)
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 24, bottom: view.bottom + hidden },
            lines: [],
          }
        }
        if (mode === 'clamped-to-control') {
          const most = rng.int(20, 90)
          const controlTop = view.top + REVEAL_TOP_GAP_PX + most
          const hidden = most + rng.int(30, 240)
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 24, bottom: view.bottom + hidden },
            lines: [],
          }
        }
        if (mode === 'cut-line-cleared-past-top') {
          const hidden = rng.int(30, 80)
          const controlTop = view.top + REVEAL_TOP_GAP_PX + hidden + rng.int(40, 100)
          const edge = view.top + hidden
          const cutLine = { top: edge - rng.int(5, 16), bottom: edge + rng.int(5, 16) }
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 20, bottom: view.bottom + hidden },
            lines: [cutLine],
          }
        }
        if (mode === 'cut-line-tall-stops-short') {
          // Fold is taller than `most`, and a disclosure line straddles `view.top + most` so clearing it past top would push control off screen.
          const most = rng.int(40, 120)
          const controlTop = view.top + REVEAL_TOP_GAP_PX + most
          const hidden = most + rng.int(40, 200)
          const edge = view.top + most
          const cutLine = { top: edge - rng.int(8, 18), bottom: edge + rng.int(6, 18) }
          return {
            mode,
            view,
            control: { top: controlTop },
            opened: { top: controlTop + 20, bottom: view.bottom + hidden },
            lines: [cutLine],
          }
        }
        // cut-line-short-keeps-end: `hidden <= most` so opened end fits, but clearing `cut` past top exceeds `most`.
        const hidden = rng.int(40, 100)
        const extraRoom = rng.int(2, 6)
        const most = hidden + extraRoom
        const controlTop = view.top + REVEAL_TOP_GAP_PX + most
        const edge = view.top + hidden
        const cutLine = { top: edge - 10, bottom: edge + extraRoom + rng.int(4, 15) }
        return {
          mode,
          view,
          control: { top: controlTop },
          opened: { top: controlTop + 20, bottom: view.bottom + hidden },
          lines: [cutLine],
        }
      },
      check: ({ mode, view, control, opened, lines }) => {
        const lift = revealLift(view, control, opened, lines)
        expect(lift).toBeGreaterThanOrEqual(0)

        const hidden = opened.bottom - view.bottom
        const most = control.top - view.top - REVEAL_TOP_GAP_PX

        if (hidden <= 0.5) {
          expect(lift).toBe(0)
          return
        }

        // The pressed control never moves past `view.top + REVEAL_TOP_GAP_PX` when it started at or below that gap.
        if (most >= 0) {
          expect(control.top - lift).toBeGreaterThanOrEqual(view.top + REVEAL_TOP_GAP_PX - 1e-9)
        } else {
          expect(lift).toBe(0)
        }

        const baseLift = Math.max(0, Math.min(hidden, most))
        const edge = view.top + baseLift
        const cut = lines.find(line => line.top < edge - 0.5 && line.bottom > edge + 0.5)

        if (cut === undefined) {
          expect(lift).toBeCloseTo(baseLift, 9)
        } else {
          const past = baseLift + cut.bottom - edge
          if (past <= most) {
            expect(lift).toBeCloseTo(past, 9)
            // After lifting by `past`, the cut disclosure line sits completely above `view.top`.
            expect(cut.bottom - lift).toBeCloseTo(view.top, 9)
          } else if (baseLift >= hidden) {
            expect(lift).toBeCloseTo(baseLift, 9)
            // Opened fold's bottom comes into view while control remains on screen.
            expect(opened.bottom - lift).toBeLessThanOrEqual(view.bottom + 1e-9)
          } else {
            const expectedShort = Math.max(0, cut.top - view.top - REVEAL_TOP_GAP_PX)
            expect(lift).toBeCloseTo(expectedShort, 9)
            if (cut.top >= view.top + REVEAL_TOP_GAP_PX) {
              expect(cut.top - lift).toBeCloseTo(view.top + REVEAL_TOP_GAP_PX, 9)
            }
          }
        }

        if (mode === 'already-visible' || mode === 'within-tolerance' || mode === 'control-above-gap') {
          expect(lift).toBe(0)
        }
      },
    })
    expect(seen.size).toBe(liftModes.length)
  })
})
