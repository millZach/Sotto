// @vitest-environment node
/**
 * Deterministic property tests for `src/main/agents/windowActivityBodies.ts`.
 *
 * Targets the `0858624d0` regression: when `WindowActivityBodies.update` sends
 * a cut record via a delta (with no prior whole-thread `detail()` read, and
 * even after other threads evict the `kept` body cache), a subsequent append
 * delta for that record must deliver the freshly cut current record rather than
 * appending onto incomplete cut text.
 */
import { describe, expect, it } from 'vitest'
import { WindowActivityBodies } from '../../../src/main/agents/windowActivityBodies'
import { ACTIVITY_BODY_LIMIT, cutActivityBodies, utf8Bytes } from '../../../src/shared/activityBodies'
import type { AgentActivity } from '../../../src/shared/agentActivity'
import type { AgentThreadDetailDelta } from '../../../src/shared/agents'
import { UNICODE_TOKENS, makeSubagentStep } from '../shared/activityGenerators'
import { assertProperty } from '../shared/seededProperty'

const CUTTABLE_KINDS = ['command', 'tool', 'plan', 'subagent', 'status', 'turn'] as const
const NON_RUNNING_STATUSES = ['completed', 'failed', 'interrupted', 'unknown'] as const

describe('WindowActivityBodies property tests', () => {
  it('replaces appends to a cut record sent via update or evicted from the kept cache with the current cut record (0858624d0)', () => {
    interface CutAppendCase {
      readonly kind: typeof CUTTABLE_KINDS[number]
      readonly status: typeof NON_RUNNING_STATUSES[number]
      readonly field: 'output' | 'text'
      readonly initialBody: string
      readonly appendedChunk: string
      readonly seedViaDetail: boolean
      readonly evictingThreads: number
      readonly childStep: ReturnType<typeof makeSubagentStep>
    }

    let detailEvictionsChecked = 0
    let updateOnlyChecked = 0

    assertProperty<CutAppendCase>({
      name: 'WindowActivityBodies.update never passes appends onto a held cut record (0858624d0)',
      seed: 0x0858_624d,
      trials: 80,
      generate: (rng) => {
        const line = () => rng.stringFrom(UNICODE_TOKENS, 16, 40)
        // Build a body guaranteed to exceed ACTIVITY_BODY_LIMIT (2,048 bytes).
        const lines: string[] = []
        let bytes = 0
        while (bytes <= ACTIVITY_BODY_LIMIT + 128) {
          const next = line()
          lines.push(next)
          bytes += utf8Bytes(next) + 1
        }
        const seedViaDetail = rng.bool(0.5)
        return {
          kind: rng.pick(CUTTABLE_KINDS),
          status: rng.pick(NON_RUNNING_STATUSES),
          field: rng.bool() ? 'output' : 'text',
          initialBody: lines.join('\n'),
          appendedChunk: `\n${rng.stringFrom(UNICODE_TOKENS, 6, 24)}`,
          seedViaDetail,
          // When seeded via `detail()`, exceed KEPT_THREADS (16) so `thread-main` is actually evicted from `kept`.
          evictingThreads: seedViaDetail ? rng.int(17, 20) : rng.int(0, 3),
          childStep: makeSubagentStep(rng, 'child-step-1'),
        }
      },
      check: ({ kind, status, field, initialBody, appendedChunk, seedViaDetail, evictingThreads, childStep }) => {
        const threadId = 'thread-main'
        const activityId = 'act-cut'
        let currentWhole: AgentActivity | null = {
          id: activityId,
          turnId: 'turn-1',
          sequence: 0,
          kind,
          status,
          title: 'Run checks',
          ...(field === 'output' ? { output: initialBody } : { text: initialBody }),
        }
        const bodies = new WindowActivityBodies((tid, aid) =>
          tid === threadId && aid === activityId ? currentWhole : null,
        )

        // 1. Seed the cut record either through `detail()` (populating `kept` + `held`) or directly via `update()` (no prior `detail()` read).
        if (seedViaDetail) {
          detailEvictionsChecked++
          const sentDetail = bodies.detail({
            threadId,
            revision: 2,
            messages: [],
            activities: [currentWhole],
          })
          expect(sentDetail?.activities).toEqual([cutActivityBodies(currentWhole)])
          expect(sentDetail!.activities![0]!.cut).toBeDefined()
        } else {
          updateOnlyChecked++
          const firstDelta: AgentThreadDetailDelta = {
            threadId,
            baseRevision: 1,
            revision: 2,
            messageDeltas: [],
            activityDeltas: [{ record: currentWhole }],
          }
          const firstSent = bodies.update(firstDelta) as AgentThreadDetailDelta | null
          expect(firstSent).not.toBeNull()
          expect(firstSent!.activityDeltas).toEqual([{ record: cutActivityBodies(currentWhole) }])
          const firstItem = firstSent!.activityDeltas[0]!
          expect('record' in firstItem && firstItem.record.cut !== undefined).toBe(true)
        }

        // 2. Evict `thread-main` from the bounded `kept` cache via other threads' `detail()` reads.
        for (let other = 0; other < evictingThreads; other++) {
          bodies.detail({
            threadId: `other-${other}`,
            revision: 1,
            messages: [],
            activities: [{
              id: `other-act-${other}`,
              turnId: 'turn-other',
              sequence: 0,
              kind: 'command',
              status: 'completed',
              title: 'Other',
              output: initialBody,
            }],
          })
        }

        // 3. Grow the backing record and send an append delta; WindowActivityBodies must replace it with the current cut record.
        currentWhole = {
          ...currentWhole,
          ...(field === 'output'
            ? { output: `${currentWhole.output ?? ''}${appendedChunk}` }
            : { text: `${currentWhole.text ?? ''}${appendedChunk}` }),
        }
        const appendDelta: AgentThreadDetailDelta = {
          threadId,
          baseRevision: 2,
          revision: 3,
          messageDeltas: [],
          activityDeltas: [
            field === 'output'
              ? { id: activityId, appendOutput: appendedChunk }
              : { id: activityId, appendText: appendedChunk },
          ],
        }
        const secondSent = bodies.update(appendDelta) as AgentThreadDetailDelta | null
        expect(secondSent).not.toBeNull()
        expect(secondSent!.activityDeltas).toEqual([{ record: cutActivityBodies(currentWhole) }])

        // 4. Missing backing record causes `update` to return null rather than passing through a broken append.
        currentWhole = null
        expect(bodies.update({ ...appendDelta, baseRevision: 3, revision: 4 })).toBeNull()

        // 5. Removing the record immediately clears `held`, so an append passes through right after removal.
        const removed = bodies.update({
          threadId,
          baseRevision: 4,
          revision: 5,
          messageDeltas: [],
          activityDeltas: [{ id: activityId, removed: true }],
        })
        expect(removed).not.toBeNull()
        const afterRemovePassthrough = bodies.update({
          threadId,
          baseRevision: 5,
          revision: 6,
          messageDeltas: [],
          activityDeltas: [{ id: activityId, appendOutput: 'after-remove' }],
        }) as AgentThreadDetailDelta | null
        expect(afterRemovePassthrough?.activityDeltas).toEqual([{ id: activityId, appendOutput: 'after-remove' }])

        // 6. A replacement running record sent whole still strips `agents[].steps` (6b26552a0) and keeps appends passing through.
        const replacementRunning: AgentActivity = {
          id: activityId,
          turnId: 'turn-2',
          sequence: 1,
          kind: 'command',
          status: 'running',
          title: 'Live command',
          output: 'started\n',
          agents: [{ id: 'sub-live', status: 'running', steps: [childStep], stepsTotal: 1 }],
        }
        const replaced = bodies.update({
          threadId,
          baseRevision: 6,
          revision: 7,
          messageDeltas: [],
          activityDeltas: [{ record: replacementRunning }],
        }) as AgentThreadDetailDelta | null
        expect(replaced?.activityDeltas).toEqual([{
          record: {
            ...replacementRunning,
            agents: [{ id: 'sub-live', status: 'running', stepsTotal: 1 }],
          },
        }])
        const passthrough = bodies.update({
          threadId,
          baseRevision: 7,
          revision: 8,
          messageDeltas: [],
          activityDeltas: [{ id: activityId, appendOutput: 'live' }],
        }) as AgentThreadDetailDelta | null
        expect(passthrough?.activityDeltas).toEqual([{ id: activityId, appendOutput: 'live' }])
      },
    })

    expect(detailEvictionsChecked).toBeGreaterThan(0)
    expect(updateOnlyChecked).toBeGreaterThan(0)
  })
})
