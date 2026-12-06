import { isAbsolute } from 'node:path'
import type { AgentHostSnapshot, AgentRequest, AgentRuntimeMode, AgentThread } from '../../shared/agents'
import type { AtomicJsonStore } from '../storage/atomicJsonStore'
import { forgetUnloadedAcpAlias, type AcpLiveTurn, type AcpOriginLike } from './acpAdapterState'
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
  ThreadReadPurpose,
  ThreadSessionDraft,
} from './host'
import { OpenSessions } from './openSessions'
import { adapterItemCount, ProviderSnapshotPublisher } from './providerSnapshotPublisher'
import { markSendStage } from './sendStages'
import { busyHolds, SessionReaper, type HeldSession, type SessionBusyHold } from './sessionReaper'
import type { ActivityChangesListener, ActivityChangesSubscription } from './threadChanges'
import { ThreadMessageLog } from './threadMessageLog'
import type { ScopedThreadTools } from './threadToolServer'
import { WatcherHistoryRefusal } from './watcherProfile'

export interface AcpAliasRecord {
  readonly projectId: string
  readonly cwd: string
  readonly title: string
  readonly modelId: string
  readonly runtimeMode: AgentRuntimeMode
  readonly reasoningEffort?: string | undefined
}

export interface AcpRpcHandle {
  readonly pid: number | undefined
  readonly closed: Promise<void>
  close(): void
  write(frame: unknown): void
  reply(id: string | number, result: unknown): Promise<void>
}

export interface AcpSessionConnection<Rpc extends AcpRpcHandle> {
  readonly rpc: Rpc
  readonly clientRevision: number
  closing: boolean
}

export interface AcpPendingRequest<Connection> {
  readonly threadId: string
  readonly wireId: string | number
  readonly request: AgentRequest
  readonly connection: Connection
  answering?: boolean | undefined
}

export interface AcpSessionHostConfig<Alias> {
  readonly state: AgentHostSnapshot
  readonly aliasStore: AtomicJsonStore<Record<string, Alias>>
  readonly projectStore: AtomicJsonStore<AgentHostSnapshot['projects']>
  readonly requestTimeoutMs?: () => number | undefined
  readonly reaperSweepMs?: number | undefined
  readonly sessionIdleMs?: number | undefined
  readonly processLostMessage: string
  readonly openFailedMessage: string
  readonly suppressWatcherHistoryError?: boolean | undefined
}

/**
 * Shared lifecycle, publishing, request-tracking, and session-reaper mechanics for Sotto's per-thread ACP hosts
 * (DeepSeek, Hermes, Cursor, Antigravity). Provider-specific process startup, protocol parsing, settings, and turn
 * settlement stay on each concrete host subclass.
 */
export abstract class AcpSessionHost<
  Alias extends AcpAliasRecord,
  Index extends { readonly alias: Alias },
  Rpc extends AcpRpcHandle,
  Connection extends AcpSessionConnection<Rpc>,
  Turn extends AcpLiveTurn<AcpOriginLike>,
  Pending extends AcpPendingRequest<Connection>,
> implements ProviderHost {
  protected readonly aliasStore: AtomicJsonStore<Record<string, Alias>>
  protected readonly projectStore: AtomicJsonStore<AgentHostSnapshot['projects']>
  protected aliases: Record<string, Alias> = {}
  /** Whether `this.aliases` reflects the store: false until a `connect()` has loaded it once (ADR-0140). */
  protected aliasesLoaded = false
  /** Threads `forgetThread` removed, kept so a `connect()` racing its disk write cannot bring one back. */
  protected readonly forgottenAliasIds = new Set<string>()
  protected readonly indexes = new Map<string, Index>()
  protected readonly threads = new Map<string, AgentThread>()
  protected readonly connections = new Map<string, Connection>()
  protected readonly loading = new Map<string, Promise<Connection>>()
  protected readonly stopping = new Map<string, Promise<void>>()
  protected readonly turns = new Map<string, Turn>()
  protected readonly pending = new Map<string, Pending>()
  protected readonly dispatching = new Set<string>()
  protected readonly observed = new Set<string>()
  protected readonly outdated = new Set<string>()
  protected readonly processes = new Set<Rpc>()
  protected readonly listeners = new Set<(snapshot: AgentHostSnapshot) => void>()
  protected readonly activityListeners = new ActivitySubscribers()
  /** Thread changes (ADR-0016, #925), published beside the activity snapshots from the same view. */
  protected readonly threadChanges: AdapterThreadChanges
  protected readonly log: ThreadMessageLog
  protected readonly loaded: OpenSessions
  protected readonly publisher: ProviderSnapshotPublisher
  protected readonly reaper: SessionReaper
  protected history: ThreadHistorySource | undefined
  protected launchProfiles: ThreadLaunchProfiles | undefined
  protected browserTools: BrowserAgentTools | undefined
  protected threadTools: readonly ScopedThreadTools[] = []
  protected clientRevision = 0
  protected httpToolServers = false
  protected generation = 0
  protected writing = Promise.resolve()
  protected state: AgentHostSnapshot
  private readonly getRequestTimeoutMs: (() => number | undefined) | undefined
  private readonly processLostMessage: string
  private readonly openFailedMessage: string
  private readonly suppressWatcherHistoryError: boolean

  protected constructor(config: AcpSessionHostConfig<Alias>) {
    this.state = config.state
    this.aliasStore = config.aliasStore
    this.projectStore = config.projectStore
    this.getRequestTimeoutMs = config.requestTimeoutMs
    this.processLostMessage = config.processLostMessage
    this.openFailedMessage = config.openFailedMessage
    this.suppressWatcherHistoryError = config.suppressWatcherHistoryError ?? false
    this.threadChanges = new AdapterThreadChanges({
      view: historyFromEvents => this.activitySnapshot(historyFromEvents),
      thread: (id, historyFromEvents) => this.activityThread(id, historyFromEvents),
      rest: () => { certifyActivityView(this.state, []); return restOf(this.state) },
    })
    this.log = new ThreadMessageLog(id => this.threadChanges.mark(id))
    this.loaded = new OpenSessions(id => this.threads.get(id), id => this.threadChanges.mark(id))
    this.publisher = new ProviderSnapshotPublisher(() => {
      for (const listener of this.listeners) listener(this.current())
      this.activityListeners.publish(historyFromEvents => this.activitySnapshot(historyFromEvents))
      this.threadChanges.publish()
    }, () => adapterItemCount(this.log, this.threads.values()))
    this.reaper = new SessionReaper({
      ...(config.reaperSweepMs === undefined ? {} : { sweepEveryMs: config.reaperSweepMs }),
      ...(config.sessionIdleMs === undefined ? {} : { idleAfterMs: config.sessionIdleMs }),
      isWatched: id => this.observed.has(id),
      isBusy: id => this.isReaperBusy(id),
      whyBusy: id => this.whyReaperBusy(id),
      stop: id => this.stopSession(id),
    })
  }

  abstract connect(): Promise<AgentHostSnapshot>
  protected abstract sessionIdOf(alias: Alias): string | undefined
  protected abstract createIndex(alias: Alias): Index
  protected abstract assertGeneration(generation: number): void
  protected abstract guardSessionAccess(id: string): Promise<unknown>
  protected abstract load(id: string): Promise<Connection>
  protected abstract endTurn(id: string, status: 'completed' | 'interrupted' | 'failed', error?: string, acknowledged?: boolean): void
  protected abstract declinePending(pending: Pending): unknown
  protected abstract executeGuarded(command: AgentHostCommand, watcherGuard?: () => void): Promise<AgentHostResult>

  /** The sessions the reaper tracks, why each is held, and each one's process (#2398). */
  heldSessions(): HeldSession[] {
    return this.reaper.held(id => this.connections.get(id)?.rpc.pid)
  }

  // ---- Publishing and subscriptions ----------------------------------------------------------------------------------

  protected current(historyFromEvents = false): AgentHostSnapshot {
    if (historyFromEvents) return cloneActivitySnapshot(this.activitySnapshot(true))
    return cloneHostSnapshot({ ...this.state, threads: [...this.threads.values()].map(thread => this.log.publishedThread(thread)) })
  }

  protected activitySnapshot(historyFromEvents: boolean): AgentHostSnapshot {
    certifyActivityView(this.state, this.threads.values())
    return { ...this.state, threads: [...this.threads.values()].map(thread => this.log.activityThread(thread, historyFromEvents)) }
  }

  protected activityThread(id: string, historyFromEvents: boolean): AgentThread | undefined {
    const thread = this.threads.get(id)
    if (!thread) return undefined
    certifyActivityView(this.state, [thread])
    return this.log.activityThread(thread, historyFromEvents)
  }

  protected changed(id: string): void { this.threadChanges.mark(id) }
  protected emit(streaming = false): void { this.publisher.publish(streaming); this.stopOutdated() }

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

  /** The store serializes what it is given before it returns, so the aliases are written as they are, never copied. */
  protected persist(): Promise<void> {
    this.writing = this.aliasStore.write(this.aliases)
    return this.writing
  }

  protected indexOf(id: string, alias: Alias): Index {
    let index = this.indexes.get(id)
    if (!index || index.alias !== alias) { index = this.createIndex(alias); this.indexes.set(id, index) }
    return index
  }

  protected thread(id: string): AgentThread {
    const alias = this.aliases[id]
    if (!alias) throw new Error(`This ${this.state.name} thread does not exist.`)
    let thread = this.threads.get(id)
    if (!thread) {
      thread = {
        id, projectId: alias.projectId, title: alias.title, workingDirectory: alias.cwd,
        modelId: alias.modelId, runtimeMode: alias.runtimeMode,
        ...(alias.reasoningEffort ? { reasoningEffort: alias.reasoningEffort } : {}),
        status: this.sessionIdOf(alias) ? 'idle' : 'error', messages: [], requests: [],
      }
      this.threads.set(id, thread)
      if (this.connections.has(id) && !this.loading.has(id)) this.loaded.add(id)
    }
    this.changed(id)
    return thread
  }

  // ---- Sessions and lifecycle ----------------------------------------------------------------------------------------

  protected close(connection: Connection): void {
    connection.closing = true
    connection.rpc.close()
  }

  protected stale(connection: Connection): boolean {
    return connection.clientRevision < this.clientRevision
  }

  protected busy(id: string): boolean { return this.working(id) || this.asking(id) }

  protected working(id: string): boolean {
    const turn = this.turns.get(id)
    return this.dispatching.has(id) || this.loading.has(id) || this.stopping.has(id) || (turn !== undefined && !turn.ended)
  }

  protected asking(id: string): boolean {
    return (this.threads.get(id)?.requests.length ?? 0) > 0
  }

  protected isReaperBusy(id: string): boolean { return this.busy(id) }

  protected whyReaperBusy(id: string): readonly SessionBusyHold[] {
    return busyHolds({ busy: this.working(id), request: this.asking(id) })
  }

  protected markOpenFailed(id: string, error: unknown): void {
    if (!this.aliases[id]) return
    this.thread(id).status = 'error'
    if (this.suppressWatcherHistoryError && error instanceof WatcherHistoryRefusal) { this.emit(); return }
    this.state.error = error instanceof Error && error.message ? error.message : this.openFailedMessage
    this.emit()
  }

  /** Stop each outdated process whose thread is not busy; a watched one opens again at once on the new client. */
  protected stopOutdated(): void {
    if (!this.outdated.size) return
    for (const id of [...this.outdated]) {
      const connection = this.connections.get(id)
      if (!connection || !this.stale(connection)) { this.outdated.delete(id); continue }
      if (this.busy(id)) continue
      this.outdated.delete(id)
      const generation = this.generation
      void this.stopSession(id).then(() => {
        const alias = this.aliases[id]
        if (generation === this.generation && this.observed.has(id) && alias && this.sessionIdOf(alias)) {
          return this.open(id).then(() => undefined)
        }
      }).catch((error: unknown) => { if (generation === this.generation) this.markOpenFailed(id, error) })
    }
  }

  /** This thread's session, opened on its own process when it has none. */
  protected open(id: string): Promise<Connection> {
    const stopping = this.stopping.get(id)
    if (stopping) return stopping.then(() => this.open(id))
    const loading = this.loading.get(id); if (loading) return loading
    const existing = this.connections.get(id); if (existing) return Promise.resolve(existing)
    const work = this.load(id).finally(() => {
      if (this.loading.get(id) === work) {
        this.loading.delete(id)
        if (this.connections.has(id)) { this.loaded.add(id); this.emit() }
      }
    })
    this.loading.set(id, work)
    return work
  }

  protected beforeStopSession(id: string, connection: Connection): void { void id; void connection }
  protected onStopSession(id: string, connection: Connection): void { void id; void connection }
  protected beforeProcessLost(id: string, connection: Connection): void { void id; void connection }
  protected beforeProcessLostClearRequests(id: string, connection: Connection): void { void id; void connection }
  protected onProcessLost(id: string, connection: Connection): void { void id; void connection }
  protected onForgetBeforeEndTurn(id: string): void { void id }
  protected onForgetThread(id: string): void { void id }
  protected beforeDisconnectEndTurns(): void { /* Provider-specific disconnect cleanup before turns settle. */ }
  protected afterDisconnectEndTurns(): void { /* Provider-specific disconnect cleanup after turns settle. */ }
  protected clearThreadOnDisconnect(thread: AgentThread): void { thread.requests = [] }
  protected afterDisconnectClose(): void { /* Provider-specific disconnect teardown after processes close. */ }

  /** Stop this thread's session: its process ends, and the next action starts one and resumes the session again. */
  protected stopSession(id: string): Promise<void> {
    const previous = this.stopping.get(id); if (previous) return previous
    const connection = this.connections.get(id)
    if (!connection) return Promise.resolve()
    const work = (async () => {
      this.beforeStopSession(id, connection)
      this.connections.delete(id); this.outdated.delete(id)
      this.onStopSession(id, connection)
      if (this.loaded.delete(id)) this.emit()
      this.log.release(id); this.reaper.forget(id)
      this.close(connection); await connection.rpc.closed
    })().finally(() => { if (this.stopping.get(id) === work) this.stopping.delete(id) })
    this.stopping.set(id, work)
    return work
  }

  /** A thread's process ended without Sotto asking: only that thread is affected, and the next action starts a new one. */
  protected processLost(id: string, connection: Connection): void {
    if (connection.closing || this.connections.get(id) !== connection) return
    this.beforeProcessLost(id, connection)
    this.connections.delete(id); this.outdated.delete(id); this.loaded.delete(id); this.log.release(id); this.reaper.forget(id)
    this.beforeProcessLostClearRequests(id, connection)
    this.clearRequests(id)
    this.onProcessLost(id, connection)
    this.endTurn(id, 'failed', this.processLostMessage, false)
    this.emit()
  }

  async startThreadSession(id: string, draft?: ThreadSessionDraft): Promise<void> {
    void draft
    const generation = this.generation
    await this.guardSessionAccess(id)
    this.assertGeneration(generation)
    const alias = this.aliases[id]
    // A thread whose first send has not happened has no session to open; making one is the send's to do.
    if (!this.state.connected || !alias || !this.sessionIdOf(alias)) return
    await this.open(id)
    this.reaper.touch(id)
  }

  observeThreads(ids: readonly string[]): void {
    this.observed.clear(); for (const id of ids) this.observed.add(id)
    this.log.observe(ids)
    if (!this.state.connected) return
    const generation = this.generation
    for (const id of ids) {
      const alias = this.aliases[id]
      if (alias && this.sessionIdOf(alias)) {
        void this.open(id).catch((error: unknown) => { if (generation === this.generation) this.markOpenFailed(id, error) })
      }
    }
  }

  async snapshot(): Promise<AgentHostSnapshot> { return this.current() }

  async refreshThread(id: string, purpose?: ThreadReadPurpose): Promise<AgentHostSnapshot> {
    const alias = this.aliases[id]
    if (!alias || !this.sessionIdOf(alias)) {
      throw new Error(`This ${this.state.name} thread has no confirmed provider session. Your thread is kept. Start a new thread to carry on.`)
    }
    const generation = this.generation
    await this.guardSessionAccess(id)
    this.assertGeneration(generation)
    await this.open(id)
    return this.current(purpose?.historyFromEvents)
  }

  /**
   * ADR-0140: stop the thread's own process if it has one, remove its alias and every per-thread record this adapter
   * keeps, and persist. Guarded with `forgottenAliasIds` against a `connect()` that reads the alias store before this
   * removal reaches disk.
   */
  async forgetThread(id: string): Promise<void> {
    this.forgottenAliasIds.add(id)
    if (!this.aliasesLoaded) {
      await forgetUnloadedAcpAlias(this.aliasStore, id)
      return
    }
    if (!this.aliases[id]) return
    // A session still opening would set its process after the stop; it settles first, so the stop catches it.
    await this.loading.get(id)?.catch(() => undefined)
    await this.stopSession(id)
    this.reaper.forget(id)
    this.observed.delete(id); this.outdated.delete(id); this.dispatching.delete(id); this.loaded.delete(id)
    this.onForgetBeforeEndTurn(id)
    this.endTurn(id, 'interrupted', undefined, false)
    this.turns.delete(id)
    for (const [requestId, pending] of [...this.pending]) if (pending.threadId === id) this.pending.delete(requestId)
    this.onForgetThread(id)
    this.indexes.delete(id)
    this.log.forget(id)
    this.threads.delete(id)
    delete this.aliases[id]
    await this.persist()
    if (this.state.connected) this.emit()
  }

  // ---- Commands, turns, and requests ---------------------------------------------------------------------------------

  async execute(command: AgentHostCommand): Promise<AgentHostResult> {
    return this.executeGuarded(command)
  }

  executeFromWatcher(command: AgentHostCommand, guard: () => void): Promise<AgentHostResult> {
    return this.executeGuarded(command, guard)
  }

  protected async createProject(command: Extract<AgentHostCommand, { type: 'create-project' }>): Promise<AgentHostResult> {
    if (!isAbsolute(command.path)) throw new Error(`${this.state.name} projects need an absolute folder.`)
    if (!this.state.projects.some(project => project.id === command.projectId)) {
      this.state.projects.push({ id: command.projectId, title: command.title, path: command.path })
      await this.projectStore.write(this.state.projects)
    }
    this.emit()
    return { accepted: true }
  }

  /** The client has shown it is working on the prompt Sotto sent: the send waiting on it is woken. */
  protected taken(id: string): void {
    const turn = this.turns.get(id)
    if (turn && !turn.taken) { turn.taken = true; turn.wake?.() }
  }

  /**
   * Whether the client took the prompt. ACP sends no acknowledgement, so the evidence is the thread's own process
   * working: any update or request it sends after the prompt went out, or the prompt's own answer. A prompt with no
   * evidence by the deadline stays uncertain, and is never sent again.
   */
  protected async awaitTaken(commandId: string, turn: Turn, generation: number): Promise<AgentHostResult> {
    const deadline = Date.now() + (this.getRequestTimeoutMs?.() ?? 30_000)
    while (!turn.taken && !turn.ended) {
      if (generation !== this.generation) return { accepted: false, uncertain: true }
      const left = deadline - Date.now()
      if (left <= 0) return { accepted: false, uncertain: true }
      await new Promise<void>(resolve => {
        const done = (): void => { clearTimeout(timer); if (turn.wake === done) turn.wake = undefined; resolve() }
        const timer = setTimeout(done, left); timer.unref()
        turn.wake = done
      })
    }
    if (!turn.taken) return { accepted: false, uncertain: true }
    markSendStage(commandId, 'acknowledged')
    return { accepted: true }
  }

  protected async interrupt(id: string, alias: Alias, watcherGuard?: () => void): Promise<AgentHostResult> {
    const connection = this.connections.get(id)
    // Every request still waiting is declined, which grants nothing, before the client is told to stop.
    if (!watcherGuard) for (const [requestId, pending] of [...this.pending]) if (pending.threadId === id && !pending.answering) {
      this.removeRequest(requestId)
      await pending.connection.rpc.reply(pending.wireId, this.declinePending(pending)).catch(() => undefined)
    }
    watcherGuard?.()
    if (connection) connection.rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionIdOf(alias) } })
    this.onInterruptAfterCancel(id)
    this.emit()
    return { accepted: true }
  }

  protected onInterruptAfterCancel(id: string): void { void id }

  protected removeRequest(requestId: string): Pending | undefined {
    const pending = this.pending.get(requestId); if (!pending) return undefined
    this.pending.delete(requestId)
    const thread = this.threads.get(pending.threadId)
    if (thread) { thread.requests = thread.requests.filter(request => request.id !== requestId); this.changed(pending.threadId) }
    return pending
  }

  protected clearRequests(id: string): void {
    for (const [requestId, pending] of this.pending) if (pending.threadId === id) this.pending.delete(requestId)
    const thread = this.threads.get(id); if (thread) { thread.requests = []; this.changed(id) }
  }

  // ---- Disconnecting -------------------------------------------------------------------------------------------------

  disconnect(): void {
    this.generation++; this.reaper.dispose()
    // Nothing the user did not answer is approved: every waiting request is declined on its way out.
    for (const pending of this.pending.values()) if (!pending.answering) {
      try { pending.connection.rpc.write({ jsonrpc: '2.0', id: pending.wireId, result: this.declinePending(pending) }) }
      catch { /* A closed pipe grants nothing. */ }
    }
    this.pending.clear()
    this.beforeDisconnectEndTurns()
    for (const id of this.turns.keys()) this.endTurn(id, 'interrupted', undefined, false)
    this.turns.clear()
    this.afterDisconnectEndTurns()
    for (const thread of this.threads.values()) this.clearThreadOnDisconnect(thread)
    this.threadChanges.markAll()
    for (const connection of this.connections.values()) this.close(connection)
    for (const rpc of this.processes) rpc.close()
    this.connections.clear(); this.loading.clear(); this.loaded.clear(); this.outdated.clear()
    this.afterDisconnectClose()
    this.state.connected = false; this.emit()
  }

  async closed(): Promise<void> {
    await Promise.all([...this.processes].map(rpc => rpc.closed))
    await Promise.all([...this.stopping.values()].map(work => work.catch(() => undefined)))
    await this.writing
  }
}
