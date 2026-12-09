import { isAbsolute } from 'node:path'
import type { AgentHostSnapshot, AgentModel, AgentRequest, AgentRuntimeMode, AgentThread } from '../../shared/agents'
import type { OwnServerTurn } from '../../shared/agentActivity'
import type { AtomicJsonStore } from '../storage/atomicJsonStore'
import { forgetUnloadedAcpAlias, type AcpLiveTurn, type AcpOrigin } from './acpAdapterState'
import type {
  AgentHostCommand,
  AgentHostResult,
  ThreadReadPurpose,
  ThreadSessionDraft,
} from './host'
import { OpenSessions } from './openSessions'
import { markThreadRunningAfterAnswer } from './postAnswerRunning'
import { ProviderHostBase } from './providerHostBase'
import { ProviderUnavailable } from './providerProblem'
import { markSendStage } from './sendStages'
import { busyHolds, SessionReaper, type HeldSession, type SessionBusyHold } from './sessionReaper'
import { effortAfterChange, validateThreadOptions } from './threadOptions'
import { existingWorkingDirectory } from './threadWorktrees'
import { markTurnActivity } from './turnActivity'
import { WatcherHistoryRefusal, WatcherProfileRefusal } from './watcherProfile'

export interface AcpAliasRecord {
  readonly projectId: string
  readonly cwd: string
  readonly title: string
  modelId: string
  runtimeMode: AgentRuntimeMode
  reasoningEffort?: string | undefined
  turns: number
}

export interface AcpNewAliasBase<Mode extends AgentRuntimeMode = AgentRuntimeMode> {
  readonly projectId: string
  readonly cwd: string
  readonly title: string
  readonly createdAt: string
  readonly modelId: string
  readonly reasoningEffort?: string | undefined
  readonly runtimeMode: Mode
}

export interface AcpConfigureChange {
  readonly modeChanges: boolean
  readonly settingsChange: boolean
  readonly runtimeMode: AgentRuntimeMode | undefined
}

export interface AcpThreadIndexLike<Alias, Origin extends AcpOrigin = AcpOrigin> {
  readonly alias: Alias
  sent(commandId: string, messageId: string): Origin | undefined
  add(origin: Origin): void
  remove(origin: Origin): void
  answer(requestId: string): void
  unanswer(requestId: string): void
}

export interface AcpPreparedSend<Origin extends AcpOrigin, Turn extends AcpLiveTurn<Origin>> {
  readonly origin: Origin
  readonly createTurn: () => Turn
  readonly ownServer?: (() => OwnServerTurn | undefined) | undefined
  readonly beforeCommit?: (() => Promise<unknown> | undefined) | undefined
  readonly assertReady?: (() => void) | undefined
  readonly rollbackOnConnectionChange?: boolean | undefined
  readonly dispatch: (turn: Turn) => void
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

export interface AcpConnectReady {
  readonly version: string; readonly verifiedVersion?: string | undefined; readonly models?: AgentModel[] | undefined
  readonly beforeConnected?: (() => void) | undefined; readonly afterOpened?: (() => void) | undefined
}
export interface AcpClientUpdateOptions<Client, Context = void> {
  readonly find: () => Promise<Client | undefined> | Client | undefined; readonly notFoundMessage: string
  readonly prepareVersion?: ((client: Client) => Promise<Context>) | undefined
  readonly readVersion: (client: Client, context: Context) => Promise<string | undefined>
  readonly checkVersion: (version: string) => void; readonly afterVersion?: ((client: Client, generation: number) => Promise<void>) | undefined
  readonly apply: (client: Client, version: string) => { readonly version: string; readonly verifiedVersion?: string | undefined }
}

export interface AcpSessionHostConfig<Alias> {
  readonly providerId: string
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
  Index extends AcpThreadIndexLike<Alias, Origin>,
  Rpc extends AcpRpcHandle,
  Connection extends AcpSessionConnection<Rpc>,
  Turn extends AcpLiveTurn<Origin>,
  Pending extends AcpPendingRequest<Connection>,
  Access = void,
  Origin extends AcpOrigin = AcpOrigin,
> extends ProviderHostBase {
  protected readonly providerId: string
  protected readonly aliasStore: AtomicJsonStore<Record<string, Alias>>
  protected readonly projectStore: AtomicJsonStore<AgentHostSnapshot['projects']>
  protected aliases: Record<string, Alias> = {}
  /** Whether `this.aliases` reflects the store: false until a `connect()` has loaded it once (ADR-0140). */
  protected aliasesLoaded = false
  /** Threads `forgetThread` removed, kept so a `connect()` racing its disk write cannot bring one back. */
  protected readonly forgottenAliasIds = new Set<string>()
  protected readonly indexes = new Map<string, Index>()
  protected readonly connections = new Map<string, Connection>()
  protected readonly loading = new Map<string, Promise<Connection>>()
  protected readonly stopping = new Map<string, Promise<void>>()
  protected readonly turns = new Map<string, Turn>()
  protected readonly pending = new Map<string, Pending>()
  protected readonly dispatching = new Set<string>()
  protected readonly observed = new Set<string>()
  protected readonly outdated = new Set<string>()
  protected readonly processes = new Set<Rpc>()
  protected readonly loaded: OpenSessions
  protected readonly reaper: SessionReaper
  protected clientRevision = 0
  protected httpToolServers = false
  protected generation = 0
  protected writing = Promise.resolve()
  private readonly getRequestTimeoutMs: (() => number | undefined) | undefined
  private readonly processLostMessage: string
  private readonly openFailedMessage: string
  private readonly suppressWatcherHistoryError: boolean

  protected constructor(config: AcpSessionHostConfig<Alias>) {
    super(config.state)
    this.providerId = config.providerId
    this.aliasStore = config.aliasStore
    this.projectStore = config.projectStore
    this.getRequestTimeoutMs = config.requestTimeoutMs
    this.processLostMessage = config.processLostMessage
    this.openFailedMessage = config.openFailedMessage
    this.suppressWatcherHistoryError = config.suppressWatcherHistoryError ?? false
    this.loaded = new OpenSessions(id => this.threads.get(id), id => this.threadChanges.mark(id))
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
  protected abstract isUncertainError(error: unknown): boolean
  protected abstract isRejectedError(error: unknown): boolean
  protected abstract createUncertainError(message: string): Error
  protected abstract guardSessionAccess(id: string): Promise<Access>
  protected abstract startProcess(id: string, alias: Alias, cwd: string, access: Access): Promise<Connection>
  protected abstract attachLoadedSession(id: string, alias: Alias, sessionId: string, connection: Connection, generation: number): Promise<void>
  protected abstract finishLoadedSession(id: string, alias: Alias, connection: Connection): Promise<void> | void
  protected abstract runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): Alias['runtimeMode']
  protected abstract createAlias(base: AcpNewAliasBase<Alias['runtimeMode']>): Alias
  protected abstract createNewSession(id: string, alias: Alias, connection: Connection, generation: number, watcherGuard?: () => void): Promise<void>
  protected abstract prepareSend(command: Extract<AgentHostCommand, { type: 'send' }>, alias: Alias, sessionId: string, connection: Connection, generation: number, access: Access, checkCurrent: () => void): Promise<AcpPreparedSend<Origin, Turn>>
  protected abstract answerPending(pending: Pending, command: Extract<AgentHostCommand, { type: 'answer' }>): unknown
  protected abstract endTurn(id: string, status: 'completed' | 'interrupted' | 'failed', error?: string, acknowledged?: boolean): void
  protected abstract declinePending(pending: Pending): unknown

  protected assertGeneration(generation: number): void {
    if (generation !== this.generation) throw this.createUncertainError(`${this.state.name}’s connection changed before this could finish.`)
  }
  protected guardLoadAccess(id: string): Promise<Access> { return this.guardSessionAccess(id) }
  protected shouldGuardCommand(command: AgentHostCommand & { threadId: string }): boolean { void command; return true }
  protected assertCommandAccess(command: AgentHostCommand & { threadId: string }, access: Access): void { void command; void access }
  protected assertAnswerAccess(pending: Pending, command: Extract<AgentHostCommand, { type: 'answer' }>, access: Access): void { void pending; void command; void access }
  protected model(modelId: string): AgentModel | undefined { return this.state.models.find(model => model.id === modelId) }
  protected restartsProcessOnModeChange(): boolean { return true }
  protected get busySendMessage(): string { return `${this.state.name} is still working on this thread. Queue this follow-up.` }
  protected assertCanSend(id: string): void { void id }
  protected onThreadLoaded(thread: AgentThread, connection: Connection): void { void thread; void connection }
  protected onThreadCreated(thread: AgentThread, alias: Alias, command: Extract<AgentHostCommand, { type: 'create-thread' }>, connection: Connection): void {
    void thread; void alias; void command; void connection
  }
  protected onThreadConfigured(thread: AgentThread, command: Extract<AgentHostCommand, { type: 'configure-thread' }>): void { void thread; void command }
  protected steerSupport(): 'none' | 'direct' | 'connected' { return 'none' }
  protected compactSupport(): boolean { return false }
  protected steerSession(command: Extract<AgentHostCommand, { type: 'steer' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    void command; void generation; void watcherGuard
    throw new Error(`${this.state.name} does not take that action.`)
  }
  protected compactSession(command: Extract<AgentHostCommand, { type: 'compact-thread' }>, alias: Alias, connection: Connection, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    void command; void alias; void connection; void generation; void watcherGuard
    throw new Error(`${this.state.name} does not take that action.`)
  }
  protected afterAnswerDelivered(threadId: string): void {
    const turn = this.turns.get(threadId)
    if (markThreadRunningAfterAnswer(this.threads.get(threadId), turn && !turn.ended ? turn.places.key : undefined)) this.changed(threadId)
  }

  /** The sessions the reaper tracks, why each is held, and each one's process (#2398). */
  heldSessions(): HeldSession[] {
    return this.reaper.held(id => this.connections.get(id)?.rpc.pid)
  }

  // ---- Publishing ----------------------------------------------------------------------------------------------------

  protected emit(streaming = false): void { this.publisher.publish(streaming); this.stopOutdated() }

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

  /** Start a thread's own process and resume or load its saved ACP session. */
  protected async load(id: string): Promise<Connection> {
    const generation = this.generation
    const access = await this.guardLoadAccess(id)
    this.assertGeneration(generation)
    const alias = this.aliases[id]
    const sessionId = alias ? this.sessionIdOf(alias) : undefined
    if (!alias || !sessionId) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept. Start a new thread to carry on.`)
    const cwd = await existingWorkingDirectory(alias.cwd)
    this.assertGeneration(generation)
    const connection = await this.startProcess(id, alias, cwd, access)
    if (generation !== this.generation) { this.close(connection); throw this.createUncertainError(`${this.state.name}’s connection changed while the thread was opening.`) }
    this.connections.set(id, connection)
    if (this.stale(connection)) this.outdated.add(id)
    try {
      await this.attachLoadedSession(id, alias, sessionId, connection, generation)
      if (generation !== this.generation || this.connections.get(id) !== connection) throw this.createUncertainError(`${this.state.name}’s connection changed while the thread was opening.`)
      const finished = this.finishLoadedSession(id, alias, connection)
      if (finished) await finished
      if (generation !== this.generation || this.connections.get(id) !== connection) throw this.createUncertainError(`${this.state.name}’s connection changed while the thread was opening.`)
      this.log.pin(id); this.reaper.touch(id)
      const thread = this.thread(id)
      if (!this.turns.get(id) || this.turns.get(id)!.ended) thread.status = 'idle'
      this.onThreadLoaded(thread, connection)
      return connection
    } catch (error) {
      if (this.connections.get(id) === connection) this.connections.delete(id)
      this.close(connection)
      if (this.isRejectedError(error)) throw new Error(`${this.state.name} could not open this thread’s saved provider session. Your Sotto history is kept. Start a new thread to carry on; Sotto will not resend earlier work.`, { cause: error })
      throw error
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

  protected async executeGuarded(command: AgentHostCommand, watcherGuard?: () => void): Promise<AgentHostResult> {
    const generation = this.generation
    if (!('threadId' in command)) {
      if (!this.state.connected) throw new Error(`Connect ${this.state.name} before managing threads.`)
      return this.createProject(command)
    }
    if (!this.shouldGuardCommand(command)) {
      if (!this.state.connected) throw new Error(`Connect ${this.state.name} before managing threads.`)
      const alias = this.aliases[command.threadId]
      if (!alias || !this.sessionIdOf(alias)) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept. Do not repeat its creation automatically.`)
      if (command.type === 'interrupt') {
        try { return await this.interrupt(command.threadId, alias, watcherGuard) }
        catch (error) { if (this.isUncertainError(error)) return { accepted: false, uncertain: true }; throw error }
      }
      throw new Error(`${this.state.name} does not take that action.`)
    }
    let access: Access
    try { access = await this.guardSessionAccess(command.threadId) }
    catch (error) { if (this.isUncertainError(error)) return { accepted: false, uncertain: true }; throw error }
    this.assertGeneration(generation)
    this.assertCommandAccess(command, access)
    if (command.type === 'steer') {
      const support = this.steerSupport()
      if (support === 'none') throw new Error(`${this.state.name} takes no message while it works. Queue this follow-up instead.`)
      if (support === 'direct') return this.steerSession(command, generation, watcherGuard)
    }
    if (command.type === 'compact-thread' && !this.compactSupport()) throw new Error(`${this.state.name} cannot compact a thread.`)
    if (!this.state.connected) throw new Error(`Connect ${this.state.name} before managing threads.`)
    const dispatched = command.type === 'send' || command.type === 'create-thread' || (command.type === 'compact-thread' && this.compactSupport())
    if (!dispatched) return this.run(command, generation, access, watcherGuard)
    if (this.dispatching.has(command.threadId)) throw new Error(`${this.state.name} is already receiving work for this thread. Wait for its delivery result.`)
    this.dispatching.add(command.threadId)
    try { return await this.run(command, generation, access, watcherGuard) } finally { this.dispatching.delete(command.threadId); this.stopOutdated() }
  }

  private async run(command: AgentHostCommand & { threadId: string }, generation: number, access: Access, watcherGuard?: () => void): Promise<AgentHostResult> {
    try {
      if (command.type === 'create-thread') return await this.create(command, generation, access, watcherGuard)
      if (command.type === 'configure-thread') return await this.configure(command, generation, watcherGuard)
      const id = command.threadId, alias = this.aliases[id]
      if (!alias || !this.sessionIdOf(alias)) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept. Do not repeat its creation automatically.`)
      if (command.type === 'interrupt') return await this.interrupt(id, alias, watcherGuard)
      if (command.type === 'steer') return await this.steerSession(command, generation, watcherGuard)
      const connection = await this.open(id)
      if (generation !== this.generation || this.connections.get(id) !== connection) throw this.createUncertainError(`${this.state.name}’s connection changed.`)
      this.reaper.touch(id)
      if (command.type === 'send') return await this.send(command, alias, connection, generation, access, watcherGuard)
      if (command.type === 'answer') return await this.answer(command, alias, connection, access)
      if (command.type === 'compact-thread') return await this.compactSession(command, alias, connection, generation, watcherGuard)
      throw new Error(`${this.state.name} does not take that action.`)
    } catch (error) {
      if (this.isUncertainError(error)) return { accepted: false, uncertain: true }
      throw error
    }
  }

  private async create(
    command: Extract<AgentHostCommand, { type: 'create-thread' }>,
    generation: number,
    access: Access,
    watcherGuard?: () => void,
  ): Promise<AgentHostResult> {
    const saved = this.aliases[command.threadId]
    if (saved) return this.sessionIdOf(saved) ? { accepted: true } : { accepted: false, uncertain: true }
    const runtimeMode = this.runtimeModeOf(command)
    validateThreadOptions(this.state, { ...command, runtimeMode })
    const project = this.state.projects.find(item => item.id === command.projectId)
    if (!project) throw new Error(`Choose ${/^[aeiou]/iu.test(this.state.name) ? 'an' : 'a'} ${this.state.name} project first.`)
    // A create that names no effort starts on the model's default and says so, so the chip names the effort it runs at.
    const reasoningEffort = command.reasoningEffort ?? this.model(command.modelId)?.defaultReasoningEffort
    const cwd = await existingWorkingDirectory(command.workingDirectory ?? project.path)
    const alias = this.createAlias({
      projectId: project.id, cwd, title: command.title, createdAt: new Date().toISOString(),
      modelId: command.modelId, ...(reasoningEffort ? { reasoningEffort } : {}), runtimeMode,
    })
    this.assertGeneration(generation)
    const connection = await this.startProcess(command.threadId, alias, alias.cwd, access)
    if (generation !== this.generation) { this.close(connection); throw this.createUncertainError(`${this.state.name}’s connection changed.`) }
    // The process is the thread's from here, so what it says while its session is made reaches the thread.
    this.connections.set(command.threadId, connection)
    if (this.stale(connection)) this.outdated.add(command.threadId)
    try {
      this.aliases[command.threadId] = alias; await this.persist()
      await this.createNewSession(command.threadId, alias, connection, generation, watcherGuard)
      if (generation !== this.generation || this.connections.get(command.threadId) !== connection) throw this.createUncertainError(`${this.state.name}’s connection changed.`)
    } catch (error) {
      const owned = this.connections.get(command.threadId) === connection
      if (owned) this.connections.delete(command.threadId)
      this.close(connection)
      if (generation === this.generation && (owned || !this.connections.has(command.threadId)) && this.aliases[command.threadId] === alias && this.sessionIdOf(alias)) {
        this.thread(command.threadId).status = 'error'
      }
      throw error
    }
    const thread = this.thread(command.threadId)
    thread.status = 'idle'; thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort
    this.onThreadCreated(thread, alias, command, connection)
    this.loaded.add(command.threadId); this.log.pin(command.threadId); this.reaper.touch(command.threadId)
    this.emit(); return { accepted: true }
  }

  private async configure(
    command: Extract<AgentHostCommand, { type: 'configure-thread' }>,
    generation: number,
    watcherGuard?: () => void,
  ): Promise<AgentHostResult> {
    const id = command.threadId, alias = this.aliases[id]
    if (!alias || !this.sessionIdOf(alias)) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept.`)
    if (command.providerMode !== undefined) throw new Error('That permission mode is not supported by this provider.')
    const runtimeMode = command.runtimeMode === undefined ? undefined : this.runtimeModeOf(command)
    const modelId = command.modelId ?? alias.modelId
    const reasoningEffort = effortAfterChange(this.state, command, alias.reasoningEffort)
    validateThreadOptions(this.state, { modelId, ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}), ...(runtimeMode ? { runtimeMode } : {}) }, alias.modelId)
    const modeChanges = runtimeMode !== undefined && runtimeMode !== alias.runtimeMode
    const settingsChange = modelId !== alias.modelId || reasoningEffort !== alias.reasoningEffort
    // A change Watcher's room or a phone asked for is checked before anything changes, and again at the write (ADR-0073).
    watcherGuard?.()
    if (this.restartsProcessOnModeChange()) {
      if (modeChanges) {
        await this.loading.get(id)?.catch(() => undefined)
        await this.stopping.get(id)
        this.assertGeneration(generation)
        if (this.aliases[id] !== alias) throw new Error(`This ${this.state.name} thread does not exist.`)
        if (this.busy(id)) throw new Error(`${this.state.name} is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.`)
      }
      watcherGuard?.()
    }
    alias.modelId = modelId
    if (reasoningEffort) alias.reasoningEffort = reasoningEffort; else delete alias.reasoningEffort
    if (runtimeMode) alias.runtimeMode = runtimeMode
    await this.persist()
    this.assertGeneration(generation)
    if (this.aliases[id] !== alias) throw new Error(`This ${this.state.name} thread does not exist.`)
    const thread = this.thread(id)
    thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort; else delete thread.reasoningEffort
    this.onThreadConfigured(thread, command)
    this.changed(id)
    const applied = this.applyConfiguredThread(id, alias, thread, generation, { modeChanges, settingsChange, runtimeMode })
    if (applied) await applied
    this.emit()
    return { accepted: true, snapshot: this.current(command.historyFromEvents) }
  }

  protected applyConfiguredThread(
    id: string,
    alias: Alias,
    thread: AgentThread,
    generation: number,
    change: AcpConfigureChange,
  ): Promise<void> | void {
    void alias; void thread
    if (!change.modeChanges || !this.connections.has(id)) return
    return (async () => {
      await this.stopSession(id)
      this.assertGeneration(generation)
      if (this.observed.has(id)) void this.open(id).catch((error: unknown) => { if (generation === this.generation) this.markOpenFailed(id, error) })
    })()
  }

  private async send(command: Extract<AgentHostCommand, { type: 'send' }>, alias: Alias, connection: Connection, generation: number, access: Access, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId, sessionId = this.sessionIdOf(alias)!
    const current = (): void => {
      if (generation !== this.generation || this.connections.get(id) !== connection || !this.state.connected) throw this.createUncertainError(`${this.state.name}’s connection changed. Delivery has not been confirmed.`)
    }
    const index = this.indexOf(id, alias), previous = index.sent(command.commandId, command.messageId)
    if (previous) {
      if (previous.messageId !== command.messageId || previous.commandId !== command.commandId) throw new Error(`This ${this.state.name} message identity is already in use.`)
      return this.log.has(id, previous.messageId) ? { accepted: true } : { accepted: false, uncertain: true }
    }
    if (command.expectedLastUserMessageId !== undefined && (this.log.lastUserMessageId(id) ?? null) !== command.expectedLastUserMessageId) throw new Error('The latest user message changed. Review the thread before replying.')
    const running = this.turns.get(id)
    if (running && !running.ended) throw new Error(this.busySendMessage)
    this.assertCanSend(id)
    if (this.thread(id).requests.length) throw new Error(`Answer ${this.state.name}’s pending request before sending another message.`)
    const prepared = await this.prepareSend(command, alias, sessionId, connection, generation, access, current)
    current()
    const { origin } = prepared
    index.add(origin); alias.turns++
    // A record that cannot be written takes the origin back out, so the same command can be sent again.
    try { await this.persist() } catch (error) { index.remove(origin); alias.turns--; throw error }
    const rollback = async (): Promise<void> => { index.remove(origin); alias.turns--; await this.persist() }
    let preCommit: Promise<unknown> | undefined
    try { preCommit = prepared.beforeCommit?.() } catch (error) { await rollback(); throw error }
    if (preCommit) {
      try { await preCommit; prepared.assertReady?.(); current(); watcherGuard?.() } catch (error) { await rollback(); throw error }
    } else if (prepared.rollbackOnConnectionChange) {
      try { prepared.assertReady?.(); current(); watcherGuard?.() } catch (error) { await rollback(); throw error }
    } else {
      prepared.assertReady?.(); current()
      try { watcherGuard?.() } catch (error) { await rollback(); throw error }
    }
    const thread = this.thread(id)
    delete thread.requestNotice
    const turn = prepared.createTurn()
    this.turns.set(id, turn)
    // Running goes out before the prompt's own message so the coordinator never settles the send idle (#765).
    thread.status = 'running'; thread.lastTurn = { id: origin.messageId, status: 'running' }
    const ownServer = prepared.ownServer?.()
    thread.activities = markTurnActivity(thread.activities, { provider: this.providerId, turnId: origin.messageId, status: 'running', afterMessageId: origin.messageId,
      ...(ownServer ? { ownServer } : {}) })
    this.emit()
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt,
      ...(origin.attachments.length ? { attachments: origin.attachments.map(ref => ({ ...ref })) } : {}) })
    this.emit()
    markSendStage(command.commandId, 'written')
    prepared.dispatch(turn)
    return this.awaitTaken(command.commandId, turn, generation)
  }

  private async answer(
    command: Extract<AgentHostCommand, { type: 'answer' }>,
    alias: Alias,
    connection: Connection,
    access: Access,
  ): Promise<AgentHostResult> {
    const pending = this.pending.get(command.requestId)
    if (!pending || pending.threadId !== command.threadId) throw new Error(`That ${this.state.name} request is no longer waiting.`)
    this.assertAnswerAccess(pending, command, access)
    if (pending.connection !== connection || pending.answering) return { accepted: false, uncertain: true }
    const result = this.answerPending(pending, command)
    pending.answering = true
    const index = this.indexOf(command.threadId, alias)
    index.answer(pending.request.id)
    try { await this.persist() } catch (error) { index.unanswer(pending.request.id); pending.answering = false; throw error }
    if (this.pending.get(command.requestId) !== pending || this.connections.get(command.threadId) !== connection) return { accepted: false, uncertain: true }
    try { await connection.rpc.reply(pending.wireId, result); this.removeRequest(command.requestId) }
    catch { pending.request.delivery = 'uncertain'; this.changed(command.threadId); this.emit(); return { accepted: false, uncertain: true } }
    this.afterAnswerDelivered(command.threadId)
    this.emit(); return { accepted: true }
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

  // ---- Connecting & client updates -----------------------------------------------------------------------------------

  protected isConnectDetailError(error: unknown): boolean { return this.isUncertainError(error) || (error instanceof Error && /^Sotto could not read/u.test(error.message)) }
  private connectFailure(error: unknown): never {
    if (error instanceof WatcherProfileRefusal) throw error
    const refused = error instanceof ProviderUnavailable
    const detail = error instanceof Error && (refused || this.isConnectDetailError(error)) ? error.message : ''
    const message = [`Could not connect ${this.state.name}.`, detail, refused ? '' : 'Connect again to retry.'].filter(Boolean).join(' ')
    if (refused) throw new ProviderUnavailable(error.problem, message, error.version, error.requiredVersion)
    throw new Error(message, { cause: error })
  }
  /** Connect this ACP host: stop prior processes, run checks, load stores, open observed sessions, and format errors. */
  protected async connectHost(prepare: (generation: number) => Promise<AcpConnectReady>): Promise<AgentHostSnapshot> {
    this.disconnect(); await this.closed()
    const generation = this.generation
    try {
      const { version, verifiedVersion, models, beforeConnected, afterOpened } = await prepare(generation)
      const [aliases, projects] = await Promise.all([this.aliasStore.read(), this.projectStore.read()])
      this.assertGeneration(generation)
      for (const id of this.forgottenAliasIds) delete aliases[id]
      this.aliases = aliases; this.aliasesLoaded = true; this.indexes.clear(); this.state.projects = projects
      if (models) this.state.models = models
      this.threads.clear(); this.threadChanges.markAll(); this.log.forgetAll()
      for (const id of Object.keys(this.aliases)) { this.thread(id); this.log.seed(id, this.history?.messageIdentities(id) ?? []) }
      beforeConnected?.()
      this.state.connected = true; this.state.version = version
      delete this.state.error; delete this.state.problem; delete this.state.requiredVersion
      if (verifiedVersion !== undefined) this.state.verifiedVersion = verifiedVersion; else delete this.state.verifiedVersion
      // A thread that cannot open is that thread's error, not the provider's: the rest stay usable.
      await Promise.all([...this.observed].filter(id => { const alias = this.aliases[id]; return Boolean(alias && this.sessionIdOf(alias)) }).map(id => this.open(id).catch((error: unknown) => {
        if (generation !== this.generation) return
        this.markOpenFailed(id, error)
      })))
      this.assertGeneration(generation)
      afterOpened?.()
      this.reaper.start(); this.emit(); return this.current()
    } catch (error) {
      if (generation === this.generation) this.disconnect()
      this.connectFailure(error)
    }
  }
  /**
   * The client on disk was updated while Sotto stayed connected (ADR-0042, ADR-0038): find it again and hold it to the
   * floor; every new process starts from it, and each thread moves onto it as it goes idle. Nothing is cancelled or
   * answered here, and a client Sotto cannot find or would refuse leaves everything as it was.
   */
  protected async runClientUpdate<Client, Context = void>(options: AcpClientUpdateOptions<Client, Context>): Promise<void> {
    if (!this.state.connected) return
    const generation = this.generation, current = (): boolean => generation === this.generation && this.state.connected
    const found = options.find(), client = found instanceof Promise ? await found : found
    if (!current()) return
    if (!client) throw new Error(options.notFoundMessage)
    const context = options.prepareVersion ? await options.prepareVersion(client) : undefined as Context
    if (!current()) return
    const noAnswer = `${this.state.name} was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect ${this.state.name} again to try the new version.`
    let version: string | undefined
    try { version = await options.readVersion(client, context) } catch (error) { if (!current()) return; throw new Error(noAnswer, { cause: error }) }
    if (!current()) return
    if (!version) throw new Error(noAnswer)
    options.checkVersion(version)
    if (options.afterVersion) { await options.afterVersion(client, generation); if (!current()) return }
    this.clientRevision++
    const applied = options.apply(client, version)
    this.state.version = applied.version
    if (applied.verifiedVersion !== undefined) this.state.verifiedVersion = applied.verifiedVersion; else delete this.state.verifiedVersion
    for (const [id, connection] of this.connections) if (connection.clientRevision < this.clientRevision) this.outdated.add(id)
    this.emit()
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
