import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentThread } from '../../../src/shared/agents'
import type { AgentActivity, OwnServerTurn } from '../../../src/shared/agentActivity'
import type { AgentBackgroundWork } from '../../../src/shared/agentMonitoring'
import { AtomicJsonStore, parseEntries } from '../../../src/main/storage/atomicJsonStore'
import type { BrowserAgentTools } from '../../../src/main/agents/browserAgentServer'
import type { AgentHostResult, ThreadHistorySource, ThreadHostEvent, ThreadLaunchProfiles } from '../../../src/main/agents/host'
import { ProviderHostBase, type ProviderHostBaseOptions } from '../../../src/main/agents/providerHostBase'
import type { AgentHostChanges } from '../../../src/main/agents/threadChanges'
import type { ScopedThreadTools } from '../../../src/main/agents/threadToolServer'

function baseState(): AgentHostSnapshot {
  return {
    connected: true,
    name: 'TestProvider',
    version: '1.0.0',
    projects: [],
    models: [],
    threads: [],
    capabilities: {
      projects: true,
      threads: true,
      submit: true,
      observe: true,
      questions: false,
      permissions: false,
      interrupt: false,
      messageOrigin: true,
      reconcile: true,
      configureThread: false,
      skills: false,
    },
  }
}

function makeThread(id: string, projectId = 'proj-1'): AgentThread {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    workingDirectory: '/repo',
    modelId: 'test-model',
    runtimeMode: 'approval-required',
    status: 'idle',
    messages: [],
    requests: [],
  }
}

class FakeProviderHost extends ProviderHostBase {
  currentCalls = 0
  activitySnapshotCalls = 0
  activityThreadCalls = 0
  readonly openSessionIds = new Set<string>()
  decorateSessions = false

  constructor(options: ProviderHostBaseOptions = {}) {
    super(baseState(), options)
  }

  async connect(): Promise<AgentHostSnapshot> { return this.current() }
  async snapshot(): Promise<AgentHostSnapshot> { return this.current() }
  async execute(): Promise<AgentHostResult> { return { accepted: true, snapshot: this.current() } }
  disconnect(): void { this.publisher.cancel() }

  protected override decoratePublishedThread(thread: AgentThread): AgentThread {
    if (!this.decorateSessions) return thread
    return this.openSessionIds.has(thread.id) ? { ...thread, providerSessionOpen: true } : thread
  }

  protected override current(historyFromEvents = false): AgentHostSnapshot {
    this.currentCalls++
    return super.current(historyFromEvents)
  }

  protected override activitySnapshot(historyFromEvents: boolean): AgentHostSnapshot {
    this.activitySnapshotCalls++
    return super.activitySnapshot(historyFromEvents)
  }

  protected override activityThread(id: string, historyFromEvents: boolean): AgentThread | undefined {
    this.activityThreadCalls++
    return super.activityThread(id, historyFromEvents)
  }

  seedThread(thread: AgentThread): void {
    this.threads.set(thread.id, thread)
    this.changed(thread.id)
  }

  seedPersonalRecord(id: string): void {
    const personal = {
      id,
      title: `Personal ${id}`,
      workingDirectory: '/repo',
      modelId: 'test-model',
      runtimeMode: 'approval-required',
      status: 'idle',
      messages: [],
      requests: [],
    } as unknown as AgentThread
    this.threads.set(id, personal)
    this.changed(id)
  }

  recordMessage(threadId: string, id: string, role: 'user' | 'assistant', text: string): void {
    this.log.add(threadId, { id, role, text, createdAt: '2026-12-06T00:00:00.000Z' })
  }

  appendDelta(threadId: string, messageId: string, delta: string): void {
    this.log.appendText(threadId, messageId, delta)
  }

  publish(streaming = false): void {
    this.publisher.publish(streaming)
  }

  readCurrent(historyFromEvents = false): AgentHostSnapshot {
    return this.current(historyFromEvents)
  }

  readActivitySnapshot(historyFromEvents: boolean): AgentHostSnapshot {
    return this.activitySnapshot(historyFromEvents)
  }

  readActivityThread(id: string, historyFromEvents: boolean): AgentThread | undefined {
    return this.activityThread(id, historyFromEvents)
  }

  dependencies() {
    return {
      history: this.history,
      launchProfiles: this.launchProfiles,
      browserTools: this.browserTools,
      threadTools: this.threadTools,
    }
  }

  threadsMap(): Map<string, AgentThread> {
    return this.threads
  }

  updateBackgroundWork(id: string, work: AgentBackgroundWork[], compare: 'id' | 'id-and-label' = 'id'): boolean {
    return this.setBackgroundWork(id, work, compare)
  }

  recordTurn(id: string, provider: string, status: AgentActivity['status'], turnId?: string, error?: string, ownServer?: OwnServerTurn): void {
    this.markThreadTurn(id, provider, status, turnId, error, ownServer)
  }

  dropUnloadedAlias<Alias>(store: AtomicJsonStore<Record<string, Alias>>, id: string): Promise<void> {
    return this.forgetUnloadedAlias(store, id)
  }
}

describe('ProviderHostBase', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.useRealTimers()
    while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('publishes cloned full snapshots, event-summarized snapshots, activity snapshots, thread changes, and events', () => {
    const host = new FakeProviderHost()
    host.seedThread(makeThread('t-1'))
    host.recordMessage('t-1', 'm-1', 'user', 'hello')
    host.recordMessage('t-1', 'm-2', 'assistant', 'world')

    const snapshots: AgentHostSnapshot[] = []
    const activitySnapshots: AgentHostSnapshot[] = []
    const changes: AgentHostChanges[] = []
    const events: ThreadHostEvent[] = []

    const offSnapshots = host.subscribe(s => snapshots.push(s))
    const offActivity = host.subscribeActivitySnapshots(s => activitySnapshots.push(s), { historyFromEvents: true })
    const offChanges = host.subscribeActivityChanges(c => changes.push(c), { historyFromEvents: true })
    const offEvents = host.subscribeEvents(e => events.push(e))

    // Initial whole publication establishes baseline for activityChanges subscribers.
    host.publish(false)
    expect(changes).toHaveLength(1)
    expect(changes[0]!.whole).toBe(true)
    expect(changes[0]!.upserts).toHaveLength(1)
    expect(changes[0]!.upserts[0]!.messages).toEqual([])
    expect(changes[0]!.upserts[0]!.summary?.messageCount).toBe(2)

    snapshots.length = 0
    activitySnapshots.length = 0
    changes.length = 0
    events.length = 0

    host.appendDelta('t-1', 'm-2', '!')
    host.publish(false)

    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.threads[0]!.messages.map(m => m.text)).toEqual(['hello', 'world!'])
    // Returned snapshot is a deep clone isolated from host state.
    snapshots[0]!.threads[0]!.title = 'mutated'
    expect(host.readCurrent().threads[0]!.title).toBe('Thread t-1')

    expect(activitySnapshots).toHaveLength(1)
    expect(activitySnapshots[0]!.threads[0]!.messages).toEqual([])
    expect(activitySnapshots[0]!.threads[0]!.summary?.messageCount).toBe(2)

    expect(changes).toHaveLength(1)
    expect(changes[0]!.whole).toBeUndefined()
    expect(changes[0]!.upserts.map(t => t.id)).toEqual(['t-1'])
    expect(changes[0]!.upserts[0]!.messages).toEqual([])

    expect(events).toHaveLength(1)
    expect(events[0]!.event.kind).toBe('message-text-appended')

    // historyFromEvents current() returns cloned summarized threads without messages.
    const summarized = host.readCurrent(true)
    expect(summarized.threads[0]!.messages).toEqual([])
    expect(summarized.threads[0]!.summary?.messageCount).toBe(2)

    // Unsubscribe stops future notifications.
    offSnapshots()
    offActivity()
    offChanges()
    offEvents()

    host.appendDelta('t-1', 'm-2', '?')
    host.publish(false)

    expect(snapshots).toHaveLength(1)
    expect(activitySnapshots).toHaveLength(1)
    expect(changes).toHaveLength(1)
    expect(events).toHaveLength(1)
  })

  it('stores injected history, launch profiles, browser tools, and thread tools', () => {
    const host = new FakeProviderHost()
    const history = { read: vi.fn() } as unknown as ThreadHistorySource
    const launchProfiles = { profileFor: vi.fn() } as unknown as ThreadLaunchProfiles
    const browserTools = { definitions: [], mcpServer: vi.fn() } as unknown as BrowserAgentTools
    const threadTools: readonly ScopedThreadTools[] = [{ name: 'sotto_visual', definitions: [], mcpServer: vi.fn() }]

    host.useThreadHistory(history)
    host.useLaunchProfiles(launchProfiles)
    host.useBrowserTools(browserTools)
    host.useThreadTools(threadTools)

    expect(host.dependencies()).toEqual({
      history,
      launchProfiles,
      browserTools,
      threadTools,
    })
  })

  it('applies decoratePublishedThread consistently across current, activitySnapshot, and activityThread', () => {
    const host = new FakeProviderHost()
    host.decorateSessions = true
    host.seedThread(makeThread('t-open'))
    host.seedThread(makeThread('t-closed'))
    host.openSessionIds.add('t-open')

    const full = host.readCurrent()
    expect(full.threads.find(t => t.id === 't-open')?.providerSessionOpen).toBe(true)
    expect(full.threads.find(t => t.id === 't-closed')?.providerSessionOpen).toBeUndefined()

    const activity = host.readActivitySnapshot(true)
    expect(activity.threads.find(t => t.id === 't-open')?.providerSessionOpen).toBe(true)
    expect(activity.threads.find(t => t.id === 't-closed')?.providerSessionOpen).toBeUndefined()

    expect(host.readActivityThread('t-open', true)?.providerSessionOpen).toBe(true)
    expect(host.readActivityThread('t-closed', true)?.providerSessionOpen).toBeUndefined()
  })

  it('filters out non-project records when filterProjectThreads is enabled', () => {
    const host = new FakeProviderHost({ filterProjectThreads: true })
    host.seedThread(makeThread('t-project', 'proj-1'))
    host.seedPersonalRecord('t-personal')

    expect(host.readCurrent().threads.map(t => t.id)).toEqual(['t-project'])
    expect(host.readCurrent(true).threads.map(t => t.id)).toEqual(['t-project'])
    expect(host.readActivitySnapshot(false).threads.map(t => t.id)).toEqual(['t-project'])
    expect(host.readActivityThread('t-project', false)?.id).toBe('t-project')
    expect(host.readActivityThread('t-personal', false)).toBeUndefined()
  })

  it('delivers streaming updates through activityThread without cloning full snapshots at 20 or 200 threads', () => {
    vi.useFakeTimers()

    const measure = (threadCount: number) => {
      const host = new FakeProviderHost({ filterProjectThreads: true })
      for (let i = 0; i < threadCount; i++) {
        const id = `t-${i}`
        host.seedThread(makeThread(id))
        host.recordMessage(id, `u-${i}`, 'user', `prompt ${i}`)
        host.recordMessage(id, `a-${i}`, 'assistant', 'start')
      }
      host.publish(false)

      const batches: AgentHostChanges[] = []
      const offChanges = host.subscribeActivityChanges(change => batches.push(change), { historyFromEvents: true })
      // Flush mandatory initial whole-snapshot baseline before measuring streamed deltas.
      host.publish(false)

      let threadValuesScans = 0
      let threadValuesVisits = 0
      const threadsMap = host.threadsMap()
      const origValues = threadsMap.values.bind(threadsMap)
      threadsMap.values = (): MapIterator<AgentThread> => {
        threadValuesScans++
        return (function* (): Generator<AgentThread, undefined, unknown> {
          for (const thread of origValues()) {
            threadValuesVisits++
            yield thread
          }
          return undefined
        })()
      }

      const measureRun = (run: () => void) => {
        host.currentCalls = 0
        host.activitySnapshotCalls = 0
        host.activityThreadCalls = 0
        batches.length = 0
        threadValuesScans = 0
        threadValuesVisits = 0
        run()
        return {
          deliveredBatches: batches.length,
          currentCalls: host.currentCalls,
          activitySnapshotCalls: host.activitySnapshotCalls,
          activityThreadCalls: host.activityThreadCalls,
          threadValuesScans,
          threadValuesVisits,
          lastUpsert: batches.at(-1)?.upserts[0],
        }
      }

      // Single streaming delta flush
      const single = measureRun(() => {
        host.appendDelta('t-0', 'a-0', ' delta-1')
        host.publish(true)
        vi.advanceTimersByTime(1_000)
      })

      // Coalesced 12-delta streaming burst: immediate leading delivery + trailing flush with final state.
      let deliveredBeforeTimer = 0
      const burst = measureRun(() => {
        for (let i = 0; i < 12; i++) {
          host.appendDelta('t-0', 'a-0', `-${i}`)
          host.publish(true)
        }
        deliveredBeforeTimer = batches.length
        vi.advanceTimersByTime(1_000)
      })
      const finalText = host.readCurrent().threads.find(t => t.id === 't-0')?.messages.find(m => m.id === 'a-0')?.text

      offChanges()
      host.disconnect()
      return { single, burst, deliveredBeforeTimer, finalText }
    }

    const small = measure(20)
    const large = measure(200)
    const expectedFinalText = 'start delta-1-0-1-2-3-4-5-6-7-8-9-10-11'

    expect(small.single.deliveredBatches).toBe(1)
    expect(large.single.deliveredBatches).toBe(1)
    expect(small.single.currentCalls).toBe(0)
    expect(large.single.currentCalls).toBe(0)
    expect(small.single.activitySnapshotCalls).toBe(0)
    expect(large.single.activitySnapshotCalls).toBe(0)
    expect(small.single.activityThreadCalls).toBe(1)
    expect(large.single.activityThreadCalls).toBe(1)
    expect(small.single.threadValuesScans).toBeLessThanOrEqual(1)
    expect(large.single.threadValuesScans).toBeLessThanOrEqual(1)
    expect(small.single.threadValuesVisits).toBeLessThanOrEqual(20)
    expect(large.single.threadValuesVisits).toBeLessThanOrEqual(200)

    // 12 synchronous deltas coalesce into 1 immediate leading delivery and 1 trailing delivery carrying the final state.
    expect(small.deliveredBeforeTimer).toBe(1)
    expect(large.deliveredBeforeTimer).toBe(1)
    expect(small.burst.deliveredBatches).toBe(2)
    expect(large.burst.deliveredBatches).toBe(2)
    expect(small.burst.lastUpsert?.id).toBe('t-0')
    expect(large.burst.lastUpsert?.id).toBe('t-0')
    expect(small.burst.lastUpsert?.summary?.lastAssistant?.text).toBe(expectedFinalText)
    expect(large.burst.lastUpsert?.summary?.lastAssistant?.text).toBe(expectedFinalText)
    expect(small.finalText).toBe(expectedFinalText)
    expect(large.finalText).toBe(expectedFinalText)
    expect(small.burst.currentCalls).toBe(0)
    expect(large.burst.currentCalls).toBe(0)
    expect(small.burst.activitySnapshotCalls).toBe(0)
    expect(large.burst.activitySnapshotCalls).toBe(0)
    expect(small.burst.activityThreadCalls).toBe(2)
    expect(large.burst.activityThreadCalls).toBe(2)
    // Upper-bounded item-count scans stay constant across thread counts (no extra scans at 200 vs 20 threads).
    expect(small.burst.threadValuesScans).toBeLessThanOrEqual(14)
    expect(large.burst.threadValuesScans).toBe(small.burst.threadValuesScans)
    expect(small.burst.threadValuesVisits).toBeLessThanOrEqual(small.burst.threadValuesScans * 20)
    expect(large.burst.threadValuesVisits).toBeLessThanOrEqual(large.burst.threadValuesScans * 200)
  })

  it('updates backgroundWork through setBackgroundWork only on real changes and deletes empty lists', () => {
    const host = new FakeProviderHost()
    host.seedThread(makeThread('t-1'))

    const changes: AgentHostChanges[] = []
    const off = host.subscribeActivityChanges(c => changes.push(c), { historyFromEvents: true })
    host.publish(false)
    changes.length = 0

    // Missing thread and empty -> empty (including stored []) are no-ops (never mark the thread changed).
    expect(host.updateBackgroundWork('missing', [])).toBe(false)
    expect(host.updateBackgroundWork('t-1', [])).toBe(false)
    host.threadsMap().get('t-1')!.backgroundWork = []
    expect(host.updateBackgroundWork('t-1', [])).toBe(false)
    expect(host.threadsMap().get('t-1')?.backgroundWork).toEqual([])
    delete host.threadsMap().get('t-1')!.backgroundWork
    host.publish(false)
    expect(changes.at(-1)?.upserts).toEqual([])
    expect(host.threadsMap().get('t-1')?.backgroundWork).toBeUndefined()

    // Non-empty work sets the property and emits a thread upsert.
    const itemA: AgentBackgroundWork = { id: 'bg-1', type: 'command', label: 'npm test' }
    const itemB: AgentBackgroundWork = { id: 'bg-2', type: 'subagent', label: 'Review' }
    expect(host.updateBackgroundWork('t-1', [itemA])).toBe(true)
    expect(host.threadsMap().get('t-1')?.backgroundWork).toEqual([itemA])
    host.publish(false)
    expect(changes.at(-1)?.upserts.map(t => t.id)).toEqual(['t-1'])

    // Same id with changed label is ignored in 'id' mode, and published in 'id-and-label' mode.
    const itemARenamed: AgentBackgroundWork = { id: 'bg-1', type: 'command', label: 'npm test --watch' }
    expect(host.updateBackgroundWork('t-1', [itemARenamed], 'id')).toBe(false)
    host.publish(false)
    expect(changes.at(-1)?.upserts).toEqual([])
    expect(host.updateBackgroundWork('t-1', [itemARenamed], 'id-and-label')).toBe(true)
    expect(host.threadsMap().get('t-1')?.backgroundWork).toEqual([itemARenamed])
    host.publish(false)
    expect(changes.at(-1)?.upserts.map(t => t.id)).toEqual(['t-1'])

    // Length and order changes are detected and published.
    expect(host.updateBackgroundWork('t-1', [itemARenamed, itemB])).toBe(true)
    expect(host.updateBackgroundWork('t-1', [itemB, itemARenamed])).toBe(true)
    expect(host.threadsMap().get('t-1')?.backgroundWork).toEqual([itemB, itemARenamed])

    // Clearing deletes thread.backgroundWork rather than leaving an empty array.
    expect(host.updateBackgroundWork('t-1', [])).toBe(true)
    expect('backgroundWork' in host.threadsMap().get('t-1')!).toBe(false)
    host.publish(false)
    expect(changes.at(-1)?.upserts.map(t => t.id)).toEqual(['t-1'])

    off()
    host.disconnect()
  })

  it('records turn activity rows through markThreadTurn with anchor, error, and ownServer metadata', () => {
    const host = new FakeProviderHost()
    host.seedThread(makeThread('t-1'))

    // No-op when thread is missing or no user message / explicit turnId exists.
    host.recordTurn('missing', 'grok', 'running')
    host.recordTurn('t-1', 'grok', 'running')
    expect(host.threadsMap().get('t-1')?.activities).toBeUndefined()

    // Defaults to the latest logged user message and sets afterMessageId when matching.
    host.recordMessage('t-1', 'u-1', 'user', 'Build it')
    host.recordTurn('t-1', 'opencode', 'running', undefined, undefined, { name: 'Spark', model: 'DeepSeek', host: 'spark.local' })
    expect(host.threadsMap().get('t-1')?.activities).toEqual([
      expect.objectContaining({
        id: 'opencode-turn-u-1',
        kind: 'turn',
        status: 'running',
        afterMessageId: 'u-1',
        ownServer: { name: 'Spark', model: 'DeepSeek', host: 'spark.local' },
      }),
    ])

    // Explicit older turnId updates that turn without anchoring it to a newer user message, and records error.
    host.recordMessage('t-1', 'u-2', 'user', 'Follow-up')
    host.recordTurn('t-1', 'muse', 'failed', 'u-1', 'Turn stopped')
    const museRow = host.threadsMap().get('t-1')?.activities?.find(a => a.id === 'muse-turn-u-1')
    expect(museRow).toMatchObject({ status: 'failed', error: 'Turn stopped' })
    expect(museRow?.afterMessageId).toBeUndefined()

    host.disconnect()
  })

  it('removes an unloaded alias from disk without rewriting for missing or prototype keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-provider-base-alias-'))
    tempDirs.push(dir)
    const host = new FakeProviderHost()
    const store = new AtomicJsonStore(
      join(dir, 'aliases.json'),
      parseEntries(z.object({ title: z.string() })),
      () => ({}),
    )
    await store.write({ a: { title: 'keep' }, b: { title: 'drop' } })
    const writeSpy = vi.spyOn(store, 'write')

    await host.dropUnloadedAlias(store, 'missing')
    await host.dropUnloadedAlias(store, 'toString')
    expect(writeSpy).not.toHaveBeenCalled()
    expect(await store.read()).toEqual({ a: { title: 'keep' }, b: { title: 'drop' } })

    await host.dropUnloadedAlias(store, 'b')
    expect(writeSpy).toHaveBeenCalledOnce()
    expect(await store.read()).toEqual({ a: { title: 'keep' } })

    host.disconnect()
  })
})
