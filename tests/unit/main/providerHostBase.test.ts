import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentHostSnapshot, AgentThread } from '../../../src/shared/agents'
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
}

describe('ProviderHostBase', () => {
  afterEach(() => {
    vi.useRealTimers()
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
})
