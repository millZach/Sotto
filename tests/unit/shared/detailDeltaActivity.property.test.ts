// @vitest-environment node
/**
 * Deterministic property tests for the thread-detail delta stream, activity
 * merging, subagent step settling, and UTF-8 activity body cutting.
 *
 * Every property targets a class of bugs fixed in Sotto's history (#1089, #1248,
 * #1990, #2159, #2330, 0858624d0, 39eec1c5a, 4c531a8d0, 584715dc4, 6b26552a0,
 * d8f629ea1) using fixed seeds and bounded shrinking so CI stays fast and
 * 100% reproducible.
 */
import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_BODY_LIMIT,
  CutBodies,
  activityBodySize,
  cutActivityBodies,
  cutText,
  stripAgentSteps,
  utf8Bytes,
} from '../../../src/shared/activityBodies'
import {
  MAX_AGENT_ACTIVITIES,
  MAX_SUBAGENT_STEPS,
  isTerminalActivity,
  mergeAgentActivities,
  mergeSubagentSteps,
  settleSubagentSteps,
  withoutCutActivities,
  type AgentActivity,
  type SubagentStep,
  type SubagentStepKind,
  type SubagentStepStatus,
} from '../../../src/shared/agentActivity'
import {
  agentActivitySignature,
  applyAgentThreadDetailDelta,
  diffAgentThreadDetail,
  foldAgentThreadDetailUpdates,
  mergeAgentThreadDetailUpdates,
  withAppendsWhole,
} from '../../../src/shared/agentThreadDetail'
import type {
  AgentActivityDelta,
  AgentMessage,
  AgentMessageDelta,
  AgentThreadDetail,
  AgentThreadDetailDelta,
} from '../../../src/shared/agents'
import {
  assertProperty,
  shrinkArray,
  shrinkString,
  type SeededRng,
} from '../property/seededProperty'

const ACTIVITY_KINDS: readonly AgentActivity['kind'][] = [
  'turn', 'command', 'file-change', 'tool', 'reasoning', 'plan', 'subagent', 'status', 'compaction',
]
const ACTIVITY_STATUSES: readonly AgentActivity['status'][] = [
  'running', 'unknown', 'completed', 'failed', 'interrupted',
]
const SUBAGENT_STEP_KINDS: readonly SubagentStepKind[] = [
  'command', 'file-change', 'read', 'search', 'tool', 'reasoning', 'plan',
]
const SUBAGENT_STEP_STATUSES: readonly SubagentStepStatus[] = [
  'running', 'completed', 'failed', 'interrupted', 'unknown',
]
const AGENT_STATUSES = ['running', 'queued', 'completed', 'failed', 'errored', 'interrupted', 'shutdown', 'notFound'] as const
const TERMINAL_AGENT_STATUSES = new Set<string>(['completed', 'failed', 'errored', 'interrupted', 'shutdown', 'notFound'])
const UNICODE_TOKENS = ['a', 'z', '0', ' ', '\n', '\t', '"', '\\', 'é', 'Ω', '€', '中', '😀', '🚀', '🧪'] as const
const LONE_SURROGATE_TOKENS = [...UNICODE_TOKENS, '\ud800', '\udc00', '\udbff', '\udfff'] as const
const BROKEN_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u

function isoAt(secondOffset: number): string {
  return new Date(Date.UTC(2026, 10, 1, 0, 0, secondOffset)).toISOString()
}

function makeMessage(id: string, text: string, role: AgentMessage['role'] = 'assistant'): AgentMessage {
  return { id, role, text, createdAt: '2026-11-01T00:00:00.000Z' }
}

function makeActivity(rng: SeededRng, id: string, sequence: number): AgentActivity {
  const kind = rng.pick(ACTIVITY_KINDS)
  const status = rng.pick(ACTIVITY_STATUSES)
  const record: AgentActivity = {
    id,
    turnId: `turn-${rng.int(1, 3)}`,
    sequence,
    kind,
    status,
    title: `step ${id}`,
  }
  if (rng.bool(0.4)) record.afterMessageId = `msg-${rng.int(0, 3)}`
  if (rng.bool(0.5)) record.output = rng.stringFrom(UNICODE_TOKENS, 0, 24)
  if (rng.bool(0.5)) record.text = rng.stringFrom(UNICODE_TOKENS, 0, 24)
  if (rng.bool(0.35)) {
    record.startedAt = isoAt(rng.int(1, 500))
    record.timingSource = rng.bool() ? 'provider' : 'observed'
  }
  if (isTerminalActivity(status) && rng.bool(0.5)) {
    record.completedAt = isoAt(rng.int(501, 900))
  }
  if (kind === 'file-change' && status === 'failed' && rng.bool(0.4)) {
    record.denied = true
  }
  if (kind === 'file-change' && rng.bool(0.5)) {
    record.changes = [{
      path: `src/f${rng.int(0, 4)}.ts`,
      kind: 'edit',
      diff: `${rng.pick(['---', '@@ ', '+++'])}${rng.stringFrom(['a', 'b', '\n'], 2, 12)}`,
    }]
  }
  if (kind === 'subagent' && rng.bool(0.5)) {
    record.agents = [{
      id: `sub-${rng.int(0, 2)}`,
      status: rng.pick(AGENT_STATUSES),
      assignmentId: `assign-${rng.int(0, 1)}`,
      ...(rng.bool(0.5) ? { message: rng.stringFrom(['ok', ' ', 'work'], 1, 6) } : {}),
    }]
  }
  if (kind === 'turn' && rng.bool(0.35)) {
    record.ownServer = {
      name: 'Sparks',
      model: 'local-model',
      host: 'spark:8888',
      attempt: rng.int(1, 5),
      attempts: 5,
      ...(status === 'failed' ? { failure: rng.pick(['unreachable', 'timeout', 'key-refused', 'model-gone', 'too-long'] as const) } : {}),
    }
  }
  return record
}

/** Mutates a cloned activity in a signature-visible way (matching the detail stream's contract). */
function mutateActivity(rng: SeededRng, held: AgentActivity): AgentActivity {
  const next = structuredClone(held)
  const mode = rng.int(0, 6)
  if (mode === 0) {
    // Pure output append: exercises `appendOf` fast path.
    next.output = (next.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 10)
  } else if (mode === 1) {
    // Pure text append: exercises `appendOf` fast path.
    next.text = (next.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 10)
  } else if (mode === 2) {
    // Both output and text append together.
    next.output = (next.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 6)
    next.text = (next.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 6)
  } else if (mode === 3) {
    // Status or denied/taskUpdatesExcluded flag transitions (#2159).
    if (held.kind === 'file-change' && held.status === 'failed') {
      // Keep status='failed' and flip only `denied` so signature sensitivity is directly exercised.
      if (next.denied) delete next.denied
      else next.denied = true
    } else if (rng.bool(0.5)) {
      next.taskUpdatesExcluded = !next.taskUpdatesExcluded
    } else {
      next.status = rng.pick(ACTIVITY_STATUSES)
      if (next.kind === 'file-change' && next.status === 'failed') next.denied = true
      else delete next.denied
    }
  } else if (mode === 4) {
    // Same-length diff-form change (reported vs placed) + length change.
    const prefix = next.changes?.[0]?.diff?.startsWith('---') ? '@@ ' : '---'
    next.changes = [{ path: 'src/a.ts', kind: 'edit', diff: `${prefix}abc\nxyz` }]
  } else if (mode === 5) {
    // Rewrite text/output non-monotonically (different length so signature distinguishes it).
    next.output = `${next.output ?? ''}::rewritten-${rng.int(1, 999)}`
    next.title = `${next.title}!`
  } else {
    // Own-server attempt/failure update or cut byte growth.
    next.ownServer = {
      name: 'Sparks',
      model: 'local-model',
      host: 'spark:8888',
      attempt: (next.ownServer?.attempt ?? 0) + 1,
      attempts: 10,
      ...(rng.bool(0.5) ? { failure: 'timeout' as const } : {}),
    }
  }
  return next
}

/** Reference Map-based delta applier matching the specification regardless of delta size. */
function referenceApplyDelta(base: AgentThreadDetail, delta: AgentThreadDetailDelta): AgentThreadDetail | null {
  if (delta.threadId !== base.threadId || delta.baseRevision !== base.revision) return null
  const messages = base.messages.slice()
  const messageIndex = new Map(messages.map((item, index) => [item.id, index]))
  for (const item of delta.messageDeltas) {
    if ('appendText' in item) {
      const at = messageIndex.get(item.id)
      if (at === undefined) return null
      messages[at] = { ...messages[at]!, text: messages[at]!.text + item.appendText }
    } else {
      const at = messageIndex.get(item.message.id)
      if (at === undefined) {
        messageIndex.set(item.message.id, messages.length)
        messages.push(item.message)
      } else {
        messages[at] = item.message
      }
    }
  }
  const kept = base.earlierAvailable === undefined ? {} : { earlierAvailable: base.earlierAvailable }
  if (base.activities === undefined) {
    return delta.activityDeltas.length > 0 ? null : { threadId: base.threadId, revision: delta.revision, ...kept, messages }
  }
  const records = new Map(base.activities.map(item => [item.id, item]))
  for (const item of delta.activityDeltas) {
    if ('removed' in item) {
      records.delete(item.id)
    } else if ('record' in item) {
      records.set(item.record.id, item.record)
    } else {
      const held = records.get(item.id)
      if (held === undefined) return null
      records.set(item.id, {
        ...held,
        ...(item.appendOutput ? { output: (held.output ?? '') + item.appendOutput } : {}),
        ...(item.appendText ? { text: (held.text ?? '') + item.appendText } : {}),
      })
    }
  }
  return { threadId: base.threadId, revision: delta.revision, ...kept, messages, activities: [...records.values()] }
}

/** Generates a valid next delta from `current` detail, advancing revision by 1. */
function generateValidStep(
  rng: SeededRng,
  current: AgentThreadDetail,
  idPool: readonly string[],
  nextSeq: { value: number },
  allowRemovals: boolean,
): AgentThreadDetailDelta {
  const messageDeltas: AgentMessageDelta[] = []
  const msgOps = rng.int(0, 3)
  const knownMessageIds = new Set(current.messages.map(item => item.id))
  const touchedMessageIds = new Set<string>()
  for (let op = 0; op < msgOps; op++) {
    const untouchedKnown = [...knownMessageIds].filter(id => !touchedMessageIds.has(id))
    if (untouchedKnown.length > 0 && rng.bool(0.65)) {
      const id = rng.pick(untouchedKnown)
      touchedMessageIds.add(id)
      if (rng.bool(0.7)) {
        messageDeltas.push({ id, appendText: rng.stringFrom(UNICODE_TOKENS, 1, 8) })
      } else {
        messageDeltas.push({ message: makeMessage(id, rng.stringFrom(UNICODE_TOKENS, 0, 12)) })
      }
    } else {
      const id = `m-${knownMessageIds.size}`
      knownMessageIds.add(id)
      touchedMessageIds.add(id)
      messageDeltas.push({ message: makeMessage(id, rng.stringFrom(UNICODE_TOKENS, 0, 10)) })
    }
  }

  const activityDeltas: AgentActivityDelta[] = []
  if (current.activities !== undefined) {
    // Emit diffAgentThreadDetail-shaped deltas: at most one entry per activity ID per step.
    const live = new Map(current.activities.map(item => [item.id, item]))
    const touchedIds = new Set<string>()
    // Exercise both `<= FEW_RECORDS` (8) and `> FEW_RECORDS` code paths.
    const desiredOps = rng.bool(0.35) ? rng.int(9, 14) : rng.int(0, 8)
    const opCount = Math.min(desiredOps, idPool.length)
    for (let op = 0; op < opCount; op++) {
      const roll = rng.next()
      const untouchedLive = [...live.keys()].filter(id => !touchedIds.has(id))
      const untouchedPool = idPool.filter(id => !touchedIds.has(id))
      if (untouchedPool.length === 0) break
      if (allowRemovals && untouchedLive.length > 0 && roll < 0.25) {
        const id = rng.pick(untouchedLive)
        touchedIds.add(id)
        live.delete(id)
        activityDeltas.push({ id, removed: true })
      } else if (untouchedLive.length > 0 && roll < 0.55) {
        const id = rng.pick(untouchedLive)
        touchedIds.add(id)
        const held = live.get(id)!
        const appendOutput = rng.bool(0.6) ? rng.stringFrom(UNICODE_TOKENS, 1, 6) : undefined
        const appendText = appendOutput === undefined || rng.bool(0.4) ? rng.stringFrom(UNICODE_TOKENS, 1, 6) : undefined
        const item: AgentActivityDelta = {
          id,
          ...(appendOutput !== undefined ? { appendOutput } : {}),
          ...(appendText !== undefined ? { appendText } : {}),
        }
        live.set(id, {
          ...held,
          ...(appendOutput ? { output: (held.output ?? '') + appendOutput } : {}),
          ...(appendText ? { text: (held.text ?? '') + appendText } : {}),
        })
        activityDeltas.push(item)
      } else {
        const id = rng.pick(untouchedPool)
        touchedIds.add(id)
        const record = makeActivity(rng, id, nextSeq.value++)
        live.set(id, record)
        activityDeltas.push({ record })
      }
    }
  }

  return {
    threadId: current.threadId,
    baseRevision: current.revision,
    revision: current.revision + 1,
    messageDeltas,
    activityDeltas,
  }
}

function makeSubagentStep(rng: SeededRng, id: string): SubagentStep {
  const status = rng.pick(SUBAGENT_STEP_STATUSES)
  const startedAt = rng.bool(0.7) ? isoAt(rng.int(10, 500)) : undefined
  const completedAt = isTerminalActivity(status) && rng.bool(0.6) ? isoAt(rng.int(5, 600)) : undefined
  return {
    id,
    kind: rng.pick(SUBAGENT_STEP_KINDS),
    status,
    title: `task ${id}`,
    ...(rng.bool(0.5) ? { detail: rng.stringFrom(UNICODE_TOKENS, 0, 20) } : {}),
    ...(rng.bool(0.4) ? { mono: rng.bool() } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  }
}

describe('thread detail delta arithmetic properties', () => {
  it('round-trips diffAgentThreadDetail and applyAgentThreadDetailDelta across frozen/mutable lists and fast/map paths', () => {
    interface DiffCase {
      readonly base: AgentThreadDetail
      readonly next: { readonly messages: AgentMessage[]; readonly activities?: AgentActivity[] }
      readonly revision: number
      readonly freezeActivities: boolean
    }
    assertProperty<DiffCase>({
      name: 'diff-apply round-trip and immutability',
      seed: 0x1990_1248,
      trials: 140,
      generate: (rng) => {
        const baseMsgCount = rng.int(0, 6)
        const baseMessages = Array.from({ length: baseMsgCount }, (_, index) =>
          makeMessage(`m-${index}`, rng.stringFrom(UNICODE_TOKENS, 0, 12)),
        )
        const hasActivities = rng.bool(0.85)
        const baseActivities = hasActivities
          ? Array.from({ length: rng.int(0, 18) }, (_, index) => makeActivity(rng, `a-${index}`, index))
          : undefined
        const base: AgentThreadDetail = {
          threadId: 'thread-prop',
          revision: rng.int(1, 50),
          ...(rng.bool(0.5) ? { earlierAvailable: rng.bool() } : {}),
          messages: baseMessages,
          ...(baseActivities !== undefined ? { activities: baseActivities } : {}),
        }

        // Build `next.messages` extending or updating `baseMessages`.
        const nextMessages = baseMessages.map((msg) => {
          const roll = rng.next()
          if (roll < 0.5) return msg
          if (roll < 0.8) return { ...msg, text: msg.text + rng.stringFrom(UNICODE_TOKENS, 1, 8) }
          return { ...msg, text: rng.stringFrom(UNICODE_TOKENS, 0, 12) }
        })
        const extraMsgs = rng.int(0, 3)
        for (let index = 0; index < extraMsgs; index++) {
          nextMessages.push(makeMessage(`m-${baseMsgCount + index}`, rng.stringFrom(UNICODE_TOKENS, 0, 12)))
        }

        let nextActivities: AgentActivity[] | undefined
        if (baseActivities !== undefined) {
          if (rng.bool(0.15)) {
            // Exact same array reference: exercises `#1248` sameActivities fast path.
            nextActivities = baseActivities
          } else {
            // Keep a shared opening prefix on half of trials, then remove/mutate/append.
            const prefixLen = rng.int(0, baseActivities.length)
            const kept: AgentActivity[] = baseActivities.slice(0, prefixLen)
            for (const item of baseActivities.slice(prefixLen)) {
              const roll = rng.next()
              if (roll < 0.2) continue // removed
              if (roll < 0.5) kept.push(item) // unchanged identity
              else kept.push(mutateActivity(rng, item))
            }
            const extraActs = rng.bool(0.3) ? rng.int(9, 13) : rng.int(0, 4)
            for (let index = 0; index < extraActs; index++) {
              kept.push(makeActivity(rng, `a-new-${index}`, baseActivities.length + index))
            }
            nextActivities = kept
          }
        }
        return {
          base,
          next: { messages: nextMessages, ...(nextActivities !== undefined ? { activities: nextActivities } : {}) },
          revision: base.revision + rng.int(1, 5),
          freezeActivities: rng.bool(0.5),
        }
      },
      check: ({ base, next, revision, freezeActivities }) => {
        const baseSnapshot = structuredClone(base)
        if (freezeActivities && base.activities) Object.freeze(base.activities)
        const delta = diffAgentThreadDetail(base, next, revision)
        expect(delta).not.toBeNull()
        const applied = applyAgentThreadDetailDelta(base, delta!)
        expect(applied).not.toBeNull()
        expect(applied!.threadId).toBe(base.threadId)
        expect(applied!.revision).toBe(revision)
        // #1990: `earlierAvailable` survives every delta unchanged.
        expect('earlierAvailable' in applied!).toBe('earlierAvailable' in base)
        expect(applied!.earlierAvailable).toBe(base.earlierAvailable)
        expect(applied!.messages).toEqual(next.messages)
        expect(applied!.activities).toEqual(next.activities)
        // Fast-path (`<= 8`) and Map-path (`> 8`) agree with the reference Map applier.
        expect(applied).toEqual(referenceApplyDelta(base, delta!))
        // Untouched messages keep their object identity for structural sharing.
        for (let index = 0; index < base.messages.length; index++) {
          if (base.messages[index] === next.messages[index]) {
            expect(applied!.messages[index]).toBe(base.messages[index])
          }
        }
        // `diffAgentThreadDetail` and `applyAgentThreadDetailDelta` never mutate `base`.
        expect(base).toEqual(baseSnapshot)
        // `delta` holds no live references into `next` for cloned whole-message entries.
        const carriedWhole = delta!.messageDeltas.find((item): item is { message: AgentMessage } => 'message' in item)
        if (carriedWhole) {
          const sourceIndex = next.messages.findIndex(item => item.id === carriedWhole.message.id)
          const sourceMsg = next.messages[sourceIndex]!
          if (sourceMsg !== base.messages[sourceIndex]) {
            const originalText = sourceMsg.text
            sourceMsg.text = '__mutated__'
            const afterMutate = applyAgentThreadDetailDelta(base, delta!)
            expect(afterMutate!.messages[sourceIndex]!.text).toBe(originalText)
            sourceMsg.text = originalText
          }
        }
        // Wrong threadId or stale baseRevision is always refused.
        expect(applyAgentThreadDetailDelta(base, { ...delta!, threadId: 'other-thread' })).toBeNull()
        expect(applyAgentThreadDetailDelta(base, { ...delta!, baseRevision: base.revision + 1 })).toBeNull()
      },
    })
  })

  it('refuses diffAgentThreadDetail whenever messages shrink, reorder, or activities toggle presence', () => {
    assertProperty<{
      readonly base: AgentThreadDetail
      readonly brokenNext: { readonly messages: AgentMessage[]; readonly activities?: AgentActivity[] | undefined }
    }>({
      name: 'diff refuses non-delta transitions',
      seed: 0x0bad_d1ff,
      trials: 80,
      generate: (rng) => {
        const msgs = Array.from({ length: rng.int(2, 5) }, (_, index) => makeMessage(`m-${index}`, `text ${index}`))
        const hasActivities = rng.bool()
        const base: AgentThreadDetail = {
          threadId: 'thread-refuse',
          revision: 3,
          messages: msgs,
          ...(hasActivities ? { activities: [makeActivity(rng, 'a-0', 0)] } : {}),
        }
        const violation = rng.int(0, 2)
        if (violation === 0) {
          // Shrink message list.
          return {
            base,
            brokenNext: { messages: msgs.slice(0, rng.int(0, msgs.length - 1)), ...(hasActivities ? { activities: base.activities } : {}) },
          }
        }
        if (violation === 1) {
          // Swap two messages so IDs reorder.
          const swapped = msgs.slice()
          const first = swapped[0]!
          swapped[0] = swapped[1]!
          swapped[1] = first
          return {
            base,
            brokenNext: { messages: swapped, ...(hasActivities ? { activities: base.activities } : {}) },
          }
        }
        // Toggle `activities` between undefined and defined.
        return {
          base,
          brokenNext: hasActivities ? { messages: msgs } : { messages: msgs, activities: [] },
        }
      },
      check: ({ base, brokenNext }) => {
        expect(diffAgentThreadDetail(base, brokenNext, base.revision + 1)).toBeNull()
      },
    })
  })

  it('satisfies fold/merge homomorphism and bounded delta size over arbitrary delta sequences (#1089)', () => {
    interface FoldCase {
      readonly base: AgentThreadDetail
      readonly deltas: readonly AgentThreadDetailDelta[]
      readonly allowRemovals: boolean
    }
    assertProperty<FoldCase>({
      name: 'fold and merge homomorphism',
      seed: 0x1089_f01d,
      trials: 140,
      generate: (rng) => {
        const allowRemovals = rng.bool(0.75)
        const idPool = Array.from({ length: rng.int(3, 14) }, (_, index) => `act-${index}`)
        const nextSeq = { value: 0 }
        const initialActivities = rng.bool(0.9)
          ? idPool.slice(0, rng.int(0, Math.min(8, idPool.length))).map(id => makeActivity(rng, id, nextSeq.value++))
          : undefined
        const base: AgentThreadDetail = {
          threadId: 'thread-fold',
          revision: 1,
          ...(rng.bool(0.5) ? { earlierAvailable: true } : {}),
          messages: Array.from({ length: rng.int(0, 3) }, (_, index) => makeMessage(`m-${index}`, `init ${index}`)),
          ...(initialActivities !== undefined ? { activities: initialActivities } : {}),
        }
        const steps = rng.int(2, 10)
        const deltas: AgentThreadDetailDelta[] = []
        let current = base
        for (let step = 0; step < steps; step++) {
          const delta = generateValidStep(rng, current, idPool, nextSeq, allowRemovals)
          const applied = applyAgentThreadDetailDelta(current, delta)
          if (applied === null) break
          deltas.push(delta)
          current = applied
        }
        return { base, deltas, allowRemovals }
      },
      shrink: ({ base, deltas, allowRemovals }) => {
        if (deltas.length <= 2) return []
        const shrunk: FoldCase[] = []
        for (let len = 2; len < deltas.length; len++) {
          shrunk.push({ base, deltas: deltas.slice(0, len), allowRemovals })
        }
        return shrunk
      },
      check: ({ base, deltas, allowRemovals }) => {
        if (deltas.length < 2) return
        // 1. Sequential application vs reference applier on every step.
        let sequential: AgentThreadDetail = base
        for (const delta of deltas) {
          const next = applyAgentThreadDetailDelta(sequential, delta)
          const refNext = referenceApplyDelta(sequential, delta)
          expect(next).not.toBeNull()
          expect(next).toEqual(refNext)
          sequential = next!
        }
        // 2. Folding deltas left-to-right produces one delta that applies identically.
        let folded: AgentThreadDetailDelta = deltas[0]!
        for (const delta of deltas.slice(1)) {
          const combined = foldAgentThreadDetailUpdates(folded, delta)
          expect(combined).not.toBeNull()
          folded = combined as AgentThreadDetailDelta
        }
        expect(applyAgentThreadDetailDelta(base, folded)).toEqual(sequential)
        // 3. Bounded growth invariant: each activity ID appears at most twice in a folded delta
        //    (at most one removal followed by one upsert/append).
        const counts = new Map<string, number>()
        for (const item of folded.activityDeltas) {
          const id = 'record' in item ? item.record.id : item.id
          counts.set(id, (counts.get(id) ?? 0) + 1)
          expect(counts.get(id)!).toBeLessThanOrEqual(2)
        }
        // 4. Folding a whole detail with deltas equals sequential application.
        let wholeFolded: AgentThreadDetail = base
        for (const delta of deltas) {
          const combined = foldAgentThreadDetailUpdates(wholeFolded, delta)
          expect(combined).not.toBeNull()
          wholeFolded = combined as AgentThreadDetail
        }
        expect(wholeFolded).toEqual(sequential)
        // 5. When no delta removes activities, `mergeAgentThreadDetailUpdates` agrees with `fold`.
        if (!allowRemovals) {
          let merged: AgentThreadDetailDelta = deltas[0]!
          for (const delta of deltas.slice(1)) {
            const combined = mergeAgentThreadDetailUpdates(merged, delta)
            expect(combined).not.toBeNull()
            merged = combined as AgentThreadDetailDelta
          }
          expect(applyAgentThreadDetailDelta(base, merged)).toEqual(sequential)
        }
        // 6. Revision mismatch is always rejected by both `fold` and `merge`.
        const gapped = { ...deltas[1]!, baseRevision: deltas[0]!.revision + 99 }
        expect(foldAgentThreadDetailUpdates(deltas[0]!, gapped)).toBeNull()
        expect(mergeAgentThreadDetailUpdates(deltas[0]!, gapped)).toBeNull()
      },
    })
  })

  it('preserves exact application semantics when withAppendsWhole expands activity appends', () => {
    assertProperty<{
      readonly base: AgentThreadDetail
      readonly next: AgentActivity[]
    }>({
      name: 'withAppendsWhole equivalence',
      seed: 0x0a99_e4d5,
      trials: 100,
      generate: (rng) => {
        const count = rng.int(1, 14)
        const baseActivities = Array.from({ length: count }, (_, index) =>
          makeActivity(rng, `rec-${index}`, index),
        )
        const next = baseActivities.map((record) => {
          const roll = rng.next()
          if (roll < 0.35) return record
          if (roll < 0.65) return { ...record, output: (record.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 8) }
          if (roll < 0.85) return { ...record, text: (record.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 8) }
          return {
            ...record,
            output: (record.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 5),
            text: (record.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 5),
          }
        })
        return {
          base: { threadId: 'thread-whole', revision: 1, messages: [], activities: baseActivities },
          next,
        }
      },
      check: ({ base, next }) => {
        const delta = diffAgentThreadDetail(base, { messages: [], activities: next }, 2)
        expect(delta).not.toBeNull()
        const expanded = withAppendsWhole(delta!, next)
        expect(expanded).not.toBeNull()
        // Zero append deltas remain after expansion.
        expect(expanded!.activityDeltas.every(item => 'record' in item || 'removed' in item)).toBe(true)
        expect(applyAgentThreadDetailDelta(base, expanded!)).toEqual(applyAgentThreadDetailDelta(base, delta!))
      },
    })
  })
})

describe('activity and subagent step merging properties', () => {
  it('preserves terminal status monotonicity, anchors, assignment boundaries, uniqueness, order, and idempotency', () => {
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

        // 1. Input is never mutated.
        expect(previous).toEqual(prevSnapshot)

        // 2. Output IDs are unique, bounded by MAX_AGENT_ACTIVITIES, and sorted by sequence.
        const seen = new Set<string>()
        for (let index = 0; index < merged.length; index++) {
          const item = merged[index]!
          expect(seen.has(item.id)).toBe(false)
          seen.add(item.id)
          if (index > 0) expect(item.sequence).toBeGreaterThanOrEqual(merged[index - 1]!.sequence)
        }
        expect(merged.length).toBeLessThanOrEqual(MAX_AGENT_ACTIVITIES)

        // 3. Last occurrence of each ID in `previous` defines the prior state for monotonicity checks.
        const priorById = new Map<string, AgentActivity>()
        for (const item of previous) priorById.set(item.id, item)
        const mergedById = new Map(merged.map(item => [item.id, item]))
        for (const [id, prior] of priorById) {
          const after = mergedById.get(id)
          expect(after).toBeDefined()
          // Sequence and anchors never drift.
          expect(after!.sequence).toBe(prior.sequence)
          if (prior.afterMessageId) expect(after!.afterMessageId).toBe(prior.afterMessageId)
          if (prior.startedAt) {
            expect(after!.startedAt).toBe(prior.startedAt)
            expect(after!.timingSource).toBe(prior.timingSource)
          }
          // Terminal activity status and terminal completedAt never revert.
          if (isTerminalActivity(prior.status)) {
            expect(isTerminalActivity(after!.status)).toBe(true)
            if (prior.completedAt) expect(after!.completedAt).toBe(prior.completedAt)
          }
          // Terminal agent with the same assignmentId never reverts to non-terminal.
          for (const priorAgent of prior.agents ?? []) {
            if (!TERMINAL_AGENT_STATUSES.has(priorAgent.status)) continue
            const afterAgent = after!.agents?.find(candidate => candidate.id === priorAgent.id)
            if (afterAgent && afterAgent.assignmentId === priorAgent.assignmentId) {
              expect(TERMINAL_AGENT_STATUSES.has(afterAgent.status)).toBe(true)
            }
          }
        }

        // 4. Below the cap, re-merging the same incoming batch is idempotent.
        expect(mergeAgentActivities(merged, incoming)).toEqual(merged)
      },
    })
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
          // Simulate taking one mid-list record out after truncation left held[0].truncated === true.
          held = mergeAgentActivities(held, [makeStep(initialCount)]).filter(record => record.id !== `step-${initialCount - 50}`)
          provider = mergeAgentActivities(provider, [makeStep(initialCount)]).filter(record => record.id !== `step-${initialCount - 50}`)
        }
        let cursor = initialCount + 1
        for (let round = 0; round < rounds; round++) {
          const fresh = Array.from({ length: batchSize }, (_, k) => makeStep(cursor + k))
          cursor += batchSize
          provider = mergeAgentActivities(provider, fresh)
          // Merge twice per round (publish + reread).
          held = mergeAgentActivities(held, withoutCutActivities(held, provider, provider))
          held = mergeAgentActivities(held, withoutCutActivities(held, provider, provider))
        }
        const numbers = held.map(record => Number(record.id.slice(5)))
        for (let index = 1; index < numbers.length; index++) {
          expect(numbers[index]!).toBeGreaterThan(numbers[index - 1]!)
        }
        expect(numbers.at(-1)).toBe(cursor - 1)
        expect(held.length).toBeLessThanOrEqual(MAX_AGENT_ACTIVITIES)

        // A genuinely newer record listed ahead of the oldest held record is never mistakenly filtered.
        if (held.length > 0 && (held.length === MAX_AGENT_ACTIVITIES || held[0]!.truncated === true)) {
          const liveNew = { ...makeStep(cursor + 500), startedAt: isoAt(cursor + 500) }
          const withPrepend = [liveNew, ...provider]
          const filtered = withoutCutActivities(held, withPrepend, [liveNew])
          expect(filtered).toEqual([liveNew])
        }
      },
    })
  })

  it('enforces mergeSubagentSteps and settleSubagentSteps monotonicity, caps, and non-negative durations', () => {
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
        const overflow = rng.bool(0.15)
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
        expect(merged.steps.length).toBeLessThanOrEqual(MAX_SUBAGENT_STEPS)
        expect(merged.total).toBeGreaterThanOrEqual(Math.max(previousTotal, incomingTotal ?? 0, merged.steps.length))
        // Unique IDs.
        expect(new Set(merged.steps.map(step => step.id)).size).toBe(merged.steps.length)
        // First-observed relative order of surviving `previous` steps is preserved.
        const firstPreviousOrder: string[] = []
        const seenPrev = new Set<string>()
        const firstPreviousById = new Map<string, SubagentStep>()
        for (const step of previous) {
          if (seenPrev.has(step.id)) continue
          seenPrev.add(step.id)
          firstPreviousOrder.push(step.id)
          firstPreviousById.set(step.id, step)
        }
        const survivingPrevious = merged.steps.map(step => step.id).filter(id => seenPrev.has(id))
        const expectedRelative = firstPreviousOrder.filter(id => survivingPrevious.includes(id))
        expect(survivingPrevious).toEqual(expectedRelative)
        // Terminal steps never revert; startedAt, terminal completedAt, detail, mono are preserved.
        for (const step of merged.steps) {
          const prior = firstPreviousById.get(step.id)
          if (!prior) continue
          if (isTerminalActivity(prior.status)) {
            expect(isTerminalActivity(step.status)).toBe(true)
            if (prior.completedAt) expect(step.completedAt).toBe(prior.completedAt)
          }
          if (prior.startedAt) expect(step.startedAt).toBe(prior.startedAt)
        }

        // Settling leaves zero running steps and enforces failed/interrupted rules + valid durations.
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

describe('UTF-8 activity body cutting properties', () => {
  it('matches Buffer.byteLength for arbitrary Unicode and lone-surrogate strings', () => {
    assertProperty<string>({
      name: 'utf8Bytes matches Buffer.byteLength',
      seed: 0x00f8_b17e,
      trials: 250,
      generate: (rng) => rng.stringFrom(LONE_SURROGATE_TOKENS, 0, 80),
      shrink: shrinkString,
      check: (value) => {
        expect(utf8Bytes(value)).toBe(Buffer.byteLength(value, 'utf8'))
      },
    })
  })

  it('enforces byte cap, line boundary, surrogate safety, maximality, and idempotency in cutText', () => {
    interface CutTextCase {
      readonly value: string
      readonly keep: 'start' | 'end'
      readonly limit: number
    }
    assertProperty<CutTextCase>({
      name: 'cutText byte bound, surrogate safety, maximality, and idempotency',
      seed: 0x0c07_7e87,
      trials: 250,
      generate: (rng) => {
        const lineCount = rng.int(1, 14)
        const value = Array.from({ length: lineCount }, () => rng.stringFrom(UNICODE_TOKENS, 0, 28)).join(
          rng.bool(0.85) ? '\n' : '',
        )
        return {
          value,
          keep: rng.bool() ? 'start' : 'end',
          limit: rng.int(0, Math.max(4, utf8Bytes(value) + 8)),
        }
      },
      shrink: ({ value, keep, limit }) => shrinkString(value).map(next => ({ value: next, keep, limit })),
      check: ({ value, keep, limit }) => {
        const result = cutText(value, keep, limit)
        // 1. Always within byte budget.
        expect(utf8Bytes(result)).toBeLessThanOrEqual(limit)
        // 2. Never splits a valid surrogate pair.
        expect(result).not.toMatch(BROKEN_SURROGATE_RE)
        // 3. Unchanged when already within budget.
        if (utf8Bytes(value) <= limit) {
          expect(result).toBe(value)
          return
        }
        // 4. Proper prefix/suffix aligned on a newline boundary when non-empty.
        if (keep === 'start') {
          expect(value.startsWith(result)).toBe(true)
          if (result.length > 0 || value[0] === '\n') {
            expect(value[result.length]).toBe('\n')
            // Maximality: including the next complete line would exceed `limit`.
            const nextBreak = value.indexOf('\n', result.length + 1)
            const oneMoreLine = nextBreak < 0 ? value : value.slice(0, nextBreak)
            expect(utf8Bytes(oneMoreLine)).toBeGreaterThan(limit)
          } else {
            const firstBreak = value.indexOf('\n')
            if (firstBreak >= 0) expect(utf8Bytes(value.slice(0, firstBreak))).toBeGreaterThan(limit)
          }
        } else {
          expect(value.endsWith(result)).toBe(true)
          if (result.length > 0 || value.at(-1) === '\n') {
            expect(value[value.length - result.length - 1]).toBe('\n')
            // Maximality: including one more preceding line would exceed `limit`.
            const cutIndex = value.length - result.length - 1
            const prevBreak = cutIndex > 0 ? value.lastIndexOf('\n', cutIndex - 1) : -1
            const oneMoreLine = prevBreak < 0 ? value : value.slice(prevBreak + 1)
            expect(utf8Bytes(oneMoreLine)).toBeGreaterThan(limit)
          } else {
            const lastBreak = value.lastIndexOf('\n')
            if (lastBreak >= 0) expect(utf8Bytes(value.slice(lastBreak + 1))).toBeGreaterThan(limit)
          }
        }
        // 5. Idempotency: cutting an already cut string is a no-op.
        expect(cutText(result, keep, limit)).toBe(result)
      },
    })
  })

  it('bounds every body, keeps valid JSON tool input, strips agent steps, and stays idempotent in cutActivityBodies', () => {
    interface CutRecordCase {
      readonly record: AgentActivity
      readonly limit: number
      readonly structuredJson: boolean
    }
    assertProperty<CutRecordCase>({
      name: 'cutActivityBodies bounds, JSON preservation, step stripping, and idempotency',
      seed: 0x0c07_b0d1,
      trials: 160,
      generate: (rng) => {
        const limit = rng.pick([96, 160, 256, 512, ACTIVITY_BODY_LIMIT] as const)
        const kind = rng.pick(ACTIVITY_KINDS)
        const structuredJson = !['reasoning', 'plan', 'status', 'turn'].includes(kind) && rng.bool(0.6)
        const longLines = (count: number) =>
          Array.from({ length: count }, () => rng.stringFrom(UNICODE_TOKENS, 4, 24)).join('\n')
        const text = structuredJson
          ? JSON.stringify(
            rng.bool()
              ? { file_path: 'src/a.ts', body: longLines(rng.int(4, 24)), note: longLines(rng.int(1, 10)) }
              : [longLines(rng.int(4, 20)), { key: 'keep', detail: longLines(rng.int(2, 12)) }],
            null,
            rng.bool() ? 2 : 0,
          )
          : longLines(rng.int(1, 24))
        const output = rng.bool(0.8) ? longLines(rng.int(1, 24)) : undefined
        const changes = rng.bool(0.6)
          ? Array.from({ length: rng.int(1, 3) }, (_, index) => ({
            path: `src/f${index}.ts`,
            kind: 'edit',
            diff: longLines(rng.int(1, 18)),
          }))
          : undefined
        const hasAgentSteps = rng.bool(0.5)
        const record: AgentActivity = {
          id: 'cut-prop',
          turnId: 't-1',
          sequence: 1,
          kind,
          status: 'running',
          title: 'Work',
          ...(output !== undefined ? { output } : {}),
          text,
          ...(changes ? { changes } : {}),
          ...(hasAgentSteps
            ? {
              agents: [{
                id: 'sub-1',
                status: 'running',
                steps: [makeSubagentStep(rng, 'step-1')],
                stepsTotal: 1,
              }],
            }
            : {}),
        }
        return { record, limit, structuredJson }
      },
      check: ({ record, limit, structuredJson }) => {
        const snapshot = structuredClone(record)
        const cut = cutActivityBodies(record, limit)

        // 1. Original record is never mutated.
        expect(record).toEqual(snapshot)

        // 2. All agent steps are stripped without losing agent identity.
        for (const agent of cut.agents ?? []) {
          expect(agent.steps).toBeUndefined()
        }
        expect(cut.agents).toEqual(stripAgentSteps(record).agents)

        // 3. Every kept body fits within `limit` UTF-8 bytes and has no broken surrogates.
        if (cut.output !== undefined) {
          expect(utf8Bytes(cut.output)).toBeLessThanOrEqual(limit)
          expect(cut.output).not.toMatch(BROKEN_SURROGATE_RE)
        }
        if (cut.text !== undefined) {
          expect(utf8Bytes(cut.text)).toBeLessThanOrEqual(limit)
          expect(cut.text).not.toMatch(BROKEN_SURROGATE_RE)
        }
        for (const change of cut.changes ?? []) {
          if (change.diff !== undefined) {
            expect(utf8Bytes(change.diff)).toBeLessThanOrEqual(limit)
            expect(change.diff).not.toMatch(BROKEN_SURROGATE_RE)
          }
        }

        // 4. `cut` metadata matches exact original byte lengths whenever a body exceeded `limit`.
        if (record.output !== undefined && utf8Bytes(record.output) > limit) {
          expect(cut.cut?.output).toBe(utf8Bytes(record.output))
          expect(activityBodySize(cut, 'output')).toBe(utf8Bytes(record.output))
        } else {
          expect(cut.cut?.output).toBeUndefined()
        }

        if (structuredJson && record.text !== undefined && utf8Bytes(record.text) > limit) {
          // Our generated JSON objects/arrays have small structural overhead (< 64 bytes), so JSON stays valid.
          const parsed = JSON.parse(cut.text!) as unknown
          expect(parsed !== null && typeof parsed === 'object').toBe(true)
        }

        const expectedCutDiffs = (record.changes ?? [])
          .map((change, index) => (change.diff !== undefined && utf8Bytes(change.diff) > limit ? { index, bytes: utf8Bytes(change.diff) } : null))
          .filter((item): item is { index: number; bytes: number } => item !== null)
        if (expectedCutDiffs.length > 0) {
          expect(cut.cut?.diffs).toEqual(expectedCutDiffs)
        } else {
          expect(cut.cut?.diffs).toBeUndefined()
        }

        // 5. Idempotency: cutting an already-cut record returns the exact same reference.
        expect(cutActivityBodies(cut, limit)).toBe(cut)

        // 6. Signature sensitivity when an over-limit body grows while keeping the same cut window.
        if (record.output !== undefined && utf8Bytes(record.output) > limit) {
          const grown = { ...record, output: `prefix-growth\n${record.output}` }
          const cutGrown = cutActivityBodies(grown, limit)
          expect(agentActivitySignature(cutGrown)).not.toBe(agentActivitySignature(cut))
        }
      },
    })

    // CutBodies cache returns identical reference until the record's signature changes.
    const cache = new CutBodies()
    const big: AgentActivity = {
      id: 'cache-1',
      turnId: 't-1',
      sequence: 0,
      kind: 'command',
      status: 'running',
      title: 'build',
      output: Array.from({ length: 120 }, (_, i) => `line-${i} ${'x'.repeat(30)}`).join('\n'),
    }
    const first = cache.record(big)
    expect(cache.record(big)).toBe(first)
    big.output = `prepended\n${big.output}`
    const second = cache.record(big)
    expect(second).not.toBe(first)
    expect(second.cut?.output).toBe(utf8Bytes(big.output))
  })
})
