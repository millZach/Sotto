// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { EMPTY_AGENT_HOST, type AgentHostSnapshot, type AgentThread } from '../../../src/shared/agents'
import { WATCHER_BATCH_MAX_MS, WATCHER_BATCH_MS, type WatcherNews } from '../../../src/shared/watcherNews'
import { watcherToolSchemas, type WatcherRecord, type WatcherThreadTarget } from '../../../src/shared/watcher'
import type { WatcherHostProjection, WatcherRemoteHosts } from '../../../src/shared/watcherHost'
import { WatcherService } from '../../../src/main/agents/watcher'
import { WatcherWakeUp, type WatcherWakeOptions } from '../../../src/main/agents/watcherWakeUp'
import { centerTarget, centerTime, watcherRecordFixture } from '../../fixtures/watcher'
import { workspaceFixture } from '../../fixtures/workspaceFixture'
import { agentControlFixture } from '../../fixtures/agentControlFixture'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PR_URL = 'https://github.com/synthetic/project/pull/9'
const SHORT_BATCH = { quietMs: WATCHER_BATCH_MS, maxMs: WATCHER_BATCH_MAX_MS }

function gitWorktree(branch: string, dirty = false, ahead = 0): NonNullable<AgentThread['worktree']> {
  return {
    mode: 'shared',
    status: 'ready',
    branch,
    baseBranch: 'main',
    git: {
      isRepository: true,
      branch,
      upstream: null,
      hasRemote: true,
      defaultBranch: 'main',
      isDefaultBranch: false,
      dirty,
      changedFiles: dirty ? 1 : 0,
      insertions: dirty ? 2 : 0,
      deletions: 0,
      ahead,
      behind: 0,
      aheadOfDefault: null,
      pullRequest: null,
      readAt: centerTime,
      fetchedAt: null,
    },
  }
}

function wakeFixture(options: Partial<WatcherWakeOptions> = {}, extraThreads: AgentThread[] = []) {
  let clock = Date.parse('2026-10-11T10:00:00Z')
  const timers = new Set<{ at: number; callback: () => void }>()
  const record = watcherRecordFixture()
  record.operations[0]!.deliveryState = 'accepted'
  for (const extra of extraThreads) {
    record.requests[0]!.participants.push({
      requestId: record.requests[0]!.id,
      target: { hostId: centerTarget.hostId, threadId: extra.id },
      startedBy: 'watcher',
      generation: 0,
      state: 'participating',
      promptCount: 1,
    })
  }
  const thread: AgentThread = {
    id: centerTarget.threadId,
    providerId: 'codex',
    projectId: 'project',
    modelId: 'model',
    title: 'Worker',
    status: 'running',
    lastTurn: { id: 'turn-1', status: 'running' },
    messages: [],
    requests: [],
  }
  const snapshot: AgentHostSnapshot = {
    ...structuredClone(EMPTY_AGENT_HOST),
    connected: true,
    hostId: centerTarget.hostId,
    capabilities: { ...EMPTY_AGENT_HOST.capabilities, observe: true },
    threads: [thread, ...extraThreads],
    projects: [{ id: 'project', title: 'Project', path: 'synthetic' }],
  }
  const delivered: WatcherNews[] = []
  const deliver = vi.fn(async (news: WatcherNews) => { delivered.push(structuredClone(news)) })
  const remember = vi.fn(async (ids: string[]) => { record.wakeEventIds = [...record.wakeEventIds ?? [], ...ids] })
  const wakes = new WatcherWakeUp({
    now: () => clock,
    snapshot: () => snapshot,
    record: () => record,
    prune: vi.fn(async () => undefined),
    schedule: (callback, delay) => {
      const timer = { at: clock + delay, callback }
      timers.add(timer)
      return () => { timers.delete(timer) }
    },
    deliver,
    remember,
    canDeliver: () => true,
    ordinaryBatch: SHORT_BATCH,
    ...options,
  })
  cleanups.push(() => wakes.close())
  wakes.start()
  let fired = 0
  const advance = async (ms: number) => {
    const end = clock + ms
    while (true) {
      const timer = [...timers].sort((a, b) => a.at - b.at).find(item => item.at <= end)
      if (!timer || fired > 1_000) break
      fired++
      clock = timer.at
      timers.delete(timer)
      timer.callback()
      await wakes.drained()
    }
    clock = end
    await wakes.drained()
  }
  const checks = (state: 'passed' | 'failed' | 'pending' = 'failed', targetThread = thread) => {
    targetThread.pullRequests ??= [{
      url: PR_URL, number: 9, title: 'Synthetic pull request', state: 'open', draft: false, source: 'linked', linkedAt: centerTime,
    }]
    wakes.pullRequest({ url: PR_URL, head: 'head', observedAt: new Date(clock).toISOString(), availability: 'available', checks: state, checkCount: 1 })
  }
  return { wakes, record, snapshot, thread, delivered, deliver, remember, advance, checks, now: () => clock }
}

async function serviceFixture(opts: { workerHost?: boolean; standingWatch?: boolean } = {}) {
  const workspace = await workspaceFixture(undefined, { history: false })
  const f = await agentControlFixture({
    directory: workspace.root,
    host: workspace.host,
    credentialOptions: { mode: 'unavailable' },
    control: { historyEnabled: () => false, watcherEnabled: true },
  })
  const watcher = new WatcherService({
    directory: f.root,
    host: workspace.host,
    control: f.control,
    historyEnabled: () => false,
    ...(opts.workerHost ? { workerHost: true } : {}),
  })
  cleanups.push(async () => { watcher.close(); await f.dispose(); await workspace.stop(); await workspace.remove() })
  await f.control.start()
  await f.control.commandShell({ type: 'connect', provider: 'codex' })
  const record = watcherRecordFixture()
  const local = f.control.hostId()!
  const remoteHostId = randomUUID()
  record.current!.target.hostId = local
  record.requests[0]!.watcher.hostId = local
  record.requests[0]!.participants[0]!.target.hostId = remoteHostId
  record.operations[0]!.target.hostId = remoteHostId
  record.operations[0]!.deliveryState = 'accepted'
  record.reservations = []
  await f.control.watcherRecords.update(next => Object.assign(next, structuredClone(record)))
  const localSnapshot = f.control.watcherSnapshot()
  const native = localSnapshot.threads[0]!
  const remoteThread: AgentThread = { ...structuredClone(native), id: 'worker', hostId: remoteHostId, status: 'idle' }
  const remoteSnapshot: AgentHostSnapshot = {
    ...structuredClone(localSnapshot),
    hostId: remoteHostId,
    connected: true,
    threads: [remoteThread],
  }
  let projection: WatcherHostProjection = {
    hostId: remoteHostId,
    master: record.current!,
    revision: 'initial',
    observedAt: new Date().toISOString(),
    requests: record.requests,
    operations: record.operations,
    standingWatches: [],
    evidence: [],
  }
  const read = vi.fn<WatcherRemoteHosts['read']>(async () => structuredClone(projection))
  const remoteControl = vi.fn<WatcherRemoteHosts['control']>()
  const hosts: ReturnType<WatcherRemoteHosts['hosts']> = [{
    hostId: remoteHostId,
    connected: true,
    reads: true,
    control: true,
    standingWatch: opts.standingWatch ?? true,
    permissionCeiling: 'approval-required',
  }]
  let changed: ((hostId?: string, force?: boolean) => void) | undefined
  const remote: WatcherRemoteHosts = {
    hosts: () => hosts,
    snapshot: id => id === remoteHostId ? remoteSnapshot : undefined,
    read,
    control: remoteControl,
    subscribe: listener => { changed = listener; return () => { changed = undefined } },
  }
  if (!opts.workerHost) watcher.useRemoteHosts(remote)
  const reconcile = () => (watcher as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
  const restartWatcher = () => {
    watcher.close()
    const fresh = new WatcherService({
      directory: f.root,
      host: workspace.host,
      control: f.control,
      historyEnabled: () => false,
      ...(opts.workerHost ? { workerHost: true } : {}),
    })
    cleanups.push(() => fresh.close())
    if (!opts.workerHost) fresh.useRemoteHosts(remote)
    return fresh
  }
  return {
    ...f,
    workspace,
    watcher,
    local,
    remoteHostId,
    remoteThread,
    remoteSnapshot,
    hosts,
    remote,
    read,
    remoteControl,
    reconcile,
    emitRemote: (hostId?: string, force?: boolean) => changed?.(hostId, force),
    restartWatcher,
    projection: (value: WatcherHostProjection) => { projection = value },
  }
}

/** Asserts the single-source-of-truth parked invariant: whenever a standing watch exists, no active participation holds `parked`. */
function expectNoParkedSplitBrain(record: Readonly<WatcherRecord>, target: WatcherThreadTarget): void {
  const hasWatch = Boolean(record.watches?.some(watch => watch.target.hostId === target.hostId && watch.target.threadId === target.threadId))
  if (!hasWatch) return
  for (const request of record.requests) {
    if (request.state !== 'active') continue
    for (const participant of request.participants) {
      if (participant.target.hostId === target.hostId && participant.target.threadId === target.threadId) {
        expect(participant.parked).toBeUndefined()
      }
    }
  }
}

describe('Family 1: WatcherWakeUp waking pull request news invariants', () => {
  it('delivers waking checks-failed promptly while the same thread turn end waits for its Git read', async () => {
    const f = wakeFixture()
    f.thread.worktree = gitWorktree('feat/test')
    f.thread.status = 'idle'
    f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.wakes.observe()

    // While turn-finished is held in the 5 s Git-read settle window, checks-failed arrives.
    f.checks('failed')

    // Within WATCHER_BATCH_MS (1.5 s < 5 s), checks-failed must wake Watcher immediately without waiting for the Git read.
    await f.advance(WATCHER_BATCH_MS)
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.events.map(event => event.kind)).toEqual(['evidence-changed'])

    // Once the 5 s Git-read settle window expires, the held turn-finished delivers cleanly.
    await f.advance(5_000)
    expect(f.delivered.flatMap(news => news.events).map(event => event.kind)).toContain('turn-finished')
  })

  it('does not stretch waking all-checks-passed PR news to a settling thread 5 s Git-read window', async () => {
    const f = wakeFixture({ ordinaryBatch: { quietMs: 2_000, maxMs: 5_000 } })
    f.thread.worktree = gitWorktree('feat/passed')
    f.thread.status = 'idle'
    f.thread.lastTurn = { id: 'turn-1', status: 'completed' }
    f.wakes.observe()

    // Non-urgent waking PR news (all-checks-passed) arrives while turn-finished waits on 5 s Git read.
    f.checks('passed')

    // Must deliver at ordinaryBatch.quietMs (2 s), NOT stretched out to the 5 s Git-read window.
    await f.advance(2_000)
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.events.map(event => event.kind)).toEqual(['evidence-changed'])

    // Held turn-finished still delivers once its 5 s Git-read window expires.
    await f.advance(3_000)
    expect(f.delivered.flatMap(news => news.events).map(event => event.kind)).toContain('turn-finished')
  })

  it('does not let a held urgent turn end pull another thread unripe busyFinish early, nor delay its own Git-read flush', async () => {
    const workerB: AgentThread = {
      id: 'worker-b', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker B',
      status: 'running', lastTurn: { id: 'turn-b', status: 'running' }, messages: [], requests: [],
    }
    const workerC: AgentThread = {
      id: 'worker-c', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker C',
      status: 'running', lastTurn: { id: 'turn-c', status: 'running' }, messages: [], requests: [],
    }
    const f = wakeFixture({ ordinaryBatch: { quietMs: 2_000, maxMs: 3_000 } }, [workerB, workerC])

    // Thread A has a Git repo and finishes with turn-failed (urgent, but held for 5 s Git read).
    f.thread.worktree = gitWorktree('feat/a')
    f.thread.status = 'idle'
    f.thread.lastTurn = { id: 'turn-1', status: 'failed' }
    // Thread C finishes with background work running (unripe busyFinish).
    workerC.status = 'idle'
    workerC.lastTurn = { id: 'turn-c', status: 'completed' }
    workerC.subagentSummary = { total: 1, working: 1, completed: 0, failed: 0, interrupted: 0, unknown: 0 }
    // Thread B finishes an ordinary turn (no Git repo).
    workerB.status = 'idle'
    workerB.lastTurn = { id: 'turn-b', status: 'completed' }
    f.wakes.observe()

    // At 3 s (ordinary.maxMs < 5 s Git-read settle), Thread B's ordinary turn-finished flushes — Thread A's held turn-failed MUST NOT mark this flush urgent and pull Thread C's busyFinish early.
    await f.advance(3_000)
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.events.map(event => `${event.target.threadId}:${event.kind}`)).toEqual(['worker-b:turn-finished'])

    // At 5 s (Git-read settle expires), Thread A's urgent turn-failed delivers (and brings Thread C's busyFinish along with it as an urgent failure).
    await f.advance(2_000)
    expect(f.delivered).toHaveLength(2)
    expect(f.delivered[1]!.events.map(event => `${event.target.threadId}:${event.kind}`)).toContain(`${centerTarget.threadId}:turn-failed`)
  })

  it('does not treat non-waking riding evidence on another thread as free waking news during a Git-read wait', async () => {
    const workerB: AgentThread = {
      id: 'worker-b', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker B',
      status: 'running', lastTurn: { id: 'turn-b', status: 'running' }, messages: [], requests: [],
    }
    const f = wakeFixture({ ordinaryBatch: { quietMs: 15_000, maxMs: 20_000 } }, [workerB])
    f.thread.worktree = gitWorktree('feat/a')
    f.thread.status = 'idle'
    f.thread.lastTurn = { id: 'turn-1', status: 'failed' }
    f.wakes.observe()
    // Add non-waking riding evidence on workerB (branch change with no turn end).
    workerB.worktree = gitWorktree('feat/b', true, 1)
    f.wakes.observe()

    // Before 5 s Git-read settle window ends, nothing delivers prematurely at WATCHER_BATCH_MS (1.5 s).
    await f.advance(WATCHER_BATCH_MS)
    expect(f.delivered).toHaveLength(0)

    // Right at 5 s (NOT delayed to 15 s ordinaryBatch.quietMs!), Thread A's urgent turn-failed delivers.
    await f.advance(3_500)
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.events.map(event => event.kind)).toContain('turn-failed')
  })

  it('preserves waking checks-failed when delivery fails or defers while a non-waking local evidence update arrives', async () => {
    let wakeUpQueued = false
    let failFirst = true
    const f = wakeFixture({
      wakeUpQueued: () => wakeUpQueued,
      deliver: async (news) => {
        if (failFirst) {
          failFirst = false
          // While deliver() is in flight, a non-waking local evidence update arrives in the same slot.
          f.thread.worktree = gitWorktree('feat/dirty', true, 1)
          f.wakes.observe()
          throw new Error('synthetic-deliver-failure')
        }
        f.delivered.push(structuredClone(news))
      },
    })
    f.checks('failed')

    // First flush throws while local evidence mutated; returned() must keep checks-failed waking for retry.
    await f.advance(WATCHER_BATCH_MS)
    expect(f.delivered).toHaveLength(0)

    // Next attempt is deferred by wakeUpQueued while another local fact arrives.
    wakeUpQueued = true
    await f.advance(WATCHER_BATCH_MS)
    f.thread.worktree = gitWorktree('feat/dirty', true, 2)
    f.wakes.observe()
    expect(f.delivered).toHaveLength(0)

    // Once wakeUpQueued clears, checks-failed is still waking and delivers cleanly!
    wakeUpQueued = false
    f.wakes.recheck()
    await f.advance(WATCHER_BATCH_MS * 2)
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.events.map(event => event.kind)).toEqual(['evidence-changed'])
  })

  it('re-emits and delivers waking checks-failed when its local revision goes stale in the flush lane before deliver()', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let calls = 0
    const workerB: AgentThread = {
      id: 'worker-b', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker B',
      status: 'running', lastTurn: { id: 'turn-b', status: 'running' }, messages: [], requests: [],
    }
    const f = wakeFixture({
      deliver: async (news) => {
        calls++
        if (calls === 1) await firstGate
        f.delivered.push(structuredClone(news))
      },
    }, [workerB])

    // Flush 1: occupies the serialized tail lane with workerB's turn end.
    workerB.status = 'idle'
    workerB.lastTurn = { id: 'turn-b', status: 'completed' }
    f.wakes.observe()
    const firstFlush = f.advance(WATCHER_BATCH_MS)
    await Promise.resolve()

    // Flush 2: waking checks-failed enters flush() and queues behind Flush 1 in `this.tail`, already popped from `this.pending`.
    f.checks('failed')
    // Trigger Flush 2 without waiting for `firstGate` to resolve.
    const pendingNews = f.wakes.news()
    expect(pendingNews.some(event => event.kind === 'evidence-changed')).toBe(true)
    ;(f.wakes as unknown as { flush(): void }).flush()

    // Before Flush 1 resolves, a local Git fact changes on Thread A -> updates `this.evidence` revision while `this.pending` no longer holds E1!
    f.thread.worktree = gitWorktree('feat/moved', true, 1)
    f.wakes.observe()

    // Release Flush 1: Flush 2 sees `!due(E1)` in `stillDue(news.events)` and must re-emit waking `checks-failed` via `returned(droppedWaking)`.
    releaseFirst()
    await firstFlush
    await f.advance(WATCHER_BATCH_MS * 2)

    const evidenceDeliveries = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed' && event.target.threadId === centerTarget.threadId)
    expect(evidenceDeliveries).toHaveLength(1)
  })

  it('re-emits waking checks-failed when delivery fails after a second flush already popped newer non-waking evidence', async () => {
    let releaseFirst!: () => void
    let failFirst!: (error: Error) => void
    const firstDeliver = new Promise<void>((resolve, reject) => { releaseFirst = resolve; failFirst = reject })
    void releaseFirst
    let calls = 0
    const workerB: AgentThread = {
      id: 'worker-b', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker B',
      status: 'running', lastTurn: { id: 'turn-b', status: 'running' }, messages: [], requests: [],
    }
    const f = wakeFixture({
      deliver: async (news) => {
        calls++
        if (calls === 1) { await firstDeliver; return }
        f.delivered.push(structuredClone(news))
      },
    }, [workerB])

    // Flush 1 starts delivering waking checks-failed (E1) and blocks in deliver().
    f.checks('failed')
    const firstFlush = f.advance(WATCHER_BATCH_MS)
    await Promise.resolve()

    // While Flush 1 is in flight, a non-waking local Git fact creates E2 (latestEvidence = E2) alongside workerB's finish.
    f.thread.worktree = gitWorktree('feat/concurrent', true, 1)
    workerB.status = 'idle'
    workerB.lastTurn = { id: 'turn-b', status: 'completed' }
    f.wakes.observe()

    // Flush 2 pops E2 + workerB's finish from this.pending into the serialized tail behind Flush 1.
    ;(f.wakes as unknown as { flush(): void }).flush()
    // workerB resumes a new turn so Flush 2's turn-finished becomes stale, leaving only non-waking E2 in Flush 2.
    workerB.status = 'running'
    workerB.lastTurn = { id: 'turn-b-2', status: 'running' }
    f.wakes.observe()

    // Flush 1 fails -> returned([E1]) must clear superseded latestEvidence(E2) and re-emit waking checks-failed.
    failFirst(new Error('synthetic-failure'))
    await firstFlush
    await f.advance(WATCHER_BATCH_MS * 3)

    const prWakes = f.delivered.flatMap(news => news.events).filter(event => event.kind === 'evidence-changed' && event.target.threadId === centerTarget.threadId)
    expect(prWakes).toHaveLength(1)
  })

  it('keeps a held urgent turn-failed on its 5 s Git-read deadline when checks-failed arrives at 4.9 s', async () => {
    const workerB: AgentThread = {
      id: 'worker-b', providerId: 'codex', projectId: 'project', modelId: 'model', title: 'Worker B',
      status: 'running', lastTurn: { id: 'turn-b', status: 'running' }, messages: [], requests: [],
    }
    const f = wakeFixture({ ordinaryBatch: { quietMs: 2_000, maxMs: 3_000 } }, [workerB])

    // Thread A has a Git repo and finishes with urgent turn-failed (held for 5 s Git read).
    f.thread.worktree = gitWorktree('feat/urgent')
    f.thread.status = 'idle'
    f.thread.lastTurn = { id: 'turn-1', status: 'failed' }
    // Thread B finishes an ordinary turn at t = 0.
    workerB.status = 'idle'
    workerB.lastTurn = { id: 'turn-b', status: 'completed' }
    f.wakes.observe()

    // At 3.0 s, Thread B's ordinary turn-finished flushes while Thread A waits for Git read at 5.0 s.
    await f.advance(3_000)
    expect(f.delivered).toHaveLength(1)

    // At 4.9 s (0.1 s before Git read expires), waking checks-failed arrives on workerB.
    await f.advance(1_900)
    f.checks('failed', workerB)

    // At 5.0 s (+100 ms), the held turn-failed MUST deliver right on its 5 s deadline (NOT delayed to 6.4 s!).
    await f.advance(100)
    expect(f.delivered).toHaveLength(2)
    expect(f.delivered[1]!.events.map(event => `${event.target.threadId}:${event.kind}`)).toContain(`${centerTarget.threadId}:turn-failed`)
  })
})

describe('Family 2: Delegated threads never persisted as watched', () => {
  it('rolls back newly created standing watches on remote refusal (without or with failed receipt) while preserving existing user watches', async () => {
    const f = await serviceFixture()
    const target = { hostId: f.remoteHostId, threadId: f.remoteThread.id }
    const requestId = f.control.watcherRecords.copy().requests[0]!.id
    const watcherThreadId = f.control.watcherRecords.copy().current!.target.threadId
    vi.spyOn(f.watcher as unknown as { promptTurn(): undefined }, 'promptTurn').mockReturnValue(undefined)

    // Case A: no prior watch; remote send_to_thread refused WITHOUT receipt -> newly pushed watch must be rolled back.
    f.remoteControl.mockResolvedValueOnce({ status: 'refused', code: 'RESERVED_THREAD', message: 'Delegated worker.', retryable: false })
    const refusedNoReceipt = await f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Send to delegated thread',
    })
    expect(refusedNoReceipt).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)

    // Case B: no prior watch; remote send_to_thread refused WITH a failed receipt -> newly pushed watch must ALSO be rolled back.
    f.remoteControl.mockImplementationOnce(async (_hostId, req) => ({
      status: 'refused',
      code: 'RESERVED_THREAD',
      message: 'Delegated worker.',
      retryable: false,
      receipt: {
        operationId: req.operation.id,
        target,
        requestId: req.operation.requestId,
        deliveryState: 'failed',
        receiptId: req.operation.receiptId,
        cardId: req.operation.cardId,
      },
    }))
    const refusedWithReceipt = await f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Send refused with receipt',
    })
    expect(refusedWithReceipt).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)

    // Case C: pre-existing user watch; remote send_to_thread refused (non-delegated THREAD_BUSY) -> existing watch is preserved.
    const existingWatch = {
      id: randomUUID(),
      target,
      createdAt: new Date().toISOString(),
      generation: 0,
      lastUserMessageId: null,
      pausedByUserMessageId: null,
    }
    await f.control.watcherRecords.update(next => { next.watches = [existingWatch] })
    f.remoteControl.mockResolvedValueOnce({ status: 'refused', code: 'THREAD_BUSY', message: 'Busy.', retryable: true })
    const refusedExisting = await f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Busy thread',
    })
    expect(refusedExisting).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(f.control.watcherRecords.copy().watches?.map(watch => watch.id)).toEqual([existingWatch.id])

    // Case D: pre-existing watch on a thread that became delegated before refusal -> withdrawWatch cleans watch, readyPullRequests, and active participation.
    f.remoteThread.delegatedBy = 'parent-thread'
    await f.control.watcherRecords.update(next => {
      next.readyPullRequests = [{
        target,
        url: PR_URL,
        head: 'a'.repeat(40),
        at: new Date().toISOString(),
      }]
    })
    const refusedOpId = f.control.watcherRecords.copy().operations.at(-1)!.id
    await f.control.watcherRecords.update(next => {
      ;(f.watcher as unknown as { recordRemoteRefusal(r: WatcherRecord, id: string, code: string): void }).recordRemoteRefusal(next, refusedOpId, 'RESERVED_THREAD')
    })
    const afterDelegatedRefusal = f.control.watcherRecords.copy()
    expect(afterDelegatedRefusal.watches ?? []).toHaveLength(0)
    expect(afterDelegatedRefusal.readyPullRequests ?? []).toHaveLength(0)
    expect(afterDelegatedRefusal.requests[0]!.participants[0]!.automationStopped).toBe(true)
  })

  it('rolls back a provisional remote watch across a true disk-boundary restart + reconnect (without resurrection) and overlapping refused sends, while keeping user-confirmed watches even across a confirmation race', async () => {
    const f = await serviceFixture()
    const freshThread: AgentThread = { ...structuredClone(f.remoteThread), id: 'worker-provisional' }
    f.remoteSnapshot.threads.push(freshThread)
    const target = { hostId: f.remoteHostId, threadId: freshThread.id }
    const requestId = f.control.watcherRecords.copy().requests[0]!.id
    const watcherThreadId = f.control.watcherRecords.copy().current!.target.threadId
    vi.spyOn(f.watcher as unknown as { promptTurn(): undefined }, 'promptTurn').mockReturnValue(undefined)

    // 1. Overlapping sends: Op1 creates provisional W, Op2 reuses W; Op1 fails first (W stays while Op2 is in flight), Op2 fails second -> W rolled back.
    let releaseOp1!: (value: unknown) => void
    let releaseOp2!: (value: unknown) => void
    const op1Gate = new Promise(resolve => { releaseOp1 = resolve })
    const op2Gate = new Promise(resolve => { releaseOp2 = resolve })
    f.remoteControl.mockImplementationOnce(() => op1Gate)
    f.remoteControl.mockImplementationOnce(() => op2Gate)
    const send1 = f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'First send',
    })
    await vi.waitFor(() => expect(f.control.watcherRecords.copy().watches).toHaveLength(1))
    const send2 = f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'queue', text: 'Second send',
    })
    await vi.waitFor(() => expect(f.remoteControl).toHaveBeenCalledTimes(2))

    releaseOp1({ status: 'refused', code: 'THREAD_BUSY', message: 'Busy.', retryable: true })
    await send1
    // Op2 is still in flight on the same provisional watch, so W must remain until Op2 resolves.
    expect(f.control.watcherRecords.copy().watches).toHaveLength(1)

    releaseOp2({ status: 'refused', code: 'THREAD_BUSY', message: 'Still busy.', retryable: true })
    await send2
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)

    // 2. assignWatch confirmation race: provisional W is removed by Op3 refusal WHILE user watchThread awaits remote.read ->
    //    assignWatch reinserts W with a graduated createdAt so a later refused send does NOT delete the confirmed watch!
    let releaseOp3!: (value: unknown) => void
    let releaseWatchRead!: () => void
    const watchReadGate = new Promise<void>(resolve => { releaseWatchRead = resolve })
    // Re-activate participation for this fresh send.
    await f.control.watcherRecords.update(next => {
      next.requests[0]!.participants = next.requests[0]!.participants.filter(item => item.target.threadId !== target.threadId)
    })
    f.remoteControl.mockImplementationOnce(() => new Promise(resolve => { releaseOp3 = resolve }))
    const send3 = f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Provisional send',
    })
    await vi.waitFor(() => expect(f.control.watcherRecords.copy().watches).toHaveLength(1))
    const racedWatchId = f.control.watcherRecords.copy().watches![0]!.id
    f.read.mockImplementationOnce(async (_hostId, req) => {
      await watchReadGate
      return {
        hostId: f.remoteHostId,
        master: req.master,
        revision: 'confirmed-after-race',
        observedAt: new Date().toISOString(),
        requests: [],
        operations: [],
        standingWatches: req.standingWatches ?? [],
        evidence: [],
      }
    })
    const userConfirm = f.watcher.watchThread({ target })
    // While watchThread awaits remote.read, Op3 fails and removes the provisional watch from record.watches.
    releaseOp3({ status: 'refused', code: 'THREAD_BUSY', message: 'Busy.', retryable: true })
    await send3
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)
    // Now remote.read resolves and watchThread reinserts the user-confirmed watch with a graduated createdAt.
    releaseWatchRead()
    expect(await userConfirm).toMatchObject({ status: 'ok' })
    expect(f.control.watcherRecords.copy().watches?.map(watch => watch.id)).toEqual([racedWatchId])
    // A later refused send under the user-confirmed standing watch must reach remoteControl and NOT erase the watch.
    const callsBeforeLaterSend = f.remoteControl.mock.calls.length
    f.remoteControl.mockResolvedValueOnce({ status: 'refused', code: 'THREAD_BUSY', message: 'Busy.', retryable: true })
    const laterSend = await f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target, delivery: 'now', text: 'Later refused send',
    })
    expect(laterSend).toMatchObject({ status: 'refused', code: 'THREAD_BUSY' })
    expect(f.remoteControl).toHaveBeenCalledTimes(callsBeforeLaterSend + 1)
    expect(f.control.watcherRecords.copy().watches?.map(watch => watch.id)).toEqual([racedWatchId])

    // 3. True disk-boundary restart + disconnect/reconnect + second restart (no resurrection):
    //    Create a brand-new provisional remote target, drop the connection (DELIVERY_UNCERTAIN), tear down BOTH WatcherService AND AgentControl,
    //    reopen a fresh AgentControl + WatcherService reading watcher.json from disk, reconnect host, and verify rollback + no resurrection on another restart.
    const restartTarget = { hostId: f.remoteHostId, threadId: 'worker-disk-restart' }
    f.remoteSnapshot.threads.push({ ...structuredClone(f.remoteThread), id: restartTarget.threadId })
    f.remoteControl.mockRejectedValueOnce(new Error('connection-lost'))
    const uncertain = await f.watcher.invoke(watcherThreadId, 'send_to_thread', {
      requestId, retryKey: randomUUID(), target: restartTarget, delivery: 'now', text: 'Lost before restart',
    })
    expect(uncertain).toMatchObject({ status: 'refused', code: 'DELIVERY_UNCERTAIN' })
    expect(f.control.watcherRecords.copy().watches?.some(watch => watch.target.threadId === restartTarget.threadId)).toBe(true)

    // Tear down WatcherService AND AgentControl so all state must reload strictly from disk.
    f.watcher.close()
    await f.dispose()

    const reopened1 = await agentControlFixture({
      directory: f.workspace.root,
      host: f.workspace.host,
      credentialOptions: { mode: 'unavailable' },
      control: { historyEnabled: () => false, watcherEnabled: true },
    })
    await reopened1.control.start()
    await reopened1.control.commandShell({ type: 'connect', provider: 'codex' })
    const reopenedWatcher1 = new WatcherService({
      directory: reopened1.root,
      host: f.workspace.host,
      control: reopened1.control,
      historyEnabled: () => false,
    })
    cleanups.push(async () => { reopenedWatcher1.close(); await reopened1.dispose() })

    // Reattach host initially disconnected, recover from disk, then reconnect!
    let reconnectListener: ((hostId?: string, force?: boolean) => void) | undefined
    const hostState = [{
      hostId: f.remoteHostId,
      connected: false,
      reads: true,
      control: true,
      standingWatch: true,
      permissionCeiling: 'approval-required' as const,
    }]
    const diskRead = vi.fn<WatcherRemoteHosts['read']>(async (_hostId, req) => {
      if ('call' in req && req.call?.name === 'read_operation') {
        return { status: 'refused', code: 'OPERATION_NOT_RECORDED', message: 'Not recorded.', retryable: false }
      }
      const liveRec = reopened1.control.watcherRecords.copy()
      return {
        hostId: f.remoteHostId,
        master: liveRec.current!,
        revision: 'reconnected-after-disk-restart',
        observedAt: new Date().toISOString(),
        requests: liveRec.requests,
        operations: [],
        standingWatches: [],
        evidence: [],
      }
    })
    const diskRemote: WatcherRemoteHosts = {
      hosts: () => hostState,
      snapshot: id => id === f.remoteHostId ? f.remoteSnapshot : undefined,
      read: diskRead,
      control: vi.fn(),
      subscribe: listener => { reconnectListener = listener; return () => { reconnectListener = undefined } },
    }
    reopenedWatcher1.useRemoteHosts(diskRemote)
    const diskCurrent = reopened1.control.watcherRecords.copy().current!
    const localThread = reopened1.control.watcherSnapshot().threads[0]!
    const realThread1 = (reopenedWatcher1 as unknown as { thread(t: WatcherThreadTarget): AgentThread }).thread.bind(reopenedWatcher1)
    vi.spyOn(reopenedWatcher1 as unknown as { thread(t: WatcherThreadTarget): AgentThread }, 'thread').mockImplementation(t => (
      t.threadId === diskCurrent.target.threadId
        ? { ...localThread, id: diskCurrent.target.threadId, kind: 'watcher', providerId: diskCurrent.provider }
        : realThread1(t)
    ))
    await (reopenedWatcher1 as unknown as { recover(): Promise<void> }).recover()
    expect(reopened1.control.watcherRecords.copy().watches?.some(watch => watch.target.threadId === restartTarget.threadId)).toBe(true)

    // Host reconnects and answers OPERATION_NOT_RECORDED -> provisional watch and provisional participation are both rolled back!
    hostState[0]!.connected = true
    reconnectListener?.(f.remoteHostId, true)
    await (reopenedWatcher1 as unknown as { reconcileRemote(hostId?: string, force?: boolean): Promise<void> }).reconcileRemote(f.remoteHostId, true)
    const afterRollback = reopened1.control.watcherRecords.copy()
    expect(afterRollback.watches?.some(watch => watch.target.threadId === restartTarget.threadId)).toBe(false)
    expect(afterRollback.requests[0]!.participants.some(item => item.target.threadId === restartTarget.threadId)).toBe(false)

    // Second disk-boundary restart: recover() must NOT resurrect a standing watch from the relinquished participant!
    reopenedWatcher1.close()
    await reopened1.dispose()
    const reopened2 = await agentControlFixture({
      directory: f.workspace.root,
      host: f.workspace.host,
      credentialOptions: { mode: 'unavailable' },
      control: { historyEnabled: () => false, watcherEnabled: true },
    })
    await reopened2.control.start()
    await reopened2.control.commandShell({ type: 'connect', provider: 'codex' })
    const reopenedWatcher2 = new WatcherService({
      directory: reopened2.root,
      host: f.workspace.host,
      control: reopened2.control,
      historyEnabled: () => false,
    })
    cleanups.push(async () => { reopenedWatcher2.close(); await reopened2.dispose() })
    reopenedWatcher2.useRemoteHosts(diskRemote)
    const realThread2 = (reopenedWatcher2 as unknown as { thread(t: WatcherThreadTarget): AgentThread }).thread.bind(reopenedWatcher2)
    vi.spyOn(reopenedWatcher2 as unknown as { thread(t: WatcherThreadTarget): AgentThread }, 'thread').mockImplementation(t => (
      t.threadId === diskCurrent.target.threadId
        ? { ...localThread, id: diskCurrent.target.threadId, kind: 'watcher', providerId: diskCurrent.provider }
        : realThread2(t)
    ))
    await (reopenedWatcher2 as unknown as { recover(): Promise<void> }).recover()
    expect(reopened2.control.watcherRecords.copy().watches?.some(watch => watch.target.threadId === restartTarget.threadId)).toBe(false)
  })

  it('refuses assignWatch if the thread becomes delegated while awaiting the remote host confirmation', async () => {
    const f = await serviceFixture()
    const target = { hostId: f.remoteHostId, threadId: f.remoteThread.id }
    f.read.mockImplementationOnce(async (_hostId, req) => {
      // Thread becomes delegated on the owning host while desktop awaits confirmation.
      f.remoteThread.delegatedBy = 'parent-thread'
      return {
        hostId: f.remoteHostId,
        master: req.master,
        revision: 'after-delegation',
        observedAt: new Date().toISOString(),
        requests: [],
        operations: [],
        standingWatches: req.standingWatches ?? [],
        evidence: [],
      }
    })
    const result = await f.watcher.watchThread({ target })
    expect(result).toMatchObject({ status: 'refused', code: 'RESERVED_THREAD' })
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)
  })

  it('does not persist a watch in syncWatches and withdraws an existing one without a fence if the thread becomes delegated during await', async () => {
    const f = await serviceFixture({ workerHost: true })
    const localThread = f.control.watcherSnapshot().threads[0]!
    const target = { hostId: f.local, threadId: localThread.id }
    const master = {
      target: { hostId: randomUUID(), threadId: 'master-watcher' },
      provider: 'codex' as const,
      creationOperationId: randomUUID(),
      createdAt: new Date().toISOString(),
    }
    const clientId = randomUUID()
    const watch = {
      id: randomUUID(),
      target,
      createdAt: new Date().toISOString(),
      generation: 0,
      lastUserMessageId: null,
      pausedByUserMessageId: null,
    }
    // Install an existing watch on this worker host first.
    await (f.watcher as unknown as { syncRemoteWatches(m: typeof master, w: typeof watch[], c: string): Promise<void> }).syncRemoteWatches(master, [watch], clientId)
    expect(f.control.watcherRecords.copy().watches?.map(item => item.id)).toEqual([watch.id])

    // During the next syncRemoteWatches, the thread passes the prefilter as non-delegated, then becomes delegated right before watcherRecords.update runs!
    const realUpdate = f.control.watcherRecords.update.bind(f.control.watcherRecords)
    let delegatedNow = false
    const realOwning = (f.watcher as unknown as { owningThread(hostId: string, threadId: string): AgentThread | undefined }).owningThread.bind(f.watcher)
    vi.spyOn(f.watcher as unknown as { owningThread(hostId: string, threadId: string): AgentThread | undefined }, 'owningThread')
      .mockImplementation((hostId, threadId) => {
        const live = realOwning(hostId, threadId)
        return delegatedNow && live && threadId === localThread.id ? { ...live, delegatedBy: 'parent-thread' } : live
      })
    vi.spyOn(f.control.watcherRecords, 'update').mockImplementationOnce(async mutate => {
      // Flips AFTER the syncRemoteWatches prefilter, right at entry to the record write so only the in-update guard catches it.
      delegatedNow = true
      return realUpdate(mutate)
    })
    await (f.watcher as unknown as { syncRemoteWatches(m: typeof master, w: typeof watch[], c: string): Promise<void> }).syncRemoteWatches(master, [watch], clientId)
    const after = f.control.watcherRecords.copy()
    expect(after.watches ?? []).toHaveLength(0)
    // Delegated watches are withdrawn without a fence (#1217).
    expect(after.watchFences ?? []).toHaveLength(0)
  })
})

describe('Family 3: Settled / parked single-source-of-truth invariants', () => {
  it('eliminates parked split-brain across user Watch, watcher Watch, parkThread, recover, unwatchThread, and remote projection', async () => {
    const f = await serviceFixture()
    const localThread = f.control.watcherSnapshot().threads[0]!
    const localTarget = { hostId: f.local, threadId: localThread.id }
    const remoteTarget = { hostId: f.remoteHostId, threadId: f.remoteThread.id }
    const watcherThreadId = f.control.watcherRecords.copy().current!.target.threadId

    // 1. Request-only parked thread -> user clicks Watch -> clears participant.parked and unparks!
    await f.control.watcherRecords.update(next => {
      next.watches = []
      next.requests[0]!.participants = [{
        requestId: next.requests[0]!.id,
        target: localTarget,
        startedBy: 'watcher',
        generation: 0,
        state: 'participating',
        promptCount: 1,
        parked: true,
      }]
    })
    const userWatched = await f.watcher.watchThread({ target: localTarget })
    expect(userWatched).toMatchObject({ status: 'ok' })
    let after = f.control.watcherRecords.copy()
    expect(after.watches?.find(watch => watch.target.threadId === localTarget.threadId)?.parked).toBeUndefined()
    expectNoParkedSplitBrain(after, localTarget)

    // 2. Legacy split-brain (watch.parked undefined, participant.parked true) -> parkThread(..., false) normalizes it!
    await f.control.watcherRecords.update(next => {
      next.requests[0]!.participants[0]!.parked = true
    })
    const normalized = await f.watcher.parkThread(watcherThreadId, { target: localTarget, parked: false })
    expect(normalized).toMatchObject({ status: 'ok', parked: false })
    after = f.control.watcherRecords.copy()
    expect(after.watches?.find(watch => watch.target.threadId === localTarget.threadId)?.parked).toBeUndefined()
    expectNoParkedSplitBrain(after, localTarget)

    // 3. Request-only parked thread -> Watcher watch_thread migrates parked onto the new standing watch and clears participant.parked!
    await f.control.watcherRecords.update(next => {
      next.watches = []
      next.requests[0]!.participants[0]!.parked = true
    })
    vi.spyOn(f.watcher as unknown as { checkUserAskedWatch(): void }, 'checkUserAskedWatch').mockImplementation(() => undefined)
    const watcherWatched = await f.watcher.invoke(watcherThreadId, 'watch_thread', { target: localTarget })
    expect(watcherToolSchemas.watch_thread.output.parse(watcherWatched)).toMatchObject({ status: 'ok' })
    after = f.control.watcherRecords.copy()
    expect(after.watches?.find(watch => watch.target.threadId === localTarget.threadId)?.parked).toBe(true)
    expectNoParkedSplitBrain(after, localTarget)

    // 4. unwatchThread clears participant.parked when stopping automation.
    await f.control.watcherRecords.update(next => { next.requests[0]!.participants[0]!.parked = true })
    const unwatched = await f.watcher.unwatchThread({ target: localTarget })
    expect(unwatched).toMatchObject({ status: 'ok' })
    after = f.control.watcherRecords.copy()
    expect(after.requests[0]!.participants[0]!.automationStopped).toBe(true)
    expect(after.requests[0]!.participants[0]!.parked).toBeUndefined()

    // 5. Real restart recovery (brand-new WatcherService): request-only parked participation upgrades to parked standing watch with participant.parked cleared;
    //    existing unparked watch with legacy participant.parked clears participant.parked WITHOUT re-parking the watch.
    await f.control.watcherRecords.update(next => {
      next.watches = [{
        id: randomUUID(),
        target: remoteTarget,
        createdAt: new Date().toISOString(),
        generation: 0,
        lastUserMessageId: null,
        pausedByUserMessageId: null,
      }]
      next.requests[0]!.participants = [
        { requestId: next.requests[0]!.id, target: localTarget, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1, parked: true },
        { requestId: next.requests[0]!.id, target: remoteTarget, startedBy: 'watcher', generation: 0, state: 'participating', promptCount: 1, parked: true },
      ]
    })
    const restarted = f.restartWatcher()
    const current = f.control.watcherRecords.copy().current!
    const realThread = (restarted as unknown as { thread(target: WatcherThreadTarget): AgentThread }).thread.bind(restarted)
    vi.spyOn(restarted as unknown as { thread(target: WatcherThreadTarget): AgentThread }, 'thread').mockImplementation(target => (
      target.threadId === current.target.threadId
        ? { ...localThread, id: current.target.threadId, kind: 'watcher', providerId: current.provider }
        : realThread(target)
    ))
    await (restarted as unknown as { recover(): Promise<void> }).recover()
    const room = restarted.get()
    expect(room.status === 'ok' ? room.state.recoveryNotice : 'refused').toBeNull()
    after = f.control.watcherRecords.copy()
    expect(after.watches?.find(watch => watch.target.threadId === localTarget.threadId)?.parked).toBe(true)
    expect(after.watches?.find(watch => watch.target.threadId === remoteTarget.threadId)?.parked).toBeUndefined()
    expectNoParkedSplitBrain(after, localTarget)
    expectNoParkedSplitBrain(after, remoteTarget)

    // 6. Remote projection apply on the restarted service: unparking a remote standing watch clears stray participant.parked.
    const reconcileRestarted = () => (restarted as unknown as { reconcileRemote(): Promise<void> }).reconcileRemote()
    const remoteWatchId = after.watches!.find(watch => watch.target.threadId === remoteTarget.threadId)!.id
    await f.control.watcherRecords.update(next => {
      next.watches!.find(watch => watch.id === remoteWatchId)!.parked = true
      next.requests[0]!.participants.find(item => item.target.threadId === remoteTarget.threadId)!.parked = true
    })
    const beforeProj = f.control.watcherRecords.copy()
    f.projection({
      hostId: f.remoteHostId,
      master: beforeProj.current!,
      revision: 'user-moved',
      observedAt: new Date().toISOString(),
      requests: beforeProj.requests.map(req => ({
        ...req,
        participants: req.participants.map(p => p.target.threadId === remoteTarget.threadId
          ? { ...p, generation: p.generation + 1, lastUserMessageId: 'user-msg-2' }
          : p),
      })),
      operations: beforeProj.operations,
      standingWatches: [{
        id: remoteWatchId,
        target: remoteTarget,
        createdAt: beforeProj.watches!.find(watch => watch.id === remoteWatchId)!.createdAt,
        generation: 1,
        lastUserMessageId: 'user-msg-2',
        pausedByUserMessageId: 'user-msg-2',
      }],
      evidence: [],
    })
    await reconcileRestarted()
    after = f.control.watcherRecords.copy()
    expect(after.watches?.find(watch => watch.id === remoteWatchId)?.parked).toBeUndefined()
    expectNoParkedSplitBrain(after, remoteTarget)

    // 7. Non-watched remote participant parked (including taken-over state) clears participant.parked on projection apply.
    await f.control.watcherRecords.update(next => {
      next.watches = []
      const remoteParticipant = next.requests[0]!.participants.find(item => item.target.threadId === remoteTarget.threadId)!
      remoteParticipant.state = 'taken-over'
      remoteParticipant.takeover = { reason: 'user-send', at: new Date().toISOString() }
      remoteParticipant.parked = true
    })
    const beforeNonWatched = f.control.watcherRecords.copy()
    f.projection({
      hostId: f.remoteHostId,
      master: beforeNonWatched.current!,
      revision: 'non-watched-taken-over',
      observedAt: new Date().toISOString(),
      requests: beforeNonWatched.requests.map(req => ({
        ...req,
        participants: req.participants.map(p => p.target.threadId === remoteTarget.threadId
          ? { ...p, state: 'participating', generation: p.generation + 1, lastUserMessageId: 'user-msg-3' }
          : p),
      })),
      operations: beforeNonWatched.operations,
      standingWatches: [],
      evidence: [],
    })
    await reconcileRestarted()
    after = f.control.watcherRecords.copy()
    expect(after.requests[0]!.participants.find(item => item.target.threadId === remoteTarget.threadId)?.parked).toBeUndefined()
  })

  it('refuses parking archived threads and threads settled after watch.createdAt, while allowing parking after an explicit re-watch', async () => {
    const f = await serviceFixture()
    const target = { hostId: f.remoteHostId, threadId: f.remoteThread.id }
    const watcherThreadId = f.control.watcherRecords.copy().current!.target.threadId
    const tWatch = '2026-10-11T10:00:00.000Z'
    const tSettledAfter = '2026-10-11T10:05:00.000Z'
    const tRewatched = '2026-10-11T10:10:00.000Z'

    await f.control.watcherRecords.update(next => {
      next.watches = [{
        id: randomUUID(),
        target,
        createdAt: tWatch,
        generation: 0,
        lastUserMessageId: null,
        pausedByUserMessageId: null,
      }]
    })

    // 1. Thread settled AFTER watch.createdAt -> parkThread(..., true) refused.
    f.remoteThread.workspaceSettledAt = tSettledAfter
    const settledRefused = await f.watcher.parkThread(watcherThreadId, { target, parked: true })
    expect(settledRefused).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
    expect(f.control.watcherRecords.copy().watches?.[0]?.parked).toBeUndefined()

    // 2. Thread explicitly re-watched via watchThread() AFTER tSettledAfter (even before endSettledWatches removes the old watch!) -> parkThread(..., true) succeeds.
    f.read.mockImplementationOnce(async (_hostId, req) => ({
      hostId: f.remoteHostId,
      master: req.master,
      revision: 'rewatched-settled',
      observedAt: new Date().toISOString(),
      requests: [],
      operations: [],
      standingWatches: req.standingWatches ?? [],
      evidence: [],
    }))
    expect(await f.watcher.watchThread({ target })).toMatchObject({ status: 'ok' })
    const rewatchedParked = await f.watcher.parkThread(watcherThreadId, { target, parked: true })
    expect(rewatchedParked).toMatchObject({ status: 'ok', parked: true })
    expect(f.control.watcherRecords.copy().watches?.[0]?.parked).toBe(true)

    // 2b. Later project settlement AFTER re-watch (even though thread.workspaceSettledAt is older!) -> parkThread(..., true) refused!
    const rewatchedAtMs = Date.parse(f.control.watcherRecords.copy().watches![0]!.createdAt)
    const tProjectSettledLater = new Date(rewatchedAtMs + 60_000).toISOString()
    const remoteProject = f.remoteSnapshot.projects.find(project => project.id === f.remoteThread.projectId)!
    remoteProject.workspaceSettledAt = tProjectSettledLater
    const projectSettledRefused = await f.watcher.parkThread(watcherThreadId, { target, parked: true })
    expect(projectSettledRefused).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })
    delete remoteProject.workspaceSettledAt

    // 3. Thread archived -> parkThread(..., true) refused even if watch exists.
    delete f.remoteThread.workspaceSettledAt
    f.remoteThread.archivedAt = tRewatched
    const archivedRefused = await f.watcher.parkThread(watcherThreadId, { target, parked: true })
    expect(archivedRefused).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })

    // 4. Request-only participation on a settled thread -> parkThread(..., true) refused AND recovery does NOT promote it to a standing watch.
    delete f.remoteThread.archivedAt
    f.remoteThread.workspaceSettledAt = tSettledAfter
    await f.control.watcherRecords.update(next => { next.watches = [] })
    const requestOnlySettledRefused = await f.watcher.parkThread(watcherThreadId, { target, parked: true })
    expect(requestOnlySettledRefused).toMatchObject({ status: 'refused', code: 'REQUEST_NOT_ACTIVE' })

    const restarted = f.restartWatcher()
    const current = f.control.watcherRecords.copy().current!
    const localThread = f.control.watcherSnapshot().threads[0]!
    const realThread = (restarted as unknown as { thread(t: WatcherThreadTarget): AgentThread }).thread.bind(restarted)
    vi.spyOn(restarted as unknown as { thread(t: WatcherThreadTarget): AgentThread }, 'thread').mockImplementation(t => (
      t.threadId === current.target.threadId
        ? { ...localThread, id: current.target.threadId, kind: 'watcher', providerId: current.provider }
        : realThread(t)
    ))
    await (restarted as unknown as { recover(): Promise<void> }).recover()
    expect(f.control.watcherRecords.copy().watches ?? []).toHaveLength(0)
  })
})
