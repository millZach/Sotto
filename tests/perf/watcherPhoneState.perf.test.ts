// @vitest-environment node
/**
 * Work-count regression guards, behavioral parity tests, and opt-in wall-clock benchmark for
 * `WatcherPhoneService.state()` at 20 Hz (`src/main/agents/watcherPhone.ts`, `detailSends.ts`,
 * `attachmentPreviews.ts`, `watcher.ts`).
 *
 * Always-on tests assert deterministic work counts (no wall-clock assertions):
 * - Zero `snapshot.threads` lazy-getter materializations across 20 Hz worker streaming, watched-worker streaming,
 *   and Watcher self-streaming (uses `WatcherService.phoneSnapshotIndex` in O(1)).
 * - Zero `control.threadDetail()` (`clonePlainData` of messages + activities) calls and zero activity reads.
 * - Zero `Date.parse()` and zero `JSON.stringify()` calls in steady-state 20 Hz streaming (including Watcher
 *   streaming tokens into its last visible message).
 * - Exact behavioral parity with a fresh uncached `WatcherPhoneService` across all `(mayAnswer, standing, steer)`
 *   flag combinations, title/provider changes, message structure changes, silent-to-visible transitions,
 *   attachment preview lifecycle, `needsYou` cards, Watcher switches, and mutable mock inputs.
 *
 * To run the opt-in wall-clock benchmark:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherPhoneState.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, expect, it, vi } from 'vitest'
import { AttachmentPreviews } from '../../src/main/agents/attachmentPreviews'
import { DetailRevisions } from '../../src/main/agents/detailRevisions'
import { DetailSends } from '../../src/main/agents/detailSends'
import { WatcherHosts } from '../../src/main/agents/watcherHosts'
import { WatcherPhoneService } from '../../src/main/agents/watcherPhone'
import type { AgentControl, HostThreadsView } from '../../src/main/agents/control'
import type { WatcherService } from '../../src/main/agents/watcher'
import { emptyDesktopState } from '../../src/main/hosts/inactiveLocalHost'
import type { AgentActivity } from '../../src/shared/agentActivity'
import type { AgentHostSnapshot, AgentMessage, AgentThread } from '../../src/shared/agents'
import { noteThreadsReplaced } from '../../src/shared/threadListPatches'
import type { WatcherOperation, WatcherRequest } from '../../src/shared/watcher'
import { watcherPhoneStateSchema } from '../../src/shared/watcherPhone'
import type { WatcherRoomState } from '../../src/shared/watcherRoom'
import { median, PERF_BENCH, round } from '../fixtures/perfBench'

const LOCAL_ID = '11111111-1111-4111-8111-111111111111'
const REMOTE_ID = '22222222-2222-4222-8222-222222222222'
const WATCHER_THREAD_ID = 'codex:watcher-main'
const BASE_MS = Date.parse('2026-12-06T12:00:00.000Z')
const iso = (offsetSec: number): string => new Date(BASE_MS + offsetSec * 1_000).toISOString()
const uuid = (prefix: string, n: number): string => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

function makeThread(hostId: string, id: string, index: number, extra: Partial<AgentThread> = {}): AgentThread {
  return {
    id,
    hostId,
    projectId: 'codex:project-0',
    providerId: 'codex',
    title: `Worker thread ${index}`,
    modelId: 'codex:gpt-5.4',
    status: index < 6 ? 'running' : 'idle',
    updatedAt: iso(index),
    messages: [],
    requests: [],
    summary: {
      messageCount: 16,
      activityCount: 0,
      lastMessageAt: iso(index),
      lastUser: { id: `u-${index}`, text: 'Do work', createdAt: iso(index) },
      lastAssistant: { id: `a-${index}`, text: `Reply ${index}`, createdAt: iso(index) },
    },
    ...extra,
  }
}

function buildLocalView(threads: readonly AgentThread[]): HostThreadsView {
  const byId = new Map<string, AgentThread>()
  const at = new Map<string, number>()
  const watchers = new Set<string>()
  const children = new Map<string, Set<string>>()
  threads.forEach((thread, index) => {
    if (byId.has(thread.id)) return
    byId.set(thread.id, thread)
    at.set(thread.id, index)
    if (thread.kind === 'watcher' || thread.kind === 'watcher-history') watchers.add(thread.id)
    if (thread.delegatedBy) {
      const list = children.get(thread.delegatedBy)
      if (list) list.add(thread.id)
      else children.set(thread.delegatedBy, new Set([thread.id]))
    }
  })
  return {
    thread: id => byId.get(id),
    position: id => at.get(id),
    delegatedFrom: parentId => children.get(parentId),
    watcherKinds: watchers,
    foreign: false,
    duplicates: byId.size < threads.length,
  }
}

function createPhoneRig(options: { localCount?: number; remoteCount?: number } = {}) {
  const localCount = options.localCount ?? 100
  const remoteCount = options.remoteCount ?? 400

  // 200 visible messages (100 user/assistant pairs) + 400 heavy command activities on Watcher's thread.
  const watcherMessages: AgentMessage[] = Array.from({ length: 200 }, (_, i) => ({
    id: `wm-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: i % 2 === 0 ? `User directive ${i}` : `Watcher status summary ${i} with context about workers and builds.`,
    createdAt: iso(i * 10),
  }))
  const watcherActivities: AgentActivity[] = Array.from({ length: 400 }, (_, i) => ({
    id: `wa-${i}`,
    turnId: `turn-${Math.floor(i / 20)}`,
    sequence: i,
    kind: i % 3 === 0 ? 'reasoning' : 'command',
    status: 'completed',
    title: `Step ${i}`,
    command: i % 3 === 0 ? undefined : `git status --short && npx vitest run shard-${i}`,
    output: `Output line ${i} `.repeat(20),
    exitCode: 0,
    startedAt: iso(i),
  }))

  let watcherThread: AgentThread = makeThread(LOCAL_ID, WATCHER_THREAD_ID, 0, {
    kind: 'watcher',
    title: 'Watcher',
    status: 'idle',
    messages: watcherMessages,
    activities: watcherActivities,
  })

  let localThreads: AgentThread[] = [
    watcherThread,
    ...Array.from({ length: localCount - 1 }, (_, i) => makeThread(LOCAL_ID, `codex:local-${i}`, i + 1)),
  ]
  let remoteThreads: AgentThread[] = Object.freeze(
    Array.from({ length: remoteCount }, (_, i) => makeThread(REMOTE_ID, `codex:remote-${i}`, i)),
  ) as AgentThread[]

  let localSnap: AgentHostSnapshot = {
    ...emptyDesktopState(LOCAL_ID).host,
    hostId: LOCAL_ID,
    connected: true,
    providers: [{ id: 'codex', name: 'Codex', connection: 'connected' }] as AgentHostSnapshot['providers'],
    threads: localThreads,
  }
  let localView = buildLocalView(localThreads)
  let remoteSnap: AgentHostSnapshot = {
    ...emptyDesktopState(REMOTE_ID).host,
    hostId: REMOTE_ID,
    connected: true,
    providers: [{ id: 'codex', name: 'Codex', connection: 'connected' }] as AgentHostSnapshot['providers'],
    threads: remoteThreads,
  }

  const watcherTarget = { hostId: LOCAL_ID, threadId: WATCHER_THREAD_ID }
  const requests: WatcherRequest[] = []
  const liveReceipts: WatcherOperation[] = []
  const recalledRequests: WatcherRequest[] = []
  const recalledReceipts: WatcherOperation[] = []

  for (let i = 0; i < 150; i++) {
    const reqId = uuid('10000000', i + 1)
    const userIdx = (i % 100) * 2
    const workerTarget = i % 2 === 0
      ? { hostId: REMOTE_ID, threadId: `codex:remote-${i % 30}` }
      : { hostId: LOCAL_ID, threadId: `codex:local-${i % 30}` }
    const createdAt = iso(userIdx * 10 + 5)
    requests.push({
      id: reqId,
      watcher: watcherTarget,
      rootUserMessageId: `wm-${userIdx}`,
      state: i >= 140 ? 'active' : 'closed',
      createdAt,
      closedAt: i >= 140 ? null : createdAt,
      participants: [{
        requestId: reqId,
        startedBy: 'watcher',
        generation: 1,
        state: i < 100 ? 'taken-over' : 'participating',
        target: workerTarget,
        promptCount: 1,
        ...(i < 100 ? { takeover: { reason: 'user-send' as const, at: iso(userIdx * 10 + 7) } } : {}),
      }],
    })
    for (let j = 0; j < 2; j++) {
      const opNum = i * 2 + j + 1
      liveReceipts.push({
        id: uuid('20000000', opNum),
        requestId: reqId,
        retryKey: uuid('30000000', opNum),
        digest: 'a'.repeat(64),
        action: j === 0 ? 'start' : 'send',
        target: workerTarget,
        generation: 1,
        deliveryState: 'accepted',
        createdAt: iso(userIdx * 10 + 5 + j),
        updatedAt: iso(userIdx * 10 + 5 + j),
        receiptId: `rcpt-${opNum}`,
        cardId: `card-${opNum}`,
      })
    }
  }

  for (let i = 0; i < 100; i++) {
    const reqId = uuid('40000000', i + 1)
    const userIdx = (i % 50) * 2
    const workerTarget = { hostId: REMOTE_ID, threadId: `codex:remote-${30 + (i % 40)}` }
    const createdAt = iso(userIdx * 10 + 4)
    recalledRequests.push({
      id: reqId,
      watcher: watcherTarget,
      rootUserMessageId: `wm-${userIdx}`,
      state: 'closed',
      createdAt,
      closedAt: createdAt,
      participants: [{
        requestId: reqId,
        startedBy: 'watcher',
        generation: 1,
        state: 'taken-over',
        target: workerTarget,
        promptCount: 1,
        takeover: { reason: 'user-send', at: iso(userIdx * 10 + 6) },
      }],
    })
    for (let j = 0; j < 2; j++) {
      const opNum = i * 2 + j + 1
      recalledReceipts.push({
        id: uuid('50000000', opNum),
        requestId: reqId,
        retryKey: uuid('60000000', opNum),
        digest: 'b'.repeat(64),
        action: 'send',
        target: workerTarget,
        generation: 1,
        deliveryState: 'accepted',
        createdAt: iso(userIdx * 10 + 4 + j),
        updatedAt: iso(userIdx * 10 + 4 + j),
        receiptId: `rec-rcpt-${opNum}`,
        cardId: `rec-card-${opNum}`,
      })
    }
  }

  const makeWatchedRows = (): WatcherRoomState['watchedThreads'] => Array.from({ length: 30 }, (_, i) => ({
    target: { hostId: REMOTE_ID, threadId: `codex:remote-${i}` },
    watched: true,
    paused: false,
    title: remoteSnap.threads[i]!.title,
    status: i < 6 ? 'running' as const : 'idle' as const,
    connected: true,
    settled: false,
    backgroundWorkCount: 0,
    evidence: [],
    waitsOn: [],
    participation: i < 5 ? [{
      requestId: requests[140 + i]!.id,
      startedBy: 'watcher' as const,
      generation: 1,
      state: 'participating' as const,
      target: { hostId: REMOTE_ID, threadId: `codex:remote-${i}` },
      promptCount: 1,
    }] : [],
  }))

  let revision = 1
  let retained = true
  const sends = new DetailSends({
    state: () => ({ host: localSnap }),
    threadById: id => localView.thread(id),
    paneActivities: thread => thread.activities,
    presentedMessages: thread => thread.messages,
    revision: () => revision,
    certifiedActivitySignature: () => a => `${a.id}:${a.status}`,
    previews: () => ({ decorate: () => undefined, threadStamp: () => '', messages: () => new Map() }),
    isRetained: () => retained,
    dependencies: { streamingPublishCost: true },
  })

  const hosts = new WatcherHosts({
    local: () => localSnap,
    localThreads: snap => snap === localSnap ? localView : undefined,
    remote: () => ({
      hosts: () => [{
        hostId: REMOTE_ID, name: 'Forge', connected: true, facts: false, origins: false, setUp: false,
        gitInit: false, control: true, reads: true, standingWatch: true, workSettled: true, outcomes: true,
        checks: false, swarms: false, checkStop: false, newOwner: false, muse: false, cursor: false, antigravity: false,
        permissionCeiling: 'full-access' as const,
      }],
      snapshot: id => id === REMOTE_ID ? remoteSnap : undefined,
      read: async () => { throw new Error('unused') },
      control: async () => { throw new Error('unused') },
      subscribe: () => () => undefined,
      answering: () => () => undefined,
      machineFacts: async () => undefined,
      projectOrigins: async () => undefined,
      setUpProject: async () => undefined,
      addProject: async () => [],
      branchMoves: () => undefined,
      threadMoves: () => undefined,
    }),
  })

  const frozenRequests = Object.freeze(requests.map(row => Object.freeze(row))) as WatcherRoomState['requests']
  const frozenReceipts = Object.freeze(liveReceipts.map(row => Object.freeze(row))) as WatcherRoomState['receipts']
  let standingWatches: NonNullable<WatcherRoomState['standingWatches']> = Array.from({ length: 10 }, (_, i) => ({
    id: uuid('80000000', i + 1),
    target: { hostId: REMOTE_ID, threadId: `codex:remote-${i}` },
    createdAt: iso(0),
    generation: 1,
    pausedByUserMessageId: null,
    lastUserMessageId: null,
  }))
  const recalled = { receipts: recalledReceipts, receiptReplies: [], requests: recalledRequests }
  let observedTick = 0
  let roomWatched = makeWatchedRows()
  let roomCurrentStatus: 'idle' | 'running' = 'idle'
  let roomQuestions: WatcherRoomState['questions']
  let roomRuntimeMode: WatcherRoomState['runtimeMode'] = 'auto'
  let roomOwnChanges: WatcherRoomState['ownChanges'] = []
  let includeStandingWatches = true
  const buildRoom = (fixedObservedAt?: string): WatcherRoomState => ({
    current: { target: watcherTarget, projectId: 'codex:project-0', provider: 'codex', creationOperationId: uuid('70000000', 1), createdAt: iso(0) },
    currentOptions: { modelId: 'codex:gpt-5.4', reasoningEffort: 'high', runtimeMode: 'auto', status: roomCurrentStatus, connected: true, speed: null },
    runtimeMode: roomRuntimeMode,
    ...(includeStandingWatches ? { standingWatches } : {}),
    ownChanges: roomOwnChanges,
    history: [],
    requests: frozenRequests,
    watchedThreads: roomWatched,
    receipts: frozenReceipts,
    recalled,
    ...(roomQuestions ? { questions: roomQuestions } : {}),
    recoveryNotice: null,
    observedAt: fixedObservedAt ?? iso(3000 + observedTick++),
  })

  let threadDetailCalls = 0
  let phoneDetailCalls = 0
  let mergedThreadsGetterReads = 0
  const wrapSnapshotThreadsGetter = (snap: AgentHostSnapshot): AgentHostSnapshot => {
    const desc = Object.getOwnPropertyDescriptor(snap, 'threads')
    if (desc?.get && !(snap as unknown as { __watchedThreadsSpy?: boolean }).__watchedThreadsSpy) {
      const originalGet = desc.get
      Object.defineProperty(snap, 'threads', {
        enumerable: true,
        configurable: true,
        get() {
          mergedThreadsGetterReads++
          return originalGet.call(this)
        },
      })
      Object.defineProperty(snap, '__watchedThreadsSpy', { value: true, enumerable: false })
    }
    return snap
  }

  const control = {
    hostId: () => LOCAL_ID,
    threadDetail: (id: string) => { threadDetailCalls++; return sends.threadDetail(id) },
    watcherPhoneDetail: (id: string) => { phoneDetailCalls++; return sends.phoneDetail(id) },
    onWatcherPhoneReleased: (listener: () => void) => sends.onPhoneReleased(listener),
    watcherSendRecords: () => ({ deliveries: [], followups: [] }),
    watcherPhoneTurn: () => ({ steers: true, running: roomCurrentStatus === 'running' }),
    watcherFollowups: () => [],
  } as unknown as AgentControl

  const watcher = {
    state: () => buildRoom(),
    phoneSnapshot: () => wrapSnapshotThreadsGetter(hosts.snapshot()),
    phoneSnapshotIndex: (snap: AgentHostSnapshot) => hosts.phoneIndex(snap),
    startsInFlight: () => 2,
  } as unknown as WatcherService

  const phone = new WatcherPhoneService(control, watcher)

  /** Fresh uncached reference `WatcherPhoneService` using `threadDetail()` + unindexed `phoneSnapshot()`. */
  const freshUncachedState = (mayAnswer: boolean, standing: boolean, steer: boolean, observedAt: string) => {
    const refControl = {
      hostId: () => LOCAL_ID,
      threadDetail: (id: string) => sends.threadDetail(id),
      watcherSendRecords: () => ({ deliveries: [], followups: [] }),
      watcherPhoneTurn: () => ({ steers: true, running: roomCurrentStatus === 'running' }),
      watcherFollowups: () => [],
    } as unknown as AgentControl
    const refWatcher = {
      state: () => buildRoom(observedAt),
      phoneSnapshot: () => hosts.snapshot(),
      startsInFlight: () => 2,
    } as unknown as WatcherService
    return new WatcherPhoneService(refControl, refWatcher).state(mayAnswer, standing, steer)
  }

  return {
    phone,
    hosts,
    sends,
    freshUncachedState,
    setRetained: (value: boolean) => { retained = value },
    setOptionalRoomFields: (opts: { runtimeMode?: WatcherRoomState['runtimeMode']; includeStandingWatches?: boolean; ownChanges?: WatcherRoomState['ownChanges'] }) => {
      if ('runtimeMode' in opts) roomRuntimeMode = opts.runtimeMode
      if (opts.includeStandingWatches !== undefined) includeStandingWatches = opts.includeStandingWatches
      if ('ownChanges' in opts) roomOwnChanges = opts.ownChanges
    },
    standingWatchesRef: () => standingWatches,
    getWatcherThread: () => localSnap.threads[0]!,
    getRemoteWorker: (idx: number) => remoteSnap.threads[idx]!,
    bumpRevision: () => { revision++ },
    threadDetailCalls: () => threadDetailCalls,
    phoneDetailCalls: () => phoneDetailCalls,
    mergedThreadsGetterReads: () => mergedThreadsGetterReads,
    resetCounters: () => { threadDetailCalls = 0; phoneDetailCalls = 0; mergedThreadsGetterReads = 0 },
    stepUnrelatedRemoteWorker(step: number) {
      const prev = remoteSnap
      const nextThreads = prev.threads.slice()
      const idx = Math.min(350, nextThreads.length - 1)
      nextThreads[idx] = { ...prev.threads[idx]!, summary: { ...prev.threads[idx]!.summary!, lastAssistant: { id: `a-${idx}`, text: `Chunk ${step}`, createdAt: iso(4000 + step) } } }
      remoteThreads = Object.freeze(nextThreads) as AgentThread[]
      remoteSnap = { ...prev, threads: remoteThreads }
      noteThreadsReplaced(remoteSnap, prev, [idx])
    },
    stepWatchedRemoteWorker(step: number, patch?: Partial<AgentThread>) {
      const prev = remoteSnap
      const nextThreads = prev.threads.slice()
      const idx = 0
      nextThreads[idx] = {
        ...prev.threads[idx]!,
        summary: { ...prev.threads[idx]!.summary!, lastAssistant: { id: `a-${idx}`, text: `Watched chunk ${step}`, createdAt: iso(5000 + step) } },
        ...patch,
      }
      remoteThreads = Object.freeze(nextThreads) as AgentThread[]
      remoteSnap = { ...prev, threads: remoteThreads }
      noteThreadsReplaced(remoteSnap, prev, [idx])
      roomWatched = makeWatchedRows()
    },
    stepWatcherSelfStream(step: number) {
      roomCurrentStatus = 'running'
      const nextMessages = watcherThread.messages.slice()
      const last = nextMessages[nextMessages.length - 1]!
      nextMessages[nextMessages.length - 1] = { ...last, text: `${last.text} tok${step}` }
      watcherThread = { ...watcherThread, status: 'running', messages: nextMessages }
      const nextLocal = localThreads.slice()
      nextLocal[0] = watcherThread
      localThreads = nextLocal
      localSnap = { ...localSnap, threads: localThreads }
      localView = buildLocalView(localThreads)
      revision++
    },
    appendWatcherMessage(message: AgentMessage) {
      const nextMessages = [...watcherThread.messages, message]
      watcherThread = { ...watcherThread, messages: nextMessages }
      const nextLocal = localThreads.slice()
      nextLocal[0] = watcherThread
      localThreads = nextLocal
      localSnap = { ...localSnap, threads: localThreads }
      localView = buildLocalView(localThreads)
      revision++
    },
    replaceLastWatcherMessage(mutate: (last: AgentMessage) => AgentMessage) {
      const nextMessages = watcherThread.messages.slice()
      nextMessages[nextMessages.length - 1] = mutate(nextMessages[nextMessages.length - 1]!)
      watcherThread = { ...watcherThread, messages: nextMessages }
      const nextLocal = localThreads.slice()
      nextLocal[0] = watcherThread
      localThreads = nextLocal
      localSnap = { ...localSnap, threads: localThreads }
      localView = buildLocalView(localThreads)
      revision++
    },
    setRoomQuestions(questions: WatcherRoomState['questions']) {
      roomQuestions = questions
    },
    setStandingWatches(next: NonNullable<WatcherRoomState['standingWatches']>) {
      standingWatches = next
    },
  }
}

describe('WatcherPhoneService.state() 20 Hz hot path', () => {
  it('avoids snapshot.threads materialization, threadDetail clones, Date.parse, and JSON.stringify across 20 Hz streaming', () => {
    for (const remoteCount of [40, 400]) {
      const rig = createPhoneRig({ localCount: 40, remoteCount })
      // Prime initial state
      const initial = rig.phone.state(true, true, true)
      expect(watcherPhoneStateSchema.parse(initial)).toEqual(initial)
      expect(initial.conversation.messages).toHaveLength(200)
      expect(initial.watchedThreads).toHaveLength(30)
      expect(initial.takeovers).toHaveLength(200)

      const dateParseSpy = vi.spyOn(Date, 'parse')
      const stringifySpy = vi.spyOn(JSON, 'stringify')
      try {
        // 1. Unrelated remote worker streaming at 20 Hz
        rig.resetCounters()
        dateParseSpy.mockClear()
        stringifySpy.mockClear()
        let lastIdle = initial
        for (let i = 0; i < 20; i++) {
          rig.stepUnrelatedRemoteWorker(i)
          lastIdle = rig.phone.state(true, true, true)
        }
        expect(rig.mergedThreadsGetterReads()).toBe(0)
        expect(rig.threadDetailCalls()).toBe(0)
        expect(dateParseSpy).not.toHaveBeenCalled()
        expect(stringifySpy).not.toHaveBeenCalled()
        expect(lastIdle).toStrictEqual(rig.freshUncachedState(true, true, true, lastIdle.observedAt))

        // 2. Watched remote worker streaming summary updates at 20 Hz
        rig.resetCounters()
        dateParseSpy.mockClear()
        stringifySpy.mockClear()
        let lastWatched = initial
        for (let i = 0; i < 20; i++) {
          rig.stepWatchedRemoteWorker(i)
          lastWatched = rig.phone.state(true, true, true)
        }
        expect(rig.mergedThreadsGetterReads()).toBe(0)
        expect(rig.threadDetailCalls()).toBe(0)
        expect(dateParseSpy).not.toHaveBeenCalled()
        expect(stringifySpy).not.toHaveBeenCalled()
        expect(lastWatched).toStrictEqual(rig.freshUncachedState(true, true, true, lastWatched.observedAt))

        // 3. Watcher itself streaming tokens into its last visible assistant message at 20 Hz
        rig.stepWatcherSelfStream(0)
        void rig.phone.state(true, true, true) // prime status 'idle' -> 'running' transition
        rig.resetCounters()
        dateParseSpy.mockClear()
        stringifySpy.mockClear()
        let lastSelf = initial
        for (let i = 1; i <= 20; i++) {
          rig.stepWatcherSelfStream(i)
          lastSelf = rig.phone.state(true, true, true)
        }
        expect(rig.mergedThreadsGetterReads()).toBe(0)
        expect(rig.threadDetailCalls()).toBe(0)
        expect(dateParseSpy).not.toHaveBeenCalled()
        expect(stringifySpy).not.toHaveBeenCalled()
        expect(lastSelf.conversation.messages.at(-1)?.text).toContain('tok20')
        expect(lastSelf).toStrictEqual(rig.freshUncachedState(true, true, true, lastSelf.observedAt))
      } finally {
        dateParseSpy.mockRestore()
        stringifySpy.mockRestore()
      }
    }
  })

  it('maintains exact parity across all 8 permission flag combinations, in-place mutations, ADR-0073 retention, loaded history, duplicate IDs, and preview expiry', async () => {
    const rig = createPhoneRig({ localCount: 40, remoteCount: 80 })
    const ALL_FLAGS = [
      [true, true, true],
      [true, true, false],
      [true, false, true],
      [true, false, false],
      [false, true, true],
      [false, true, false],
      [false, false, true],
      [false, false, false],
    ] as const
    // 1. All 8 (mayAnswer, standing, steer) combinations match fresh uncached builds before any cards exist.
    for (const [mayAnswer, standing, steer] of ALL_FLAGS) {
      const actual = rig.phone.state(mayAnswer, standing, steer)
      expect(actual).toStrictEqual(rig.freshUncachedState(mayAnswer, standing, steer, actual.observedAt))
    }

    // 2. Worker title + provider change immediately updates receiptGroups, takeovers, and watchedThreads.
    rig.stepWatchedRemoteWorker(1, { title: 'Renamed Worker 0', providerId: 'claude' })
    const afterRename = rig.phone.state(true, true, true)
    expect(afterRename.watchedThreads[0]?.title).toBe('Renamed Worker 0')
    expect(afterRename.watchedThreads[0]?.provider).toBe('claude')
    expect(afterRename.takeovers?.some(t => t.target.threadId === 'codex:remote-0' && t.title === 'Renamed Worker 0')).toBe(true)
    expect(afterRename.receiptGroups.some(g => g.rows.some(r => r.target.threadId === 'codex:remote-0' && r.title === 'Renamed Worker 0' && r.provider === 'claude'))).toBe(true)
    expect(afterRename).toStrictEqual(rig.freshUncachedState(true, true, true, afterRename.observedAt))

    // 3. Appending a silent `NO_REPLY` message then mutating it IN PLACE to `RESPONSE` (same length 8, same revision!).
    const mutableSilent: AgentMessage = { id: 'wm-silent', role: 'assistant', text: 'NO_REPLY', createdAt: iso(2500) }
    rig.appendWatcherMessage(mutableSilent)
    const withSilent = rig.phone.state(true, true, true)
    expect(withSilent.conversation.messages.some(m => m.id === 'wm-silent')).toBe(false)
    expect(withSilent).toStrictEqual(rig.freshUncachedState(true, true, true, withSilent.observedAt))

    // Mutate same object & same revision (length 8 -> 8): must immediately reveal `RESPONSE`.
    ;(mutableSilent as { text: string }).text = 'RESPONSE'
    const afterInPlaceVisible = rig.phone.state(true, true, true)
    expect(afterInPlaceVisible.conversation.messages.at(-1)?.id).toBe('wm-silent')
    expect(afterInPlaceVisible.conversation.messages.at(-1)?.text).toBe('RESPONSE')
    expect(afterInPlaceVisible).toStrictEqual(rig.freshUncachedState(true, true, true, afterInPlaceVisible.observedAt))

    rig.replaceLastWatcherMessage(last => ({ ...last, text: 'Now visible reply' }))
    const withVisible = rig.phone.state(true, true, true)
    expect(withVisible.conversation.messages.at(-1)?.id).toBe('wm-silent')
    expect(withVisible.conversation.messages.at(-1)?.text).toBe('Now visible reply')
    expect(withVisible).toStrictEqual(rig.freshUncachedState(true, true, true, withVisible.observedAt))

    // 4. `needsYou` cards on a watched worker + Watcher's own open question:
    // verify ALL 8 (mayAnswer, standing, steer) flag combinations (alternating mayAnswer on the same open cards)
    // AND verify in-place edits to pending request text/options update immediately.
    const mutableReq = {
      id: 'req-1',
      kind: 'permission' as const,
      text: 'Run build?',
      options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
    }
    rig.stepWatchedRemoteWorker(2, { requests: [mutableReq] })
    rig.setRoomQuestions([{
      id: uuid('90000000', 1),
      watcherThreadId: WATCHER_THREAD_ID,
      question: 'Pick one',
      options: [{ label: 'A' }, { label: 'B' }],
      state: 'open',
      at: iso(2600),
    }])
    for (const [mayAnswer, standing, steer] of ALL_FLAGS) {
      const withCards = rig.phone.state(mayAnswer, standing, steer)
      expect(withCards.needsYou.length).toBeGreaterThanOrEqual(1)
      expect(withCards.needsYou.every(card => card.mayAnswer === (mayAnswer && card.connected && card.target.hostId === LOCAL_ID))).toBe(true)
      expect(withCards).toStrictEqual(rig.freshUncachedState(mayAnswer, standing, steer, withCards.observedAt))
    }
    // Mutate pending permission request prompt & option label IN PLACE on the same array/object.
    mutableReq.text = 'Run deploy?'
    mutableReq.options[0]!.label = 'Approve deploy'
    const afterInPlaceReq = rig.phone.state(true, true, true)
    const editedCard = afterInPlaceReq.needsYou.find(card => card.request.id === 'req-1')
    expect(editedCard?.request.text).toBe('Run deploy?')
    expect(editedCard?.request.options[0]?.label).toBe('Approve deploy')
    expect(afterInPlaceReq).toStrictEqual(rig.freshUncachedState(true, true, true, afterInPlaceReq.observedAt))

    rig.stepWatchedRemoteWorker(3, { requests: [] })
    rig.setRoomQuestions([])
    const afterClear = rig.phone.state(true, true, true)
    expect(afterClear.needsYou).toEqual([])
    expect(afterClear).toStrictEqual(rig.freshUncachedState(true, true, true, afterClear.observedAt))

    // 5. Emptying unfrozen standingWatches IN PLACE updates output immediately (never returns stale non-empty cache).
    rig.standingWatchesRef().length = 0
    const emptiedInPlace = rig.phone.state(true, true, true)
    expect(emptiedInPlace.standingWatches).toEqual([])
    expect(emptiedInPlace).toStrictEqual(rig.freshUncachedState(true, true, true, emptiedInPlace.observedAt))

    // 6. Optional room fields absent preserve exact own-property shape (`runtimeMode`, `standingWatches`, `ownChanges`).
    rig.setOptionalRoomFields({ runtimeMode: undefined, includeStandingWatches: false, ownChanges: undefined })
    const withAbsentOptionals = rig.phone.state(true, true, true)
    expect(Object.prototype.hasOwnProperty.call(withAbsentOptionals, 'runtimeMode')).toBe(true)
    expect(withAbsentOptionals.runtimeMode).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(withAbsentOptionals, 'standingWatches')).toBe(true)
    expect(withAbsentOptionals.standingWatches).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(withAbsentOptionals, 'ownChanges')).toBe(true)
    expect(withAbsentOptionals.ownChanges).toBeUndefined()
    const withoutStandingFlag = rig.phone.state(true, false, true)
    expect(Object.prototype.hasOwnProperty.call(withoutStandingFlag, 'standingWatches')).toBe(false)
    rig.setOptionalRoomFields({ runtimeMode: 'auto', includeStandingWatches: true, ownChanges: [] })

    // 7. ADR-0073 retention & release: offscreen reads never cache projected Watcher text, and disconnecting releases both caches.
    const cachedPhoneDetail = () => (rig.sends as unknown as { phoneCache: { cached: unknown } }).phoneCache.cached
    rig.setRetained(false)
    const offscreen = rig.phone.state(true, true, true)
    expect(offscreen.conversation.messages.length).toBeGreaterThan(0)
    expect(cachedPhoneDetail()).toBeUndefined()
    expect((rig.phone as unknown as { conversationCache: unknown }).conversationCache).toBeUndefined()
    rig.setRetained(true)
    void rig.phone.state(true, true, true)
    expect(cachedPhoneDetail()).toBeDefined()
    expect((rig.phone as unknown as { conversationCache: unknown }).conversationCache).toBeDefined()
    // Disconnecting the last reader drops Watcher from observed targets -> immediately releases both caches.
    rig.sends.keepPhoneOnly([])
    expect(cachedPhoneDetail()).toBeUndefined()
    expect((rig.phone as unknown as { conversationCache: unknown }).conversationCache).toBeUndefined()

    // Preview invalidation (`redecorate`) followed by disconnect must STILL notify WatcherPhoneService to release text.
    void rig.phone.state(true, true, true)
    expect((rig.phone as unknown as { conversationCache: unknown }).conversationCache).toBeDefined()
    rig.sends.redecorate(WATCHER_THREAD_ID, 'wm-silent')
    expect(cachedPhoneDetail()).toBeUndefined()
    rig.sends.keepPhoneOnly([])
    expect((rig.phone as unknown as { conversationCache: unknown }).conversationCache).toBeUndefined()

    // Returned conversation messages are frozen so a caller cannot mutate cached state across reads.
    const frozenCheck = rig.phone.state(true, true, true)
    expect(Object.isFrozen(frozenCheck.conversation.messages)).toBe(true)
    expect(Object.isFrozen(frozenCheck.conversation.messages[0])).toBe(true)

    // 8. Earlier unchanged attachment preserves zero-Date.parse streaming, while in-place `pointed` & removal are detected immediately.
    const earlierMsg = rig.getWatcherThread().messages[10]!
    const mutableAtt: NonNullable<AgentMessage['attachments']> = [{ id: 'att-early', name: 'spec.txt', mimeType: 'text/plain', sizeBytes: 12 }]
    ;(earlierMsg as { attachments?: typeof mutableAtt }).attachments = mutableAtt
    rig.bumpRevision()
    const withEarlyAtt = rig.phone.state(true, true, true)
    expect(withEarlyAtt.conversation.messages.some(m => m.id === earlierMsg.id && m.attachments?.[0]?.id === 'att-early')).toBe(true)
    const dateParseAttSpy = vi.spyOn(Date, 'parse')
    try {
      for (let i = 1; i <= 5; i++) {
        rig.stepWatcherSelfStream(100 + i)
        void rig.phone.state(true, true, true)
      }
      expect(dateParseAttSpy).not.toHaveBeenCalled()
    } finally {
      dateParseAttSpy.mockRestore()
    }
    // Mutating `pointed` in place on the attachment must appear immediately on the next read.
    mutableAtt[0]!.pointed = true
    const afterPointed = rig.phone.state(true, true, true)
    expect(afterPointed.conversation.messages.find(m => m.id === earlierMsg.id)?.attachments?.[0]?.pointed).toBe(true)
    expect(afterPointed).toStrictEqual(rig.freshUncachedState(true, true, true, afterPointed.observedAt))

    // Remove earlier attachment in place, replace message array, bump revision -> must disappear immediately.
    delete (earlierMsg as { attachments?: typeof mutableAtt }).attachments
    rig.replaceLastWatcherMessage(last => ({ ...last, text: `${last.text}!` }))
    const afterRemoveAtt = rig.phone.state(true, true, true)
    expect(afterRemoveAtt.conversation.messages.find(m => m.id === earlierMsg.id)?.attachments).toBeUndefined()
    expect(afterRemoveAtt).toStrictEqual(rig.freshUncachedState(true, true, true, afterRemoveAtt.observedAt))

    // 9. Loaded-history independence with REAL DetailRevisions: unchanged frozen 2,000-message thread does 0 reads of messages 0..1,798,
    //    and PhoneDetailCache bounds tail caching even under pathological silent-reply floods.
    let oldHistoryReads = 0
    const longMessages: AgentMessage[] = Object.freeze(Array.from({ length: 2_000 }, (_, i) => {
      const msg: AgentMessage = Object.freeze({ id: `long-${i}`, role: i % 2 === 0 ? 'user' : 'assistant', text: `Msg ${i}`, createdAt: iso(i) })
      if (i < 1_799) {
        return new Proxy(msg, {
          get(target, prop, receiver) {
            oldHistoryReads++
            return Reflect.get(target, prop, receiver)
          },
        })
      }
      return msg
    })) as AgentMessage[]
    const realRevisions = new DetailRevisions({ dependencies: { streamingPublishCost: true }, shownLength: () => undefined })
    let longThread: AgentThread = makeThread(LOCAL_ID, WATCHER_THREAD_ID, 0, { kind: 'watcher', messages: longMessages })
    const longSnap: AgentHostSnapshot = { ...emptyDesktopState(LOCAL_ID).host, hostId: LOCAL_ID, threads: [longThread] }
    const longSends = new DetailSends({
      state: () => ({ host: longSnap }),
      threadById: id => id === WATCHER_THREAD_ID ? longThread : undefined,
      paneActivities: () => undefined,
      presentedMessages: t => t.messages,
      revision: (t, pane) => realRevisions.revision(t, pane),
      certifiedActivitySignature: () => a => a.id,
      previews: () => ({ decorate: () => undefined, threadStamp: () => '', messages: () => new Map() }),
      isRetained: () => true,
      dependencies: { streamingPublishCost: true },
    })
    const initialLong = longSends.phoneDetail(WATCHER_THREAD_ID)
    expect(initialLong?.detail.messages).toHaveLength(200)
    expect(initialLong?.detail.earlierAvailable).toBe(true)
    // Subsequent 20 Hz reads while Watcher is idle do 0 reads of messages 0..1,798 through BOTH DetailRevisions and PhoneDetailCache.
    oldHistoryReads = 0
    for (let i = 0; i < 10; i++) {
      const idleLong = longSends.phoneDetail(WATCHER_THREAD_ID)
      expect(idleLong?.detail).toBe(initialLong?.detail)
    }
    expect(oldHistoryReads).toBe(0)

    // Pathological silent-reply flood (> 400 silent replies) stays bounded and still returns exact visible messages.
    const floodMessages: AgentMessage[] = [
      { id: 'v-0', role: 'user', text: 'Hi', createdAt: iso(1) },
      ...Array.from({ length: 450 }, (_, i) => ({ id: `silent-${i}`, role: 'assistant' as const, text: 'NO_REPLY', createdAt: iso(2 + i) })),
      { id: 'v-1', role: 'assistant', text: 'Visible answer', createdAt: iso(500) },
    ]
    longThread = makeThread(LOCAL_ID, WATCHER_THREAD_ID, 0, { kind: 'watcher', messages: floodMessages })
    const floodDetail = longSends.phoneDetail(WATCHER_THREAD_ID)
    expect(floodDetail?.detail.messages.map(m => m.id)).toEqual(['v-0', 'v-1'])
    expect((longSends as unknown as { phoneCache: { cached: unknown } }).phoneCache.cached).toBeUndefined()

    // 10. Duplicate thread IDs on one host: both `WatcherHosts.phoneIndex` and unindexed fallback select the LAST row (legacy parity).
    const dupFirst = makeThread(LOCAL_ID, 'codex:dup-1', 0, { title: 'First Duplicate', providerId: 'codex' })
    const dupSecond = makeThread(LOCAL_ID, 'codex:dup-1', 1, { title: 'Second Duplicate', providerId: 'claude' })
    const dupSnap: AgentHostSnapshot = { ...emptyDesktopState(LOCAL_ID).host, hostId: LOCAL_ID, threads: [dupFirst, dupSecond] }
    const dupView = buildLocalView(dupSnap.threads)
    const dupRoom: WatcherRoomState = {
      current: null,
      currentOptions: null,
      runtimeMode: 'auto',
      standingWatches: [],
      ownChanges: [],
      history: [],
      requests: [],
      watchedThreads: [{
        target: { hostId: LOCAL_ID, threadId: 'codex:dup-1' },
        watched: true, paused: false, title: 'Second Duplicate', status: 'idle',
        connected: true, settled: false, backgroundWorkCount: 0, evidence: [], waitsOn: [], participation: [],
      }],
      receipts: [],
      recoveryNotice: null,
      observedAt: iso(4000),
    }
    const dupControl = {
      hostId: () => LOCAL_ID,
      threadDetail: () => null,
      watcherSendRecords: () => ({ deliveries: [], followups: [] }),
      watcherPhoneTurn: () => ({ steers: false, running: false }),
      watcherFollowups: () => [],
    } as unknown as AgentControl
    const dupHosts = new WatcherHosts({ local: () => dupSnap, localThreads: () => dupView, remote: () => undefined })
    const dupIndexed = new WatcherPhoneService(dupControl, {
      state: () => dupRoom,
      phoneSnapshot: () => dupHosts.snapshot(),
      phoneSnapshotIndex: (snap: AgentHostSnapshot) => dupHosts.phoneIndex(snap),
      startsInFlight: () => 0,
    } as unknown as WatcherService).state(true, true, true)
    const dupFallback = new WatcherPhoneService(dupControl, {
      state: () => dupRoom,
      phoneSnapshot: () => dupSnap,
      startsInFlight: () => 0,
    } as unknown as WatcherService).state(true, true, true)
    expect(dupIndexed.watchedThreads[0]?.provider).toBe('claude')
    expect(dupFallback.watchedThreads[0]?.provider).toBe('claude')
    expect(dupIndexed).toStrictEqual(dupFallback)

    // 11. Shallow-frozen receipts array with a mutable receipt row detects in-place `deliveryState` edits immediately,
    //     and missing `hostId` on first read fails schema validation instead of bypassing it.
    const mutableReceipt = {
      id: uuid('a1000000', 1),
      requestId: uuid('a2000000', 1),
      retryKey: uuid('a3000000', 1),
      digest: 'c'.repeat(64),
      action: 'send' as const,
      target: { hostId: LOCAL_ID, threadId: 'codex:dup-1' },
      generation: 1,
      deliveryState: 'accepted' as 'accepted' | 'queued',
      createdAt: iso(10),
      updatedAt: iso(10),
      receiptId: 'rcpt-mut',
      cardId: 'card-mut',
    }
    const shallowFrozenReceipts = Object.freeze([mutableReceipt]) as unknown as WatcherRoomState['receipts']
    const mutWatcherTarget = { hostId: LOCAL_ID, threadId: WATCHER_THREAD_ID }
    const shallowFrozenRequests = Object.freeze([{
      id: mutableReceipt.requestId,
      watcher: mutWatcherTarget,
      rootUserMessageId: 'u-1',
      state: 'active' as const,
      createdAt: iso(1),
      participants: [],
    }]) as unknown as WatcherRoomState['requests']
    const mutReceiptRoom: WatcherRoomState = {
      ...dupRoom,
      current: { target: mutWatcherTarget, projectId: 'codex:project-0', provider: 'codex', creationOperationId: uuid('a4000000', 1), createdAt: iso(0) },
      requests: shallowFrozenRequests,
      receipts: shallowFrozenReceipts,
    }
    const mutReceiptPhone = new WatcherPhoneService(dupControl, {
      state: () => mutReceiptRoom,
      phoneSnapshot: () => dupSnap,
      startsInFlight: () => 0,
    } as unknown as WatcherService)
    expect(mutReceiptPhone.state(true, true, true).receiptGroups[0]?.rows[0]?.deliveryState).toBe('accepted')
    mutableReceipt.deliveryState = 'queued'
    expect(mutReceiptPhone.state(true, true, true).receiptGroups[0]?.rows[0]?.deliveryState).toBe('queued')

    const missingHostPhone = new WatcherPhoneService({
      ...dupControl,
      hostId: () => undefined as unknown as string,
    } as unknown as AgentControl, {
      state: () => dupRoom,
      phoneSnapshot: () => dupSnap,
      startsInFlight: () => 0,
    } as unknown as WatcherService)
    expect(() => missingHostPhone.state(true, true, true)).toThrow()

    // 12. `DetailSends.phoneDetail()` + O(1) per-thread `AttachmentPreviews.threadStamp()`:
    //     - remembering unrelated thread previews does not invalidate Watcher's stamp
    //     - streaming an assistant text token with no attachments does not invoke `AttachmentPreviews.decorate()`
    //     - privacy toggle and retention expiry invalidate immediately.
    let nowMs = BASE_MS
    let historyEnabled = true
    const previewDir = mkdtempSync(join(tmpdir(), 'sotto-phone-perf-'))
    try {
      const previews = new AttachmentPreviews(
        previewDir,
        { read: async () => Buffer.from([1, 2, 3, 4]), readPart: async () => null },
        () => historyEnabled,
        () => nowMs,
      )
      const imgMsg: AgentMessage = { id: 'img-1', role: 'user', text: 'See image', createdAt: iso(1), commandId: 'cmd-1' }
      const assistantMsg: AgentMessage = { id: 'asst-1', role: 'assistant', text: 'Initial', createdAt: iso(2) }
      let threadWithImg: AgentThread = makeThread(LOCAL_ID, WATCHER_THREAD_ID, 0, { kind: 'watcher', messages: [imgMsg, assistantMsg] })
      const snapWithImg: AgentHostSnapshot = { ...emptyDesktopState(LOCAL_ID).host, hostId: LOCAL_ID, threads: [threadWithImg] }
      let imgRev = 1
      const imgSends = new DetailSends({
        state: () => ({ host: snapWithImg }),
        threadById: id => id === WATCHER_THREAD_ID ? threadWithImg : undefined,
        paneActivities: () => undefined,
        presentedMessages: t => t.messages,
        revision: () => imgRev,
        certifiedActivitySignature: () => a => a.id,
        previews: () => previews,
        isRetained: () => true,
        dependencies: { streamingPublishCost: true },
      })

      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.detail.messages[0]?.attachments).toBeUndefined()
      await previews.remember(WATCHER_THREAD_ID, 'img-1', 'cmd-1', [
        { id: 'att-1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 4, digest: 'a'.repeat(64) },
      ])
      const decorated = imgSends.phoneDetail(WATCHER_THREAD_ID)
      expect(decorated?.detail.messages[0]?.attachments?.[0]?.preview).toEqual({ available: true })

      // Remembering an unrelated thread's preview keeps Watcher's stamp warm (0 JSON.stringify on Watcher's next stamp read).
      const stampStringifySpy = vi.spyOn(JSON, 'stringify')
      const decorateSpy = vi.spyOn(previews, 'decorate')
      try {
        await previews.remember('other-thread', 'o-1', 'cmd-o', [
          { id: 'att-o', name: 'other.png', mimeType: 'image/png', sizeBytes: 4, digest: 'b'.repeat(64) },
        ])
        stampStringifySpy.mockClear()
        decorateSpy.mockClear()
        for (let i = 1; i <= 5; i++) {
          threadWithImg = {
            ...threadWithImg,
            messages: [imgMsg, { ...assistantMsg, text: `Streaming ${i}` }],
          }
          imgRev++
          const streamed = imgSends.phoneDetail(WATCHER_THREAD_ID)
          expect(streamed?.lastMessageOnlyUpdated).toBe(true)
          expect(streamed?.detail.messages[0]?.attachments?.[0]?.preview).toEqual({ available: true })
        }
        expect(stampStringifySpy).not.toHaveBeenCalled()
        expect(decorateSpy).not.toHaveBeenCalled()
      } finally {
        stampStringifySpy.mockRestore()
        decorateSpy.mockRestore()
      }

      // Toggling history privacy off hides retained previews immediately.
      historyEnabled = false
      const hiddenByPrivacy = imgSends.phoneDetail(WATCHER_THREAD_ID)
      expect(hiddenByPrivacy?.detail.messages[0]?.attachments).toBeUndefined()

      // Re-enabling history shows it again, then advancing clock past retention expires it cleanly.
      historyEnabled = true
      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.detail.messages[0]?.attachments?.[0]?.preview).toEqual({ available: true })
      nowMs += 40 * 24 * 60 * 60 * 1_000
      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.detail.messages[0]?.attachments).toBeUndefined()
    } finally {
      rmSync(previewDir, { recursive: true, force: true })
    }
  })

  it('hits the 20 Hz phone cache for paired-master standingWatches carrying remoteOrigin and detects field changes (SBB-3025-2)', () => {
    const rig = createPhoneRig({ localCount: 10, remoteCount: 40 })
    const makeWatches = (overrides: Partial<NonNullable<NonNullable<WatcherRoomState['standingWatches']>[number]['remoteOrigin']>> = {}) => [{
      id: uuid('80000000', 1),
      target: { hostId: REMOTE_ID, threadId: 'codex:remote-0' },
      createdAt: iso(0),
      generation: 1,
      pausedByUserMessageId: null,
      lastUserMessageId: null,
      remoteOrigin: {
        clientId: 'client-alpha',
        masterHostId: LOCAL_ID,
        masterCreationOperationId: uuid('90000000', 1),
        masterCreatedAt: iso(0),
        ...overrides,
      },
    }]
    rig.setStandingWatches(makeWatches())
    const primed = rig.phone.state(true, true, true)
    expect(primed.standingWatches).toHaveLength(1)

    const parseSpy = vi.spyOn(watcherPhoneStateSchema.shape.standingWatches, 'parse')
    const dateParseSpy = vi.spyOn(Date, 'parse')
    try {
      for (let i = 0; i < 10; i++) {
        // Fresh array & remoteOrigin object each tick with identical field values (as zod-parsed room state produces).
        rig.setStandingWatches(makeWatches())
        const next = rig.phone.state(true, true, true)
        expect(next.standingWatches).toBe(primed.standingWatches)
      }
      expect(parseSpy).not.toHaveBeenCalled()
      expect(dateParseSpy).not.toHaveBeenCalled()

      // Prime baseline before EACH single-field edit so removing any one comparison fails independently.
      for (const patch of [
        { clientId: 'client-beta' },
        { masterHostId: REMOTE_ID },
        { masterCreationOperationId: uuid('90000000', 2) },
        { masterCreatedAt: iso(60) },
      ]) {
        rig.setStandingWatches(makeWatches())
        const baseline = rig.phone.state(true, true, true)
        parseSpy.mockClear()
        rig.setStandingWatches(makeWatches(patch))
        const updated = rig.phone.state(true, true, true)
        expect(parseSpy).toHaveBeenCalledTimes(1)
        expect(updated.standingWatches).not.toBe(baseline.standingWatches)
        expect(updated).toStrictEqual(rig.freshUncachedState(true, true, true, updated.observedAt))
      }
    } finally {
      parseSpy.mockRestore()
      dateParseSpy.mockRestore()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks WatcherPhoneService.state() at 20 Hz across idle-watcher, watched-worker, and watcher-self streaming', () => {
    const PUSHES = 100
    const ROUNDS = 5

    const runScenario = (name: string, step: (rig: ReturnType<typeof createPhoneRig>, i: number) => void) => {
      const rig = createPhoneRig()
      for (let i = 0; i < 10; i++) {
        step(rig, i)
        rig.phone.state(true, true, true)
      }
      const roundMs: number[] = []
      let seq = 0
      for (let r = 0; r < ROUNDS; r++) {
        const start = performance.now()
        for (let i = 0; i < PUSHES; i++) {
          step(rig, seq++)
          rig.phone.state(true, true, true)
        }
        roundMs.push(performance.now() - start)
      }
      const med = median(roundMs)
      return { name, medianMsPer100Calls: round(med, 2), medianMsPerCall: round(med / PUSHES, 4) }
    }

    const results = {
      idleWatcherWorkerStream: runScenario('idleWatcherWorkerStream', (rig, i) => rig.stepUnrelatedRemoteWorker(i)),
      watchedWorkerStream: runScenario('watchedWorkerStream', (rig, i) => rig.stepWatchedRemoteWorker(i)),
      watcherSelfStream: runScenario('watcherSelfStream', (rig, i) => rig.stepWatcherSelfStream(i)),
    }
    console.log('WATCHER-PHONE-BENCH', JSON.stringify(results))
  })
})
