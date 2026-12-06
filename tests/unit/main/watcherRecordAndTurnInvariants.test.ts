// @vitest-environment node
/**
 * Counterexample regressions and finite-state invariant checks for Watcher record boundedness and turn authority (Slice #2):
 * 1. `participant.promptCount` stays within `[0, WATCHER_PROMPTS_PER_THREAD]` across admission, refunds, and late-echo acceptance,
 *    never throwing `ZodError` from `watcherRecordSchema.parse`.
 * 2. `executeOperation('stop')` validates `guardOperation` and interrupt preconditions inside `watcherRecords.update` before
 *    mutating generations, failing pre-stop queued ops, noting `stoppedTurns`, stopping swarms, and cancelling pre-stop queues;
 *    concurrent sends admitted while `interrupt` is in flight keep the post-stop generation and `resumeAfterTurnId`; `interruptThread`
 *    handles unstarted Watcher threads (`nativeSessionStarted === false`), defers delegation/coordination hooks until validated,
 *    and preserves its own error result; and `checkStopTurn` pins admission-time `mayStopUserTurn` (honoring user steers into
 *    news turns while blocking pre-ack, pre-echo, and post-echo wake-up turns).
 * 3. `dispatchAborted` (synchronously before settlement persistence) and `wakeUpSettled(..., 'failed' | 'withdrawn')` clear
 *    `told.sentHead`, while `endToldTurns()` closes completed told turns even when unrelated news is queued, and unsent told events
 *    survive idle gaps, restarts, and reconnect-driven redelivery.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WatcherService } from '../../../src/main/agents/watcher'
import type { AgentControl } from '../../../src/main/agents/control'
import type { WorkspaceHost } from '../../../src/main/agents/workspace'
import { EMPTY_AGENT_HOST, type AgentCommand, type AgentDelivery, type AgentHostSnapshot, type AgentThread } from '../../../src/shared/agents'
import { emptyWatcherRecord, WATCHER_PROMPTS_PER_THREAD, watcherRecordSchema, type WatcherOperation, type WatcherRecord } from '../../../src/shared/watcher'
import type { WatcherRemoteHosts } from '../../../src/shared/watcherHost'
import type { WatcherEvent, WatcherNews } from '../../../src/shared/watcherNews'
import { agentControlFixture } from '../../fixtures/agentControlFixture'
import { FakeProviderHost } from '../../fixtures/fakeProviderHost'
import { deferred } from '../../fixtures/deferred'

const HOST = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'
const AT = '2026-12-06T00:00:00.000Z'
const DIGEST = 'a'.repeat(64)

const roots: string[] = []
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !root.includes('sotto-watcher-inv-')) throw new Error('Unexpected test directory')
    await rm(root, { recursive: true, force: true })
  }
})

function makeThread(id: string, patch: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    projectId: 'project',
    providerId: 'codex',
    title: id,
    modelId: 'codex:model',
    status: 'idle',
    runtimeMode: 'approval-required',
    messages: [],
    requests: [],
    ...patch,
  }
}

function makeOperation(patch: Partial<WatcherOperation> & Pick<WatcherOperation, 'id' | 'requestId' | 'action' | 'target'>): WatcherOperation {
  return {
    retryKey: randomUUID(),
    digest: DIGEST,
    generation: 0,
    anchorMessageId: 'u-root',
    deliveryState: 'queued',
    createdAt: AT,
    updatedAt: AT,
    receiptId: randomUUID(),
    cardId: randomUUID(),
    ...patch,
  }
}

function expectPromptCountBounded(record: WatcherRecord): void {
  const count = record.requests[0]!.participants[0]!.promptCount
  expect(count).toBeGreaterThanOrEqual(0)
  expect(count).toBeLessThanOrEqual(WATCHER_PROMPTS_PER_THREAD)
  expect(watcherRecordSchema.safeParse(record).success).toBe(true)
}

function addQueuedSend(record: WatcherRecord, requestId: string, target: { hostId: string; threadId: string }, generation: number): string {
  const id = randomUUID()
  record.operations.push(makeOperation({
    id,
    requestId,
    action: 'send',
    target,
    generation,
    deliveryState: 'queued',
    draftId: randomUUID(),
    messageId: 'msg-send',
    delivery: 'queue',
  }))
  return id
}

function createHarness(options: {
  directory?: string
  historyEnabled?: boolean
  record?: WatcherRecord
  watcherMessages?: AgentThread['messages']
  workerThread?: AgentThread
  remote?: WatcherRemoteHosts
  beforeCommandGuard?: ((command: AgentCommand) => Promise<void> | void) | undefined
} = {}) {
  const watcherTarget = { hostId: HOST, threadId: 'watcher' }
  const requestId = '33333333-3333-4333-8333-333333333333'
  const recordRef: { current: WatcherRecord } = { current: options.record ? structuredClone(options.record) : emptyWatcherRecord() }
  if (!options.record) {
    recordRef.current.current = {
      target: watcherTarget,
      projectId: 'project',
      provider: 'codex',
      creationOperationId: '44444444-4444-4444-8444-444444444444',
      createdAt: AT,
    }
    recordRef.current.requests = [{
      id: requestId,
      watcher: watcherTarget,
      rootUserMessageId: 'u-root',
      state: 'active',
      createdAt: AT,
      closedAt: null,
      participants: [],
    }]
  }

  const watcherThread = makeThread('watcher', {
    kind: 'watcher',
    messages: options.watcherMessages ?? [{ id: 'u-root', role: 'user', text: 'Coordinate this.', createdAt: AT }],
  })
  const workerThread = options.workerThread ?? makeThread('worker-1', {
    messages: [{ id: 'w-1', role: 'user', text: 'Start work.', createdAt: AT }],
  })
  const snapshot: AgentHostSnapshot = {
    ...EMPTY_AGENT_HOST,
    hostId: HOST,
    connected: true,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, reconcile: true, observe: true, interrupt: true },
    providers: [{ id: 'codex', name: 'Codex', connection: 'connected', version: '1', capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, reconcile: true, observe: true, interrupt: true } }],
    models: [{ id: 'codex:model', provider: 'Codex', providerId: 'codex', name: 'Codex', ready: true, reasoningEfforts: [], runtimeModes: ['approval-required', 'full-access'] }],
    projects: [{ id: 'project', title: 'Project', path: 'C:\\synthetic\\project' }],
    threads: [watcherThread, workerThread],
  }

  const commands: AgentCommand[] = []
  const deliveries: AgentDelivery[] = []
  const deliveredNews: WatcherNews[] = []
  const subscribers = new Set<() => void>()
  const cancelWatcherQueue = vi.fn(async () => undefined)
  const stopSwarm = vi.fn()
  const deliverWakeUp = vi.fn(async (_threadId: string, news: WatcherNews) => {
    deliveredNews.push(news)
    return true
  })
  let wakeUpTurnActive = false
  let wakeUpQueued = false

  const update = (change: (next: WatcherRecord) => void, draft?: { record: WatcherRecord }): void => {
    const next = draft?.record ?? structuredClone(recordRef.current)
    change(next)
    recordRef.current = watcherRecordSchema.parse(next)
  }

  const control = {
    watcherRecords: {
      copy: () => structuredClone(recordRef.current),
      view: () => recordRef.current,
      draft: () => ({ record: structuredClone(recordRef.current) }),
      mutate: update,
      update: async (change: (next: WatcherRecord) => void) => update(change),
      needsPruning: () => false,
    },
    hostId: () => HOST,
    configuration: () => ({ newThreadRuntimeMode: 'approval-required' as const }),
    watcherSnapshot: () => snapshot,
    hostThreadsOf: () => undefined,
    delegationBriefsRevision: () => 0,
    shell: () => ({ host: snapshot }),
    hostView: () => snapshot,
    useWatcher: () => () => undefined,
    subscribe: (listener: () => void) => { subscribers.add(listener); return () => subscribers.delete(listener) },
    commandFromWatcher: async (command: AgentCommand, origin: { guard: () => void }) => {
      await options.beforeCommandGuard?.(command)
      origin.guard()
      commands.push(command)
      return { host: snapshot }
    },
    hasPendingThreadWork: () => false,
    pendingThreadWorkReason: () => undefined,
    unconfirmedSendCanBeSetAside: () => false,
    watcherCommandOutstanding: () => false,
    delegationMessage: () => false,
    watcherWakeUpTurn: () => wakeUpTurnActive,
    watcherWakeUpQueued: () => wakeUpQueued,
    watcherFollowupSending: () => false,
    canDeliverWatcherNews: () => snapshot.providers?.some(provider => provider.id === 'codex' && provider.connection === 'connected') === true,
    deliverWakeUp,
    pruneWatcherWakeUps: async () => undefined,
    knownUserMessages: () => new Set<string>(),
    restoredWatcherEvents: () => [],
    hasWatcherQueue: () => false,
    watcherQueuedSendHeld: () => false,
    queueAwaitsReview: () => false,
    unconfirmedDirectSend: () => false,
    scheduledRestart: () => undefined,
    failureReason: () => undefined,
    cancelWatcherQueue,
    refreshWatcherObservation: () => undefined,
    watcherSendRecords: () => ({ deliveries, followups: [] }),
  } as unknown as AgentControl

  const service = new WatcherService({
    directory: options.directory ?? '',
    control,
    host: { watcherCreationPhase: () => undefined } as unknown as WorkspaceHost,
    historyEnabled: () => options.historyEnabled ?? false,
    swarms: {
      admission: { view: () => undefined, join: () => 'running', leave: () => undefined } as never,
      service: () => ({ cancelQueued: () => false, stopSwarm, swarmForThread: () => undefined, swarmOutcome: () => undefined, canSettle: () => true }) as never,
      ceiling: () => 4,
    },
  })
  if (options.remote) service.useRemoteHosts(options.remote)
  cleanups.push(() => service.close())

  return {
    service,
    control,
    recordRef,
    update,
    requestId,
    watcherTarget,
    watcherThread,
    workerThread,
    snapshot,
    commands,
    deliveries,
    deliveredNews,
    deliverWakeUp,
    cancelWatcherQueue,
    stopSwarm,
    setWakeUpTurnActive: (active: boolean) => { wakeUpTurnActive = active },
    setWakeUpQueued: (queued: boolean) => { wakeUpQueued = queued },
    notifyControl: () => { for (const listener of subscribers) listener() },
  }
}

describe('Watcher record boundedness and turn authority invariants (Slice #2)', () => {
  it('clamps participant.promptCount on late-echo acceptance after refund without ZodError crash loop', () => {
    const h = createHarness()
    const target = { hostId: HOST, threadId: h.workerThread.id }
    const opId = randomUUID()
    const draftId = randomUUID()
    const refundedOp = makeOperation({
      id: opId,
      requestId: h.requestId,
      action: 'send',
      target,
      deliveryState: 'failed',
      refusalCode: 'PROVIDER_UNAVAILABLE',
      promptRefunded: true,
      draftId,
      messageId: 'msg-echoed-1',
      delivery: 'now',
    })

    h.update(record => {
      record.requests[0]!.participants.push({
        requestId: h.requestId,
        target,
        startedBy: 'watcher',
        generation: 0,
        state: 'participating',
        promptCount: WATCHER_PROMPTS_PER_THREAD,
        lastUserMessageId: 'w-1',
      })
      record.operations.push(refundedOp)
    })

    h.deliveries.push({
      threadId: h.workerThread.id,
      draftId,
      commandId: randomUUID(),
      messageId: 'msg-echoed-1',
      status: 'accepted',
      createdAt: AT,
      updatedAt: AT,
    })

    expect(() => h.service.observe(h.snapshot, new Set())).not.toThrow()
    expect(() => h.service.observe(h.snapshot, new Set())).not.toThrow()

    const saved = h.recordRef.current
    const savedOp = saved.operations.find(item => item.id === opId)!
    expect(savedOp.deliveryState).toBe('accepted')
    expect(savedOp.promptRefunded).toBeUndefined()
    expect(saved.requests[0]!.participants[0]!.promptCount).toBe(WATCHER_PROMPTS_PER_THREAD)
    expectPromptCountBounded(saved)
  })

  it('preserves 0 <= promptCount <= WATCHER_PROMPTS_PER_THREAD across all refund and acceptance transitions', () => {
    const h = createHarness()
    const internal = h.service as unknown as {
      recordAccepted(record: WatcherRecord, operation: WatcherOperation): void
      refundPrompt(record: WatcherRecord, operation: WatcherOperation, code: 'PROVIDER_UNAVAILABLE'): void
    }
    const target = { hostId: HOST, threadId: h.workerThread.id }
    for (let initial = 0; initial <= WATCHER_PROMPTS_PER_THREAD; initial++) {
      for (const refunded of [false, true]) {
        const record = structuredClone(h.recordRef.current)
        const op = makeOperation({
          id: randomUUID(),
          requestId: h.requestId,
          action: 'send',
          target,
          deliveryState: refunded ? 'failed' : 'queued',
          ...(refunded ? { promptRefunded: true, refusalCode: 'PROVIDER_UNAVAILABLE' as const } : {}),
        })
        record.requests[0]!.participants = [{
          requestId: h.requestId,
          target,
          startedBy: 'watcher',
          generation: 0,
          state: 'participating',
          promptCount: initial,
          lastUserMessageId: 'w-1',
        }]
        record.operations = [op]

        internal.recordAccepted(record, op)
        expect(record.requests[0]!.participants[0]!.promptCount).toBe(
          refunded ? Math.min(WATCHER_PROMPTS_PER_THREAD, initial + 1) : initial,
        )
        expectPromptCountBounded(record)

        const afterAccept = record.requests[0]!.participants[0]!.promptCount
        internal.refundPrompt(record, op, 'PROVIDER_UNAVAILABLE')
        expect(record.requests[0]!.participants[0]!.promptCount).toBe(Math.max(0, afterAccept - 1))
        expectPromptCountBounded(record)
      }
    }
  })

  it('keeps refused stop_thread atomic before the record lock, guards dispatch after the lock, and records plain interrupt errors as failed', async () => {
    for (const stage of ['stopQueuedCheck', 'recordLock', 'commandFromWatcher', 'plainError'] as const) {
      const target = { hostId: HOST, threadId: 'worker-1' }
      let queuedSendId = ''
      const triggerTakeover = (recordRef: { current: WatcherRecord }, generation: number) => {
        const next = structuredClone(recordRef.current)
        next.watches![0]!.generation = generation
        next.watches![0]!.pausedByUserMessageId = 'u-takeover'
        next.requests[0]!.participants[0]!.generation = generation
        next.requests[0]!.participants[0]!.state = 'taken-over'
        next.requests[0]!.participants[0]!.takeover = { at: AT, reason: 'native-user-send' }
        recordRef.current = watcherRecordSchema.parse(next)
      }

      const h = createHarness({
        workerThread: makeThread('worker-1', {
          status: 'running',
          lastTurn: { id: 'turn-running', status: 'running' },
          messages: [{ id: 'w-1', role: 'user', text: 'Start work.', createdAt: AT }],
        }),
        beforeCommandGuard: stage === 'commandFromWatcher' ? () => {
          triggerTakeover(h.recordRef, 3)
        } : undefined,
      })
      if (stage === 'plainError') {
        vi.spyOn(h.control, 'commandFromWatcher').mockResolvedValueOnce({
          host: h.snapshot,
          error: 'Provider interrupt timed out.',
        } as Awaited<ReturnType<AgentControl['commandFromWatcher']>>)
      }
      h.update(record => {
        record.watches = [{ id: randomUUID(), target, generation: 1, createdAt: AT }]
        record.requests[0]!.participants.push({
          requestId: h.requestId,
          target,
          startedBy: 'watcher',
          generation: 1,
          state: 'participating',
          promptCount: 1,
          lastUserMessageId: 'w-1',
        })
        record.operations.push(makeOperation({
          id: randomUUID(),
          requestId: h.requestId,
          action: 'send',
          target,
          generation: 1,
          deliveryState: 'accepted',
          draftId: randomUUID(),
          messageId: 'w-1',
          delivery: 'now',
        }))
        queuedSendId = addQueuedSend(record, h.requestId, target, 1)
      })

      if (stage === 'stopQueuedCheck') {
        vi.spyOn(h.service as unknown as { stopQueuedCheck: () => Promise<boolean> }, 'stopQueuedCheck').mockImplementation(async () => {
          triggerTakeover(h.recordRef, 2)
          return false
        })
      } else if (stage === 'recordLock') {
        const originalUpdate = h.control.watcherRecords.update
        let calls = 0
        vi.spyOn(h.control.watcherRecords, 'update').mockImplementation(async change => {
          calls++
          if (calls === 2) triggerTakeover(h.recordRef, 2)
          return originalUpdate(change)
        })
      }

      const res = await h.service.invoke('watcher', 'stop_thread', {
        requestId: h.requestId,
        retryKey: randomUUID(),
        target,
      })

      if (stage === 'stopQueuedCheck' || stage === 'recordLock') {
        expect(res, `${stage}: ${JSON.stringify(res)}`).toMatchObject({ status: 'refused', code: 'THREAD_TAKEN_OVER' })
        expect(h.stopSwarm).not.toHaveBeenCalled()
        expect(h.cancelWatcherQueue).not.toHaveBeenCalled()
        expect(h.commands).toEqual([])
        expect(h.service.stoppedTurn('worker-1')).toBeUndefined()
        expect(h.recordRef.current.watches![0]!.generation).toBe(2)
        expect(h.recordRef.current.requests[0]!.participants[0]!.generation).toBe(2)
        expect(h.recordRef.current.operations.find(item => item.id === queuedSendId)?.deliveryState).toBe('queued')
      } else if (stage === 'commandFromWatcher') {
        expect(res, `${stage}: ${JSON.stringify(res)}`).toMatchObject({ status: 'refused', code: 'THREAD_TAKEN_OVER' })
        expect(h.commands).toEqual([])
        expect(h.recordRef.current.watches![0]!.generation).toBe(3)
      } else {
        expect(res, `${stage}: ${JSON.stringify(res)}`).toMatchObject({
          status: 'refused',
          code: 'PROVIDER_UNAVAILABLE',
          receipt: { deliveryState: 'failed' },
        })
      }
    }
  })

  it('keeps a send_to_thread admitted during a deferred stop interrupt queued at the post-stop generation with stoppedTurn intact (SBB-3009-L2)', async () => {
    const target = { hostId: HOST, threadId: 'worker-1' }
    const watchId = randomUUID()
    const interruptEntered = deferred<void>()
    const releaseInterrupt = deferred<void>()
    const h = createHarness({
      workerThread: makeThread('worker-1', {
        status: 'running',
        lastTurn: { id: 'turn-running', status: 'running' },
        messages: [{ id: 'w-1', role: 'user', text: 'Start work.', createdAt: AT }],
      }),
      beforeCommandGuard: async command => {
        if (command.type === 'interrupt') {
          interruptEntered.resolve()
          await releaseInterrupt.promise
        }
      },
    })
    let preStopQueuedId = ''
    h.update(record => {
      record.watches = [{ id: watchId, target, generation: 1, createdAt: AT }]
      record.requests[0]!.participants.push({
        requestId: h.requestId,
        target,
        startedBy: 'watcher',
        generation: 1,
        state: 'participating',
        promptCount: 1,
        lastUserMessageId: 'w-1',
      })
      record.operations.push(makeOperation({
        id: randomUUID(),
        requestId: h.requestId,
        action: 'send',
        target,
        standingWatchId: watchId,
        generation: 1,
        deliveryState: 'accepted',
        draftId: randomUUID(),
        messageId: 'w-1',
        delivery: 'now',
      }))
      preStopQueuedId = addQueuedSend(record, h.requestId, target, 1)
    })

    const stopPromise = h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })
    await interruptEntered.promise

    // Pre-stop fence and stoppedTurn are live before interrupt finishes.
    expect(h.service.stoppedTurn('worker-1')).toBe('turn-running')
    expect(h.recordRef.current.watches![0]!.generation).toBe(2)
    expect(h.recordRef.current.operations.find(item => item.id === preStopQueuedId)).toMatchObject({
      deliveryState: 'failed',
      refusalCode: 'REQUEST_NOT_ACTIVE',
    })

    // A send admitted while interrupt is in flight gets queued behind the stopping turn at generation 2.
    const postStopSend = await h.service.invoke('watcher', 'send_to_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
      text: 'Follow up right after the stopped turn.',
      delivery: 'now',
    }) as { status: string; receipt?: { operationId: string } }
    expect(postStopSend).toMatchObject({ status: 'ok' })
    const postStopOpId = postStopSend.receipt!.operationId
    expect(h.commands).toContainEqual(expect.objectContaining({ type: 'queue-followup', threadId: 'worker-1' }))
    expect(h.recordRef.current.operations.find(item => item.id === postStopOpId)).toMatchObject({
      generation: 2,
      delivery: 'queue',
    })

    releaseInterrupt.resolve()
    const stopResult = await stopPromise
    expect(stopResult).toMatchObject({ status: 'ok', stopRequested: true, receipt: { deliveryState: 'accepted' } })

    // Pre-stop operation was cancelled; post-stop send was NEVER cancelled or failed by the stop.
    expect(h.cancelWatcherQueue).toHaveBeenCalledTimes(1)
    const cancelledIds = (h.cancelWatcherQueue.mock.calls[0] as unknown as [ReadonlySet<string>])[0]
    expect(cancelledIds.has(preStopQueuedId)).toBe(true)
    expect(cancelledIds.has(postStopOpId)).toBe(false)
    expect(h.recordRef.current.operations.find(item => item.id === postStopOpId)?.deliveryState).not.toBe('failed')
    expect(() => h.service.guardOperation(postStopOpId)).not.toThrow()
  })

  it('handles unstarted Watcher interrupts, deferred hooks, and explicit error isolation in AgentControl.interruptThread (SBB-3009-L1)', async () => {
    const host = new FakeProviderHost()
    const fixture = await agentControlFixture({ host, credentialOptions: { mode: 'unavailable' } })
    cleanups.push(() => fixture.dispose())
    await fixture.control.start()
    await fixture.control.command({ type: 'connect' })

    const delegationUserCommand = vi.fn()
    const coordinationUserCommand = vi.fn()
    fixture.control.useWatcher({
      observe: () => undefined,
      userCommand: () => undefined,
      beforeDispatch: () => undefined,
      dispatched: () => undefined,
      guardOperation: () => undefined,
      preserveUserQueue: () => false,
    } as never)
    fixture.control.useDelegation({
      userCommand: delegationUserCommand,
      guardFor: () => undefined,
      observe: () => undefined,
      observedThreadIds: () => [],
      wakeUpSettled: () => undefined,
    } as never)
    fixture.control.useCoordination({
      userCommand: coordinationUserCommand,
      guardFor: () => undefined,
      observe: () => undefined,
      observedThreadIds: () => [],
    } as never)

    const thread = fixture.control.shell().host.threads[0]!
    const liveThread = (fixture.control as unknown as { state: { host: { threads: AgentThread[] } } }).state.host.threads[0]!
    const executeSpy = vi.spyOn(host, 'execute')

    // 1. Refused Watcher stop inside interruptThread notifies neither delegation nor coordination hooks.
    let guardCalls = 0
    const refused = await fixture.control.commandFromWatcher(
      { type: 'interrupt', threadId: thread.id },
      { operationId: randomUUID(), guard: () => { if (++guardCalls > 1) throw new Error('Watcher stop refused.') } },
    )
    expect(refused.error).toBe('Watcher stop refused.')
    expect(delegationUserCommand).not.toHaveBeenCalled()
    expect(coordinationUserCommand).not.toHaveBeenCalled()

    // 2. Unstarted thread (nativeSessionStarted === false) succeeds for Watcher without invoking provider interrupt, while notifying both hooks.
    liveThread.nativeSessionStarted = false
    const unstarted = await fixture.control.commandFromWatcher(
      { type: 'interrupt', threadId: thread.id },
      { operationId: randomUUID(), guard: () => undefined },
    )
    expect(unstarted.error).toBeNull()
    expect(executeSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'interrupt' }))
    expect(delegationUserCommand).toHaveBeenCalledTimes(1)
    expect(coordinationUserCommand).toHaveBeenCalledTimes(1)

    // 2b. Non-Watcher coordinator origin (no operationId, e.g. delegation/Council/automation) on an unstarted thread still invokes provider interrupt.
    const nonWatcherUnstarted = await fixture.control.commandFromDelegation(
      { type: 'interrupt', threadId: thread.id },
      () => undefined,
    )
    expect(nonWatcherUnstarted.error).toBeNull()
    expect(executeSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'interrupt', threadId: thread.id }))

    // 2c. A Watcher queue-followup admitted while stoppedTurn reports the interrupting turn stores resumeAfterTurnId in followupStore.
    const runningThread = (fixture.control as unknown as { state: { host: { threads: AgentThread[] } } }).state.host.threads[0]!
    runningThread.nativeSessionStarted = true
    runningThread.status = 'running'
    runningThread.lastTurn = { id: 'turn-stopping', status: 'running' }
    fixture.control.useWatcher({
      observe: () => undefined,
      userCommand: () => undefined,
      beforeDispatch: () => undefined,
      dispatched: () => undefined,
      guardOperation: () => undefined,
      preserveUserQueue: () => false,
      stoppedTurn: (id: string) => (id === thread.id ? 'turn-stopping' : undefined),
    } as never)
    const followDraft = randomUUID()
    const queued = await fixture.control.commandFromWatcher(
      { type: 'queue-followup', threadId: thread.id, draftId: followDraft, text: 'Continue after stop.' },
      { operationId: randomUUID(), guard: () => undefined },
    )
    expect(queued.error).toBeNull()
    const queuedEntry = (fixture.control as unknown as { followupStore: { peek(): { items: Array<{ draftId: string; resumeAfterTurnId?: string }> } } })
      .followupStore.peek().items.find(item => item.draftId === followDraft)
    expect(queuedEntry?.resumeAfterTurnId).toBe('turn-stopping')
    runningThread.status = 'idle'
    runningThread.lastTurn = { id: 'turn-stopping', status: 'interrupted' }

    // 3. Explicit error preservation: a failed interrupt returns its own error even if another command clears state.error during finishTurn.
    liveThread.nativeSessionStarted = true
    const controlInternal = fixture.control as unknown as {
      finishTurn(turn: unknown, failure?: string): Promise<void>
      setCommandError(error: unknown, message: string | null): void
    }
    const realFinishTurn = controlInternal.finishTurn.bind(fixture.control)
    vi.spyOn(controlInternal, 'finishTurn').mockImplementationOnce(async (turn, failure) => {
      controlInternal.setCommandError(undefined, null)
      return realFinishTurn(turn, failure)
    })
    let failGuardCalls = 0
    const failedInterrupt = await fixture.control.commandFromWatcher(
      { type: 'interrupt', threadId: thread.id },
      { operationId: randomUUID(), guard: () => { if (++failGuardCalls > 1) throw new Error('Explicit interrupt refusal.') } },
    )
    expect(failedInterrupt.error).toBe('Explicit interrupt refusal.')

    // 4. Error isolation: a succeeded interrupt returns error: null even if an unrelated command sets state.error during finishTurn.
    vi.spyOn(controlInternal, 'finishTurn').mockImplementationOnce(async (turn, failure) => {
      controlInternal.setCommandError(new Error('Unrelated banner.'), 'Unrelated banner.')
      return realFinishTurn(turn, failure)
    })
    const okInterrupt = await fixture.control.commandFromWatcher(
      { type: 'interrupt', threadId: thread.id },
      { operationId: randomUUID(), guard: () => undefined },
    )
    expect(okInterrupt.error).toBeNull()
  })

  it('prevents a news-turn stop_thread from interrupting a human turn that starts before local dispatch, even if a user continuation arrives during connection wait or before dispatch', async () => {
    for (const waitHook of ['waitForLocalTargetConnected', 'stopQueuedCheck'] as const) {
      const h = createHarness({
        watcherMessages: [
          { id: 'u-root', role: 'user', text: 'Coordinate this.', createdAt: AT },
          { id: 'wake-1', role: 'user', text: 'Watcher news: worker finished.', createdAt: AT },
        ],
        workerThread: makeThread('worker-1', {
          status: 'idle',
          messages: [{ id: 'u-human-turn', role: 'user', text: 'I am working here.', createdAt: AT }],
        }),
      })
      const target = { hostId: HOST, threadId: h.workerThread.id }
      let queuedSendId = ''
      h.update(record => {
        record.requests[0]!.participants.push({
          requestId: h.requestId,
          target,
          startedBy: 'watcher',
          generation: 0,
          state: 'participating',
          promptCount: 1,
          lastUserMessageId: 'u-human-turn',
        })
        queuedSendId = addQueuedSend(record, h.requestId, target, 0)
      })

      // Both a human turn in the worker AND a user continuation on the same request arrive while waiting.
      // Because `askedNow` is pinned at invocation time, the news-turn stop must refuse cleanly.
      vi.spyOn(h.service as unknown as Record<typeof waitHook, () => Promise<unknown>>, waitHook).mockImplementation(async () => {
        h.workerThread.status = 'running'
        h.watcherThread.messages = [
          ...h.watcherThread.messages,
          { id: 'u-continuation', role: 'user', text: 'Continuation on same request.', createdAt: AT },
        ]
        h.update(record => {
          record.requests[0]!.userFollowups = [{ draftId: randomUUID(), messageId: 'u-continuation' }]
        })
        return false
      })

      const res = await h.service.invoke('watcher', 'stop_thread', {
        requestId: h.requestId,
        retryKey: randomUUID(),
        target,
      })

      expect(res, `${waitHook}: ${JSON.stringify(res)}`).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: true, message: expect.stringContaining('Nothing was stopped.') })
      expect(h.stopSwarm).not.toHaveBeenCalled()
      expect(h.cancelWatcherQueue).not.toHaveBeenCalled()
      expect(h.commands).toEqual([])
      expect(h.recordRef.current.requests[0]!.participants[0]!.generation).toBe(0)
      expect(h.recordRef.current.operations.find(item => item.id === queuedSendId)?.deliveryState).toBe('queued')
    }
  })

  it('prevents a news-turn stop_thread from interrupting a human turn that starts before remote dispatch', async () => {
    const remoteTarget = { hostId: REMOTE, threadId: 'remote-worker' }
    const remoteThread = makeThread('remote-worker', {
      hostId: REMOTE,
      messages: [{ id: 'rw-1', role: 'user', text: 'Watcher started.', createdAt: AT }],
    })
    const remoteSnapshot: AgentHostSnapshot = {
      ...EMPTY_AGENT_HOST,
      hostId: REMOTE,
      connected: true,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, threads: true, submit: true, reconcile: true, observe: true, interrupt: true },
      providers: [{ id: 'codex', name: 'Codex', connection: 'connected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }],
      models: [{ id: 'codex:model', provider: 'Codex', providerId: 'codex', name: 'Codex', ready: true, reasoningEfforts: [], runtimeModes: ['approval-required', 'full-access'] }],
      projects: [{ id: 'remote-project', title: 'Remote', path: '/srv/remote' }],
      threads: [remoteThread],
    }
    const remoteControl = vi.fn()
    const remote: WatcherRemoteHosts = {
      hosts: () => [{
        hostId: REMOTE, name: 'forge', connected: true, reads: true, control: true,
        standingWatch: true, workSettled: true, outcomes: true, permissionCeiling: 'full-access',
      }],
      snapshot: hostId => hostId === REMOTE ? remoteSnapshot : undefined,
      control: remoteControl,
      read: async () => ({ status: 'refused', code: 'PROVIDER_UNAVAILABLE', message: 'unused', retryable: false }),
      subscribe: () => () => undefined,
    }
    const h = createHarness({
      watcherMessages: [
        { id: 'u-root', role: 'user', text: 'Coordinate this.', createdAt: AT },
        { id: 'wake-1', role: 'user', text: 'Watcher news: remote update.', createdAt: AT },
      ],
      remote,
    })
    h.update(record => {
      record.requests[0]!.participants.push({
        requestId: h.requestId,
        target: remoteTarget,
        startedBy: 'watcher',
        generation: 0,
        state: 'participating',
        promptCount: 1,
        lastUserMessageId: 'rw-1',
      })
    })

    let remoteWaits = 0
    vi.spyOn(h.service as unknown as { waitForRemoteConnected: () => Promise<void> }, 'waitForRemoteConnected').mockImplementation(async () => {
      remoteWaits++
      if (remoteWaits === 2) {
        remoteThread.status = 'running'
        remoteThread.messages = [
          ...remoteThread.messages,
          { id: 'u-remote-human', role: 'user', text: 'User typing on forge.', createdAt: AT },
        ]
      }
    })

    const res = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target: remoteTarget,
    })

    expect(res, JSON.stringify(res)).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: true, message: expect.stringContaining('Nothing was stopped.') })
    expect(remoteControl).not.toHaveBeenCalled()
  })

  it('refuses pre-ack and pre-echo wake-up turns while allowing explicit user turns and user steers into news turns', async () => {
    const h = createHarness({
      watcherMessages: [{ id: 'u-root', role: 'user', text: 'Stop that worker now.', createdAt: AT }],
      workerThread: makeThread('worker-1', {
        status: 'running',
        messages: [{ id: 'u-human', role: 'user', text: 'Manual prompt.', createdAt: AT }],
      }),
    })
    const target = { hostId: HOST, threadId: h.workerThread.id }
    h.update(record => {
      record.requests[0]!.participants.push({
        requestId: h.requestId,
        target,
        startedBy: 'watcher',
        generation: 0,
        state: 'participating',
        promptCount: 1,
        lastUserMessageId: 'u-human',
      })
    })

    // 1. Pre-acknowledgement wake-up turn (`watcherWakeUpTurn` true before `dispatched()` returns) refuses.
    h.setWakeUpTurnActive(true)
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])

    // 2. A user steer into that running news turn restores stop authority while Watcher is running that turn.
    const internal = h.service as unknown as {
      lastSteer: { readonly threadId: string; readonly requestId: string; readonly messageId: string; readonly headBefore: string | null } | undefined
    }
    h.watcherThread.status = 'running'
    internal.lastSteer = { threadId: 'watcher', requestId: h.requestId, messageId: 'u-steer', headBefore: 'u-root' }
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'ok', stopRequested: true })
    expect(h.commands).toEqual([{ type: 'interrupt', threadId: 'worker-1' }])
    h.commands.length = 0

    // 2a. A second user steer into the same running news turn retains stop authority (both if aborted before dispatch and after its echo becomes head).
    h.service.beforeDispatch({ type: 'steer', commandId: 'cmd-steer-2-abort', threadId: 'watcher', messageId: 'u-steer-2-abort', text: 'Aborted steer.' }, randomUUID())
    h.service.dispatchAborted({ type: 'steer', commandId: 'cmd-steer-2-abort', threadId: 'watcher', messageId: 'u-steer-2-abort', text: 'Aborted steer.' })
    expect(internal.lastSteer?.messageId).toBe('u-steer')
    h.service.beforeDispatch({ type: 'steer', commandId: 'cmd-steer-2', threadId: 'watcher', messageId: 'u-steer-2', text: 'And cancel worker-1 too.' }, randomUUID())
    h.watcherThread.messages = [...h.watcherThread.messages, { id: 'u-steer-2', role: 'user', text: 'And cancel worker-1 too.', createdAt: AT }]
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'ok', stopRequested: true })
    expect(h.commands).toEqual([{ type: 'interrupt', threadId: 'worker-1' }])
    h.commands.length = 0

    // 2b. Once that steered turn ends (Watcher idle) and a new wake-up begins dispatching, the previous steer must NOT authorize it.
    h.watcherThread.status = 'idle'
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])

    // And beforeDispatch of the new wake-up clears lastSteer even if Watcher starts running before provider ack.
    h.service.beforeDispatch({ type: 'send', commandId: 'cmd-next-wake', threadId: 'watcher', messageId: 'wake-2', text: 'news', wakeUp: true }, undefined)
    h.watcherThread.status = 'running'
    expect(internal.lastSteer).toBeUndefined()
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])
    h.watcherThread.status = 'idle'
    h.setWakeUpTurnActive(false)

    // 3. Pre-echo wake-up turn (`dispatched({ wakeUp: true })` while nativeHead is still u-root) refuses.
    h.service.dispatched({ type: 'send', commandId: 'cmd-wake', threadId: 'watcher', messageId: 'wake-pre-echo', text: 'news', wakeUp: true })
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])

    // 4. User's own message sent to Watcher (`wakeUp` unset) restores `answersUserNow === true`.
    h.service.dispatched({ type: 'send', commandId: 'cmd-user', threadId: 'watcher', messageId: 'u-root', text: 'Stop that worker now.' })
    expect(await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })).toMatchObject({ status: 'ok', stopRequested: true })
    expect(h.commands).toEqual([{ type: 'interrupt', threadId: 'worker-1' }])
  })

  it('clears told.sentHead synchronously on dispatchAborted and wakeUpSettled without extending completed told requests when unrelated news queues', () => {
    for (const outcome of ['failed', 'withdrawn'] as const) {
      const h = createHarness({
        watcherMessages: [{ id: 'u-1', role: 'user', text: 'Earlier message.', createdAt: AT }],
      })
      const toldRequestId = '55555555-5555-4555-8555-555555555555'
      const eventId = `evt-${outcome}`
      const event: WatcherEvent = {
        id: eventId,
        kind: 'thread-told',
        target: { hostId: HOST, threadId: h.workerThread.id },
        requestId: toldRequestId,
        generation: 0,
        observedAt: AT,
        told: { words: 'Please check PR.', opened: true },
      }
      h.update(record => {
        record.requests.push({
          id: toldRequestId,
          watcher: h.watcherTarget,
          rootUserMessageId: `told:${eventId}`,
          state: 'active',
          createdAt: AT,
          closedAt: null,
          participants: [],
        })
      })
      const internal = h.service as unknown as {
        toldNews: Map<string, { readonly requestId?: string; readonly answer?: true; sentHead?: string | null }>
        inToldTurn(): boolean
        endToldTurns(): void
      }
      internal.toldNews.set(eventId, { requestId: toldRequestId })

      // 1. newsDetail composes without stamping sentHead yet, so early dispatch rejection (before beforeDispatch) never sets inToldTurn.
      h.service.newsDetail()(event)
      expect(internal.toldNews.get(eventId)?.sentHead).toBeUndefined()
      expect(internal.inToldTurn()).toBe(false)
      h.service.wakeUpSettled([event], outcome)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

      // 2. Once pre-dispatch checks pass, beforeDispatch stamps sentHead; dispatchAborted clears it synchronously before settlement persistence.
      h.service.newsDetail()(event)
      h.service.beforeDispatch({ type: 'send', commandId: 'cmd-wake-fail', threadId: 'watcher', messageId: 'm-wake-fail', text: 'news', wakeUp: true }, undefined)
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-1')
      expect(internal.inToldTurn()).toBe(true)

      h.service.dispatchAborted({ type: 'send', commandId: 'cmd-wake-fail', threadId: 'watcher', messageId: 'm-wake-fail', text: 'news', wakeUp: true })
      expect(internal.toldNews.get(eventId)?.sentHead).toBeUndefined()
      expect(internal.inToldTurn()).toBe(false)

      // An intervening unrelated Watcher turn during settlement persistence cannot close the unsent told request.
      h.watcherThread.messages = [...h.watcherThread.messages, { id: 'u-2', role: 'user', text: 'Unrelated turn during settle.', createdAt: AT }]
      internal.endToldTurns()
      expect(internal.toldNews.has(eventId)).toBe(true)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

      // 3. Direct failed/withdrawn wakeUpSettled clears sentHead even without dispatchAborted (kills wakeUpSettled clear mutation).
      h.service.newsDetail()(event)
      h.service.beforeDispatch({ type: 'send', commandId: 'cmd-wake-settle', threadId: 'watcher', messageId: 'm-wake-settle', text: 'news', wakeUp: true }, undefined)
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-2')
      expect(internal.inToldTurn()).toBe(true)
      h.service.wakeUpSettled([event], outcome)
      expect(internal.toldNews.get(eventId)?.sentHead).toBeUndefined()
      expect(internal.inToldTurn()).toBe(false)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

      // 4. Event is re-composed and delivered; even if unrelated news is queued in followupStore, completing the told turn closes the request.
      h.service.newsDetail()(event)
      h.service.beforeDispatch({ type: 'send', commandId: 'cmd-wake-ok', threadId: 'watcher', messageId: 'm-wake-ok', text: 'news', wakeUp: true }, undefined)
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-2')
      expect(internal.inToldTurn()).toBe(true)
      h.service.dispatched({ type: 'send', commandId: 'cmd-wake-ok', threadId: 'watcher', messageId: 'm-wake-ok', text: 'news', wakeUp: true })
      h.service.wakeUpSettled([event], 'told')

      h.setWakeUpQueued(true)
      h.watcherThread.messages = [...h.watcherThread.messages, { id: 'u-3', role: 'user', text: 'Told wake-up turn.', createdAt: AT }]
      internal.endToldTurns()
      expect(internal.toldNews.has(eventId)).toBe(false)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('closed')
    }
  })

  it('automatically redelivers a failed told event once after an idle gap, restart, and provider reconnect', async () => {
    vi.useFakeTimers()
    const root = await mkdtemp(join(tmpdir(), 'sotto-watcher-inv-'))
    roots.push(root)
    const toldRequestId = '66666666-6666-4666-8666-666666666666'
    const eventId = 'evt-lifecycle'
    const event: WatcherEvent = {
      id: eventId,
      kind: 'thread-told',
      target: { hostId: HOST, threadId: 'worker-1' },
      requestId: toldRequestId,
      generation: 0,
      observedAt: AT,
      told: { words: 'Ready after reconnect.', opened: true },
    }

    const first = createHarness({
      directory: root,
      historyEnabled: true,
      watcherMessages: [{ id: 'u-1', role: 'user', text: 'Before failure.', createdAt: AT }],
    })
    first.update(record => {
      record.requests.push({
        id: toldRequestId,
        watcher: first.watcherTarget,
        rootUserMessageId: `told:${eventId}`,
        state: 'active',
        createdAt: AT,
        closedAt: null,
        participants: [],
      })
    })
    const firstInternal = first.service as unknown as {
      toldSaved: { add(event: WatcherEvent): Promise<void> }
      toldNews: Map<string, { readonly requestId?: string; readonly answer?: true; sentHead?: string | null }>
    }
    await firstInternal.toldSaved.add(event)
    firstInternal.toldNews.set(eventId, { requestId: toldRequestId })
    first.service.newsDetail()(event)
    first.service.beforeDispatch({ type: 'send', commandId: 'cmd-fail', threadId: 'watcher', messageId: 'm-fail', text: 'news', wakeUp: true }, undefined)
    first.service.dispatchAborted({ type: 'send', commandId: 'cmd-fail', threadId: 'watcher', messageId: 'm-fail', text: 'news', wakeUp: true })
    first.service.wakeUpSettled([event], 'failed')

    // Idle gap (15 minutes) while provider is disconnected, then close (simulating restart).
    first.snapshot.providers = [{ id: 'codex', name: 'Codex', connection: 'disconnected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }]
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    const persisted = structuredClone(first.recordRef.current)
    first.service.close()

    // Restart with a fresh WatcherService while provider is still disconnected; recover() restores the saved event without delivering yet.
    const second = createHarness({
      directory: root,
      historyEnabled: true,
      record: persisted,
      watcherMessages: [
        { id: 'u-1', role: 'user', text: 'Before failure.', createdAt: AT },
        { id: 'u-2', role: 'user', text: 'Turn after restart.', createdAt: AT },
      ],
    })
    second.snapshot.providers = [{ id: 'codex', name: 'Codex', connection: 'disconnected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }]
    await second.service.recover()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(second.deliverWakeUp).not.toHaveBeenCalled()
    expect(second.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

    // Provider reconnects -> coordinator publish drives WatcherWakeUp to redeliver the saved told event automatically, exactly once.
    second.snapshot.providers = [{ id: 'codex', name: 'Codex', connection: 'connected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }]
    second.notifyControl()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(second.deliverWakeUp).toHaveBeenCalledTimes(1)
    const delivered = second.deliveredNews[0]!.events.find(item => item.id === eventId)
    expect(delivered).toBeDefined()

    // Complete delivery and confirm the told request closes once Watcher's told turn finishes.
    const secondInternal = second.service as unknown as {
      toldNews: Map<string, { readonly requestId?: string; readonly answer?: true; sentHead?: string | null }>
      inToldTurn(): boolean
      endToldTurns(): void
    }
    second.service.newsDetail()(delivered!)
    second.service.beforeDispatch({ type: 'send', commandId: 'cmd-ok', threadId: 'watcher', messageId: 'm-ok', text: 'news', wakeUp: true }, undefined)
    expect(secondInternal.inToldTurn()).toBe(true)
    second.service.dispatched({ type: 'send', commandId: 'cmd-ok', threadId: 'watcher', messageId: 'm-ok', text: 'news', wakeUp: true })
    second.service.wakeUpSettled([delivered!], 'told')

    second.watcherThread.messages = [...second.watcherThread.messages, { id: 'u-3', role: 'user', text: 'Delivered told turn.', createdAt: AT }]
    secondInternal.endToldTurns()
    expect(secondInternal.toldNews.has(eventId)).toBe(false)
    expect(second.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('closed')
  })
})
