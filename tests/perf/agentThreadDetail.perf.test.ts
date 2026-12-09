// @vitest-environment node
/**
 * Work-count guards and opt-in paired benchmark for `src/shared/agentThreadDetail.ts` and `src/main/agents/detailSends.ts`.
 *
 * Default CI runs only the deterministic work-count and reference-identity checks (never wall-clock timing).
 * Run the paired benchmark explicitly with:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/agentThreadDetail.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { describe, expect, it, vi } from 'vitest'
import { DetailSends } from '../../src/main/agents/detailSends'
import { immutableActivities } from '../../src/main/agents/activitySnapshots'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentMessage, AgentThread, AgentThreadDetail } from '../../src/shared/agents'
import * as detailMath from '../../src/shared/agentThreadDetail'
import { agentActivitySignature, applyAgentThreadDetailDelta, diffAgentThreadDetail } from '../../src/shared/agentThreadDetail'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeMessages(count: number): AgentMessage[] {
  return Array.from({ length: count }, (_, i): AgentMessage => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message body ${i} with realistic streaming paragraph content.`,
    createdAt: '2026-12-08T12:00:00.000Z',
  }))
}

function makeActivities(count: number): AgentActivity[] {
  return Array.from({ length: count }, (_, i): AgentActivity => ({
    id: `a-${i}`,
    turnId: `t-${Math.floor(i / 4)}`,
    sequence: i,
    kind: i % 5 === 0 ? 'file-change' : 'command',
    status: i === count - 1 ? 'running' : 'completed',
    title: `Step ${i}`,
    output: `line ${i}\n`,
    ...(i % 5 === 0 ? { changes: [{ path: `src/file-${i}.ts`, kind: 'edit', diff: '@@ -1 +1 @@\n-a\n+b' }] } : {}),
  }))
}

function makeDetail(messageCount: number, activityCount: number): AgentThreadDetail {
  const messages = makeMessages(messageCount)
  const activities = makeActivities(activityCount)
  Object.freeze(messages)
  immutableActivities(activities)
  return { threadId: 'thread-1', revision: 10, messages, activities }
}

describe('agentThreadDetail work-count guards', () => {
  it('applies streaming text and activity deltas without scanning earlier messages or copying frozen messages', () => {
    const rawMessages = makeMessages(500)
    let earlierIdReads = 0
    const trackedMessages = rawMessages.map((msg, index) => {
      if (index === rawMessages.length - 1) return msg
      return new Proxy(msg, {
        get(target, prop, receiver) {
          if (prop === 'id') earlierIdReads++
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    Object.freeze(trackedMessages)
    const activities = immutableActivities(makeActivities(1_000))
    const base: AgentThreadDetail = { threadId: 'thread-1', revision: 10, messages: trackedMessages, activities }

    // Streaming text append hits the newest message from the end without reading earlier message IDs.
    const textDelta = {
      threadId: 'thread-1',
      baseRevision: 10,
      revision: 11,
      messageDeltas: [{ id: 'm-499', appendText: ' next token' }],
      activityDeltas: [],
    }
    const afterText = applyAgentThreadDetailDelta(base, textDelta)
    const textEarlierReads = earlierIdReads
    expect(afterText).not.toBeNull()
    expect(textEarlierReads).toBe(0)
    expect(afterText!.messages[499]!.text).toContain(' next token')
    expect(afterText!.activities).toBe(activities)

    // Streaming command-output append reuses frozen base.messages by === identity and reads 0 message IDs.
    earlierIdReads = 0
    const activityDelta = {
      threadId: 'thread-1',
      baseRevision: 10,
      revision: 11,
      messageDeltas: [],
      activityDeltas: [{ id: 'a-999', appendOutput: 'more output\n' }],
    }
    const afterActivity = applyAgentThreadDetailDelta(base, activityDelta)
    const activityEarlierReads = earlierIdReads
    expect(afterActivity).not.toBeNull()
    expect(activityEarlierReads).toBe(0)
    expect(afterActivity!.messages).toBe(trackedMessages)
    expect(afterActivity!.activities![999]!.output).toContain('more output\n')
  })

  it('diffs same-reference messages and single-tail activity appends without scanning unchanged message IDs', () => {
    const rawMessages = makeMessages(500)
    let messageIdReads = 0
    const trackedMessages = rawMessages.map(msg => new Proxy(msg, {
      get(target, prop, receiver) {
        if (prop === 'id') messageIdReads++
        return Reflect.get(target, prop, receiver)
      },
    }))
    Object.freeze(trackedMessages)
    const baseActivities = immutableActivities(makeActivities(1_000))
    const base: AgentThreadDetail = { threadId: 'thread-1', revision: 10, messages: trackedMessages, activities: baseActivities }

    const nextActivities = [...baseActivities]
    nextActivities[999] = { ...baseActivities[999]!, output: `${baseActivities[999]!.output}chunk\n` }
    immutableActivities(nextActivities)

    const delta = diffAgentThreadDetail(base, { messages: trackedMessages, activities: nextActivities }, 11)
    const readsAfterDiff = messageIdReads
    expect(delta).not.toBeNull()
    expect(readsAfterDiff).toBe(0)
    expect(delta!.messageDeltas).toEqual([])
    expect(delta!.activityDeltas).toEqual([{ id: 'a-999', appendOutput: 'chunk\n' }])
  })

  it('reuses verified applied snapshots in DetailSends.detailUpdate without calling applyAgentThreadDetailDelta a second time', () => {
    let currentMessages = makeMessages(100)
    let currentActivities = immutableActivities(makeActivities(100))
    let rev = 1
    const thread = {
      id: 'thread-1',
      messages: currentMessages,
      activities: currentActivities,
    } as unknown as AgentThread
    const sends = new DetailSends({
      state: () => ({ host: { threads: [thread], projects: [], models: [], connected: true, busyThreadIds: [] } as unknown as ReturnType<ConstructorParameters<typeof DetailSends>[0]['state']>['host'] }),
      threadById: id => (id === 'thread-1' ? thread : undefined),
      paneActivities: () => currentActivities,
      presentedMessages: () => currentMessages,
      revision: () => rev,
      certifiedActivitySignature: () => agentActivitySignature,
      dependencies: { streamingPublishCost: true },
    })
    sends.threadDetail('thread-1')

    const applySpy = vi.spyOn(detailMath, 'applyAgentThreadDetailDelta')
    try {
      rev++
      const nextM = [...currentMessages]
      nextM[99] = { ...nextM[99]!, text: `${nextM[99]!.text} more` }
      currentMessages = nextM
      const textUpdate = sends.detailUpdate(thread, rev, currentActivities)

      rev++
      const nextA = [...currentActivities]
      nextA[99] = { ...nextA[99]!, output: `${nextA[99]!.output}more\n` }
      currentActivities = immutableActivities(nextA)
      let decorateCalled = 0
      const sendsWithSpy = new DetailSends({
        state: () => ({ host: { threads: [thread], projects: [], models: [], connected: true, busyThreadIds: [] } as unknown as ReturnType<ConstructorParameters<typeof DetailSends>[0]['state']>['host'] }),
        threadById: id => (id === 'thread-1' ? thread : undefined),
        paneActivities: () => currentActivities,
        presentedMessages: () => currentMessages,
        revision: () => rev,
        certifiedActivitySignature: () => agentActivitySignature,
        decorate: () => { decorateCalled++ },
        dependencies: { streamingPublishCost: true },
      })
      sendsWithSpy.threadDetail('thread-1')
      decorateCalled = 0
      const actUpdate = sends.detailUpdate(thread, rev, currentActivities)

      rev++
      const nextM2 = [...currentMessages]
      nextM2[99] = { ...nextM2[99]!, text: `${nextM2[99]!.text} again` }
      currentMessages = nextM2
      const appendOnlyUpdate = sendsWithSpy.detailUpdate(thread, rev, currentActivities)

      // DetailSends uses diffAgentThreadDetailWithApplied directly so no second external apply call occurs,
      // and append-only deltas skip decorateHost completely.
      const externalApplyCalls = applySpy.mock.calls.length
      expect(externalApplyCalls).toBe(0)
      expect(decorateCalled).toBe(0)
      expect(textUpdate).toMatchObject({ messageDeltas: [{ id: 'm-99', appendText: ' more' }], activityDeltas: [] })
      expect(actUpdate).toMatchObject({ messageDeltas: [], activityDeltas: [{ id: 'a-99', appendOutput: 'more\n' }] })
      expect(appendOnlyUpdate).toMatchObject({ messageDeltas: [{ id: 'm-99', appendText: ' again' }], activityDeltas: [] })
    } finally {
      applySpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks diffAgentThreadDetail, applyAgentThreadDetailDelta, DetailSends, and agentActivitySignature', () => {
    const RUNS = 7
    const base = makeDetail(500, 1_000)
    const textDelta = {
      threadId: 'thread-1',
      baseRevision: 10,
      revision: 11,
      messageDeltas: [{ id: 'm-499', appendText: ' token' }],
      activityDeltas: [],
    }
    const activityDelta = {
      threadId: 'thread-1',
      baseRevision: 10,
      revision: 11,
      messageDeltas: [],
      activityDeltas: [{ id: 'a-999', appendOutput: 'line\n' }],
    }
    const nextTextMessages = [...base.messages]
    nextTextMessages[499] = { ...base.messages[499]!, text: `${base.messages[499]!.text} token` }
    Object.freeze(nextTextMessages)

    const nextOutActivities = [...base.activities!]
    nextOutActivities[999] = { ...base.activities![999]!, output: `${base.activities![999]!.output}line\n` }
    immutableActivities(nextOutActivities)

    const sigPool: AgentActivity[] = [
      ...makeActivities(20),
      {
        id: 'sig-media',
        turnId: 't-media',
        sequence: 20,
        kind: 'command',
        status: 'completed',
        title: 'Capture',
        output: 'ok',
        media: [{ digest: 'abc123', mimeType: 'image/png', width: 100, height: 100, kind: 'image' } as unknown as NonNullable<AgentActivity['media']>[number]],
        cut: { output: 5000, diffs: [{ index: 0, bytes: 2048 }] },
        ownServer: { name: 'Sparks', model: 'DeepSeek', host: 'spark:8888', attempt: 1, attempts: 3 },
      },
    ]

    const measure = (fn: () => void): { median: number; min: number; max: number } => {
      fn()
      const samples: number[] = []
      for (let run = 0; run < RUNS; run++) {
        const start = performance.now()
        fn()
        samples.push(performance.now() - start)
      }
      return {
        median: round(median(samples), 2),
        min: round(Math.min(...samples), 2),
        max: round(Math.max(...samples), 2),
      }
    }

    const applyTextAppend500x2000Ms = measure(() => {
      for (let i = 0; i < 2_000; i++) {
        const result = applyAgentThreadDetailDelta(base, textDelta)
        if (!result) throw new Error('expected text delta apply')
      }
    })

    const applyActivityAppend500x2000Ms = measure(() => {
      for (let i = 0; i < 2_000; i++) {
        const result = applyAgentThreadDetailDelta(base, activityDelta)
        if (!result) throw new Error('expected activity delta apply')
      }
    })

    const diffTextAppend500x1000Ms = measure(() => {
      for (let i = 0; i < 1_000; i++) {
        const result = diffAgentThreadDetail(base, { messages: nextTextMessages, activities: base.activities }, 11)
        if (!result) throw new Error('expected text delta diff')
      }
    })

    const diffActivityAppend500x1000Ms = measure(() => {
      for (let i = 0; i < 1_000; i++) {
        const result = diffAgentThreadDetail(base, { messages: base.messages, activities: nextOutActivities }, 11)
        if (!result) throw new Error('expected activity delta diff')
      }
    })

    const detailSendsStream500x400Ms = measure(() => {
      let currentMessages = makeMessages(500)
      let currentActivities = immutableActivities(makeActivities(1_000))
      let rev = 1
      const thread = {
        id: 'thread-1',
        messages: currentMessages,
        activities: currentActivities,
      } as unknown as AgentThread
      const sends = new DetailSends({
        state: () => ({ host: { threads: [thread], projects: [], models: [], connected: true, busyThreadIds: [] } as unknown as ReturnType<ConstructorParameters<typeof DetailSends>[0]['state']>['host'] }),
        threadById: id => (id === 'thread-1' ? thread : undefined),
        paneActivities: () => currentActivities,
        presentedMessages: () => currentMessages,
        revision: () => rev,
        certifiedActivitySignature: () => agentActivitySignature,
        dependencies: { streamingPublishCost: true },
      })
      sends.threadDetail('thread-1')
      for (let i = 0; i < 200; i++) {
        rev++
        const nextM = [...currentMessages]
        nextM[499] = { ...nextM[499]!, text: `${nextM[499]!.text} w` }
        currentMessages = nextM
        const u1 = sends.detailUpdate(thread, rev, currentActivities)
        if (!u1) throw new Error('expected text update')

        rev++
        const nextA = [...currentActivities]
        nextA[999] = { ...nextA[999]!, output: `${nextA[999]!.output}o` }
        currentActivities = immutableActivities(nextA)
        const u2 = sends.detailUpdate(thread, rev, currentActivities)
        if (!u2) throw new Error('expected activity update')
      }
    })

    const activitySignatureX20kMs = measure(() => {
      let sink = 0
      for (let i = 0; i < 20_000; i++) {
        sink += agentActivitySignature(sigPool[i % sigPool.length]!).length
      }
      if (sink === 0) throw new Error('unreachable')
    })

    console.info(`AGENT-THREAD-DETAIL-BENCH ${JSON.stringify({
      runs: RUNS,
      applyTextAppend500x2000Ms,
      applyActivityAppend500x2000Ms,
      diffTextAppend500x1000Ms,
      diffActivityAppend500x1000Ms,
      detailSendsStream500x400Ms,
      activitySignatureX20kMs,
    })}`)
  })
})
