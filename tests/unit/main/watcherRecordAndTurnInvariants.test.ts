// @vitest-environment node
/**
 * Counterexample regressions and finite-state invariant checks for Watcher record boundedness and turn authority (Slice #2):
 * 1. `participant.promptCount` stays within `[0, WATCHER_PROMPTS_PER_THREAD]` across admission, refunds, and late-echo acceptance,
 *    never throwing `ZodError` from `watcherRecordSchema.parse`.
 * 2. `executeOperation('stop')` re-checks `guardOperation` after async awaits before mutating generations, failing queued ops,
 *    cancelling queues, or stopping swarms; and `checkStopTurn` propagates `askedNow` at admission, `guardOperation`,
 *    `executeOperation`, and `executeRemote` so news-turn `stop_thread` never interrupts a running human turn.
 * 3. `wakeUpSettled(..., 'failed' | 'withdrawn')` clears `told.sentHead` so unsent `thread-told` / `user-answered` news neither
 *    falsely triggers `inToldTurn()` nor lets an unrelated Watcher turn prematurely close the opened told request.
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
import type { WatcherEvent } from '../../../src/shared/watcherNews'

const HOST = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'
const AT = '2026-12-06T00:00:00.000Z'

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

const DIGEST = 'a'.repeat(64)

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

function createHarness(options: {
  directory?: string
  historyEnabled?: boolean
  record?: WatcherRecord
  watcherMessages?: AgentThread['messages']
  workerThread?: AgentThread
  extraThreads?: AgentThread[]
  deliveries?: AgentDelivery[]
  remote?: WatcherRemoteHosts
  stopSwarm?: ReturnType<typeof vi.fn>
  onAfterUpdate?: (recordRef: { current: WatcherRecord }, callIndex: number) => Promise<void> | void
  restoredEvents?: readonly WatcherEvent[]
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
    providers: [{ id: 'codex', name: 'Codex', connection: 'connected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }],
    models: [{ id: 'codex:model', provider: 'Codex', providerId: 'codex', name: 'Codex', ready: true, reasoningEfforts: [], runtimeModes: ['approval-required', 'full-access'] }],
    projects: [{ id: 'project', title: 'Project', path: 'C:\\synthetic\\project' }],
    threads: [watcherThread, workerThread, ...(options.extraThreads ?? [])],
  }

  const commands: AgentCommand[] = []
  const cancelWatcherQueue = vi.fn(async () => undefined)
  const deliveries: AgentDelivery[] = [...(options.deliveries ?? [])]
  let wakeUpTurnActive = false
  let wakeUpQueued = false
  let updateCalls = 0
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
      update: async (change: (next: WatcherRecord) => void) => {
        update(change)
        updateCalls++
        await options.onAfterUpdate?.(recordRef, updateCalls)
      },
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
    subscribe: () => () => undefined,
    commandFromWatcher: async (command: AgentCommand, origin: { guard: () => void }) => {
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
    knownUserMessages: () => new Set<string>(),
    restoredWatcherEvents: () => [...(options.restoredEvents ?? [])],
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

  const stopSwarm = options.stopSwarm ?? vi.fn()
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
    recordRef,
    update,
    requestId,
    watcherTarget,
    watcherThread,
    workerThread,
    snapshot,
    commands,
    cancelWatcherQueue,
    deliveries,
    stopSwarm,
    setWakeUpTurnActive: (active: boolean) => { wakeUpTurnActive = active },
    setWakeUpQueued: (queued: boolean) => { wakeUpQueued = queued },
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

    // Provider later echoes the refunded send as delivered.
    h.deliveries.push({
      threadId: h.workerThread.id,
      draftId,
      commandId: randomUUID(),
      messageId: 'msg-echoed-1',
      status: 'accepted',
      createdAt: AT,
      updatedAt: AT,
    })

    // Must never throw ZodError on the first or subsequent observe() passes.
    expect(() => h.service.observe(h.snapshot, new Set())).not.toThrow()
    expect(() => h.service.observe(h.snapshot, new Set())).not.toThrow()

    const saved = h.recordRef.current
    const savedOp = saved.operations.find(item => item.id === opId)!
    const savedParticipant = saved.requests[0]!.participants[0]!
    expect(savedOp.deliveryState).toBe('accepted')
    expect(savedOp.promptRefunded).toBeUndefined()
    expect(savedParticipant.promptCount).toBe(WATCHER_PROMPTS_PER_THREAD)
    expect(watcherRecordSchema.safeParse(saved).success).toBe(true)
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
        expect(record.requests[0]!.participants[0]!.promptCount).toBeGreaterThanOrEqual(0)
        expect(record.requests[0]!.participants[0]!.promptCount).toBeLessThanOrEqual(WATCHER_PROMPTS_PER_THREAD)
        expect(watcherRecordSchema.safeParse(record).success).toBe(true)

        internal.refundPrompt(record, op, 'PROVIDER_UNAVAILABLE')
        expect(record.requests[0]!.participants[0]!.promptCount).toBeGreaterThanOrEqual(0)
        expect(record.requests[0]!.participants[0]!.promptCount).toBeLessThanOrEqual(WATCHER_PROMPTS_PER_THREAD)
        expect(watcherRecordSchema.safeParse(record).success).toBe(true)
      }
    }
  })

  it('re-guards executeOperation(stop) after stopQueuedCheck await before mutating generations, queued ops, or swarms', async () => {
    const h = createHarness()
    const target = { hostId: HOST, threadId: h.workerThread.id }
    const queuedSendId = randomUUID()
    const queuedSend = makeOperation({
      id: queuedSendId,
      requestId: h.requestId,
      action: 'send',
      target,
      generation: 1,
      deliveryState: 'queued',
      draftId: randomUUID(),
      messageId: 'msg-send',
      delivery: 'queue',
    })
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
      record.operations.push(queuedSend)
    })

    // Simulate a user takeover landing during `await this.stopQueuedCheck(operation)`.
    vi.spyOn(h.service as unknown as { stopQueuedCheck: () => Promise<boolean> }, 'stopQueuedCheck').mockImplementation(async () => {
      h.update(record => {
        record.watches![0]!.generation = 2
        record.watches![0]!.pausedByUserMessageId = 'u-takeover'
        record.requests[0]!.participants[0]!.generation = 2
        record.requests[0]!.participants[0]!.state = 'taken-over'
        record.requests[0]!.participants[0]!.takeover = { at: AT, reason: 'native-user-send' }
      })
      return false
    })

    const res = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })

    expect(res, JSON.stringify(res)).toMatchObject({ status: 'refused', code: 'THREAD_TAKEN_OVER' })
    expect(h.stopSwarm).not.toHaveBeenCalled()
    expect(h.cancelWatcherQueue).not.toHaveBeenCalled()
    expect(h.commands).toEqual([])
    // Generations and other queued operations must remain completely untouched by the refused stop.
    expect(h.recordRef.current.watches![0]!.generation).toBe(2)
    expect(h.recordRef.current.requests[0]!.participants[0]!.generation).toBe(2)
    expect(h.recordRef.current.operations.find(item => item.id === queuedSendId)?.deliveryState).toBe('queued')
  })

  it('prevents a news-turn stop_thread from interrupting a human turn that starts before local dispatch', async () => {
    const h = createHarness({
      // Watcher is currently in a hidden wake-up news turn (`wake-1`), NOT answering `u-root`.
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
    })

    // Worker is idle at admission, then user's turn is running before executeOperation dispatches `interrupt`.
    vi.spyOn(h.service as unknown as { stopQueuedCheck: () => Promise<boolean> }, 'stopQueuedCheck').mockImplementation(async () => {
      h.workerThread.status = 'running'
      return false
    })

    const res = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })

    expect(res, JSON.stringify(res)).toMatchObject({ status: 'refused', code: 'THREAD_BUSY', retryable: true, message: expect.stringContaining('Nothing was stopped.') })
    expect(h.stopSwarm).not.toHaveBeenCalled()
    expect(h.cancelWatcherQueue).not.toHaveBeenCalled()
    expect(h.commands).toEqual([])
    expect(h.recordRef.current.requests[0]!.participants[0]!.generation).toBe(0)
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

    // Human turn starts on the remote worker AFTER admission, while executeRemote awaits waitForRemoteConnected.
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

  it('still allows stop_thread on a running human turn when Watcher is answering the user message now, and refuses pre-echo wake-up turns', async () => {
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

    // Pre-acknowledgement wake-up turn (dispatching in control before `dispatched()` returns) must NOT interrupt the human turn.
    h.setWakeUpTurnActive(true)
    const refusedDispatching = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })
    expect(refusedDispatching).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])
    h.setWakeUpTurnActive(false)

    // Pre-echo wake-up turn (wakeUp: true dispatched while nativeHead is still u-root) must NOT interrupt the human turn.
    h.service.dispatched({ type: 'send', commandId: 'cmd-wake', threadId: 'watcher', messageId: 'wake-pre-echo', text: 'news', wakeUp: true })
    const refusedWake = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })
    expect(refusedWake).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(h.commands).toEqual([])

    // User's own message sent to Watcher (`wakeUp` unset) restores `answersUserNow === true`.
    h.service.dispatched({ type: 'send', commandId: 'cmd-user', threadId: 'watcher', messageId: 'u-root', text: 'Stop that worker now.' })
    const allowed = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })
    expect(allowed).toMatchObject({ status: 'ok', stopRequested: true })
    expect(h.commands).toEqual([{ type: 'interrupt', threadId: 'worker-1' }])
  })

  it('re-guards after watcherRecords.update persistence before stopping a swarm or cancelling queued work', async () => {
    const target = { hostId: HOST, threadId: 'worker-1' }
    const h = createHarness({
      // Call 1 is admission update; call 2 is executeOperation('stop')'s generation update.
      // Inject a user takeover during call 2's async persistence wait.
      onAfterUpdate: (recordRef, callIndex) => {
        if (callIndex !== 2) return
        const next = structuredClone(recordRef.current)
        next.watches![0]!.generation += 1
        next.watches![0]!.pausedByUserMessageId = 'u-persist-takeover'
        next.requests[0]!.participants[0]!.generation = next.watches![0]!.generation
        next.requests[0]!.participants[0]!.state = 'taken-over'
        next.requests[0]!.participants[0]!.takeover = { at: AT, reason: 'native-user-send' }
        recordRef.current = watcherRecordSchema.parse(next)
      },
    })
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
    })

    const res = await h.service.invoke('watcher', 'stop_thread', {
      requestId: h.requestId,
      retryKey: randomUUID(),
      target,
    })

    expect(res, JSON.stringify(res)).toMatchObject({ status: 'refused', code: 'THREAD_TAKEN_OVER' })
    expect(h.stopSwarm).not.toHaveBeenCalled()
    expect(h.cancelWatcherQueue).not.toHaveBeenCalled()
    expect(h.commands).toEqual([])
  })

  it('clears told.sentHead before async settlement and preserves unsent told requests across idle gap, restart, and reconnect', async () => {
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

      // 1. newsDetail stamps sentHead while the hidden wake-up is still queued/settling in followupStore.
      h.setWakeUpQueued(true)
      h.service.newsDetail()(event)
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-1')
      expect(internal.inToldTurn()).toBe(true)

      // 2. An intervening publish/observe while settleWakeUpsOnce awaits persistence (wake-up still queued) cannot close the request.
      h.watcherThread.messages = [...h.watcherThread.messages, { id: 'u-2', role: 'user', text: 'Unrelated turn during settle.', createdAt: AT }]
      internal.endToldTurns()
      expect(internal.toldNews.has(eventId)).toBe(true)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

      // 3. wakeUpSettled runs synchronously after wake-up leaves followupStore -> clears sentHead immediately so request stays open.
      h.setWakeUpQueued(false)
      h.service.wakeUpSettled([event], outcome)
      expect(internal.toldNews.get(eventId)?.sentHead).toBeUndefined()
      expect(internal.inToldTurn()).toBe(false)
      internal.endToldTurns()
      expect(internal.toldNews.has(eventId)).toBe(true)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

      // 4. Event is re-composed and delivered -> inToldTurn is true, and finishing Watcher's turn closes the idle told request.
      h.service.newsDetail()(event)
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-2')
      expect(internal.inToldTurn()).toBe(true)
      h.service.wakeUpSettled([event], 'told')
      expect(internal.toldNews.get(eventId)?.sentHead).toBe('u-2')

      h.watcherThread.messages = [...h.watcherThread.messages, { id: 'u-3', role: 'user', text: 'Told wake-up turn.', createdAt: AT }]
      internal.endToldTurns()
      expect(internal.toldNews.has(eventId)).toBe(false)
      expect(h.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('closed')
    }

    // Lifecycle proof across idle gap (15m), restart (`restoreToldNews` from persisted toldSaved), and provider reconnect.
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
    first.service.wakeUpSettled([event], 'failed')

    // Advance across an idle gap while provider is disconnected, then close (simulating restart).
    first.snapshot.providers = [{ id: 'codex', name: 'Codex', connection: 'disconnected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }]
    vi.advanceTimersByTime(15 * 60_000)
    const persisted = structuredClone(first.recordRef.current)
    first.service.close()

    // Restart with a fresh WatcherService, restore persisted toldSaved, then reconnect provider and deliver.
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
    const secondInternal = second.service as unknown as {
      restoreToldNews(): Promise<void>
      toldNews: Map<string, { readonly requestId?: string; readonly answer?: true; sentHead?: string | null }>
      inToldTurn(): boolean
      endToldTurns(): void
    }
    await secondInternal.restoreToldNews()
    expect(secondInternal.toldNews.has(eventId)).toBe(true)
    expect(secondInternal.inToldTurn()).toBe(false)
    expect(second.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('active')

    // Reconnect provider and deliver the retried told wake-up.
    second.snapshot.providers = [{ id: 'codex', name: 'Codex', connection: 'connected', version: '1', capabilities: EMPTY_AGENT_HOST.capabilities }]
    second.service.newsDetail()(event)
    expect(secondInternal.inToldTurn()).toBe(true)
    second.service.wakeUpSettled([event], 'told')
    second.watcherThread.messages = [...second.watcherThread.messages, { id: 'u-3', role: 'user', text: 'Delivered told turn.', createdAt: AT }]
    secondInternal.endToldTurns()
    expect(secondInternal.toldNews.has(eventId)).toBe(false)
    expect(second.recordRef.current.requests.find(item => item.id === toldRequestId)?.state).toBe('closed')
  })
})
