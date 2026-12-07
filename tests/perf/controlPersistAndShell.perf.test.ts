// @vitest-environment node
/**
 * Measures and guards `AgentControl.persist()` and `AgentControl.shellOf()` (`broadcastShell` / `replyShell`)
 * during streaming and steady-state coordinator updates at owner scale (Slice #7).
 *
 * Opt-in paired benchmark:
 *   PowerShell:  $env:SOTTO_PERF_BENCH = '1'; npx vitest run tests/perf/controlPersistAndShell.perf.test.ts --maxWorkers=1 --disable-console-intercept
 *   sh:          SOTTO_PERF_BENCH=1 npx vitest run tests/perf/controlPersistAndShell.perf.test.ts --maxWorkers=1 --disable-console-intercept
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentControl } from '../../src/main/agents/control'
import { freezePlainData } from '../../src/main/agents/cloneHostSnapshot'
import { joinSavedText, REPLACED_SECTIONS, SavedTextCache } from '../../src/main/agents/savedAgentsText'
import { WATCHER_RECORD_FILE } from '../../src/main/agents/watcherRecordFile'
import { E2EAgentHost, e2eAgentReasoner } from '../../src/main/e2e/agentEffects'
import type { AgentDelivery, AgentHostSnapshot, AgentState, AgentThread, AgentThreadDraft } from '../../src/shared/agents'
import { MAX_DELIVERED_DRAFTS } from '../../src/shared/agents'
import { createAgentControl } from '../fixtures/agentControlFixture'
import { hostScaleFollowupReceipts, hostScaleLedgers } from '../fixtures/ownerScale'
import { median, PERF_BENCH, round } from '../fixtures/perfBench'
import { immediatePublishScheduler } from '../fixtures/publishScheduler'
import { testCredentials } from '../fixtures/testCredentials'

const AT = '2026-12-06T12:00:00.000Z'

type ControlInternals = {
  state: AgentState
  deliveredPromptDigests: Array<{ threadId: string; draftId: string; digest: string }>
  answeredRequests: Array<{ provider: 'codex'; threadId: string; requestId: string; questionsDigest: string; decisionId: string }>
  finishedUnread: { restore(saved: readonly string[]): void; saved(): string[] }
  failuresSeen: { restore(saved: readonly { threadId: string; failure: string; turn?: string; since?: number }[]): void; saved(): unknown[] }
  threadSnoozes: { restore(saved: Readonly<Record<string, string>>): void; saved(): Record<string, string> }
  prototypeReady: {
    restore(
      cleared: readonly { threadId: string; source: string }[],
      began?: number,
      marked?: readonly { threadId: string; messageId: string; createdAt: string }[],
    ): void
    saved(): unknown[]
    marked(): unknown[]
  }
  persist(closing?: boolean): Promise<void>
  publish(feedback?: { receivedAt: number; threadId: string; draftId: string }): void
  acceptSnapshot(snapshot: AgentHostSnapshot): void
  outbox: Array<{ id: string; type: string; threadId?: string; options?: Record<string, unknown> }>
  settledSettings: Set<string>
  dormantThreadIds: Set<string>
  queuedWrite: unknown
  persistedObsoleteDrafts: NonNullable<AgentState['obsoleteDrafts']>
}

const roots: string[] = []
const controls: AgentControl[] = []

afterEach(async () => {
  for (const control of controls.splice(0)) control.dispose()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

function buildOwnerThreads(count: number): AgentThread[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `thread-${index}`,
    projectId: `project-${index % 10}`,
    title: `Synthetic thread ${index}`,
    modelId: 'fake',
    status: index === 0 ? 'running' : 'idle',
    messages: [
      { id: `u-${index}`, role: 'user', text: `Prompt ${index}`, createdAt: AT },
      { id: `a-${index}`, role: 'assistant', text: `Reply ${index}`, createdAt: AT },
    ],
    requests: [],
    activities: [],
  }))
}

async function createOwnerScaleControl(options: {
  threads?: number
  ledgerScale?: number
  watcherEnabled?: boolean
  threadSnoozeEnabled?: boolean
} = {}) {
  const threadCount = options.threads ?? 250
  const ledgerScale = options.ledgerScale ?? 1
  const root = await mkdtemp(join(tmpdir(), 'sotto-control-persist-shell-'))
  roots.push(root)
  const credentials = await testCredentials(root, { mode: 'unavailable' })
  const host = new E2EAgentHost()
  const control = createAgentControl({
    directory: root,
    host,
    credentials,
    reasoner: e2eAgentReasoner,
    schedule: immediatePublishScheduler,
    watcherEnabled: options.watcherEnabled ?? true,
    threadSnoozeEnabled: options.threadSnoozeEnabled ?? true,
  })
  controls.push(control)
  await control.start()
  const inside = control as unknown as ControlInternals
  const threads = buildOwnerThreads(threadCount)
  const threadIds = threads.map(thread => thread.id)
  const projects = Array.from({ length: 10 }, (_, index) => ({
    id: `project-${index}`,
    title: `Project ${index}`,
    path: join(root, `project-${index}`),
  }))
  const counts = {
    deliveries: Math.max(1, Math.round(MAX_DELIVERED_DRAFTS * ledgerScale)),
    receipts: Math.max(1, Math.round(MAX_DELIVERED_DRAFTS * ledgerScale)),
  }
  const fullLedgers = hostScaleLedgers(threadIds)
  const ledgers = {
    deliveries: fullLedgers.deliveries.slice(0, counts.deliveries),
    deliveredDrafts: fullLedgers.deliveredDrafts.slice(0, counts.receipts),
    obsoleteDrafts: fullLedgers.obsoleteDrafts.slice(0, counts.receipts),
  }
  inside.state.host = { ...inside.state.host, connected: true, projects, threads }
  inside.state.deliveries = ledgers.deliveries
  inside.state.deliveredDrafts = ledgers.deliveredDrafts
  inside.state.obsoleteDrafts = ledgers.obsoleteDrafts
  inside.state.followupReceipts = hostScaleFollowupReceipts(threadIds, Math.max(1, Math.round(79 * ledgerScale)))
  inside.state.followups = Array.from({ length: Math.max(1, Math.round(12 * ledgerScale)) }, (_, index) => ({
    id: `fu-${index}`,
    threadId: threadIds[index % threadIds.length]!,
    draftId: randomUUID(),
    text: `Queued follow-up ${index}`,
    attachments: [],
    status: 'queued' as const,
    createdAt: AT,
    updatedAt: AT,
  }))
  // Match production's `syncFollowups()`, which freezes replaced followup lists once.
  freezePlainData(inside.state.followups)
  freezePlainData(inside.state.followupReceipts)
  inside.state.threadDrafts = Array.from({ length: Math.max(1, Math.round(25 * ledgerScale)) }, (_, index): AgentThreadDraft => ({
    threadId: threadIds[index % threadIds.length]!,
    draftId: randomUUID(),
    text: `Draft text for thread ${index}`,
    attachments: [],
    requestId: null,
    updatedAt: AT,
  }))
  inside.deliveredPromptDigests = Array.from({ length: counts.receipts }, (_, index) => ({
    threadId: threadIds[index % threadIds.length]!,
    draftId: randomUUID(),
    digest: `digest-${index}`.padEnd(64, '0'),
  }))
  inside.answeredRequests = Array.from({ length: counts.receipts }, (_, index) => ({
    provider: 'codex' as const,
    threadId: threadIds[index % threadIds.length]!,
    requestId: `req-${index}`,
    questionsDigest: `q-${index}`.padEnd(64, '0'),
    decisionId: randomUUID(),
  }))
  inside.finishedUnread.restore(threadIds.slice(1, 1 + Math.max(1, Math.round(50 * ledgerScale))))
  inside.failuresSeen.restore(
    threadIds.slice(60, 60 + Math.max(1, Math.round(50 * ledgerScale))).map((threadId, index) => ({
      threadId,
      failure: `fail-${index}`,
      turn: `turn-${index}`,
      since: 1_700_000_000_000 + index,
    })),
  )
  inside.threadSnoozes.restore(
    Object.fromEntries(
      threadIds.slice(120, 120 + Math.max(1, Math.round(5 * ledgerScale))).map(id => [id, '2027-01-01T00:00:00.000Z']),
    ),
  )
  inside.prototypeReady.restore(
    threadIds.slice(130, 130 + Math.max(1, Math.round(50 * ledgerScale))).map((threadId, index) => ({
      threadId,
      source: `reply:m-${index}`,
    })),
    1_700_000_000_000,
    threadIds.slice(190, 190 + Math.max(1, Math.round(30 * ledgerScale))).map((threadId, index) => ({
      threadId,
      messageId: `m-kept-${index}`,
      createdAt: AT,
    })),
  )
  await inside.persist()
  // Prime broadcast shell once so steady-state benchmarks measure incremental updates.
  control.broadcastShell()
  return { root, host, control, inside, threads, projects }
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
}

describe.skipIf(!PERF_BENCH)('paired benchmark: AgentControl.persist() & shellOf() (requires SOTTO_PERF_BENCH=1)', () => {
  it('measures streaming accept + persistNoOp + broadcastShell + replyShell at owner scale', async () => {
    const f = await createOwnerScaleControl({ threads: 250, ledgerScale: 1 })
    const { control, inside } = f
    const baseSnapshot = inside.state.host
    const ROUNDS = 5
    const CALLS = 200

    const streamSnapshot = (chunk: number): AgentHostSnapshot => {
      const threads = baseSnapshot.threads.slice()
      const head = threads[0]!
      threads[0] = {
        ...head,
        messages: [
          head.messages[0]!,
          { ...head.messages[1]!, text: `Reply 0 chunk ${chunk}` },
        ],
      }
      return { ...baseSnapshot, threads }
    }

    // Warmup
    for (let i = 0; i < 20; i++) {
      inside.acceptSnapshot(streamSnapshot(i))
      await flushMicrotasks()
      await inside.persist()
      control.broadcastShell()
      control.replyShell()
    }

    const streamingSamples: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const started = performance.now()
      for (let i = 0; i < CALLS; i++) {
        inside.acceptSnapshot(streamSnapshot(r * CALLS + i))
        await Promise.resolve()
      }
      await flushMicrotasks()
      streamingSamples.push(performance.now() - started)
    }

    const persistSamples: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const started = performance.now()
      for (let i = 0; i < CALLS; i++) await inside.persist()
      persistSamples.push(performance.now() - started)
    }

    const broadcastSamples: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const started = performance.now()
      for (let i = 0; i < CALLS; i++) {
        inside.state.host = streamSnapshot(10_000 + r * CALLS + i)
        control.broadcastShell()
      }
      broadcastSamples.push(performance.now() - started)
    }

    const replySamples: number[] = []
    for (let r = 0; r < ROUNDS; r++) {
      const started = performance.now()
      for (let i = 0; i < CALLS; i++) control.replyShell()
      replySamples.push(performance.now() - started)
    }

    console.log(
      `[controlPersistAndShell] 200 calls (5 rounds, medians ms): streamingAccepts=${round(median(streamingSamples), 2)}ms, persistNoOp=${round(median(persistSamples), 2)}ms, broadcastShell=${round(median(broadcastSamples), 2)}ms, replyShell=${round(median(replySamples), 2)}ms`,
    )
    expect(streamingSamples.length).toBe(ROUNDS)
  }, 60_000)
})

describe('AgentControl.persist() and shellOf() work-count and parity guards', () => {
  it('skips persist() and JSON.stringify during steady-state streaming updates when nothing persisted changed', async () => {
    const f = await createOwnerScaleControl({ threads: 60, ledgerScale: 1 })
    const { inside } = f
    const baseSnapshot = inside.state.host
    // Prime with one connected snapshot so any initial tracking is already saved.
    inside.acceptSnapshot(baseSnapshot)
    await flushMicrotasks()

    const persistSpy = vi.spyOn(inside, 'persist')
    const stringifySpy = vi.spyOn(JSON, 'stringify')

    for (let chunk = 0; chunk < 40; chunk++) {
      const threads = baseSnapshot.threads.slice()
      const head = threads[0]!
      threads[0] = {
        ...head,
        messages: [
          head.messages[0]!,
          { ...head.messages[1]!, text: `Streaming chunk ${chunk}` },
        ],
      }
      inside.acceptSnapshot({ ...baseSnapshot, threads })
      await flushMicrotasks()
    }

    expect(persistSpy).toHaveBeenCalledTimes(0)
    expect(stringifySpy).toHaveBeenCalledTimes(0)
  })

  it('still persists on every real persisted change during snapshots and retries after a write failure', async () => {
    const f = await createOwnerScaleControl({ threads: 20, ledgerScale: 0.25 })
    const { root, control, inside } = f
    const snapshot = inside.state.host
    inside.acceptSnapshot(snapshot)
    await flushMicrotasks()

    // 1. Thread finishes while unviewed -> finishedUnread updates and persists to disk.
    const finishedThreads = snapshot.threads.slice()
    finishedThreads[0] = { ...finishedThreads[0]!, status: 'idle' }
    inside.acceptSnapshot({ ...snapshot, threads: finishedThreads })
    await vi.waitFor(async () => {
      const afterFinish = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')) as { finishedUnread: string[] }
      expect(afterFinish.finishedUnread).toContain('thread-0')
    })

    // 2. Thread fails -> failuresSeen updates and persists to disk once seen/settled.
    const failedThreads = finishedThreads.slice()
    failedThreads[0] = {
      ...failedThreads[0]!,
      status: 'error',
      workspaceSettledAt: AT,
      lastTurn: { id: 'turn-failed-1', status: 'failed' },
    }
    inside.acceptSnapshot({ ...snapshot, threads: failedThreads })
    await vi.waitFor(async () => {
      const afterFailure = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')) as {
        failuresSeen: Array<{ threadId: string; turn?: string }>
      }
      expect(afterFailure.failuresSeen.some(item => item.threadId === 'thread-0' && item.turn === 'turn-failed-1')).toBe(true)
    })

    // 3. Prior persist failed (queuedWrite cleared) -> next snapshot persists cleanly.
    inside.queuedWrite = undefined
    const persistSpy = vi.spyOn(inside, 'persist')
    inside.acceptSnapshot({ ...snapshot, threads: failedThreads })
    await flushMicrotasks()
    expect(persistSpy).toHaveBeenCalledTimes(1)

    // 4. publish(feedback) updates localFeedbackMs on a delivery without throwing on frozen arrays.
    const targetDelivery = inside.state.deliveries![0] as AgentDelivery
    inside.publish({ receivedAt: performance.now() - 5, threadId: targetDelivery.threadId, draftId: targetDelivery.draftId })
    const updated = control.broadcastShell().deliveries?.find(
      item => item.threadId === targetDelivery.threadId && item.draftId === targetDelivery.draftId,
    )
    expect(typeof updated?.localFeedbackMs).toBe('number')
    expect(control.broadcastShell()).toStrictEqual(control.shell())

    // 5. Snooze wakes when a request arrives on a snoozed thread -> removal persists to disk.
    const snoozedId = Object.keys(inside.threadSnoozes.saved())[0]!
    const snoozeWakeThreads = failedThreads.map(thread => thread.id === snoozedId
      ? { ...thread, requests: [{ id: 'req-wake', kind: 'permission' as const, text: 'Approve', options: [] }] }
      : thread)
    inside.acceptSnapshot({ ...snapshot, threads: snoozeWakeThreads })
    await vi.waitFor(async () => {
      const afterWake = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')) as {
        threadSnoozes: Record<string, string>
      }
      expect(afterWake.threadSnoozes[snoozedId]).toBeUndefined()
    })

    // 6. Active thread disappears while connected -> activeThreadId fallback persists to disk.
    inside.state.activeThreadId = 'thread-2'
    inside.state.activeProjectId = 'project-2'
    await inside.persist()
    const withoutActive = snoozeWakeThreads.filter(thread => thread.id !== 'thread-2')
    inside.acceptSnapshot({ ...snapshot, threads: withoutActive })
    await vi.waitFor(async () => {
      const afterActive = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')) as {
        activeThreadId: string | null
      }
      expect(afterActive.activeThreadId).not.toBe('thread-2')
    })

    // 7. Watcher record mutated -> next snapshot persists watcher-record.json cleanly.
    control.watcherRecords.mutate(record => { record.wakeEventIds = ['wake-slice7-test'] })
    inside.acceptSnapshot({ ...snapshot, threads: withoutActive })
    await vi.waitFor(async () => {
      const watcherDisk = JSON.parse(await readFile(join(root, WATCHER_RECORD_FILE), 'utf8')) as {
        watcher: { wakeEventIds?: string[] }
      }
      expect(watcherDisk.watcher.wakeEventIds).toContain('wake-slice7-test')
    })

    // 8. Settled settings optimization refreshes queuedWrite refs so steady streaming still skips persist(),
    // while closed() (persist(true)) flushes the clean outbox to disk.
    inside.outbox = [{ id: 'cfg-settled', type: 'configure-thread', threadId: 'thread-1', options: { modelId: 'fake' } }]
    await inside.persist()
    inside.settledSettings.add('cfg-settled')
    inside.outbox = []
    await inside.persist()
    persistSpy.mockClear()
    const streamThreads = withoutActive.slice()
    streamThreads[0] = {
      ...streamThreads[0]!,
      messages: [streamThreads[0]!.messages[0]!, { ...streamThreads[0]!.messages[1]!, text: 'After settled settings' }],
    }
    inside.acceptSnapshot({ ...snapshot, threads: streamThreads })
    await flushMicrotasks()
    expect(persistSpy).toHaveBeenCalledTimes(0)
    await control.closed()
    const afterClose = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')) as { outbox: unknown[] }
    expect(afterClose.outbox).toEqual([])
  })

  it('keeps broadcastShell() and replyShell() free of JSON.stringify and flat with ledger size', async () => {
    const small = await createOwnerScaleControl({ threads: 40, ledgerScale: 0.125 })
    const large = await createOwnerScaleControl({ threads: 40, ledgerScale: 1 })

    const countKeysOnShells = (control: AgentControl): { stringifies: number; keysCalls: number } => {
      const stringifySpy = vi.spyOn(JSON, 'stringify')
      const keysSpy = vi.spyOn(Object, 'keys')
      for (let i = 0; i < 20; i++) {
        control.broadcastShell()
        control.replyShell()
      }
      const result = { stringifies: stringifySpy.mock.calls.length, keysCalls: keysSpy.mock.calls.length }
      stringifySpy.mockRestore()
      keysSpy.mockRestore()
      return result
    }

    const smallCounts = countKeysOnShells(small.control)
    const largeCounts = countKeysOnShells(large.control)

    expect(smallCounts.stringifies).toBe(0)
    expect(largeCounts.stringifies).toBe(0)
    // Walking immutable ledgers in shellOf/immutableUpdates used to scale linearly with 128-item ledgers (8x here).
    expect(largeCounts.keysCalls).toBeLessThanOrEqual(smallCounts.keysCalls + 20)
    expect(large.control.broadcastShell()).toStrictEqual(large.control.shell())
    expect(large.control.replyShell()).toStrictEqual(large.control.shell())

    // Dormant thread filtering (stable track) still matches shell() strictly.
    large.inside.dormantThreadIds.add('thread-1')
    large.inside.dormantThreadIds.add('thread-2')
    expect(large.control.broadcastShell()).toStrictEqual(large.control.shell())
    expect(large.control.replyShell()).toStrictEqual(large.control.shell())

    // In-place mutation of unfrozen threadDrafts and configuration remains visible to broadcastShell() and draftPersistence().
    large.inside.dormantThreadIds.clear()
    large.inside.state.threadDrafts = [{
      threadId: 'thread-3',
      draftId: randomUUID(),
      text: 'Mutable test draft',
      attachments: [],
      requestId: null,
      updatedAt: AT,
    }]
    expect(large.control.broadcastShell()).toStrictEqual(large.control.shell())
    large.inside.state.threadDrafts.push({
      threadId: 'thread-4',
      draftId: randomUUID(),
      text: 'Pushed in place',
      attachments: [],
      requestId: null,
      updatedAt: AT,
    })
    large.inside.state.configuration.enabledProviders = ['claude']
    expect(large.control.broadcastShell()).toStrictEqual(large.control.shell())
    expect(large.control.broadcastShell().threadDraftPersistence?.some(item => item.threadId === 'thread-4')).toBe(true)
  })

  it('keeps SavedTextCache byte-for-byte identical to JSON.stringify across all 11 replaced sections and sentinel fallback', () => {
    const cache = new SavedTextCache()
    const base: Record<string, unknown> = {
      configuration: { provider: 'codex' },
      activeThreadId: 'thread-1',
      deliveredDrafts: [{ threadId: 't1', draftId: randomUUID() }],
      obsoleteDrafts: [{ threadId: 't2', draftId: randomUUID() }],
      deliveredPromptDigests: [{ threadId: 't3', draftId: randomUUID(), digest: 'd'.repeat(64) }],
      answeredRequests: [{ provider: 'codex', threadId: 't4', requestId: 'r1', questionsDigest: 'q'.repeat(64), decisionId: randomUUID() }],
      deliveries: [{ threadId: 't1', draftId: randomUUID(), status: 'accepted', createdAt: AT, updatedAt: AT }],
      threadDrafts: [{ threadId: 't5', draftId: randomUUID(), text: 'Hello', attachments: [], requestId: null, updatedAt: AT }],
      finishedUnread: ['t1', 't2'],
      failuresSeen: [{ threadId: 't6', failure: 'f1', turn: 'turn-1', since: 1_700_000_000_000 }],
      threadSnoozes: { t7: '2027-01-01T00:00:00.000Z' },
      prototypesCleared: [{ threadId: 't8', source: 'reply:m1' }],
      prototypesMarked: [{ threadId: 't9', messageId: 'm2', createdAt: AT }],
      outbox: [],
    }
    expect(REPLACED_SECTIONS.size).toBe(11)
    const cold = cache.serialize(base)
    expect(joinSavedText(cold)).toBe(JSON.stringify(base))
    const warm = cache.serialize({ ...base, activeThreadId: 'thread-2' })
    expect(joinSavedText(warm)).toBe(JSON.stringify({ ...base, activeThreadId: 'thread-2' }))
    expect(warm.sections).toEqual(cold.sections)

    // User draft containing the internal stand-in sentinel falls back to whole serialization cleanly.
    const hostile = { ...base, draft: '\u0000sotto-saved-section\u0000deliveries', activeThreadId: 'thread-3' }
    const fallback = cache.serialize(hostile)
    expect(joinSavedText(fallback)).toBe(JSON.stringify(hostile))
  })
})
