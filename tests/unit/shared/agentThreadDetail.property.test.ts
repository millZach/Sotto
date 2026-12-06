// @vitest-environment node
/**
 * Deterministic property tests for `src/shared/agentThreadDetail.ts`.
 *
 * Targets historical bug classes in the detail stream (#1089 delta folding,
 * #1248 fast-path/Map-path equivalence, zero-read identical lists, and O(1)
 * record-ID/signature work on shared prefixes, #1990 `earlierAvailable`
 * preservation, #2159 activity signature sensitivity, and `39eec1c5a`
 * frozen/mutable activity array aliasing).
 */
import { describe, expect, it } from 'vitest'
import type { AgentActivity } from '../../../src/shared/agentActivity'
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
  ACTIVITY_STATUSES,
  UNICODE_TOKENS,
  makeActivity,
} from './activityGenerators'
import { assertProperty, type SeededRng } from './seededProperty'

const ACTIVITY_MUTATIONS = [
  'appendOutput',
  'appendText',
  'appendBoth',
  'toggleFlagsOrStatus',
  'swapDiffForm',
  'rewriteOutput',
  'updateOwnServer',
] as const

function makeMessage(id: string, text: string): AgentMessage {
  return { id, role: 'assistant', text, createdAt: '2026-11-01T00:00:00.000Z' }
}

/** Mutates a cloned activity in a signature-visible way matching the detail stream's contract. */
function mutateActivity(rng: SeededRng, held: AgentActivity): AgentActivity {
  const next = structuredClone(held)
  const mutation = rng.pick(ACTIVITY_MUTATIONS)
  switch (mutation) {
    case 'appendOutput':
      next.output = (next.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 10)
      break
    case 'appendText':
      next.text = (next.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 10)
      break
    case 'appendBoth':
      next.output = (next.output ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 6)
      next.text = (next.text ?? '') + rng.stringFrom(UNICODE_TOKENS, 1, 6)
      break
    case 'toggleFlagsOrStatus':
      if (held.kind === 'file-change' && held.status === 'failed') {
        // Keep status='failed' and flip only `denied` so #2159 signature sensitivity is exercised.
        if (next.denied) delete next.denied
        else next.denied = true
      } else if (rng.bool(0.5)) {
        next.taskUpdatesExcluded = !next.taskUpdatesExcluded
      } else {
        next.status = rng.pick(ACTIVITY_STATUSES)
        if (next.kind === 'file-change' && next.status === 'failed') next.denied = true
        else delete next.denied
      }
      break
    case 'swapDiffForm': {
      const prefix = next.changes?.[0]?.diff?.startsWith('---') ? '@@ ' : '---'
      next.changes = [{ path: 'src/a.ts', kind: 'edit', diff: `${prefix}abc\nxyz` }]
      break
    }
    case 'rewriteOutput':
      // Non-prefix, different-length replacement with title preserved so `appendOf` cannot treat it as an append.
      next.output = `rewritten-${rng.int(1, 999)}:${next.output ?? ''}`
      break
    case 'updateOwnServer':
      if (held.kind === 'turn') {
        next.ownServer = {
          name: 'Sparks',
          model: 'local-model',
          host: 'spark:8888',
          attempt: (next.ownServer?.attempt ?? 0) + 1,
          attempts: 10,
          ...(next.status === 'failed' ? { failure: 'timeout' as const } : {}),
        }
      } else {
        // `ownServer` is a turn-only field; mutate a non-turn record's title instead.
        next.title = `${next.title} (retry)`
      }
      break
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

/** Generates a diffAgentThreadDetail-shaped valid step (at most one op per ID per step). */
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
    const liveIds = new Set(current.activities.map(item => item.id))
    const touchedIds = new Set<string>()
    // Exercise both `<= FEW_RECORDS` (8) and `> FEW_RECORDS` code paths.
    const desiredOps = rng.bool(0.35) ? rng.int(9, 14) : rng.int(0, 8)
    const opCount = Math.min(desiredOps, idPool.length)
    for (let op = 0; op < opCount; op++) {
      const roll = rng.next()
      const untouchedLive = [...liveIds].filter(id => !touchedIds.has(id))
      const untouchedPool = idPool.filter(id => !touchedIds.has(id))
      if (untouchedPool.length === 0) break
      if (allowRemovals && untouchedLive.length > 0 && roll < 0.25) {
        const id = rng.pick(untouchedLive)
        touchedIds.add(id)
        activityDeltas.push({ id, removed: true })
      } else if (untouchedLive.length > 0 && roll < 0.55) {
        const id = rng.pick(untouchedLive)
        touchedIds.add(id)
        const appendOutput = rng.bool(0.6) ? rng.stringFrom(UNICODE_TOKENS, 1, 6) : undefined
        const appendText = appendOutput === undefined || rng.bool(0.4) ? rng.stringFrom(UNICODE_TOKENS, 1, 6) : undefined
        activityDeltas.push({
          id,
          ...(appendOutput !== undefined ? { appendOutput } : {}),
          ...(appendText !== undefined ? { appendText } : {}),
        })
      } else {
        const id = rng.pick(untouchedPool)
        touchedIds.add(id)
        activityDeltas.push({ record: makeActivity(rng, id, nextSeq.value++) })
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

describe('agentThreadDetail property tests', () => {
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
            nextActivities = baseActivities
          } else {
            const prefixLen = rng.int(0, baseActivities.length)
            const kept: AgentActivity[] = baseActivities.slice(0, prefixLen)
            for (const item of baseActivities.slice(prefixLen)) {
              const roll = rng.next()
              if (roll < 0.2) continue
              if (roll < 0.5) kept.push(item)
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
        // Mutable activity lists must never alias `base.activities` on an empty delta; frozen lists may share.
        if (base.activities !== undefined && delta!.activityDeltas.length === 0) {
          if (freezeActivities) expect(applied!.activities).toBe(base.activities)
          else expect(applied!.activities).not.toBe(base.activities)
        }
        expect(applied).toEqual(referenceApplyDelta(base, delta!))
        for (let index = 0; index < base.messages.length; index++) {
          if (base.messages[index] === next.messages[index]) {
            expect(applied!.messages[index]).toBe(base.messages[index])
          }
        }
        expect(base).toEqual(baseSnapshot)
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
        expect(applyAgentThreadDetailDelta(base, { ...delta!, threadId: 'other-thread' })).toBeNull()
        expect(applyAgentThreadDetailDelta(base, { ...delta!, baseRevision: base.revision + 1 })).toBeNull()
      },
    })
  })

  it('avoids list reads on identical activity arrays and keeps shared-prefix record-ID and signature work O(1) (#1248)', () => {
    interface CostCase {
      readonly length: number
      readonly sameReference: boolean
      readonly appendTail: string
    }
    assertProperty<CostCase>({
      name: 'diffAgentThreadDetail zero reads on identical list and O(1) shared-prefix ID/signature work (#1248)',
      seed: 0x1248_c057,
      trials: 40,
      generate: (rng) => ({
        length: rng.int(20, 400),
        sameReference: rng.bool(0.5),
        appendTail: rng.stringFrom(UNICODE_TOKENS, 1, 12),
      }),
      check: ({ length, sameReference, appendTail }) => {
        let idReads = 0
        const rawActivities = Array.from({ length }, (_, index): AgentActivity => {
          const record = {
            turnId: 'turn-1',
            sequence: index,
            kind: 'command',
            status: 'running',
            title: 'build',
            output: `line ${index}`,
          } as AgentActivity
          Object.defineProperty(record, 'id', {
            enumerable: true,
            get: () => {
              idReads++
              return `r-${index}`
            },
          })
          return Object.freeze(record)
        })
        Object.freeze(rawActivities)
        let elementReads = 0
        const countedActivities = new Proxy(rawActivities, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/u.test(prop)) elementReads++
            return Reflect.get(target, prop, receiver) as unknown
          },
        })
        const base: AgentThreadDetail = {
          threadId: 'thread-cost',
          revision: 1,
          messages: [makeMessage('m-0', 'Streaming')],
          activities: countedActivities,
        }
        const lastRecord = rawActivities.at(-1)!
        const grownTail = Object.freeze({ ...lastRecord, id: `r-${length - 1}`, output: `${lastRecord.output}${appendTail}` })
        const nextActivities = sameReference
          ? countedActivities
          : Object.freeze([...rawActivities.slice(0, -1), grownTail])
        // Reset counters after setup so only `diffAgentThreadDetail` and `applyAgentThreadDetailDelta` are measured.
        idReads = 0
        elementReads = 0
        let signatureCalls = 0
        const countedSignature = (record: AgentActivity): string => {
          signatureCalls++
          return agentActivitySignature(record)
        }
        const delta = diffAgentThreadDetail(
          base,
          { messages: [makeMessage('m-0', `Streaming${appendTail}`)], activities: nextActivities },
          2,
          countedSignature,
        )
        expect(delta).not.toBeNull()
        if (sameReference) {
          // Identical list reference skips traversing every element as well as reading IDs or hashing.
          expect(elementReads).toBe(0)
          expect(idReads).toBe(0)
          expect(signatureCalls).toBe(0)
        } else {
          // Shared prefix skips building maps over unchanged records: record-ID reads and hashes stay O(1).
          expect(idReads).toBeLessThan(12)
          expect(signatureCalls).toBeLessThanOrEqual(2)
        }
      },
    })
  })

  it('detects single-field metadata changes in diffAgentThreadDetail even when status and lengths stay equal (#2159)', () => {
    interface MetadataCase {
      readonly held: AgentActivity
      readonly next: AgentActivity
    }
    assertProperty<MetadataCase>({
      name: 'activity metadata signature sensitivity (#2159)',
      seed: 0x2159_519a,
      trials: 80,
      generate: (rng) => {
        const variant = rng.pick(['denied', 'taskUpdatesExcluded', 'diffForm', 'ownServerFailure'] as const)
        const baseFields = {
          id: 'meta-1',
          turnId: `turn-${rng.int(1, 3)}`,
          sequence: 0,
          title: `step ${rng.int(1, 99)}`,
          ...(rng.bool(0.5) ? { output: rng.stringFrom(UNICODE_TOKENS, 0, 12) } : {}),
        }
        if (variant === 'denied') {
          const held: AgentActivity = { ...baseFields, kind: 'file-change', status: 'failed' }
          return { held, next: { ...held, denied: true } }
        }
        if (variant === 'taskUpdatesExcluded') {
          const held: AgentActivity = { ...baseFields, kind: 'subagent', status: 'completed' }
          return { held, next: { ...held, taskUpdatesExcluded: true } }
        }
        if (variant === 'diffForm') {
          const tail = rng.stringFrom(['a', 'b', 'c', '\n'], 4, 12)
          const held: AgentActivity = {
            ...baseFields,
            kind: 'file-change',
            status: 'completed',
            changes: [{ path: 'src/a.ts', kind: 'edit', diff: `---${tail}` }],
          }
          const next: AgentActivity = {
            ...held,
            changes: [{ path: 'src/a.ts', kind: 'edit', diff: `@@ ${tail}` }],
          }
          return { held, next }
        }
        const server = { name: 'Sparks', model: 'local-model', host: 'spark:8888', attempt: 1, attempts: 5 }
        const held: AgentActivity = { ...baseFields, kind: 'turn', status: 'failed', ownServer: { ...server, failure: 'timeout' } }
        const next: AgentActivity = { ...held, ownServer: { ...server, failure: 'unreachable' } }
        return { held, next }
      },
      check: ({ held, next }) => {
        const base: AgentThreadDetail = { threadId: 'thread-meta', revision: 1, messages: [], activities: [held] }
        const delta = diffAgentThreadDetail(base, { messages: [], activities: [next] }, 2)
        expect(delta).not.toBeNull()
        expect(delta!.activityDeltas).toEqual([{ record: next }])
        expect(applyAgentThreadDetailDelta(base, delta!)?.activities).toEqual([next])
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
        const violation = rng.pick(['shrinkMessages', 'reorderMessages', 'toggleActivities'] as const)
        if (violation === 'shrinkMessages') {
          return {
            base,
            brokenNext: { messages: msgs.slice(0, rng.int(0, msgs.length - 1)), ...(hasActivities ? { activities: base.activities } : {}) },
          }
        }
        if (violation === 'reorderMessages') {
          const swapped = msgs.slice()
          const first = swapped[0]!
          swapped[0] = swapped[1]!
          swapped[1] = first
          return {
            base,
            brokenNext: { messages: swapped, ...(hasActivities ? { activities: base.activities } : {}) },
          }
        }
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
          // Advance using the independent reference applier so production can never mask a false rejection.
          const applied = referenceApplyDelta(current, delta)
          if (applied === null) throw new Error('Generated invalid step against reference applier')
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
        expect(deltas.length).toBeGreaterThanOrEqual(2)
        // 1. Every generated delta succeeds under production and agrees with the reference applier.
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
        // 3. Bounded growth invariant: each activity ID appears at most twice and each message ID at most once.
        const activityCounts = new Map<string, number>()
        for (const item of folded.activityDeltas) {
          const id = 'record' in item ? item.record.id : item.id
          activityCounts.set(id, (activityCounts.get(id) ?? 0) + 1)
          expect(activityCounts.get(id)!).toBeLessThanOrEqual(2)
        }
        const foldedMessageIds = folded.messageDeltas.map(item => 'appendText' in item ? item.id : item.message.id)
        expect(new Set(foldedMessageIds).size).toBe(foldedMessageIds.length)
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
        expect(expanded!.activityDeltas.every(item => 'record' in item || 'removed' in item)).toBe(true)
        expect(applyAgentThreadDetailDelta(base, expanded!)).toEqual(applyAgentThreadDetailDelta(base, delta!))
      },
    })
  })
})
