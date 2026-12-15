import type { AgentHostSnapshot, AgentThread } from '../../shared/agents'
import type { AgentActivity, OwnServerTurn } from '../../shared/agentActivity'
import type { AgentBackgroundWork } from '../../shared/agentMonitoring'
import type { AtomicJsonStore } from '../storage/atomicJsonStore'
import { ActivitySubscribers, certifyActivityView, cloneActivitySnapshot } from './activitySnapshots'
import { AdapterThreadChanges, restOf } from './adapterThreadChanges'
import type { BrowserAgentTools } from './browserAgentServer'
import { cloneHostSnapshot } from './cloneHostSnapshot'
import type {
  ActivitySubscriptionOptions,
  AgentHostCommand,
  AgentHostResult,
  ProviderHost,
  ThreadHistorySource,
  ThreadHostEvent,
  ThreadLaunchProfiles,
} from './host'
import { adapterItemCount, ProviderSnapshotPublisher } from './providerSnapshotPublisher'
import type { ActivityChangesListener, ActivityChangesSubscription } from './threadChanges'
import { ThreadMessageLog } from './threadMessageLog'
import type { ScopedThreadTools } from './threadToolServer'
import { markTurnActivity } from './turnActivity'

export interface ProviderHostBaseOptions {
  /** Filter `threads` to records carrying `projectId`, for adapters that also hold retained personal chats. */
  readonly filterProjectThreads?: boolean | undefined
}

/**
 * Shared snapshot publishing, activity-change delivery, message log, and dependency-injection plumbing for all of
 * Sotto's `ProviderHost` adapters (Claude Code, Codex, Devin, Grok, Muse, OpenCode, and `AcpSessionHost` subclasses).
 */
export abstract class ProviderHostBase implements ProviderHost {
  protected state: AgentHostSnapshot
  protected readonly threads = new Map<string, AgentThread>()
  protected readonly listeners = new Set<(snapshot: AgentHostSnapshot) => void>()
  protected readonly activityListeners = new ActivitySubscribers()
  /** Thread changes (ADR-0016, #925), published beside the activity snapshots from the same view. */
  protected readonly threadChanges: AdapterThreadChanges
  protected readonly log: ThreadMessageLog
  protected readonly publisher: ProviderSnapshotPublisher
  protected history: ThreadHistorySource | undefined
  protected launchProfiles: ThreadLaunchProfiles | undefined
  protected browserTools: BrowserAgentTools | undefined
  protected threadTools: readonly ScopedThreadTools[] = []
  private readonly filterProjectThreads: boolean

  protected constructor(state: AgentHostSnapshot, options: ProviderHostBaseOptions = {}) {
    this.state = state
    this.filterProjectThreads = options.filterProjectThreads ?? false
    this.threadChanges = new AdapterThreadChanges({
      view: historyFromEvents => this.activitySnapshot(historyFromEvents),
      thread: (id, historyFromEvents) => this.activityThread(id, historyFromEvents),
      rest: () => { certifyActivityView(this.state, []); return restOf(this.state) },
    })
    this.log = new ThreadMessageLog(id => this.threadChanges.mark(id))
    this.publisher = new ProviderSnapshotPublisher(() => {
      for (const listener of this.listeners) listener(this.current())
      this.activityListeners.publish(historyFromEvents => this.activitySnapshot(historyFromEvents))
      this.threadChanges.publish()
    }, () => adapterItemCount(this.log, this.threads.values()))
  }

  abstract connect(): Promise<AgentHostSnapshot>
  abstract snapshot(): Promise<AgentHostSnapshot>
  abstract execute(command: AgentHostCommand): Promise<AgentHostResult>
  abstract disconnect(): void

  /** Optional per-thread decoration when building published snapshots (e.g. Devin's open-session flag). */
  protected decoratePublishedThread(thread: AgentThread): AgentThread { return thread }

  private isPublishedThread(thread: AgentThread): boolean {
    return !this.filterProjectThreads || 'projectId' in thread
  }

  private projectThreads(): AgentThread[] {
    if (!this.filterProjectThreads) return [...this.threads.values()]
    return [...this.threads.values()].filter(thread => this.isPublishedThread(thread))
  }

  protected current(historyFromEvents = false): AgentHostSnapshot {
    if (historyFromEvents) return cloneActivitySnapshot(this.activitySnapshot(true))
    return cloneHostSnapshot({
      ...this.state,
      threads: this.projectThreads().map(thread => this.decoratePublishedThread(this.log.publishedThread(thread))),
    })
  }

  protected activitySnapshot(historyFromEvents: boolean): AgentHostSnapshot {
    certifyActivityView(this.state, this.threads.values())
    return {
      ...this.state,
      threads: this.projectThreads().map(thread => this.decoratePublishedThread(this.log.activityThread(thread, historyFromEvents))),
    }
  }

  protected activityThread(id: string, historyFromEvents: boolean): AgentThread | undefined {
    const thread = this.threads.get(id)
    if (!thread || !this.isPublishedThread(thread)) return undefined
    certifyActivityView(this.state, [thread])
    return this.decoratePublishedThread(this.log.activityThread(thread, historyFromEvents))
  }

  protected changed(id: string): void { this.threadChanges.mark(id) }

  /** Updates a thread's `backgroundWork` only when the list changed (comparing `id`, or `id` and `label`). */
  protected setBackgroundWork(id: string, work: AgentBackgroundWork[], compare: 'id' | 'id-and-label' = 'id'): boolean {
    const thread = this.threads.get(id); if (!thread) return false
    const before = thread.backgroundWork
    if (!before?.length && !work.length) return false
    if (before && before.length === work.length && before.every((item, index) => item.id === work[index]!.id && (compare === 'id' || item.label === work[index]!.label))) return false
    if (work.length) thread.backgroundWork = work; else delete thread.backgroundWork
    this.changed(id)
    return true
  }

  /**
   * Records or updates a turn activity row anchored to `turnId` (or the thread's newest user message) and marks the
   * thread changed. Sets `afterMessageId` only when the turn matches the newest logged user message.
   */
  protected markThreadTurn(id: string, provider: string, status: AgentActivity['status'], turnId?: string, error?: string, ownServer?: OwnServerTurn): void {
    const thread = this.threads.get(id); if (!thread) return
    const last = this.log.lastUserMessageId(id)
    const turn = turnId ?? last
    if (turn === undefined) return
    thread.activities = markTurnActivity(thread.activities, {
      provider, turnId: turn, status, ...(last === turn ? { afterMessageId: turn } : {}),
      ...(error !== undefined ? { error } : {}), ...(ownServer !== undefined ? { ownServer } : {}),
    })
    this.changed(id)
  }

  /** Removes a thread alias directly from disk when `forgetThread` runs before `connect()` loads the alias store (ADR-0140). */
  protected async forgetUnloadedAlias<Alias>(store: AtomicJsonStore<Record<string, Alias>>, id: string): Promise<void> {
    const current = await store.read()
    if (!Object.hasOwn(current, id)) return
    const next = { ...current }
    delete next[id]
    await store.write(next)
  }

  subscribe(listener: (snapshot: AgentHostSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  subscribeActivitySnapshots(listener: (snapshot: AgentHostSnapshot) => void, options?: ActivitySubscriptionOptions): () => void {
    return this.activityListeners.add(listener, options)
  }

  subscribeActivityChanges(listener: ActivityChangesListener, options?: ActivitySubscriptionOptions): ActivityChangesSubscription {
    return this.threadChanges.subscribeActivityChanges(listener, options)
  }

  subscribeEvents(listener: (event: ThreadHostEvent) => void): () => void {
    return this.log.subscribeEvents(listener)
  }

  useThreadHistory(source: ThreadHistorySource): void { this.history = source }
  useLaunchProfiles(profiles: ThreadLaunchProfiles): void { this.launchProfiles = profiles }
  useBrowserTools(tools: BrowserAgentTools): void { this.browserTools = tools }
  useThreadTools(tools: readonly ScopedThreadTools[]): void { this.threadTools = tools }
}
