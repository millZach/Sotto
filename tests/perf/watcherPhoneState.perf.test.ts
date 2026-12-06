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
    delegatedFrom: id => children.get(id),
    watcherKinds: watchers,
    foreign: false,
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
  const sends = new DetailSends({
    state: () => ({ host: localSnap }),
    threadById: id => localView.thread(id),
    paneActivities: thread => thread.activities,
    presentedMessages: thread => thread.messages,
    revision: () => revision,
    certifiedActivitySignature: () => a => `${a.id}:${a.status}`,
    decorate: () => undefined,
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

  const frozenRequests = Object.freeze(requests) as WatcherRoomState['requests']
  const frozenReceipts = Object.freeze(liveReceipts) as WatcherRoomState['receipts']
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
  const buildRoom = (fixedObservedAt?: string): WatcherRoomState => ({
    current: { target: watcherTarget, projectId: 'codex:project-0', provider: 'codex', creationOperationId: uuid('70000000', 1), createdAt: iso(0) },
    currentOptions: { modelId: 'codex:gpt-5.4', reasoningEffort: 'high', runtimeMode: 'auto', status: roomCurrentStatus, connected: true, speed: null },
    runtimeMode: 'auto',
    standingWatches,
    ownChanges: [],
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
    watcherSendRecords: () => ({ deliveries: [], followups: [] }),
    watcherPhoneTurn: () => ({ steers: true, running: roomCurrentStatus === 'running' }),
    watcherFollowups: () => [],
  } as unknown as AgentControl

  const watcher = {
    state: () => buildRoom(),
    phoneSnapshot: () => wrapSnapshotThreadsGetter(hosts.snapshot()),
    phoneSnapshotIndex: (snap: AgentHostSnapshot) => hosts.index(snap),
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
    freshUncachedState,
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

  it('maintains exact parity across multi-phone flags, title/provider edits, silent-to-visible messages, needsYou cards, and preview expiry', async () => {
    const rig = createPhoneRig({ localCount: 40, remoteCount: 80 })
    // 1. All (mayAnswer, standing, steer) combinations match fresh uncached builds identically.
    for (const [mayAnswer, standing, steer] of [
      [true, true, true],
      [false, true, false],
      [true, false, false],
      [false, false, true],
    ] as const) {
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

    // 3. Appending a silent `NO_REPLY` message then streaming real text transitions cleanly.
    rig.appendWatcherMessage({ id: 'wm-silent', role: 'assistant', text: 'NO_REPLY', createdAt: iso(2500) })
    const withSilent = rig.phone.state(true, true, true)
    expect(withSilent.conversation.messages.some(m => m.id === 'wm-silent')).toBe(false)
    expect(withSilent).toStrictEqual(rig.freshUncachedState(true, true, true, withSilent.observedAt))

    rig.replaceLastWatcherMessage(last => ({ ...last, text: 'Now visible reply' }))
    const withVisible = rig.phone.state(true, true, true)
    expect(withVisible.conversation.messages.at(-1)?.id).toBe('wm-silent')
    expect(withVisible.conversation.messages.at(-1)?.text).toBe('Now visible reply')
    expect(withVisible).toStrictEqual(rig.freshUncachedState(true, true, true, withVisible.observedAt))

    // 4. `needsYou` cards appearing on a watched worker + Watcher's own open question, then clearing.
    rig.stepWatchedRemoteWorker(2, {
      requests: [{
        id: 'req-1',
        kind: 'permission',
        text: 'Run build?',
        options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
      }],
    })
    rig.setRoomQuestions([{
      id: uuid('90000000', 1),
      watcherThreadId: WATCHER_THREAD_ID,
      question: 'Pick one',
      options: [{ label: 'A' }, { label: 'B' }],
      state: 'open',
      at: iso(2600),
    }])
    const withCards = rig.phone.state(true, true, true)
    expect(withCards.needsYou).toHaveLength(2)
    expect(withCards).toStrictEqual(rig.freshUncachedState(true, true, true, withCards.observedAt))

    rig.stepWatchedRemoteWorker(3, { requests: [] })
    rig.setRoomQuestions([])
    const afterClear = rig.phone.state(true, true, true)
    expect(afterClear.needsYou).toEqual([])
    expect(afterClear).toStrictEqual(rig.freshUncachedState(true, true, true, afterClear.observedAt))

    // 5. Updating unfrozen standingWatches updates output immediately.
    rig.setStandingWatches([])
    const noWatches = rig.phone.state(true, true, true)
    expect(noWatches.standingWatches).toEqual([])
    expect(noWatches).toStrictEqual(rig.freshUncachedState(true, true, true, noWatches.observedAt))

    // 6. `DetailSends.phoneDetail()` respects `AttachmentPreviews.threadStamp()` across remember, expiry, and privacy toggle.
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
      const threadWithImg: AgentThread = makeThread(LOCAL_ID, WATCHER_THREAD_ID, 0, { kind: 'watcher', messages: [imgMsg] })
      const snapWithImg: AgentHostSnapshot = { ...emptyDesktopState(LOCAL_ID).host, hostId: LOCAL_ID, threads: [threadWithImg] }
      const imgSends = new DetailSends({
        state: () => ({ host: snapWithImg }),
        threadById: id => id === WATCHER_THREAD_ID ? threadWithImg : undefined,
        paneActivities: () => undefined,
        presentedMessages: t => t.messages,
        revision: () => 1,
        certifiedActivitySignature: () => a => a.id,
        previews: () => previews,
        dependencies: { streamingPublishCost: true },
      })

      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.messages[0]?.attachments).toBeUndefined()
      // Remember an image preview: stamp changes immediately even without bumping revision.
      await previews.remember(WATCHER_THREAD_ID, 'img-1', 'cmd-1', [
        { id: 'att-1', name: 'pic.png', mimeType: 'image/png', sizeBytes: 4, digest: 'a'.repeat(64) },
      ])
      const decorated = imgSends.phoneDetail(WATCHER_THREAD_ID)
      expect(decorated?.messages[0]?.attachments?.[0]?.preview).toEqual({ available: true })

      // Toggling history privacy off hides retained previews immediately.
      historyEnabled = false
      const hiddenByPrivacy = imgSends.phoneDetail(WATCHER_THREAD_ID)
      expect(hiddenByPrivacy?.messages[0]?.attachments).toBeUndefined()

      // Re-enabling history shows it again, then advancing clock past retention expires it cleanly.
      historyEnabled = true
      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.messages[0]?.attachments?.[0]?.preview).toEqual({ available: true })
      nowMs += 40 * 24 * 60 * 60 * 1_000
      expect(imgSends.phoneDetail(WATCHER_THREAD_ID)?.messages[0]?.attachments).toBeUndefined()
    } finally {
      rmSync(previewDir, { recursive: true, force: true })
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
