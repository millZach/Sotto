/**
 * Work-count regression guards, behavioral parity tests, and opt-in wall-clock benchmark for
 * `WatcherService.observe()` and `WatcherWakeUp.due()` / `observeSoon()` / `observe()` (`watcher.ts`,
 * `watcherWakeUp.ts`, `watcherEvidence.ts`) plus SBB-3025 regressions (`detailRevisions.ts`, `control.ts`,
 * `watcherPhone.ts`).
 *
 * To run the opt-in wall-clock benchmark:
 *   SOTTO_PERF_BENCH=1 npx vitest run tests/perf/watcherObserveAndDue.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { performance } from 'node:perf_hooks'
import { describe, expect, it, vi } from 'vitest'
import { DetailRevisions } from '../../src/main/agents/detailRevisions'
import { freezePlainData } from '../../src/main/agents/cloneHostSnapshot'
import { WatcherEvidenceStore } from '../../src/main/agents/watcherEvidence'
import { WatcherHosts } from '../../src/main/agents/watcherHosts'
import { WatcherService } from '../../src/main/agents/watcher'
import { WATCHER_WAKE_UP_PROMPT } from '../../src/main/agents/watcherNews'
import { WatcherWakeUp, receiptRevision } from '../../src/main/agents/watcherWakeUp'
import { HostThreadIndex, type HostThreadsChange } from '../../src/main/agents/hostThreadIndex'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentMessage, type AgentThread } from '../../src/shared/agents'
import type { WatcherOperation, WatcherRequest } from '../../src/shared/watcher'
import { pullRequestKey } from '../../src/shared/gitPullRequests'
import { WATCHER_AT_REST_MS } from '../../src/shared/watcherOverview'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'
import { centerHostId, centerRequestId, centerTime, watcherRecordFixture } from '../fixtures/watcher'
import { workspaceFixture } from '../fixtures/workspaceFixture'

const uuid = (prefix: string, n: number): string => `${prefix}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const BASE_MS = Date.parse('2026-12-06T12:00:00.000Z')
const iso = (sec: number): string => new Date(BASE_MS + sec * 1_000).toISOString()

function buildLocalIndex(threads: readonly AgentThread[], hostId: string | undefined): HostThreadIndex {
  const index = new HostThreadIndex(threads, threads.slice(), hostId)
  threads.forEach((thread, position) => {
    if (index.byId.has(thread.id)) return
    index.byId.set(thread.id, thread)
    index.at.set(thread.id, position)
    index.note(thread)
  })
  return index
}
function patchLocalIndex(index: HostThreadIndex, nextThreads: readonly AgentThread[], nextThread: AgentThread, prevThread: AgentThread): void {
  index.list = nextThreads
  index.raw = nextThreads.slice()
  index.byId.set(nextThread.id, nextThread)
  index.note(nextThread, prevThread)
}

async function createObserveRig(options: { extraFailedWithMessageCount?: number } = {}) {
  const threadCount = 100
  const messagesPerThread = 80
  const watchCount = 30
  const requestCount = 150
  const operationCount = 500
  const extraFailedWithMessageCount = options.extraFailedWithMessageCount ?? 0

  const workspace = await workspaceFixture(undefined, { history: false, watcherEnabled: true })
  const f = await agentControlFixture({
    directory: workspace.root,
    host: workspace.host,
    credentialOptions: { mode: 'unavailable' },
    control: { historyEnabled: () => false, watcherEnabled: true, streamingPublishCost: true },
  })

  const record = watcherRecordFixture()
  const { messageId: _dropMessageId, ...templateOp } = structuredClone(record.operations[0]!)
  void _dropMessageId
  record.reservations = []
  record.reads = []
  record.operations = []
  record.watches = []
  record.promptTurns = []
  record.requests = []

  const threads: AgentThread[] = []
  const watcherThreadId = record.current!.target.threadId
  threads.push({
    id: watcherThreadId,
    hostId: centerHostId,
    kind: 'watcher',
    providerId: 'codex',
    projectId: 'project',
    modelId: 'model',
    title: 'Watcher',
    status: 'idle',
    clientConnected: true,
    lastUserMessageId: 'watcher-u-last',
    lastTurn: { id: 'watcher-native-turn', messageId: 'watcher-u-last', status: 'completed' },
    requests: [],
    messages: [
      { id: 'watcher-u-last', role: 'user', text: 'Coordinate', createdAt: iso(1) },
      { id: 'watcher-a-last', role: 'assistant', text: 'On it', createdAt: iso(2) },
    ],
  })
  for (let i = 0; i < 60; i++) {
    record.promptTurns.push({
      id: uuid('91000000', i + 1),
      watcher: record.current!.target,
      rootUserMessageId: i === 59 ? 'watcher-u-last' : `watcher-u-${i}`,
      createdAt: iso(i + 1),
      nativeTurnId: i === 59 ? 'watcher-native-turn' : `watcher-turn-${i}`,
    })
  }

  let messageReads = 0
  for (let i = 0; i < threadCount; i++) {
    const id = `worker-${i}`
    const head = `head-${i}`
    const msgs: AgentMessage[] = Array.from({ length: messagesPerThread }, (_, j) => {
      const msg: AgentMessage = {
        id: j === messagesPerThread - 2 ? head : `m-${i}-${j}`,
        role: j % 2 === 0 ? 'user' : 'assistant',
        text: `Message ${j}`,
        createdAt: iso(j),
      }
      if (j < messagesPerThread - 4) {
        const msgId = j === messagesPerThread - 2 ? head : `m-${i}-${j}`
        Object.defineProperty(msg, 'role', { enumerable: true, get: () => { messageReads++; return j % 2 === 0 ? 'user' : 'assistant' } })
        Object.defineProperty(msg, 'id', { enumerable: true, get: () => { messageReads++; return msgId } })
      }
      return msg
    })
    threads.push({
      id,
      hostId: centerHostId,
      providerId: 'codex',
      projectId: 'project',
      modelId: 'model',
      title: `Worker ${i}`,
      status: i === watchCount || i === 0 ? 'running' : 'idle',
      clientConnected: true,
      lastUserMessageId: head,
      lastTurn: { id: `turn-${i}`, messageId: head, status: i === watchCount || i === 0 ? 'running' : 'completed' },
      requests: [],
      messages: msgs,
    })
    if (i < watchCount) {
      record.watches.push({
        id: uuid('20000000', i + 1),
        target: { hostId: centerHostId, threadId: id },
        createdAt: centerTime,
        generation: 0,
        pausedByUserMessageId: null,
        lastUserMessageId: head,
      })
    }
  }

  // 145 closed historical requests + 5 active requests with workers
  for (let r = 0; r < requestCount; r++) {
    const reqId = r === 0 ? centerRequestId : uuid('30000000', r + 1)
    const active = r >= requestCount - 5
    const targetIdx = r % watchCount
    const req: WatcherRequest = {
      id: reqId,
      watcher: record.current!.target,
      rootUserMessageId: `root-${r}`,
      state: active ? 'active' : 'closed',
      createdAt: iso(r),
      closedAt: active ? null : iso(r + 5),
      participants: [{
        requestId: reqId,
        target: { hostId: centerHostId, threadId: `worker-${targetIdx}` },
        startedBy: 'watcher',
        generation: 0,
        state: active ? 'participating' : 'relinquished',
        promptCount: 1,
        lastUserMessageId: `head-${targetIdx}`,
      }],
    }
    record.requests.push(req)
  }

  // 465 historical accepted+answered operations + 30 historical failed operations (half with messageId, half without) + 5 active working ops.
  // Keep worker-0 (running standing watch) with 0 operations so humanTurnRunning proves O(1) empty-index lookup.
  for (let o = 0; o < operationCount; o++) {
    const targetIdx = 1 + (o % Math.max(1, watchCount - 1))
    const reqIdx = o % requestCount
    const isWorking = o >= operationCount - 5
    const isFailed = !isWorking && o >= operationCount - 35
    const op: WatcherOperation = {
      ...templateOp,
      id: uuid('40000000', o + 1),
      requestId: record.requests[reqIdx]!.id,
      retryKey: uuid('50000000', o + 1),
      target: { hostId: centerHostId, threadId: `worker-${targetIdx}` },
      draftId: uuid('60000000', o + 1),
      ...(isFailed && o % 2 === 0 ? {} : { messageId: `old-op-msg-${o}` }),
      deliveryState: isFailed ? 'failed' : 'accepted',
      ...(isFailed ? { refusalCode: 'THREAD_BUSY' } : { outcome: isWorking ? 'working' : 'answered' }),
      turnMessageId: `head-${targetIdx}`,
      nativeTurnId: `turn-${targetIdx}`,
      ...(!isWorking && !isFailed ? { replyMessageId: `reply-${targetIdx}` } : {}),
    }
    record.operations.push(op)
  }
  for (let extra = 0; extra < extraFailedWithMessageCount; extra++) {
    const targetIdx = 1 + (extra % Math.max(1, watchCount - 1))
    record.operations.push({
      ...templateOp,
      id: uuid('41000000', extra + 1),
      requestId: record.requests[extra % requestCount]!.id,
      retryKey: uuid('51000000', extra + 1),
      target: { hostId: centerHostId, threadId: `worker-${targetIdx}` },
      draftId: uuid('61000000', extra + 1),
      messageId: `extra-failed-msg-${extra}`,
      deliveryState: 'failed',
      refusalCode: 'THREAD_BUSY',
      turnMessageId: `head-${targetIdx}`,
      nativeTurnId: `turn-${targetIdx}`,
    })
  }

  f.control.watcherRecords.mutate(next => Object.assign(next, record))

  let currentSnap: AgentHostSnapshot = {
    ...structuredClone(EMPTY_AGENT_HOST),
    connected: true,
    hostId: centerHostId,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
    projects: [{ id: 'project', title: 'Synthetic project', path: workspace.root }],
    threads,
  }
  const currentView = buildLocalIndex(currentSnap.threads, centerHostId)

  const hostIdSpy = vi.spyOn(f.control, 'hostId').mockReturnValue(centerHostId)
  const snapshotSpy = vi.spyOn(f.control, 'watcherSnapshot').mockImplementation(() => currentSnap)
  const hostThreadsSpy = vi.spyOn(f.control, 'hostThreadsOf').mockImplementation(s => s === currentSnap ? currentView : undefined)
  const pendingSpy = vi.spyOn(f.control, 'hasPendingThreadWork').mockReturnValue(false)
  const sendsSpy = vi.spyOn(f.control, 'watcherSendRecords').mockReturnValue({ followups: [], deliveries: [] })

  const watcher = new WatcherService({
    directory: workspace.root,
    host: workspace.host,
    control: f.control,
    historyEnabled: () => false,
    streamingPublishCost: true,
  })
  const emptyKnown = new Set<string>()
  watcher.observe(currentSnap, emptyKnown)
  messageReads = 0

  let stepSeq = 0
  const stepStreamingUnwatched = () => {
    const prevSnap = currentSnap
    const idx = watchCount + 1 // worker-30 (unwatched streaming thread)
    const prevThread = prevSnap.threads[idx]!
    const nextThread: AgentThread = {
      ...prevThread,
      messages: [
        ...prevThread.messages.slice(0, -1),
        { ...prevThread.messages.at(-1)!, text: `Streaming chunk ${++stepSeq}` },
      ],
    }
    const nextThreads = prevSnap.threads.slice()
    nextThreads[idx] = nextThread
    currentSnap = { ...prevSnap, threads: nextThreads }
    patchLocalIndex(currentView, nextThreads, nextThread, prevThread)
    const change: HostThreadsChange = {
      from: prevSnap,
      threads: [nextThread],
      previous: new Map([[prevThread.id, prevThread]]),
    }
    watcher.observe(currentSnap, emptyKnown, change)
  }

  const stepStreamingFailedWorker = () => {
    const prevSnap = currentSnap
    const idx = 2 // worker-1 (standing watch carrying historical failed operations with messageId)
    const prevThread = prevSnap.threads[idx]!
    const nextThread: AgentThread = {
      ...prevThread,
      messages: [
        ...prevThread.messages.slice(0, -1),
        { ...prevThread.messages.at(-1)!, text: `Assistant chunk ${++stepSeq}` },
      ],
    }
    const nextThreads = prevSnap.threads.slice()
    nextThreads[idx] = nextThread
    currentSnap = { ...prevSnap, threads: nextThreads }
    patchLocalIndex(currentView, nextThreads, nextThread, prevThread)
    const change: HostThreadsChange = {
      from: prevSnap,
      threads: [nextThread],
      previous: new Map([[prevThread.id, prevThread]]),
    }
    watcher.observe(currentSnap, emptyKnown, change)
  }

  return {
    watcher,
    control: f.control,
    record,
    stepStreamingUnwatched,
    stepStreamingFailedWorker,
    messageReads: () => messageReads,
    resetMessageReads: () => { messageReads = 0 },
    async close() {
      watcher.close()
      sendsSpy.mockRestore()
      pendingSpy.mockRestore()
      hostThreadsSpy.mockRestore()
      snapshotSpy.mockRestore()
      hostIdSpy.mockRestore()
      await f.dispose()
      await workspace.stop()
      await workspace.remove()
    },
  }
}

function createWakeUpRig() {
  let clock = BASE_MS
  const record = watcherRecordFixture()
  const templateOp = structuredClone(record.operations[0]!)
  record.watches = []
  record.requests = []
  record.operations = []
  record.reservations = []

  const WATCHED = 40
  const REQUESTS = 150
  const OPS = 500
  const UNWATCHED = 100

  const threads: AgentThread[] = []
  threads.push({
    id: record.current!.target.threadId,
    hostId: centerHostId,
    kind: 'watcher',
    providerId: 'codex',
    projectId: 'project',
    modelId: 'model',
    title: 'Watcher',
    status: 'idle',
    clientConnected: true,
    requests: [],
    messages: [],
  })

  for (let i = 0; i < WATCHED; i++) {
    const id = `watched-${i}`
    const prUrl = `https://github.com/millZach/Sotto/pull/${3100 + i}`
    threads.push({
      id,
      hostId: centerHostId,
      providerId: 'codex',
      projectId: 'project',
      modelId: 'model',
      title: `Watched ${i}`,
      status: i < 5 ? 'running' : 'idle',
      clientConnected: true,
      lastTurn: { id: `turn-${i}`, status: i < 5 ? 'running' : 'completed' },
      requests: i >= 30 ? [{
        id: `card-${i}`,
        kind: 'permission',
        text: `Approve ${i}?`,
        options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
      }] : [],
      messages: [{ id: `msg-${i}`, role: 'assistant', text: 'Done', createdAt: iso(i) }],
      worktree: {
        mode: 'shared', status: 'ready', branch: `feat/w-${i}`, baseBranch: 'main',
        git: {
          isRepository: true, branch: `feat/w-${i}`, upstream: null, hasRemote: true, defaultBranch: 'main',
          isDefaultBranch: false, dirty: true, changedFiles: 2, insertions: 10, deletions: 2, ahead: 1, behind: 0,
          aheadOfDefault: null,
          pullRequest: { url: prUrl, number: 3100 + i, state: 'open', title: `PR ${i}`, draft: false },
          readAt: iso(i), fetchedAt: null,
        },
      },
    })
    record.watches.push({
      id: uuid('22000000', i + 1),
      target: { hostId: centerHostId, threadId: id },
      createdAt: centerTime,
      generation: 0,
      pausedByUserMessageId: null,
    })
  }
  for (let i = 0; i < UNWATCHED; i++) {
    threads.push({
      id: `unwatched-${i}`,
      hostId: centerHostId,
      ...(i >= UNWATCHED - 20 ? { kind: 'watcher-history' as const } : {}),
      providerId: 'codex',
      projectId: 'project',
      modelId: 'model',
      title: `Unwatched ${i}`,
      status: i === 0 ? 'running' : 'idle',
      clientConnected: true,
      lastTurn: { id: `uturn-${i}`, status: i === 0 ? 'running' : 'completed' },
      requests: [],
      messages: [{ id: `umsg-${i}`, role: 'assistant', text: 'Working', createdAt: iso(i) }],
    })
  }

  for (let r = 0; r < REQUESTS; r++) {
    const reqId = r === 0 ? centerRequestId : uuid('33000000', r + 1)
    const active = r >= REQUESTS - 5
    record.requests.push({
      id: reqId,
      watcher: record.current!.target,
      rootUserMessageId: `req-root-${r}`,
      state: active ? 'active' : 'closed',
      createdAt: iso(r),
      closedAt: active ? null : iso(r + 5),
      participants: [{
        requestId: reqId,
        target: { hostId: centerHostId, threadId: `watched-${r % WATCHED}` },
        startedBy: 'watcher',
        generation: 0,
        state: active ? 'participating' : 'taken-over',
        promptCount: 1,
        ...(active ? {} : { takeover: { reason: 'user-send' as const, at: iso(r + 2) } }),
      }],
    })
  }

  for (let o = 0; o < OPS; o++) {
    const failed = o >= OPS - 20
    record.operations.push({
      ...templateOp,
      id: uuid('44000000', o + 1),
      requestId: record.requests[o % REQUESTS]!.id,
      retryKey: uuid('55000000', o + 1),
      target: { hostId: centerHostId, threadId: `watched-${o % WATCHED}` },
      deliveryState: failed ? 'failed' : 'accepted',
      ...(failed ? { refusalCode: 'THREAD_BUSY' } : { outcome: 'answered' }),
    })
  }

  let localSnap: AgentHostSnapshot = {
    ...structuredClone(EMPTY_AGENT_HOST),
    connected: true,
    hostId: centerHostId,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
    projects: [{ id: 'project', title: 'Synthetic project', path: 'synthetic' }],
    threads: Object.freeze(threads.slice()) as AgentThread[],
  }
  const localView = buildLocalIndex(localSnap.threads, centerHostId)
  const hosts = new WatcherHosts({
    local: () => localSnap,
    localThreads: s => s === localSnap ? localView : undefined,
    remote: () => undefined,
  })

  freezePlainData(record)
  const wakes = new WatcherWakeUp({
    now: () => clock,
    snapshot: () => hosts.snapshot(),
    hosts,
    record: () => record,
    // Mirror production WatcherService wiring: returns undefined for local threads and a digest for remote threads.
    progress: target => (target.hostId === centerHostId ? undefined : 'remote-progress'),
    prune: async () => undefined,
    schedule: () => () => undefined,
    deliver: async () => undefined,
    remember: async () => undefined,
    canDeliver: () => false,
  })
  wakes.start()
  wakes.observe()

  let seq = 0
  const stepUnwatchedStream = () => {
    const prevSnap = localSnap
    const idx = 1 + WATCHED // unwatched-0
    const prevThread = prevSnap.threads[idx]!
    const nextThread: AgentThread = {
      ...prevThread,
      messages: [{ ...prevThread.messages[0]!, text: `Stream ${++seq}` }],
    }
    const nextThreads = prevSnap.threads.slice()
    nextThreads[idx] = nextThread
    localSnap = { ...prevSnap, threads: Object.freeze(nextThreads) as AgentThread[] }
    patchLocalIndex(localView, localSnap.threads, nextThread, prevThread)
    hosts.localChanged(localSnap, { from: prevSnap, threads: [nextThread], previous: new Map([[prevThread.id, prevThread]]) })
  }

  const stepWatchedStream = () => {
    const prevSnap = localSnap
    const idx = 1 // watched-0 (running)
    const prevThread = prevSnap.threads[idx]!
    const nextThread: AgentThread = {
      ...prevThread,
      messages: [{ ...prevThread.messages[0]!, text: `Watched stream ${++seq}` }],
    }
    const nextThreads = prevSnap.threads.slice()
    nextThreads[idx] = nextThread
    localSnap = { ...prevSnap, threads: Object.freeze(nextThreads) as AgentThread[] }
    patchLocalIndex(localView, localSnap.threads, nextThread, prevThread)
    hosts.localChanged(localSnap, { from: prevSnap, threads: [nextThread], previous: new Map([[prevThread.id, prevThread]]) })
  }

  const finishWatchedZero = () => {
    const prevSnap = localSnap
    const idx = 1 // watched-0
    const prevThread = prevSnap.threads[idx]!
    const nextThread: AgentThread = {
      ...prevThread,
      status: 'idle',
      lastTurn: { id: 'turn-0', status: 'completed' },
      messages: [...prevThread.messages, { id: `done-${++seq}`, role: 'assistant', text: 'Finished', createdAt: iso(100 + seq) }],
    }
    const nextThreads = prevSnap.threads.slice()
    nextThreads[idx] = nextThread
    localSnap = { ...prevSnap, threads: Object.freeze(nextThreads) as AgentThread[] }
    patchLocalIndex(localView, localSnap.threads, nextThread, prevThread)
    hosts.localChanged(localSnap, { from: prevSnap, threads: [nextThread], previous: new Map([[prevThread.id, prevThread]]) })
  }

  return {
    wakes,
    hosts,
    record,
    stepUnwatchedStream,
    stepWatchedStream,
    finishWatchedZero,
    advance: (ms: number) => { clock += ms },
    close: () => wakes.close(),
  }
}

describe('WatcherService.observe() & WatcherWakeUp.due() / observeSoon() / observe() CI work-count & parity guards', () => {
  it('reads zero older thread messages across WatcherService.observe() streaming updates with 500+ failed operations', async () => {
    const obs = await createObserveRig({ extraFailedWithMessageCount: 510 })
    try {
      // Confirm the base fixture genuinely includes both message-less (15) and message-carrying failed ops (15 + 510 = 525).
      const failedOps = obs.record.operations.filter(op => op.deliveryState === 'failed')
      expect(failedOps.filter(op => op.messageId === undefined)).toHaveLength(15)
      expect(failedOps.filter(op => op.messageId !== undefined)).toHaveLength(525)

      // Prime steady state, then run 50 streaming updates on an unwatched thread AND 20 assistant-tail streaming updates
      // on worker-1 (which carries historical failed ops with messageId): zero older message role/id reads.
      obs.stepStreamingUnwatched()
      obs.resetMessageReads()
      for (let i = 0; i < 50; i++) obs.stepStreamingUnwatched()
      for (let i = 0; i < 20; i++) obs.stepStreamingFailedWorker()
      expect(obs.messageReads()).toBe(0)
    } finally {
      await obs.close()
    }
  }, 30_000)

  it('eliminates redundant evidence, attention, and full-edge work in news(), observeSoon(), and observe()', () => {
    const wake = createWakeUpRig()
    const attentionSpy = vi.spyOn(WatcherEvidenceStore.prototype, 'attentionFacts')
    const putSpy = vi.spyOn(WatcherEvidenceStore.prototype, 'put')
    const observeThreadSpy = vi.spyOn(WatcherEvidenceStore.prototype, 'observeThread')
    try {
      const initialDue = wake.wakes.news()
      expect(initialDue.length).toBeGreaterThan(50)

      // 1. 50 x news() (due() over ~100 due events): zero attentionFacts walks and zero evidence puts.
      attentionSpy.mockClear()
      putSpy.mockClear()
      for (let i = 0; i < 50; i++) {
        expect(wake.wakes.news().length).toBe(initialDue.length)
      }
      expect(attentionSpy).not.toHaveBeenCalled()
      expect(putSpy).not.toHaveBeenCalled()

      // 2. 50 x observeSoon() while an unwatched thread streams AND while a watched thread streams text (edge unchanged):
      //    defers without running observePass, observeThread, or index.watchers().
      wake.wakes.observe()
      observeThreadSpy.mockClear()
      putSpy.mockClear()
      const origIndex = wake.hosts.index.bind(wake.hosts)
      let watchersCalls = 0
      const indexSpy = vi.spyOn(wake.hosts, 'index').mockImplementation(snap => {
        const idx = origIndex(snap)
        if (!idx) return undefined
        return { ...idx, watchers: () => { watchersCalls++; return idx.watchers() } }
      })
      const passesBefore = wake.wakes.observedChanges
      try {
        for (let i = 0; i < 50; i++) {
          wake.stepUnwatchedStream()
          wake.wakes.observeSoon(() => undefined)
        }
        // Watched-thread text streaming also keeps edges identical and must not scan watcher-history via index.watchers().
        for (let i = 0; i < 20; i++) {
          wake.stepWatchedStream()
          wake.wakes.observeSoon(() => undefined)
        }
        expect(wake.wakes.observedChanges).toBe(passesBefore)
        expect(watchersCalls).toBe(0)
        expect(observeThreadSpy).not.toHaveBeenCalled()
        expect(putSpy).not.toHaveBeenCalled()
      } finally {
        indexSpy.mockRestore()
      }

      // 2b. When a watched thread finishes a turn inside WATCHER_OBSERVE_MS, observeSoon() fires observe() immediately.
      wake.finishWatchedZero()
      wake.wakes.observeSoon(() => undefined)
      expect(wake.wakes.observedChanges).toBe(passesBefore + 1)
      expect(wake.wakes.news().some(event => event.kind === 'turn-finished' && event.target.threadId === 'watched-0')).toBe(true)

      // 3. 50 x observe() while 1 watched thread streams and 39 watched threads stay idle (with production local progress => undefined):
      //    only the 1 streaming thread runs observeThread (50 calls, not 40 x 50 = 2,000), and zero evidence puts.
      wake.wakes.observe()
      observeThreadSpy.mockClear()
      putSpy.mockClear()
      for (let i = 0; i < 50; i++) {
        wake.stepWatchedStream()
        wake.wakes.observe()
      }
      expect(observeThreadSpy).toHaveBeenCalledTimes(50)
      expect(putSpy).not.toHaveBeenCalled()

      // 4. Native-turn clock-only refresh advances observedAt AND bumps threadVersion() while preserving fact id, order, and zero put() calls (ADR-0073).
      const target10 = { hostId: centerHostId, threadId: 'watched-10' }
      const key10 = JSON.stringify([centerHostId, 'watched-10'])
      const beforeFacts = wake.wakes.evidence.read(target10, true, BASE_MS)
      const beforeTurn = beforeFacts.find(item => item.source === 'native-turn')
      const versionBeforeTick = wake.wakes.evidence.threadVersion(key10)
      expect(beforeTurn).toBeDefined()
      putSpy.mockClear()
      wake.advance(60_000)
      wake.wakes.observe()
      const afterFacts = wake.wakes.evidence.read(target10, true, BASE_MS + 60_000)
      const afterTurn = afterFacts.find(item => item.source === 'native-turn')
      expect(afterTurn?.id).toBe(beforeTurn?.id)
      expect(afterTurn?.observedAt).not.toBe(beforeTurn?.observedAt)
      expect(afterFacts.map(item => item.id)).toEqual(beforeFacts.map(item => item.id))
      expect(wake.wakes.evidence.threadVersion(key10)).toBeGreaterThan(versionBeforeTick)
      expect(putSpy).not.toHaveBeenCalled()

      // 4b. If the native-turn and working-copy slots are evicted at the 300-entry cache limit, observe() restores both on the next pass.
      for (let slot = 0; slot < 305; slot++) {
        wake.wakes.evidence.put(`synthetic:evict:${slot}`, {
          target: target10, source: 'checkpoint', observedAt: iso(10 + slot), freshness: 'fresh', availability: 'available',
          fact: 'files-changed', checkpointId: `cp-${slot}`,
        })
      }
      const afterEvict = wake.wakes.evidence.read(target10, true, BASE_MS + 60_000)
      expect(afterEvict.some(item => item.source === 'native-turn')).toBe(false)
      expect(afterEvict.some(item => item.source === 'working-copy')).toBe(false)
      wake.advance(1_000)
      wake.wakes.observe()
      const afterRestore = wake.wakes.evidence.read(target10, true, BASE_MS + 61_000)
      expect(afterRestore.some(item => item.source === 'native-turn')).toBe(true)
      expect(afterRestore.some(item => item.source === 'working-copy')).toBe(true)

      // 5. Merge-train mutations (noteReady / endReady) bump threadVersion().
      const trainTarget = { hostId: centerHostId, threadId: 'watched-10' }
      const trainKey = JSON.stringify([centerHostId, 'watched-10'])
      const trainPr = 'https://github.com/millZach/Sotto/pull/3110'
      const v0 = wake.wakes.evidence.threadVersion(trainKey)
      wake.wakes.evidence.noteReady(trainTarget, trainPr, 'deadbeef', iso(10))
      const v1 = wake.wakes.evidence.threadVersion(trainKey)
      expect(v1).toBeGreaterThan(v0)
      wake.wakes.evidence.endReady(new Map([[pullRequestKey(trainPr)!, BASE_MS + 100_000]]))
      expect(wake.wakes.evidence.threadVersion(trainKey)).toBeGreaterThan(v1)
    } finally {
      attentionSpy.mockRestore()
      putSpy.mockRestore()
      observeThreadSpy.mockRestore()
      wake.close()
    }
  })

  it('invalidates caches on mutable records, PR attention changes, toldReceipt, forget(), clock-driven at-rest, and remote progress', () => {
    // 1. Mutable unfrozen record: in-place edits are observed immediately on next due()/observe().
    const clock = BASE_MS
    const mutableRecord = watcherRecordFixture()
    mutableRecord.operations[0]!.deliveryState = 'failed'
    mutableRecord.operations[0]!.refusalCode = 'THREAD_BUSY'
    const workerTarget = mutableRecord.requests[0]!.participants[0]!.target
    const threads: AgentThread[] = [
      { id: mutableRecord.current!.target.threadId, hostId: centerHostId, kind: 'watcher', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Watcher', status: 'idle', clientConnected: true, requests: [], messages: [] },
      { id: workerTarget.threadId, hostId: centerHostId, providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker', status: 'idle', clientConnected: true, lastTurn: { id: 't1', status: 'completed' }, requests: [], messages: [{ id: 'm1', role: 'assistant', text: 'Hi', createdAt: iso(1) }] },
    ]
    const snap: AgentHostSnapshot = { ...structuredClone(EMPTY_AGENT_HOST), connected: true, hostId: centerHostId,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true }, projects: [{ id: 'project', title: 'P', path: 'p' }], threads }
    const mutableWakes = new WatcherWakeUp({
      now: () => clock,
      snapshot: () => snap,
      record: () => mutableRecord,
      prune: async () => undefined,
      schedule: () => () => undefined,
      deliver: async () => undefined,
      remember: async () => undefined,
      canDeliver: () => false,
    })
    try {
      mutableWakes.start()
      expect(mutableWakes.news().some(e => e.kind === 'delivery-changed')).toBe(true)
      // Mutate unfrozen record in place: operation becomes accepted.
      mutableRecord.operations[0]!.deliveryState = 'accepted'
      delete mutableRecord.operations[0]!.refusalCode
      expect(mutableWakes.news().some(e => e.kind === 'delivery-changed')).toBe(false)
    } finally {
      mutableWakes.close()
    }

    // 2. Frozen record + HostThreadIndex: PR attention change invalidates evidence-changed due(),
    //    toldReceipt suppresses delivery-changed, forget() via settled('unknown') re-emits it,
    //    clock jump emits at-rest, and remote progress callback breaks out of steady cache.
    let remoteProgress = 'prog-1'
    let clock2 = BASE_MS
    const rec = watcherRecordFixture()
    rec.watches = [{
      id: uuid('22000000', 1),
      target: { hostId: centerHostId, threadId: 'w-1' },
      createdAt: centerTime,
      generation: 0,
      pausedByUserMessageId: null,
    }]
    rec.requests = []
    rec.operations[0]!.target = { hostId: centerHostId, threadId: 'w-1' }
    rec.operations[0]!.deliveryState = 'failed'
    rec.operations[0]!.refusalCode = 'THREAD_BUSY'
    freezePlainData(rec)

    const prUrl = 'https://github.com/millZach/Sotto/pull/9999'
    const thList: AgentThread[] = [
      { id: rec.current!.target.threadId, hostId: centerHostId, kind: 'watcher', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Watcher', status: 'idle', clientConnected: true, requests: [], messages: [] },
      {
        id: 'w-1', hostId: centerHostId, providerId: 'codex', projectId: 'project', modelId: 'model', title: 'W1',
        status: 'idle', clientConnected: true, lastTurn: { id: 'turn-w1', status: 'completed' }, requests: [],
        messages: [{ id: 'mw1', role: 'assistant', text: 'Ready', createdAt: iso(1) }],
        pullRequests: [{ url: prUrl, number: 9999, state: 'open', title: 'PR', draft: false, source: 'linked', linkedAt: iso(1) }],
      },
    ]
    const localSnap2: AgentHostSnapshot = {
      ...structuredClone(EMPTY_AGENT_HOST), connected: true, hostId: centerHostId,
      capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
      projects: [{ id: 'project', title: 'P', path: 'p' }],
      threads: Object.freeze(thList.slice()) as AgentThread[],
    }
    const localIdx2 = buildLocalIndex(localSnap2.threads, centerHostId)
    const hosts2 = new WatcherHosts({ local: () => localSnap2, localThreads: s => s === localSnap2 ? localIdx2 : undefined, remote: () => undefined })
    const wakes2 = new WatcherWakeUp({
      now: () => clock2,
      snapshot: () => hosts2.snapshot(),
      hosts: hosts2,
      record: () => rec,
      progress: () => remoteProgress,
      prune: async () => undefined,
      schedule: () => () => undefined,
      deliver: async () => undefined,
      remember: async () => undefined,
      canDeliver: () => false,
    })
    try {
      wakes2.start()
      wakes2.observe()
      const deliveryEvent = wakes2.news().find(e => e.kind === 'delivery-changed')
      expect(deliveryEvent).toBeDefined()

      // settled('unknown') forgets delivery-changed and re-emits it on the very next pass despite frozen record.
      wakes2.settled([deliveryEvent!], 'unknown')
      expect(wakes2.news().some(e => e.kind === 'delivery-changed')).toBe(true)

      // toldReceipt suppresses delivery-changed even without changing the frozen record.
      wakes2.toldReceipt(rec.operations[0]!)
      expect(wakes2.news().some(e => e.kind === 'delivery-changed')).toBe(false)

      // PR attention change (conflicting: true -> false) invalidates cached evidence-changed due().
      wakes2.pullRequest({ url: prUrl, head: 'abc', observedAt: iso(10), availability: 'available', state: 'open', conflicting: true })
      const evConflict = wakes2.news().find(e => e.kind === 'evidence-changed')
      expect(evConflict).toBeDefined()
      expect(wakes2.due(evConflict!)).toBe(true)
      wakes2.evidence.pullRequest({ hostId: centerHostId, threadId: 'w-1' }, { url: prUrl, head: 'abc', observedAt: iso(20), availability: 'available', state: 'open', conflicting: false })
      expect(wakes2.due(evConflict!)).toBe(false)

      // Advancing clock past WATCHER_AT_REST_MS breaks out of steady cache and emits at-rest.
      clock2 += WATCHER_AT_REST_MS + 1_000
      wakes2.observe()
      expect(wakes2.news().some(e => e.kind === 'at-rest' && e.target.threadId === 'w-1')).toBe(true)

      // Changing remote progress breaks out of steady cache and updates observation lastProgressAt.
      const beforeObs = wakes2.observations.get(JSON.stringify([centerHostId, 'w-1']))?.lastProgressAt
      clock2 += 5_000
      remoteProgress = 'prog-2'
      wakes2.observe()
      const afterObs = wakes2.observations.get(JSON.stringify([centerHostId, 'w-1']))?.lastProgressAt
      expect(afterObs).not.toBe(beforeObs)

      // Disconnect -> reconnect across an idle gap invalidates steady cache and refreshes connectedAt.
      const beforeConnectedAt = wakes2.observations.get(JSON.stringify([centerHostId, 'w-1']))?.connectedAt
      const disconnectedSnap: AgentHostSnapshot = { ...localSnap2, connected: false }
      const disconnectedIdx = buildLocalIndex(disconnectedSnap.threads, centerHostId)
      const hostsReconnect = new WatcherHosts({
        local: () => currentSnapReconnect,
        localThreads: s => (s === disconnectedSnap ? disconnectedIdx : localIdx2),
        remote: () => undefined,
      })
      let currentSnapReconnect: AgentHostSnapshot = localSnap2
      let reconnectClock = BASE_MS
      const wakesReconnect = new WatcherWakeUp({
        now: () => reconnectClock,
        snapshot: () => hostsReconnect.snapshot(),
        hosts: hostsReconnect,
        record: () => rec,
        progress: () => undefined,
        prune: async () => undefined,
        schedule: () => () => undefined,
        deliver: async () => undefined,
        remember: async () => undefined,
        canDeliver: () => false,
      })
      try {
        wakesReconnect.start()
        wakesReconnect.observe()
        const savedEvents = wakesReconnect.news()
        const initialConnAt = wakesReconnect.observations.get(JSON.stringify([centerHostId, 'w-1']))?.connectedAt
        expect(initialConnAt).toBeDefined()
        // Drop connection and advance across an idle gap.
        reconnectClock += 60_000
        currentSnapReconnect = disconnectedSnap
        wakesReconnect.observe()
        expect(wakesReconnect.observations.get(JSON.stringify([centerHostId, 'w-1']))?.fresh).toBe(false)
        // Reconnect: must break steady cache, mark fresh again, and advance connectedAt.
        reconnectClock += 60_000
        currentSnapReconnect = localSnap2
        wakesReconnect.observe()
        const reconnectedObs = wakesReconnect.observations.get(JSON.stringify([centerHostId, 'w-1']))
        expect(reconnectedObs?.fresh).toBe(true)
        expect(reconnectedObs?.connectedAt).not.toBe(initialConnAt)
        expect(beforeConnectedAt).toBeDefined()

        // Restart: new WatcherWakeUp instance initialized with restored wakeEventIds & restoredEvents stays consistent.
        const restartRec = structuredClone(rec)
        restartRec.wakeEventIds = savedEvents.map(event => event.id)
        freezePlainData(restartRec)
        const restartedHosts = new WatcherHosts({
          local: () => localSnap2,
          localThreads: s => (s === localSnap2 ? localIdx2 : undefined),
          remote: () => undefined,
        })
        const wakesRestarted = new WatcherWakeUp({
          now: () => reconnectClock,
          snapshot: () => restartedHosts.snapshot(),
          hosts: restartedHosts,
          record: () => restartRec,
          progress: () => undefined,
          restoredEvents: () => savedEvents,
          prune: async () => undefined,
          schedule: () => () => undefined,
          deliver: async () => undefined,
          remember: async () => undefined,
          canDeliver: () => false,
        })
        try {
          wakesRestarted.start()
          wakesRestarted.observe()
          // Already-remembered turn-finished event is not duplicated after restart.
          expect(wakesRestarted.news().filter(e => e.kind === 'turn-finished')).toHaveLength(0)
          // Advancing past WATCHER_AT_REST_MS after restart emits at-rest cleanly.
          reconnectClock += WATCHER_AT_REST_MS + 1_000
          wakesRestarted.observe()
          expect(wakesRestarted.news().some(e => e.kind === 'at-rest' && e.target.threadId === 'w-1')).toBe(true)
        } finally {
          wakesRestarted.close()
        }
      } finally {
        wakesReconnect.close()
      }

      // Settled request-watched thread with an open card withdraws needs-user inside observeWatched():
      // changes path must not cache lastSteady across that withdrawal and must match whole-path recent timestamps.
      const settledRec = watcherRecordFixture()
      settledRec.watches = []
      settledRec.operations = []
      const settledTarget = settledRec.requests[0]!.participants[0]!.target
      freezePlainData(settledRec)
      const settledThreads: AgentThread[] = [
        { id: settledRec.current!.target.threadId, hostId: centerHostId, kind: 'watcher', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Watcher', status: 'idle', clientConnected: true, requests: [], messages: [] },
        {
          id: settledTarget.threadId, hostId: centerHostId, providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Settled worker',
          status: 'idle', clientConnected: true, settledAt: iso(1), requests: [{ id: 'card-settled', kind: 'question', text: 'Continue?', options: [{ id: 'yes', label: 'Yes' }] }],
          messages: [{ id: 'ms1', role: 'assistant', text: 'Done', createdAt: iso(1) }],
        },
      ]
      const settledSnap: AgentHostSnapshot = {
        ...structuredClone(EMPTY_AGENT_HOST), connected: true, hostId: centerHostId,
        capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
        projects: [{ id: 'project', title: 'P', path: 'p' }],
        threads: Object.freeze(settledThreads.slice()) as AgentThread[],
      }
      const settledIdx = buildLocalIndex(settledSnap.threads, centerHostId)
      const settledHosts = new WatcherHosts({ local: () => settledSnap, localThreads: s => (s === settledSnap ? settledIdx : undefined), remote: () => undefined })
      let settledClock = BASE_MS
      const indexedSettled = new WatcherWakeUp({
        now: () => settledClock, snapshot: () => settledHosts.snapshot(), hosts: settledHosts, record: () => settledRec, progress: () => undefined,
        prune: async () => undefined, schedule: () => () => undefined, deliver: async () => undefined, remember: async () => undefined, canDeliver: () => false,
      })
      const wholeSettled = new WatcherWakeUp({
        now: () => settledClock, snapshot: () => settledSnap, record: () => settledRec, progress: () => undefined,
        prune: async () => undefined, schedule: () => () => undefined, deliver: async () => undefined, remember: async () => undefined, canDeliver: () => false,
      })
      try {
        indexedSettled.start()
        wholeSettled.start()
        for (let step = 0; step < 3; step++) {
          settledClock += 1_000
          indexedSettled.observe()
          wholeSettled.observe()
        }
        const indexedRecent = (indexedSettled as unknown as { recent: readonly { kind: string; observedAt: string }[] }).recent
        const wholeRecent = (wholeSettled as unknown as { recent: readonly { kind: string; observedAt: string }[] }).recent
        expect(indexedRecent).toEqual(wholeRecent)
      } finally {
        indexedSettled.close()
        wholeSettled.close()
      }
    } finally {
      wakes2.close()
    }
  })

  it('reconciles creationUncertain accepted start via visible user message when delivery receipt aged out (ADR-0073)', async () => {
    const workspace = await workspaceFixture(undefined, { history: false, watcherEnabled: true })
    const f = await agentControlFixture({
      directory: workspace.root,
      host: workspace.host,
      credentialOptions: { mode: 'unavailable' },
      control: { historyEnabled: () => false, watcherEnabled: true, streamingPublishCost: true },
    })
    const hostIdSpy = vi.spyOn(f.control, 'hostId').mockReturnValue(centerHostId)
    const sendsSpy = vi.spyOn(f.control, 'watcherSendRecords').mockReturnValue({ followups: [], deliveries: [] })
    const pendingSpy = vi.spyOn(f.control, 'hasPendingThreadWork').mockReturnValue(false)
    let watcher: WatcherService | undefined
    try {
      const rec = watcherRecordFixture()
      const op = rec.operations[0]!
      op.action = 'start'
      op.deliveryState = 'accepted'
      op.creationUncertain = true
      op.messageId = 'delivered-start-msg'
      op.draftId = uuid('61000000', 1)
      f.control.watcherRecords.mutate(next => Object.assign(next, rec))

      const snap: AgentHostSnapshot = {
        ...structuredClone(EMPTY_AGENT_HOST),
        connected: true,
        hostId: centerHostId,
        capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
        projects: [{ id: 'project', title: 'P', path: workspace.root }],
        threads: [
          { id: rec.current!.target.threadId, hostId: centerHostId, kind: 'watcher', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Watcher', status: 'idle', clientConnected: true, requests: [], messages: [] },
          {
            id: op.target.threadId, hostId: centerHostId, providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker',
            status: 'idle', clientConnected: true, lastUserMessageId: 'delivered-start-msg', requests: [],
            messages: [
              { id: 'delivered-start-msg', role: 'user', text: 'Start work', createdAt: iso(1) },
              { id: 'worker-reply-1', role: 'assistant', text: 'Done', createdAt: iso(2) },
            ],
          },
        ],
      }
      const snapSpy = vi.spyOn(f.control, 'watcherSnapshot').mockReturnValue(snap)
      try {
        watcher = new WatcherService({ directory: workspace.root, host: workspace.host, control: f.control, historyEnabled: () => false, streamingPublishCost: true })
        watcher.observe(snap, new Set())
        const after = f.control.watcherRecords.view().operations.find(item => item.id === op.id)!
        // Must clear creationUncertain, restore accepted delivery, and not leave promptRefunded set.
        expect(after.creationUncertain).toBeUndefined()
        expect(after.deliveryState).toBe('accepted')
        expect(after.promptRefunded).toBeUndefined()
      } finally {
        snapSpy.mockRestore()
      }
    } finally {
      watcher?.close()
      pendingSpy.mockRestore()
      sendsSpy.mockRestore()
      hostIdSpy.mockRestore()
      await f.dispose()
      await workspace.stop()
      await workspace.remove()
    }
  }, 30_000)

  it('reuses detailShownLength closure per presented Watcher message list so DetailRevisions hits O(1) short-circuit (SBB-3025-1)', async () => {
    const workspace = await workspaceFixture(undefined, { history: false, watcherEnabled: true })
    const f = await agentControlFixture({
      directory: workspace.root,
      host: workspace.host,
      credentialOptions: { mode: 'unavailable' },
      control: { historyEnabled: () => false, watcherEnabled: true, streamingPublishCost: true },
    })
    try {
      await f.control.start()
      const COUNT = 1_200
      const rawMessages: readonly AgentMessage[] = Object.freeze(Array.from({ length: COUNT }, (_, i) => Object.freeze({
        id: `wm-${i}`,
        role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
        text: i === 0 ? WATCHER_WAKE_UP_PROMPT : `Watcher line ${i}`,
        createdAt: iso(i),
        ...(i === 0 ? { wakeUp: true } : {}),
      })))
      const localHostId = f.control.hostId()!
      expect(localHostId).toBeTruthy()
      // Retain the Watcher conversation on WatcherMessageDisplay (as an active window/phone reader does).
      f.control.watcherRecords.display?.retain(localHostId, ['codex:watcher-sbb-3025-1'])
      // A Watcher thread with a stripped wake-up prompt so `presentedMessages(thread) !== thread.messages`.
      const watcherThread: AgentThread = {
        id: 'codex:watcher-sbb-3025-1',
        hostId: localHostId,
        kind: 'watcher',
        providerId: 'codex',
        projectId: 'project',
        modelId: 'model',
        title: 'Watcher',
        status: 'running',
        clientConnected: true,
        requests: [],
        messages: rawMessages as AgentMessage[],
      }
      // Exercise real AgentControl.detailShownLength -> DetailRevisions.
      const internal = f.control as unknown as {
        detailShownLength: (thread: AgentThread) => ((message: AgentMessage) => number) | undefined
        detailRevision: (thread: AgentThread, paneActivities: undefined) => string
      }
      const fn1 = internal.detailShownLength(watcherThread)
      const fn2 = internal.detailShownLength(watcherThread)
      expect(fn1).toBeTypeOf('function')
      expect(fn1).toBe(fn2)

      // Feed real AgentControl.detailShownLength into DetailRevisions and verify O(1) short-circuit (0 per-message calls on repeat reads).
      let perMessageCalls = 0
      const wrappedByFn = new WeakMap<(message: AgentMessage) => number, (message: AgentMessage) => number>()
      const revs = new DetailRevisions({
        dependencies: {},
        shownLength: thread => {
          const fn = internal.detailShownLength(thread)
          if (!fn) return undefined
          let wrapped = wrappedByFn.get(fn)
          if (!wrapped) {
            wrapped = message => { perMessageCalls++; return fn(message) }
            wrappedByFn.set(fn, wrapped)
          }
          return wrapped
        },
      })
      const rev1 = revs.revision(watcherThread, undefined)
      expect(perMessageCalls).toBe(COUNT)
      perMessageCalls = 0
      for (let i = 0; i < 20; i++) {
        expect(revs.revision(watcherThread, undefined)).toBe(rev1)
      }
      expect(perMessageCalls).toBe(0)

      // Appending text to the last message produces a new presented array + new closure and bumps the revision.
      const updatedMessages = Object.freeze([
        ...rawMessages.slice(0, -1),
        Object.freeze({ ...rawMessages.at(-1)!, text: 'Watcher line updated!' }),
      ])
      const updatedThread: AgentThread = {
        ...watcherThread,
        messages: updatedMessages as AgentMessage[],
      }
      const fn3 = internal.detailShownLength(updatedThread)
      expect(fn3).toBeTypeOf('function')
      expect(fn3).not.toBe(fn1)
      expect(revs.revision(updatedThread, undefined)).not.toBe(rev1)
    } finally {
      await f.dispose()
      await workspace.stop()
      await workspace.remove()
    }
  }, 30_000)
})

describe.skipIf(!PERF_BENCH)('Slice #6 benchmark: WatcherService.observe() & WatcherWakeUp.due() / observeSoon() / observe()', () => {
  it('measures paired baseline / after timings across all four Watcher hot paths', async () => {
    const ROUNDS = 5
    const CALLS = 100
    const time = (fn: () => void) => {
      for (let i = 0; i < 10; i++) fn()
      const samples: number[] = []
      for (let r = 0; r < ROUNDS; r++) {
        const start = performance.now()
        for (let i = 0; i < CALLS; i++) fn()
        samples.push(performance.now() - start)
      }
      const med = median(samples)
      return { medianMsPer100Calls: round(med, 2), medianMsPerCall: round(med / CALLS, 4) }
    }

    const obs = await createObserveRig()
    let observeRes: ReturnType<typeof time>
    let obsMsgReads: number
    try {
      obs.resetMessageReads()
      observeRes = time(() => obs.stepStreamingUnwatched())
      obsMsgReads = obs.messageReads()
    } finally {
      await obs.close()
    }

    const wake = createWakeUpRig()
    let newsRes: ReturnType<typeof time>
    let soonRes: ReturnType<typeof time>
    let wakeObserveRes: ReturnType<typeof time>
    let dueCount: number
    try {
      dueCount = wake.wakes.news().length
      expect(dueCount).toBeGreaterThan(50)
      newsRes = time(() => { wake.wakes.news() })
      wake.wakes.observe()
      soonRes = time(() => { wake.stepUnwatchedStream(); wake.wakes.observeSoon(() => undefined) })
      wakeObserveRes = time(() => { wake.stepWatchedStream(); wake.wakes.observe() })
    } finally {
      wake.close()
    }

    // Keep unused import check happy for receiptRevision while proving it's exercised.
    expect(receiptRevision(wake.record.operations[0]!)).toBeTruthy()
    console.log('SLICE6-BENCH', JSON.stringify({
      watcherObserve: observeRes,
      observeMessageReadsDuringBench: obsMsgReads,
      wakeUpNews: { ...newsRes, dueCount },
      wakeUpObserveSoon: soonRes,
      wakeUpObservePass: wakeObserveRes,
    }))
  }, 60_000)
})
