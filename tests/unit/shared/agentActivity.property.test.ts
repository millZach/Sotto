// @vitest-environment node
/**
 * Deterministic property tests for `src/shared/agentActivity.ts`.
 *
 * Targets historical bug classes in activity merging, evicted-history guards
 * (#2330), subagent assignment boundaries, and subagent step merging/settling
 * (`6b26552a0`, `584715dc4`).
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_AGENT_ACTIVITIES,
  MAX_SUBAGENT_STEPS,
  mergeAgentActivities,
  mergeSubagentSteps,
  settleSubagentSteps,
  withoutCutActivities,
  type AgentActivity,
  type ObservedAgent,
  type SubagentStep,
} from '../../../src/shared/agentActivity'
import {
  AGENT_STATUSES,
  TERMINAL_ACTIVITY_STATUSES,
  TERMINAL_AGENT_STATUSES,
  isoAt,
  makeActivity,
  makeSubagentStep,
} from './activityGenerators'
import { assertProperty, shrinkArray } from './seededProperty'

describe('agentActivity property tests', () => {
  it('preserves terminal status monotonicity, anchors, uniqueness, order, and idempotency', () => {
    interface MergeCase {
      readonly previous: readonly AgentActivity[]
      readonly incoming: readonly AgentActivity[]
    }
    assertProperty<MergeCase>({
      name: 'mergeAgentActivities algebraic invariants',
      seed: 0xac71_0001,
      trials: 140,
      generate: (rng) => {
        const ids = Array.from({ length: rng.int(2, 16) }, (_, index) => `id-${index}`)
        const previous = Array.from({ length: rng.int(0, 20) }, () =>
          makeActivity(rng, rng.pick(ids), rng.int(0, 40)),
        )
        const incoming = Array.from({ length: rng.int(0, 12) }, () =>
          makeActivity(rng, rng.pick([...ids, `new-${rng.int(0, 4)}`]), rng.int(0, 40)),
        )
        return { previous, incoming }
      },
      shrink: ({ previous, incoming }) => [
        ...shrinkArray(previous).slice(0, 6).map(p => ({ previous: p, incoming })),
        ...shrinkArray(incoming).slice(0, 6).map(i => ({ previous, incoming: i })),
      ],
      check: ({ previous, incoming }) => {
        const prevSnapshot = structuredClone(previous)
        const merged = mergeAgentActivities(previous, incoming)

        expect(previous).toEqual(prevSnapshot)

        const seen = new Set<string>()
        for (let index = 0; index < merged.length; index++) {
          const item = merged[index]!
          expect(seen.has(item.id)).toBe(false)
          seen.add(item.id)
          if (index > 0) expect(item.sequence).toBeGreaterThanOrEqual(merged[index - 1]!.sequence)
        }
        expect(merged.length).toBeLessThanOrEqual(MAX_AGENT_ACTIVITIES)

        const priorById = new Map<string, AgentActivity>()
        for (const item of previous) priorById.set(item.id, item)
        const mergedById = new Map(merged.map(item => [item.id, item]))
        for (const [id, prior] of priorById) {
          const after = mergedById.get(id)
          expect(after).toBeDefined()
          expect(after!.sequence).toBe(prior.sequence)
          if (prior.afterMessageId) expect(after!.afterMessageId).toBe(prior.afterMessageId)
          if (prior.startedAt) {
            expect(after!.startedAt).toBe(prior.startedAt)
            expect(after!.timingSource).toBe(prior.timingSource)
          }
          if (TERMINAL_ACTIVITY_STATUSES.has(prior.status)) {
            expect(TERMINAL_ACTIVITY_STATUSES.has(after!.status)).toBe(true)
            if (prior.completedAt) expect(after!.completedAt).toBe(prior.completedAt)
          }
        }

        // Below MAX_AGENT_ACTIVITIES, re-merging the same incoming batch is idempotent.
        expect(mergeAgentActivities(merged, incoming)).toEqual(merged)
      },
    })
  })

  it('keeps terminal agents on the same assignment and resets cleanly on a new assignment', () => {
    interface AssignmentCase {
      readonly priorAgent: ObservedAgent
      readonly incomingAgent: ObservedAgent
    }
    let terminalHoldsChecked = 0
    let reassignmentsChecked = 0

    assertProperty<AssignmentCase>({
      name: 'subagent assignment boundaries in mergeAgentActivities',
      seed: 0xa551_9401,
      trials: 120,
      generate: (rng) => {
        const sameAssignment = rng.bool(0.5)
        const priorStatus = rng.pick(AGENT_STATUSES)
        const incomingStatus = rng.bool(0.6) ? rng.pick(['running', 'queued'] as const) : rng.pick(AGENT_STATUSES)
        const priorAgent: ObservedAgent = {
          id: 'worker-1',
          status: priorStatus,
          assignmentId: 'assign-old',
          message: 'old result',
          completedAt: isoAt(120),
          steps: [makeSubagentStep(rng, 'old-step')],
          stepsTotal: 1,
        }
        const incomingAgent: ObservedAgent = {
          id: 'worker-1',
          status: incomingStatus,
          assignmentId: sameAssignment ? 'assign-old' : 'assign-new',
          ...(rng.bool(0.5) ? { steps: [makeSubagentStep(rng, 'new-step')], stepsTotal: 1 } : {}),
        }
        return { priorAgent, incomingAgent }
      },
      check: ({ priorAgent, incomingAgent }) => {
        const priorRecord: AgentActivity = {
          id: 'act-agents',
          turnId: 'turn-1',
          sequence: 0,
          kind: 'subagent',
          status: 'running',
          title: 'Workers',
          agents: [priorAgent],
        }
        const merged = mergeAgentActivities([priorRecord], [{ ...priorRecord, agents: [incomingAgent] }])
        const resultAgent = merged[0]!.agents![0]!

        if (priorAgent.assignmentId !== incomingAgent.assignmentId) {
          reassignmentsChecked++
          // A new assignment starts clean: none of the prior assignment's message, completedAt, or steps carry over.
          expect(resultAgent).toEqual(incomingAgent)
          expect(resultAgent.message).toBeUndefined()
          expect(resultAgent.completedAt).toBeUndefined()
          expect(resultAgent.steps?.some(step => step.id === 'old-step')).not.toBe(true)
        } else if (TERMINAL_AGENT_STATUSES.has(priorAgent.status) && !TERMINAL_AGENT_STATUSES.has(incomingAgent.status)) {
          terminalHoldsChecked++
          // Same assignment in a terminal state never reverts back to non-terminal.
          expect(resultAgent).toEqual(priorAgent)
        } else {
          expect(resultAgent.status).toBe(incomingAgent.status)
        }
      },
    })

    expect(reassignmentsChecked).toBeGreaterThan(0)
    expect(terminalHoldsChecked).toBeGreaterThan(0)
  })

  it('prevents evicted old steps from leapfrogging newer steps across provider retractions (#2330)', () => {
    interface RetractionCase {
      readonly initialCount: number
      readonly retractedIndices: readonly number[]
      readonly rounds: number
      readonly batchSize: number
      readonly deleteMidHeld: boolean
    }
    const makeStep = (n: number): AgentActivity => ({
      id: `step-${n}`,
      turnId: 'turn',
      sequence: n,
      kind: 'tool',
      title: `Step ${n}`,
      status: 'completed',
      startedAt: isoAt(n),
    })

    assertProperty<RetractionCase>({
      name: 'withoutCutActivities monotonic order at cap (#2330)',
      seed: 0x2330_c071,
      trials: 10,
      generate: (rng) => {
        const initialCount = rng.int(MAX_AGENT_ACTIVITIES - 60, MAX_AGENT_ACTIVITIES + 20)
        const retractedCount = rng.int(1, 5)
        const retractedIndices = Array.from({ length: retractedCount }, () =>
          rng.int(Math.max(10, initialCount - 300), initialCount - 1),
        )
        return {
          initialCount,
          retractedIndices,
          rounds: rng.int(4, 12),
          batchSize: rng.int(5, 25),
          deleteMidHeld: rng.bool(0.5),
        }
      },
      check: ({ initialCount, retractedIndices, rounds, batchSize, deleteMidHeld }) => {
        let provider = mergeAgentActivities([], Array.from({ length: initialCount }, (_, n) => makeStep(n)))
        let held = mergeAgentActivities([], provider)
        const retractedIds = new Set(retractedIndices.map(index => `step-${index}`))
        provider = provider.filter(record => !retractedIds.has(record.id))
        if (deleteMidHeld && held.length === MAX_AGENT_ACTIVITIES) {
          held = mergeAgentActivities(held, [makeStep(initialCount)]).filter(record => record.id !== `step-${initialCount - 50}`)
          provider = mergeAgentActivities(provider, [makeStep(initialCount)]).filter(record => record.id !== `step-${initialCount - 50}`)
        }
        let cursor = initialCount + 1
        for (let round = 0; round < rounds; round++) {
          const fresh = Array.from({ length: batchSize }, (_, k) => makeStep(cursor + k))
          cursor += batchSize
          provider = mergeAgentActivities(provider, fresh)
          held = mergeAgentActivities(held, withoutCutActivities(held, provider, provider))
          held = mergeAgentActivities(held, withoutCutActivities(held, provider, provider))
        }
        const numbers = held.map(record => Number(record.id.slice(5)))
        for (let index = 1; index < numbers.length; index++) {
          expect(numbers[index]!).toBeGreaterThan(numbers[index - 1]!)
        }
        // Every fresh step added within the final retention window must survive in `held`.
        const keptSet = new Set(numbers)
        const firstFresh = initialCount + 1
        const windowStart = Math.max(firstFresh, cursor - MAX_AGENT_ACTIVITIES)
        for (let stepNum = windowStart; stepNum < cursor; stepNum++) {
          expect(keptSet.has(stepNum)).toBe(true)
        }
        expect(numbers.at(-1)).toBe(cursor - 1)
        expect(held.length).toBeLessThanOrEqual(MAX_AGENT_ACTIVITIES)

        if (held.length > 0 && (held.length === MAX_AGENT_ACTIVITIES || held[0]!.truncated === true)) {
          const liveNew = { ...makeStep(cursor + 500), startedAt: isoAt(cursor + 500) }
          const withPrepend = [liveNew, ...provider]
          expect(withoutCutActivities(held, withPrepend, [liveNew])).toEqual([liveNew])
        }
      },
    })
  })

  it('enforces exact retained IDs, total counts, monotonicity, and settlement in mergeSubagentSteps and settleSubagentSteps', () => {
    interface SubagentCase {
      readonly previous: readonly SubagentStep[]
      readonly incoming: readonly SubagentStep[]
      readonly previousTotal: number
      readonly incomingTotal: number | undefined
      readonly settleStatus: 'completed' | 'failed' | 'interrupted' | 'unknown'
      readonly completedAt: string | undefined
    }
    assertProperty<SubagentCase>({
      name: 'subagent step merge and settle invariants',
      seed: 0x50b4_6e47,
      trials: 140,
      generate: (rng) => {
        const overflow = rng.bool(0.2)
        const poolSize = overflow ? MAX_SUBAGENT_STEPS + 20 : rng.int(1, 14)
        const ids = Array.from({ length: poolSize }, (_, index) => `s-${index}`)
        const previousIds = overflow
          ? ids.slice(0, MAX_SUBAGENT_STEPS + 5)
          : rng.shuffle(ids).slice(0, rng.int(0, Math.min(12, ids.length)))
        const previous = previousIds.map(id => makeSubagentStep(rng, id))
        const incoming = overflow
          ? ids.slice(MAX_SUBAGENT_STEPS - 5).map(id => makeSubagentStep(rng, id))
          : Array.from({ length: rng.int(0, 10) }, () => makeSubagentStep(rng, rng.pick(ids)))
        return {
          previous,
          incoming,
          previousTotal: previous.length + rng.int(0, 5),
          incomingTotal: rng.bool(0.5) ? incoming.length + rng.int(0, 10) : undefined,
          settleStatus: rng.pick(['completed', 'failed', 'interrupted', 'unknown'] as const),
          completedAt: rng.pick([isoAt(50), isoAt(1000), 'not-a-date', undefined] as const),
        }
      },
      check: ({ previous, incoming, previousTotal, incomingTotal, settleStatus, completedAt }) => {
        const merged = mergeSubagentSteps(previous, incoming, previousTotal, incomingTotal)

        // Independent exact oracle for first-observed IDs, newest-N cap, and cumulative total.
        const observedIds: string[] = []
        const seen = new Set<string>()
        const firstPreviousById = new Map<string, SubagentStep>()
        for (const step of previous) {
          if (seen.has(step.id)) continue
          seen.add(step.id)
          observedIds.push(step.id)
          firstPreviousById.set(step.id, step)
        }
        let added = 0
        for (const step of incoming) {
          if (seen.has(step.id)) continue
          seen.add(step.id)
          observedIds.push(step.id)
          added++
        }
        const expectedIds = observedIds.length > MAX_SUBAGENT_STEPS
          ? observedIds.slice(-MAX_SUBAGENT_STEPS)
          : observedIds
        const expectedTotal = Math.max(previousTotal + added, incomingTotal ?? 0, expectedIds.length)

        expect(merged.steps.map(step => step.id)).toEqual(expectedIds)
        expect(merged.total).toBe(expectedTotal)

        for (const step of merged.steps) {
          const prior = firstPreviousById.get(step.id)
          if (!prior) continue
          if (TERMINAL_ACTIVITY_STATUSES.has(prior.status)) {
            expect(TERMINAL_ACTIVITY_STATUSES.has(step.status)).toBe(true)
            if (prior.completedAt) expect(step.completedAt).toBe(prior.completedAt)
          }
          if (prior.startedAt) expect(step.startedAt).toBe(prior.startedAt)
        }

        const settled = settleSubagentSteps(merged.steps, settleStatus, completedAt)
        if (merged.steps.length === 0) {
          expect(settled).toBeUndefined()
          return
        }
        expect(settled).toHaveLength(merged.steps.length)
        const lastRunningIndex = merged.steps.findLastIndex(step => step.status === 'running')
        for (let index = 0; index < settled!.length; index++) {
          const before = merged.steps[index]!
          const after = settled![index]!
          expect(after.status).not.toBe('running')
          if (before.status !== 'running') {
            expect(after).toEqual(before)
          } else if (settleStatus === 'failed') {
            expect(after.status).toBe(index === lastRunningIndex ? 'failed' : 'interrupted')
          } else {
            expect(after.status).toBe(settleStatus)
          }
          if (after.durationMs !== undefined) {
            expect(Number.isFinite(after.durationMs)).toBe(true)
            expect(after.durationMs).toBeGreaterThanOrEqual(0)
          }
        }
      },
    })
  })
})
