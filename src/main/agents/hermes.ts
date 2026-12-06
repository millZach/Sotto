import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { nearestModelEffort } from '../../shared/reasoningEfforts'
import { version as appVersion } from '../../../package.json'
import { attachmentReferences, type AgentHostSnapshot, type AgentModel, type AgentRuntimeMode } from '../../shared/agents'
import { mergeAgentActivities, type OwnServerTurn } from '../../shared/agentActivity'
import type { MediaCapture } from './threadMedia'
import type { OwnServer } from '../../shared/ownModelServers'
import { watcherProvidersInWords } from '../../shared/workerRoles'
import { AtomicJsonStore, parseEntries } from '../storage/atomicJsonStore'
import { acpAliasBaseShape, acpInitializeSchema, acpOriginSchema, acpProjectListSchema, acpPromptAnswerSchema, acpSessionIdSchema, activeAcpTurn, asRecord as record, DigestAcpThreadIndex, settledAcpTurn, sha256Digest as digest, type AcpLiveTurn, type AcpOrigin } from './acpAdapterState'
import { AcpSessionHost } from './acpSessionHost'
import { acpImageBlocks, deliverAttachments, withAttachedFilesNote } from './attachedFiles'
import { hermesActivities, HERMES_THINKING_ID_PREFIX } from './hermesActivity'
import { hermesCatalog, hermesModelRoute, hermesModelValue, hermesSettingsOf, hermesEffortValue, hermesHasEffort, isHermesChatGptModel, HERMES_CHATGPT_SOURCE, HERMES_RUNTIME_MODES } from './hermesModels'
import { hermesAnswer, hermesDecline, hermesPending, type HermesPending, type HermesToolDetail } from './hermesRequests'
import { compareHermesVersions, HermesRejected, HermesRpc, HermesUncertain, HERMES_ACP_VERSION, HERMES_CLI_VERSION,
  findHermesExecutable, hermesAcpCommand, readHermesVersion, type HermesFrame } from './hermesRpc'
import { HermesRuntime, hermesProjectHome, hermesServers, hermesSharedSkills } from './hermesRuntime'
import { discoverHermesSkills, hermesSkillPrompt, invokedHermesSkill } from './hermesSkills'
import type { AgentSkillCatalog } from '../../shared/agentSkills'
import type { AgentSkillScope, AgentHostCommand, AgentHostResult } from './host'
import { unreadableRequest } from './nativeRequests'
import { verifyFileMentions } from './promptFiles'
import { ProviderUnavailable } from './providerProblem'
import { busyHolds, type SessionBusyHold } from './sessionReaper'
import { markSendStage } from './sendStages'
import { settledThinking, thinkingSettledAs } from './thinkingActivity'
import { effortAfterChange, validatePromptAttachments, validateThreadOptions } from './threadOptions'
import { scopedThreadServers, type ThreadMcpServer } from './threadToolServer'
import { existingWorkingDirectory } from './threadWorktrees'
import { markThreadRunningAfterAnswer } from './postAnswerRunning'
import { markTurnActivity } from './turnActivity'
import { BackgroundCommandWatch, hermesBackgroundCommand } from './backgroundCommandWatch'
import { childProcesses } from './detachedRunScan'
import { WatcherProfileRefusal } from './watcherProfile'
import { heldProvidersOf, type HeldProviders } from '../../shared/heldProviders'

/** One managed gateway, project homes, and one ACP viewer per thread. Sotto keeps message identity
 * and history; Hermes keeps native sessions, memory and skills. Sotto runs it with Full access only. */

/** Words that open with a slash word that could name a skill: a path (`/tmp/x`) cannot, and costs no skill folder read. */
const SLASH_WORD = /^\s*\/[^\s/]+(?:\s|$)/u
type Origin = AcpOrigin
const aliasSchema = z.object({
  hermesSessionId: z.string().min(1).max(512).optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(HERMES_RUNTIME_MODES).default('full-access'),
  origins: z.array(acpOriginSchema).default([]),
})
type Alias = z.infer<typeof aliasSchema>
/** Reads `hermes-threads.json`. */
export const parseHermesThreadStore = parseEntries(aliasSchema)
type ThreadIndex = DigestAcpThreadIndex<Origin, Alias>
const PROCESS_LOST = 'Hermes stopped before this reply finished, so it may be cut short. Send a message to carry on.'
const CHATGPT_SIGN_IN_REQUIRED = 'Sign in with ChatGPT for Hermes on this computer, then try again. Your thread is kept.'
/** How long a turn's end waits for a look at what it left running, at most (#2637). */
const LOOK_BEFORE_END_MS = 5_000
type LiveTurn = AcpLiveTurn<Origin>
/** One thread's own harness process: its patch and client revisions, its mode, and what its session last said. */
interface Connection {
  readonly rpc: HermesRpc
  readonly nonce: string
  readonly clientRevision: number
  readonly patchRevision: number
  readonly mode: AgentRuntimeMode
  closing: boolean
  replaying: boolean
  /** The model and effort this process's session is on, as the harness last said. */
  model: string | undefined
  effort: string | undefined
  appliedEffort?: string
  supportsEffort?: boolean
  /** The tool calls this process has shown, by ID: a permission request names only its call, and its card is built from this. */
  tools: Map<string, HermesToolDetail>
}
type Pending = HermesPending & { readonly connection: Connection }

export interface HermesAcpOptions {
  /** The pinned `hermes` to start, in place of finding the user's own: a test's fake client. */
  executable?: string
  /** Extra arguments ahead of `acp`: a test's fake client process. */
  executableArgs?: readonly string[]
  environment?: NodeJS.ProcessEnv
  /** Sotto's Hermes folder: `<userData>/hermes` by default. */
  homeDirectory?: string
  /** The user's own model servers, read at connect and again when the record changes. */
  servers?: () => Promise<readonly OwnServer[]>
  /** The providers held back in this build, which the Watcher refusal names among the admitted. */
  heldProviders?: HeldProviders
  requestTimeoutMs?: number
  startTimeoutMs?: number
  reaperSweepMs?: number
  sessionIdleMs?: number
  /** The thread media store's capture (ADR-0170), given only with the Owl feature `inline-media` on: a tool's pictures become handles on its step. */
  captureMedia?: MediaCapture
}

export class HermesAcpHost extends AcpSessionHost<Alias, ThreadIndex, HermesRpc, Connection, LiveTurn, Pending> {
  /**
   * Each thread's commands Hermes left running in the background, which it never says have ended over ACP (#2637): found
   * as its process's own children, looked for once each turn ends.
   */
  private readonly backgroundCommands = new Map<string, BackgroundCommandWatch>()
  private executable: string | undefined
  private patchRevision = 0
  private patchText: string | undefined
  private patching = Promise.resolve()
  private servers: readonly OwnServer[] = []
  /** Whether the harness advertised image prompts on the current overlay: unknown until a process has started on it. */
  private harnessEffort = false
  private harnessImages = false
  private chatGptModels: readonly string[] = []
  private readonly homeDirectory: string
  private readonly runtime: HermesRuntime

  constructor(private readonly userDataDirectory: string, private readonly options: HermesAcpOptions = {}) {
    super({
      state: { connected: false, name: 'Hermes', version: '', projects: [], models: [], threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: false, permissions: true, interrupt: true, messageOrigin: true,
          reconcile: true, configureThread: true, configureThreadModel: true, skills: true, steer: true, compact: false } },
      aliasStore: new AtomicJsonStore(join(userDataDirectory, 'hermes-threads.json'), parseHermesThreadStore, () => ({})),
      projectStore: new AtomicJsonStore(join(userDataDirectory, 'hermes-projects.json'), acpProjectListSchema.parse, () => []),
      requestTimeoutMs: () => options.requestTimeoutMs,
      reaperSweepMs: options.reaperSweepMs,
      sessionIdleMs: options.sessionIdleMs,
      processLostMessage: PROCESS_LOST,
      openFailedMessage: 'A Hermes thread could not be opened. Your thread is kept. Reconnect Hermes to try again.',
    })
    this.homeDirectory = options.homeDirectory ?? join(userDataDirectory, 'hermes')
    this.runtime = new HermesRuntime(this.homeDirectory, () => this.disconnect(), options.environment)
  }

  /** Sotto's private Hermes root; project profiles live beneath it. */
  get folder(): string { return this.homeDirectory }
  isConnected(): boolean { return this.state.connected }
  hasChatGptModels(): boolean { return this.chatGptModels.length > 0 }
  protected sessionIdOf(alias: Alias): string | undefined { return alias.hermesSessionId }
  protected createIndex(alias: Alias): ThreadIndex { return new DigestAcpThreadIndex(alias) }
  protected guardSessionAccess(id: string): Promise<void> { return this.refuseWatcher(id) }
  protected declinePending(pending: Pending): unknown { return hermesDecline(pending) }
  // Background commands hold the session from the reaper, which would leave them unwatched, but nothing else (#2652).
  protected override isReaperBusy(id: string): boolean { return this.busy(id) || this.inBackground(id) }
  protected override whyReaperBusy(id: string): readonly SessionBusyHold[] { return busyHolds({ busy: this.working(id), request: this.asking(id), background: this.inBackground(id) }) }
  protected override beforeStopSession(id: string): void { this.backgroundGone(id) }
  protected override beforeProcessLost(id: string): void { this.backgroundGone(id) }
  protected override afterDisconnectEndTurns(): void { for (const id of [...this.backgroundCommands.keys()]) this.backgroundGone(id) }
  protected override afterDisconnectClose(): void { this.runtime.stop() }
  override async closed(): Promise<void> { await this.runtime.closed(); await super.closed() }
  protected assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new HermesUncertain('Hermes’s connection changed before this could finish.')
  }

  /**
   * Watcher is outside this local build, so its saved profile is refused before a viewer starts.
   */
  private async refuseWatcher(id: string): Promise<void> {
    const generation = this.generation
    let profile
    try { profile = await this.launchProfiles?.profileFor(id) }
    catch (error) {
      if (generation !== this.generation) throw new HermesUncertain('Hermes’s connection changed.')
      throw error instanceof WatcherProfileRefusal ? error : new WatcherProfileRefusal('Watcher’s saved profile could not be verified. Nothing was sent.')
    }
    if (generation !== this.generation) throw new HermesUncertain('Hermes’s connection changed.')
    if (!profile) return
    const reason = `Hermes cannot host Watcher. Nothing was sent. Choose a ${watcherProvidersInWords(this.options.heldProviders ?? heldProvidersOf({}))} model for Watcher.`
    try { profile.revoke(reason) } catch { /* The refusal stands either way. */ }
    throw new WatcherProfileRefusal(reason)
  }

  /** Sotto's own tool servers for this thread, each with the thread's bearer token, as the other ACP adapters pass them. */
  private async toolServers(id: string): Promise<ThreadMcpServer[]> {
    if (!this.httpToolServers) return []
    const servers: ThreadMcpServer[] = []
    if (this.browserTools) servers.push(await this.browserTools.mcpServer(id))
    for (const { server } of await scopedThreadServers(this.threadTools, id)) servers.push(server)
    return servers
  }

  // ---- Processes -----------------------------------------------------------------------------------------------------

  private spawn(executable: string, command: ReturnType<typeof hermesAcpCommand>, cwd: string, home: string, receive: (frame: HermesFrame) => void, lost: () => void): HermesRpc {
    const rpc = new HermesRpc(command.executable, command.args, cwd, this.runtime.env(home, cwd), this.options.requestTimeoutMs ?? 30_000, receive, lost, executable)
    this.processes.add(rpc); void rpc.closed.then(() => this.processes.delete(rpc))
    return rpc
  }
  private async handshake(rpc: HermesRpc): Promise<boolean> {
    let protocol: number | undefined, images = false
    await rpc.request('initialize', { protocolVersion: HERMES_ACP_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'sotto', version: appVersion } }, value => {
      const client = acpInitializeSchema.parse(value)
      protocol = client.protocolVersion
      this.httpToolServers = true // Hermes accepts HTTP MCP despite omitting the capability in v0.23.0.
      images = client.agentCapabilities.promptCapabilities?.image === true
    }, false, this.options.startTimeoutMs ?? 30_000)
    if (protocol !== HERMES_ACP_VERSION) throw new ProviderUnavailable('cannot-start', `Sotto speaks ACP ${HERMES_ACP_VERSION}, and this Hermes client answered ACP ${protocol}.`)
    return images
  }
  /**
   * What a process on the current overlay and client advertised decides whether any model offers images: the harness
   * takes them only when the overlay's default model declares image input, and refuses every image block otherwise.
   */
  private readHarnessImages(connection: Connection, images: boolean): void {
    if (this.stale(connection) || images === this.harnessImages) return
    this.harnessImages = images
    this.state.models = hermesCatalog(this.servers, images, this.harnessEffort, this.chatGptModels)
    this.emit()
  }
  /** The overlay from the current record, written whenever it changed: a record change makes processes outdated. */
  /** One write at a time, so an older overlay never lands on disk after a newer one. */
  private writePatch(): Promise<void> {
    this.patching = this.patching.catch(() => undefined).then(async () => {
      await this.runtime.writeConfig(this.homeDirectory, this.servers, undefined, this.chatGptModels[0])
      this.patchText = JSON.stringify(this.servers)
    })
    return this.patching
  }
  /** This thread's own process, started in the thread's permission mode with the current overlay, ready for a session. */
  private async startProcess(id: string, alias: Alias, cwd: string): Promise<Connection> {
    const executable = this.executable
    if (!executable || !this.state.connected) throw new Error('Connect Hermes before using its threads.')
    // The revision is read before the overlay is written, so a change during the write leaves this process outdated.
    const patchRevision = this.patchRevision, stops = this.runtime.stops
    await this.writePatch()
    if (!this.patchText) throw new Error('Hermes has no model server it can run. Your thread is kept. Add one under Your own model servers, then send again.')
    const connection: Connection = { rpc: undefined as unknown as HermesRpc, nonce: randomUUID(), clientRevision: this.clientRevision,
      patchRevision, mode: alias.runtimeMode, closing: false, replaying: false, model: undefined, effort: undefined, tools: new Map() }
    const project = this.state.projects.find(project => project.id === alias.projectId)
    const home = await this.runtime.project(executable, project?.path ?? cwd, this.servers, stops, this.chatGptModels[0])
    const command = hermesAcpCommand(executable, this.options.executableArgs ?? [])
    const rpc = this.spawn(executable, command, cwd, home, frame => this.frame(id, connection, frame), () => this.processLost(id, connection))
    ;(connection as { rpc: HermesRpc }).rpc = rpc
    try { this.readHarnessImages(connection, await this.handshake(rpc)) }
    catch (error) { connection.closing = true; rpc.close(); throw error }
    return connection
  }

  // ---- Connecting ----------------------------------------------------------------------------------------------------

  /** Warm the Windows gateway while the user chooses a ChatGPT model. First send shares this same startup. */
  private warmChatGptGateway(executable: string): void {
    if (process.platform !== 'win32' || !this.chatGptModels.length) return
    void this.runtime.start(executable, this.runtime.stops).catch(() => undefined)
  }

  async connect(): Promise<AgentHostSnapshot> {
    this.disconnect(); await this.closed()
    const generation = this.generation
    try {
      await mkdir(this.homeDirectory, { recursive: true })
      const executable = this.options.executable ?? await findHermesExecutable(this.options.environment)
      if (!executable || !isAbsolute(executable)) throw new ProviderUnavailable('not-installed', 'Install Hermes, then connect it again. Your threads are kept.')
      await this.runtime.writeConfig(this.homeDirectory, this.servers)
      const version = await readHermesVersion(executable, this.runtime.env(), this.options.executableArgs ?? [])
      this.assertGeneration(generation)
      if (compareHermesVersions(version, HERMES_CLI_VERSION) < 0) throw new ProviderUnavailable('too-old', `Sotto needs Hermes ${HERMES_CLI_VERSION} or later, and this one is ${version}. Update Hermes, then connect again. Your threads are kept.`, version, HERMES_CLI_VERSION)
      this.servers = hermesServers(await this.options.servers?.() ?? [], await this.runtime.keys.read())
      this.assertGeneration(generation)
      // Images wait for the harness to say it takes them, which a process started on this overlay does.
      this.harnessImages = false
      this.harnessEffort = compareHermesVersions(version, '0.22.6') >= 0
      const chatGptModels = await this.runtime.chatGptModels(executable).catch(() => [])
      this.assertGeneration(generation)
      this.chatGptModels = chatGptModels
      const models = hermesCatalog(this.servers, false, this.harnessEffort, chatGptModels)
      if (!models.length) throw new ProviderUnavailable('signed-out', 'Sign in with ChatGPT or add a model server for Hermes, then connect again. Your threads are kept.', version)
      this.executable = executable
      await this.writePatch()
      this.assertGeneration(generation)
      this.warmChatGptGateway(executable)
      const [aliases, projects] = await Promise.all([this.aliasStore.read(), this.projectStore.read()])
      this.assertGeneration(generation)
      for (const id of this.forgottenAliasIds) delete aliases[id]
      this.aliases = aliases; this.aliasesLoaded = true; this.indexes.clear(); this.state.projects = projects; this.state.models = models
      this.threads.clear(); this.threadChanges.markAll(); this.log.forgetAll()
      for (const id of Object.keys(this.aliases)) { this.thread(id); this.log.seed(id, this.history?.messageIdentities(id) ?? []) }
      if (chatGptModels.length) this.state.account = HERMES_CHATGPT_SOURCE
      else delete this.state.account
      this.state.connected = true; this.state.version = `${version} / ACP ${HERMES_ACP_VERSION}`
      delete this.state.error; delete this.state.problem; delete this.state.requiredVersion
      if (compareHermesVersions(version, HERMES_CLI_VERSION) > 0) this.state.verifiedVersion = HERMES_CLI_VERSION
      else delete this.state.verifiedVersion
      // A thread that cannot open is that thread's error, not the provider's: the rest stay usable.
      await Promise.all([...this.observed].filter(id => this.aliases[id]?.hermesSessionId).map(id => this.open(id).catch((error: unknown) => {
        if (generation !== this.generation) return
        this.markOpenFailed(id, error)
      })))
      this.assertGeneration(generation)
      this.reaper.start(); this.emit(); return this.current()
    } catch (error) {
      if (generation === this.generation) this.disconnect()
      if (error instanceof WatcherProfileRefusal) throw error
      const refused = error instanceof ProviderUnavailable
      const detail = refused || error instanceof HermesUncertain ? error.message : error instanceof Error && /^Sotto could not read/u.test(error.message) ? error.message : ''
      const message = ['Could not connect Hermes.', detail, refused ? '' : 'Connect again to retry.'].filter(Boolean).join(' ')
      if (refused) throw new ProviderUnavailable(error.problem, message, error.version, error.requiredVersion)
      throw new Error(message, { cause: error })
    }
  }
  /**
   * The user's own model servers changed: the catalog is rebuilt and every running process, started with the old
   * overlay, is outdated, moving to a fresh one as it goes idle. Never awaits the provider, so a failed read
   * leaves the last good catalog.
   */
  ownServersChanged(): void {
    if (!this.state.connected) return
    const generation = this.generation
    void (async () => {
      const saved = await this.options.servers?.()
      const servers = saved ? hermesServers(saved, await this.runtime.keys.read()) : undefined
      if (!servers || generation !== this.generation) return
      this.servers = servers
      this.state.models = hermesCatalog(servers, this.harnessImages, this.harnessEffort, this.chatGptModels)
      // Only a new overlay outdates a process: a save that leaves it the same, such as a keyed server's, restarts nothing.
      if (JSON.stringify(servers) !== this.patchText) {
        this.patchRevision++
        for (const [id, connection] of this.connections) if (this.stale(connection)) this.outdated.add(id)
      }
      this.emit()
    })().catch(() => undefined)
  }
  /** Refresh only the catalog when the user signs in or out while Hermes has open threads. */
  async refreshChatGptModels(): Promise<boolean> {
    const executable = this.executable, generation = this.generation
    if (!executable || !this.state.connected) return false
    const models = await this.runtime.chatGptModels(executable)
    this.assertGeneration(generation)
    this.chatGptModels = models
    if (models.length) this.state.account = HERMES_CHATGPT_SOURCE
    else delete this.state.account
    this.state.models = hermesCatalog(this.servers, this.harnessImages, this.harnessEffort, models)
    this.patchRevision++
    for (const [id, connection] of this.connections) if (this.stale(connection)) this.outdated.add(id)
    if (models.length) {
      await this.writePatch()
      this.assertGeneration(generation)
      this.warmChatGptGateway(executable)
    }
    this.emit()
    return models.length > 0
  }

  /** A keyed server was added (ADR-0124): Hermes keeps its own copy of the key, as OpenCode does, and can run it from now on. */
  async keepKey(id: string, key: string): Promise<void> {
    await this.runtime.keys.keep(id, key)
    // A replacement changes credentials without changing the overlay's model records. Reopen each viewer when idle
    // so project() writes the new .env and asks the gateway to rescan its profile before the next turn.
    if (this.state.connected) {
      this.patchRevision++
      for (const [threadId, connection] of this.connections) if (this.stale(connection)) this.outdated.add(threadId)
      this.emit()
    }
    this.ownServersChanged()
  }
  /** A keyed server was removed: Hermes's copy of its key goes with it, from its record and every profile's `.env`. */
  async forgetKey(id: string): Promise<void> { await this.runtime.forgetKey(id); this.ownServersChanged() }
  /**
   * Hermes's client on disk was updated while Sotto stayed connected (ADR-0042, ADR-0038): find it again
   * and hold it to the floor; every new process starts from it, and each thread moves onto it as it goes idle.
   */
  async clientUpdated(): Promise<void> {
    if (!this.state.connected) return
    const generation = this.generation
    const executable = this.options.executable ?? await findHermesExecutable(this.options.environment).catch(() => undefined)
    if (generation !== this.generation || !this.state.connected) return
    if (!executable) throw new Error('Hermes was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check Hermes, then connect it again.')
    let version: string
    try { version = await readHermesVersion(executable, this.runtime.env(), this.options.executableArgs ?? []) }
    catch (error) {
      if (generation !== this.generation || !this.state.connected) return
      throw new Error('Hermes was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect Hermes again to try the new version.', { cause: error })
    }
    if (generation !== this.generation || !this.state.connected) return
    if (compareHermesVersions(version, HERMES_CLI_VERSION) < 0) throw new Error(`Hermes was updated, but Sotto needs ${HERMES_CLI_VERSION} or later and this one is ${version}. Threads that are working carry on and nothing was lost.`)
    this.executable = executable; this.clientRevision++
    this.state.version = `${version} / ACP ${HERMES_ACP_VERSION}`
    if (compareHermesVersions(version, HERMES_CLI_VERSION) > 0) this.state.verifiedVersion = HERMES_CLI_VERSION
    else delete this.state.verifiedVersion
    for (const [id, connection] of this.connections) if (connection.clientRevision < this.clientRevision) this.outdated.add(id)
    this.emit()
  }
  /** Whether a process started before the newest client or overlay. */
  protected override stale(connection: Connection): boolean { return super.stale(connection) || connection.patchRevision < this.patchRevision }

  // ---- Sessions ------------------------------------------------------------------------------------------------------

  /** Background commands run under this thread's Hermes process, which the reaper must not stop (#2637). */
  private inBackground(id: string): boolean { return !!this.backgroundCommands.get(id)?.holds }
  private backgroundWatch(id: string): BackgroundCommandWatch {
    let watch = this.backgroundCommands.get(id)
    if (!watch) {
      watch = new BackgroundCommandWatch({ children: childProcesses, command: row => hermesBackgroundCommand(this.aliases[id]?.hermesSessionId)(row),
        changed: () => this.publishBackground(id), admitting: () => { const turn = this.turns.get(id); return turn === undefined || turn.ended } })
      this.backgroundCommands.set(id, watch)
    }
    return watch
  }
  /** Look for what the thread's Hermes process left running once a turn has ended there, and again while any runs. */
  private watchBackground(id: string): void {
    const pid = this.connections.get(id)?.rpc.pid
    if (pid !== undefined) this.backgroundWatch(id).turnEnded(pid)
  }
  /**
   * A turn that ran a command may have left it running, which Hermes never says, so it is looked for before the turn's
   * end is told: Watcher reads the end with its background work (#2637). A turn that ran none ends at once.
   */
  private async lookBeforeEnd(id: string, turnKey: string): Promise<void> {
    const pid = this.connections.get(id)?.rpc.pid
    if (pid === undefined || !this.threads.get(id)?.activities?.some(row => row.turnId === turnKey && row.kind === 'command')) return
    await this.backgroundWatch(id).lookNow(pid, LOOK_BEFORE_END_MS)
  }
  /** The thread's Hermes process is going, and nothing it ran is watched any more. */
  private backgroundGone(id: string): void {
    const watch = this.backgroundCommands.get(id); if (!watch) return
    this.backgroundCommands.delete(id); watch.stop(); this.publishBackground(id)
  }
  private publishBackground(id: string): void {
    const thread = this.threads.get(id); if (!thread) return
    const work = this.backgroundCommands.get(id)?.working ?? []
    const before = thread.backgroundWork ?? []
    if (before.length === work.length && before.every((item, index) => item.id === work[index]!.id)) return
    if (work.length) thread.backgroundWork = work; else delete thread.backgroundWork
    this.changed(id); this.emit()
  }
  protected async load(id: string): Promise<Connection> {
    const generation = this.generation
    await this.refuseWatcher(id)
    this.assertGeneration(generation)
    const alias = this.aliases[id]
    if (!alias?.hermesSessionId) throw new Error('Hermes did not confirm this thread’s session. Your thread is kept. Start a new thread to carry on.')
    const cwd = await existingWorkingDirectory(alias.cwd)
    this.assertGeneration(generation)
    const connection = await this.startProcess(id, alias, cwd)
    if (generation !== this.generation) { this.close(connection); throw new HermesUncertain('Hermes’s connection changed while the thread was opening.') }
    this.connections.set(id, connection)
    if (this.stale(connection)) this.outdated.add(id)
    try {
      const mcpServers = await this.toolServers(id)
      this.assertGeneration(generation)
      // Sotto retains its own history on resume: the thread's history stays Sotto's, and the session continues.
      connection.replaying = true
      await connection.rpc.request('session/resume', { sessionId: alias.hermesSessionId, cwd: alias.cwd, mcpServers }, value => { this.readSettings(connection, value); connection.replaying = false })
      if (generation !== this.generation || this.connections.get(id) !== connection) throw new HermesUncertain('Hermes’s connection changed while the thread was opening.')
      await this.applySettings(alias, connection, id)
      this.log.pin(id); this.reaper.touch(id)
      const thread = this.thread(id)
      if (!this.turns.get(id) || this.turns.get(id)!.ended) thread.status = 'idle'
      return connection
    } catch (error) {
      if (this.connections.get(id) === connection) this.connections.delete(id)
      this.close(connection)
      if (error instanceof HermesRejected) throw new Error('Hermes could not open this thread’s saved session. Your Sotto history is kept. Start a new thread to carry on; Sotto will not resend earlier work.', { cause: error })
      throw error
    }
  }

  // ---- What the harness says -------------------------------------------------------------------------------------------

  /** The model and effort a session answer names, as the harness last said them. */
  private readSettings(connection: Connection, value: unknown): void {
    if (hermesHasEffort(value)) {
      connection.supportsEffort = true
      if (!this.harnessEffort) {
        this.harnessEffort = true
        this.state.models = hermesCatalog(this.servers, this.harnessImages, true, this.chatGptModels)
      }
    }
    if (record(value)?.configOptions && !hermesHasEffort(value)) {
      connection.supportsEffort = false
      if (this.harnessEffort) {
        this.harnessEffort = false
        this.state.models = hermesCatalog(this.servers, this.harnessImages, false, this.chatGptModels)
        this.emit()
      }
    }
    const settings = hermesSettingsOf(value)
    if (settings.model !== undefined) connection.model = settings.model
    if (settings.effort !== undefined) connection.effort = settings.effort
  }
  /** Every frame from one thread's process. A request is answered on the process that asked, never another. */
  private frame(id: string, connection: Connection, frame: HermesFrame): void {
    const alias = this.aliases[id]
    if (!alias || connection.closing) return
    const params = record(frame.params)
    if (frame.method === 'session/update') {
      if (!params || (alias.hermesSessionId && params.sessionId !== alias.hermesSessionId)) return
      const update = record(params.update)
      if (!update || this.connections.get(id) !== connection) return
      if (connection.replaying && ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(String(update.sessionUpdate))) return
      this.liveUpdate(id, alias, update)
      return
    }
    if (!frame.method || frame.id === undefined) return
    if (this.connections.get(id) !== connection) { connection.rpc.refuse(frame.id); return }
    this.taken(id)
    const toolCallId = typeof record(params?.toolCall)?.toolCallId === 'string' ? record(params?.toolCall)!.toolCallId as string : undefined
    const asked = hermesPending(frame.id, frame.method, frame.params, id, toolCallId ? connection.tools.get(toolCallId) : undefined)
    if (!asked) {
      connection.rpc.refuse(frame.id)
      const notice = unreadableRequest('Hermes'); const thread = this.thread(id)
      thread.requestNotice = notice; this.state.error = notice; this.emit()
      return
    }
    if (alias.hermesSessionId && params?.sessionId !== alias.hermesSessionId) { connection.rpc.refuse(frame.id); return }
    const requestId = `hermes-request-${digest(JSON.stringify([id, connection.nonce, frame.id]))}`
    const pending: Pending = { ...asked, request: { ...asked.request, id: requestId }, connection }
    if (this.pending.has(requestId)) return
    if (this.indexOf(id, alias).wasAnswered(requestId)) { void connection.rpc.reply(frame.id, hermesDecline(pending)).catch(() => undefined); return }
    if (this.pending.size >= 128) { void connection.rpc.reply(frame.id, hermesDecline(pending)).catch(() => undefined); return }
    this.pending.set(requestId, pending)
    this.thread(id).requests.push(pending.request)
    this.reaper.touch(id); this.emit()
  }
  /** A live update from the thread's own stream: its reply, its work, its context, or something typed into the session elsewhere. */
  private liveUpdate(id: string, alias: Alias, update: Record<string, unknown>): void {
    this.reaper.touch(id)
    const kind = String(update.sessionUpdate)
    if (kind === 'config_option_update') {
      const connection = this.connections.get(id)
      if (connection) {
        this.readSettings(connection, update)
        // A notification may be replayed or precede an in-flight setting's reply. It is an observation,
        // not authority to overwrite the newer choice that applySettings is about to send.
      }
      return
    }
    if (kind === 'usage_update') {
      this.taken(id)
      const used = typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0 ? Math.round(update.used) : undefined
      const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0 ? Math.round(update.size) : undefined
      if (used !== undefined || size !== undefined) {
        const thread = this.thread(id)
        const now = new Date().toISOString()
        // Fullness only: the harness reports no token counts, so the ledger stays partial and outside Usage.
        thread.usage = { rateVersions: [], partial: true, ...thread.usage,
          ...(used !== undefined ? { contextUsed: used } : {}), ...(size !== undefined ? { contextWindow: size } : {}),
          contextUpdatedAt: now, updatedAt: now }
        this.emit(true)
      }
      return
    }
    // A permission card is built from the tool update before it, so every shown call is buffered by its ID.
    if ((kind === 'tool_call' || kind === 'tool_call_update') && typeof update.toolCallId === 'string') {
      const connection = this.connections.get(id)
      if (connection) {
        const previous = connection.tools.get(update.toolCallId)
        connection.tools.set(update.toolCallId, {
          title: typeof update.title === 'string' ? update.title : previous?.title,
          rawInput: update.rawInput !== undefined ? update.rawInput : previous?.rawInput,
        })
        if (connection.tools.size > 512) connection.tools.delete(connection.tools.keys().next().value!)
      }
    }
    if (!['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(kind)) { this.taken(id); return }
    const content = record(update.content)
    const words = content?.type === 'text' && typeof content.text === 'string' ? content.text : undefined
    if (kind === 'user_message_chunk') {
      if (words === undefined) return
      const turn = this.turns.get(id)
      // The harness does not echo a prompt; one that comes back anyway is the prompt Sotto sent, not new input.
      if (this.indexOf(id, alias).containsDigest(digest(words))) { this.taken(id); return }
      // Something typed into this session elsewhere starts a turn of its own.
      const index = alias.turns; alias.turns++
      void this.persist().catch(() => undefined)
      const key = `hermes-user-${index}-${digest(words).slice(0, 16)}`
      this.log.add(id, { id: key, role: 'user', text: words, createdAt: new Date().toISOString() })
      // A turn still running keeps its place, so its prompt's answer still ends it.
      if (!turn || turn.ended) this.turns.set(id, settledAcpTurn('hermes', key))
      this.emit()
      return
    }
    this.taken(id)
    let turn = this.turns.get(id)
    if (!turn) {
      turn = settledAcpTurn('hermes', this.log.lastUserMessageId(id) ?? 'hermes-history')
      this.turns.set(id, turn)
    }
    const thread = this.thread(id)
    if (kind === 'agent_message_chunk') {
      if (words === undefined) return
      const reply = turn.places.reply()
      if (reply.opened || !this.log.has(id, reply.id)) {
        this.log.add(id, { id: reply.id, role: 'assistant', text: words, createdAt: new Date().toISOString(), turnMessageId: turn.places.key })
        const settled = settledThinking(HERMES_THINKING_ID_PREFIX, thread.activities ?? [], 'completed', true)
        if (settled.length) thread.activities = mergeAgentActivities(thread.activities, settled)
        this.emit()
      } else { this.log.appendText(id, reply.id, words); this.emit(true) }
      return
    }
    const key = kind === 'agent_thought_chunk' ? turn.places.thought()
      : typeof update.toolCallId === 'string' && (kind === 'tool_call' || kind === 'tool_call_update') ? turn.places.tool(update.toolCallId, kind === 'tool_call') : undefined
    const rows = hermesActivities(update, { turnId: turn.places.key, afterMessageId: this.log.lastMessageId(id), cwd: alias.cwd, key }, thread.activities, true, this.options.captureMedia)
    if (rows.length) { thread.activities = mergeAgentActivities(thread.activities, rows); this.emit(kind === 'agent_thought_chunk') }
  }
  /** A turn ended: how, its thoughts settled, and the thread ready for the next prompt. */
  protected endTurn(id: string, status: 'completed' | 'interrupted' | 'failed', error?: string, acknowledged = true): void {
    const turn = this.turns.get(id)
    if (!turn || turn.ended) return
    turn.ended = true
    if (acknowledged) turn.taken = true
    turn.wake?.()
    const thread = this.threads.get(id); if (!thread) return
    thread.status = status === 'failed' ? 'error' : 'idle'
    thread.lastTurn = { id: turn.places.key, status }
    const thoughts = settledThinking(HERMES_THINKING_ID_PREFIX, thread.activities ?? [], thinkingSettledAs(status), true)
    const settled = thoughts.length ? mergeAgentActivities(thread.activities, thoughts) : thread.activities
    const closed = settled?.map(row => row.status === 'running' && row.kind !== 'turn' && row.kind !== 'plan' && row.turnId === turn.places.key
      ? { ...row, status: status === 'completed' ? 'completed' as const : status === 'interrupted' ? 'interrupted' as const : 'unknown' as const } : row)
    thread.activities = markTurnActivity(closed, { provider: 'hermes', turnId: turn.places.key, status, ...(error ? { error } : {}) })
    this.changed(id)
    this.reaper.touch(id)
    this.watchBackground(id)
  }
  /** The thread's own server as its turn record names it (ADR-0124): every Hermes turn runs on one. */
  private ownServerTurn(alias: Alias): OwnServerTurn | undefined {
    const route = hermesModelRoute(alias.modelId)
    const server = route ? this.servers.find(item => item.id === route.serverId) : undefined
    if (!server || !route) return undefined
    const model = server.models.find(item => item.id === route.model)?.name ?? route.model
    let host: string
    try { host = new URL(server.address).host } catch { host = server.address }
    return { name: server.name, model, host }
  }

  // ---- Commands ------------------------------------------------------------------------------------------------------

  protected async executeGuarded(command: AgentHostCommand, watcherGuard?: () => void): Promise<AgentHostResult> {
    const generation = this.generation
    if ('threadId' in command && command.type !== 'interrupt') {
      try { await this.refuseWatcher(command.threadId) }
      catch (error) { if (error instanceof HermesUncertain) return { accepted: false, uncertain: true }; throw error }
      this.assertGeneration(generation)
    }
    if (command.type === 'steer') return this.steer(command, generation)
    if (command.type === 'compact-thread') throw new Error('Hermes cannot compact a thread.')
    if (!this.state.connected) throw new Error('Connect Hermes before managing threads.')
    if (command.type !== 'send' && command.type !== 'create-thread') return this.run(command, generation, watcherGuard)
    if (this.dispatching.has(command.threadId)) throw new Error('Hermes is already receiving work for this thread. Wait for its delivery result.')
    this.dispatching.add(command.threadId)
    try { return await this.run(command, generation, watcherGuard) } finally { this.dispatching.delete(command.threadId); this.stopOutdated() }
  }
  private async run(command: AgentHostCommand, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    try {
      if (command.type === 'create-project') return await this.createProject(command)
      if (command.type === 'create-thread') return await this.create(command, generation, watcherGuard)
      if (command.type === 'configure-thread') return await this.configure(command, generation, watcherGuard)
      const id = command.threadId, alias = this.aliases[id]
      if (!alias?.hermesSessionId) throw new Error('Hermes did not confirm this thread’s session. Your thread is kept. Do not repeat its creation automatically.')
      if (command.type === 'interrupt') return await this.interrupt(id, alias, watcherGuard)
      const connection = await this.open(id)
      if (generation !== this.generation || this.connections.get(id) !== connection) throw new HermesUncertain('Hermes’s connection changed.')
      this.reaper.touch(id)
      if (command.type === 'send') return await this.send(command, alias, connection, generation, watcherGuard)
      if (command.type === 'answer') return await this.answer(command, alias, connection)
      throw new Error('Hermes does not take that action.')
    } catch (error) {
      if (error instanceof HermesUncertain) return { accepted: false, uncertain: true }
      throw error
    }
  }
  private runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): AgentRuntimeMode {
    const mode = command.runtimeMode ?? 'full-access'
    if (!HERMES_RUNTIME_MODES.includes(mode)) throw new Error('That permission mode is not supported by this provider.')
    return mode
  }
  private async create(command: Extract<AgentHostCommand, { type: 'create-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const saved = this.aliases[command.threadId]
    if (saved) return saved.hermesSessionId ? { accepted: true } : { accepted: false, uncertain: true }
    const runtimeMode = this.runtimeModeOf(command)
    validateThreadOptions(this.state, { ...command, runtimeMode })
    const project = this.state.projects.find(item => item.id === command.projectId)
    if (!project) throw new Error('Choose a Hermes project first.')
    // A create that names no effort starts on the model's default and says so, so the chip names the effort it runs at.
    const reasoningEffort = command.reasoningEffort ?? this.model(command.modelId)?.defaultReasoningEffort
    const alias: Alias = { projectId: project.id, cwd: await existingWorkingDirectory(command.workingDirectory ?? project.path), title: command.title, createdAt: new Date().toISOString(),
      modelId: command.modelId, ...(reasoningEffort ? { reasoningEffort } : {}), runtimeMode, turns: 0, origins: [], answeredRequestIds: [] }
    this.assertGeneration(generation)
    const connection = await this.startProcess(command.threadId, alias, alias.cwd)
    if (generation !== this.generation) { this.close(connection); throw new HermesUncertain('Hermes’s connection changed.') }
    // The process is the thread's from here, so what it says while its session is made reaches the thread.
    this.connections.set(command.threadId, connection)
    if (this.stale(connection)) this.outdated.add(command.threadId)
    try {
      this.aliases[command.threadId] = alias; await this.persist()
      const mcpServers = await this.toolServers(command.threadId)
      this.assertGeneration(generation)
      watcherGuard?.()
      // Windows Hermes can stall when a new ChatGPT session creates and attaches its HTTP tool servers together.
      // Persist the confirmed session first, then attach the same tools before the thread can send anything.
      const attachAfterCreate = process.platform === 'win32' && isHermesChatGptModel(alias.modelId) && mcpServers.length > 0
      await connection.rpc.request('session/new', { cwd: alias.cwd, mcpServers: attachAfterCreate ? [] : mcpServers }, async value => {
        alias.hermesSessionId = acpSessionIdSchema.parse(value).sessionId; this.readSettings(connection, value); await this.persist()
      })
      this.assertGeneration(generation)
      if (attachAfterCreate) {
        await connection.rpc.request('session/load', { sessionId: alias.hermesSessionId, cwd: alias.cwd, mcpServers },
          value => this.readSettings(connection, value))
        this.assertGeneration(generation)
      }
      await this.applySettings(alias, connection, command.threadId)
    } catch (error) {
      if (this.connections.get(command.threadId) === connection) this.connections.delete(command.threadId)
      this.close(connection)
      if (this.aliases[command.threadId] === alias && alias.hermesSessionId) this.thread(command.threadId).status = 'error'
      throw error
    }
    const thread = this.thread(command.threadId)
    thread.status = 'idle'; thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort
    this.loaded.add(command.threadId); this.log.pin(command.threadId); this.reaper.touch(command.threadId)
    this.emit(); return { accepted: true }
  }
  private model(modelId: string): AgentModel | undefined { return this.state.models.find(model => model.id === modelId) }
  /** Put the session on the thread's model and effort before a prompt that needs them, read back from the answer. */
  private async applySettings(alias: Alias, connection: Connection, id: string): Promise<void> {
    if (isHermesChatGptModel(alias.modelId) && !this.hasChatGptModels()) {
      throw new Error(CHATGPT_SIGN_IN_REQUIRED)
    }
    const value = hermesModelValue(alias.modelId)
    if (value === undefined) throw new Error('This thread’s model is not one of your own model servers. Choose a model your servers offer, then send.')
    await connection.rpc.request('session/set_mode', { sessionId: alias.hermesSessionId, modeId: 'dont_ask' })
    if (connection.model !== alias.modelId) {
      await connection.rpc.request('session/set_model', { sessionId: alias.hermesSessionId, modelId: value })
      connection.model = alias.modelId
    }
    const levels = this.model(alias.modelId)?.reasoningEfforts ?? []
    const fitted = connection.supportsEffort ? nearestModelEffort(alias.reasoningEffort, levels) : undefined
    if (fitted && fitted !== alias.reasoningEffort) {
      alias.reasoningEffort = fitted
      this.thread(id).reasoningEffort = fitted
      await this.persist()
    }
    const effort = hermesEffortValue(alias.reasoningEffort)
    if (connection.supportsEffort && effort !== connection.appliedEffort) {
      try {
        await connection.rpc.request('session/set_config_option', { sessionId: alias.hermesSessionId, configId: 'reasoning_effort', value: effort }, value => this.readSettings(connection, value))
        // A Default reset can read back the profile's resolved level; do not resend it before every prompt.
        const observed = connection.effort
        if (effort !== 'default' && observed && levels.includes(observed) && hermesEffortValue(alias.reasoningEffort) === effort) {
          alias.reasoningEffort = observed
          this.thread(id).reasoningEffort = observed
          await this.persist()
        }
        connection.appliedEffort = hermesEffortValue(alias.reasoningEffort)
      } catch (error) {
        if (!(error instanceof HermesRejected) || error.code !== -32601) throw error
        // An older binary without the method has no effort control. A timeout or broken connection is not
        // evidence that other sessions lack the feature and must not disable their controls.
        connection.supportsEffort = false
        this.harnessEffort = false
        this.state.models = hermesCatalog(this.servers, this.harnessImages, false, this.chatGptModels)
      }
    }
  }
  /**
   * Hermes's skills, as `/name`: the ones this thread's project profile wrote, then the ones in Sotto's Hermes folder,
   * which every project profile reads (`hermesConfig`). Read from the folders afresh on every request.
   */
  async listThreadSkills(threadId: string, _forceReload = false, scope?: AgentSkillScope): Promise<AgentSkillCatalog> {
    void _forceReload
    const alias = this.aliases[threadId]
    const cwd = alias?.cwd ?? (scope?.providerId === 'hermes' ? scope.workingDirectory : undefined)
    if (!this.state.connected || !cwd) throw new Error('Reconnect this Hermes thread before browsing skills.')
    // The profile is the project's, whichever folder the thread works in: a draft's project comes with its scope.
    const project = this.state.projects.find(project => project.id === alias?.projectId)?.path ?? (alias ? undefined : scope?.projectPath)
    return discoverHermesSkills(threadId, cwd, [
      { directory: join(hermesProjectHome(this.homeDirectory, project ?? cwd), 'skills'), scope: 'repo' },
      { directory: hermesSharedSkills(this.homeDirectory), scope: 'user' }])
  }
  private async steer(command: Extract<AgentHostCommand, { type: 'steer' }>, generation: number): Promise<AgentHostResult> {
    const id = command.threadId, alias = this.aliases[id], turn = this.turns.get(id)
    if (!this.state.connected || !alias?.hermesSessionId || !turn || turn.ended) throw new Error('Hermes is not working on this thread. Send a follow-up instead.')
    if (command.attachments?.length) throw new Error('Hermes steering takes text only. Queue attachments for the next turn.')
    const index = this.indexOf(id, alias), previous = index.sent(command.commandId, command.messageId)
    if (previous) return { accepted: this.log.has(id, previous.messageId), ...(!this.log.has(id, previous.messageId) ? { uncertain: true } : {}) }
    if (command.expectedLastUserMessageId !== undefined && command.expectedLastUserMessageId !== (this.log.lastUserMessageId(id) ?? null)) throw new Error('The latest user message changed. Review the thread before steering.')
    if (this.thread(id).requests.length) throw new Error('Answer Hermes’s pending request before steering.')
    verifyFileMentions(command.text, command.files)
    // A skill starts a turn's work; steered into a running one it would arrive as words Hermes does not expand.
    if (command.skills?.length || (SLASH_WORD.test(command.text) && invokedHermesSkill(command.text, [], await this.listThreadSkills(id)))) {
      throw new Error('Hermes starts a skill with a new message, not while it is working. Nothing was sent. Queue it as a follow-up instead.')
    }
    const connection = await this.open(id)
    this.assertGeneration(generation)
    if (this.turns.get(id) !== turn || turn.ended) throw new Error('This turn has ended. Send a follow-up instead.')
    const text = `/steer ${command.text}`
    const origin: Origin = { messageId: command.messageId, commandId: command.commandId, digest: digest(text), createdAt: new Date().toISOString(), turn: alias.turns, attachments: [] }
    index.add(origin)
    try { await this.persist() } catch (error) { index.remove(origin); throw error }
    this.assertGeneration(generation)
    try { await connection.rpc.request('session/prompt', { sessionId: alias.hermesSessionId, prompt: [{ type: 'text', text }] }) }
    catch (error) { if (error instanceof HermesUncertain) return { accepted: false, uncertain: true }; throw error }
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt })
    this.emit()
    return { accepted: true }
  }

  private async configure(command: Extract<AgentHostCommand, { type: 'configure-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId, alias = this.aliases[id]
    if (!alias?.hermesSessionId) throw new Error('Hermes did not confirm this thread’s session. Your thread is kept.')
    if (command.providerMode !== undefined) throw new Error('That permission mode is not supported by this provider.')
    const runtimeMode = command.runtimeMode === undefined ? undefined : this.runtimeModeOf(command)
    const modelId = command.modelId ?? alias.modelId
    const reasoningEffort = effortAfterChange(this.state, command, alias.reasoningEffort)
    validateThreadOptions(this.state, { modelId, ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}), ...(runtimeMode ? { runtimeMode } : {}) }, alias.modelId)
    const thread = this.thread(id)
    const modeChanges = runtimeMode !== undefined && runtimeMode !== alias.runtimeMode
    watcherGuard?.()
    if (modeChanges) { await this.loading.get(id)?.catch(() => undefined); await this.stopping.get(id); this.assertGeneration(generation) }
    // A changed process mode requires a quiet thread.
    if (modeChanges && this.busy(id)) throw new Error('Hermes is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.')
    const settingsChange = modelId !== alias.modelId || reasoningEffort !== alias.reasoningEffort
    watcherGuard?.()
    alias.modelId = modelId
    if (reasoningEffort) alias.reasoningEffort = reasoningEffort; else delete alias.reasoningEffort
    if (runtimeMode) alias.runtimeMode = runtimeMode
    await this.persist()
    this.assertGeneration(generation)
    thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort; else delete thread.reasoningEffort
    this.changed(id)
    if (modeChanges && this.connections.has(id)) {
      await this.stopSession(id)
      this.assertGeneration(generation)
      if (this.observed.has(id)) void this.open(id).catch((error: unknown) => { if (generation === this.generation) this.markOpenFailed(id, error) })
    } else if (settingsChange) {
      // Model and effort reach the running session in place, before its next prompt, and are read back now.
      const connection = this.connections.get(id)
      if (connection && !this.busy(id)) await this.applySettings(alias, connection, id)
    }
    this.emit()
    return { accepted: true, snapshot: this.current(command.historyFromEvents) }
  }
  private async send(command: Extract<AgentHostCommand, { type: 'send' }>, alias: Alias, connection: Connection, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId
    const current = (): void => {
      if (generation !== this.generation || this.connections.get(id) !== connection || !this.state.connected) throw new HermesUncertain('Hermes’s connection changed. Delivery has not been confirmed.')
    }
    const index = this.indexOf(id, alias)
    const previous = index.sent(command.commandId, command.messageId)
    if (previous) {
      if (previous.messageId !== command.messageId || previous.commandId !== command.commandId) throw new Error('This Hermes message identity is already in use.')
      return this.log.has(id, previous.messageId) ? { accepted: true } : { accepted: false, uncertain: true }
    }
    if (command.expectedLastUserMessageId !== undefined && (this.log.lastUserMessageId(id) ?? null) !== command.expectedLastUserMessageId) throw new Error('The latest user message changed. Review the thread before replying.')
    const running = this.turns.get(id)
    if (running && !running.ended) throw new Error('Hermes is still working on this thread. Queue this follow-up.')
    if (this.thread(id).requests.length) throw new Error('Answer Hermes’s pending request before sending another message.')
    // An image is refused here, before any bytes are read, unless the model's record and the harness both take images.
    const attachments = validatePromptAttachments(this.state, alias.modelId, command.attachments, { workingDirectory: alias.cwd })
    verifyFileMentions(command.text, command.files)
    // Images go as ACP image blocks after the words; files that are not images are saved into the thread's folder and
    // named in a note after the words (ADR-0131).
    const delivered = await deliverAttachments(alias.cwd, attachments)
    // A skill is read only for a message that picked one or opens with a slash, so ordinary words cost no folder read.
    const skill = command.skills?.length || SLASH_WORD.test(command.text) ? invokedHermesSkill(command.text, command.skills ?? [], await this.listThreadSkills(id)) : undefined
    const words = skill ? hermesSkillPrompt(command.text, skill, await readFile(skill.path, 'utf8').catch(() => {
      throw new Error(`Hermes’s ${skill.name} skill could not be read. Nothing was sent. Check the skill’s file, then send again.`)
    }), alias.hermesSessionId) : command.text
    current()
    const nativeText = `Work in this project directory: ${alias.cwd}\nUse this directory for relative file paths and command working directories.\n\n${withAttachedFilesNote(words, delivered.note)}`
    const images = await acpImageBlocks(delivered.images)
    await this.applySettings(alias, connection, id)
    current()
    const origin: Origin = { messageId: command.messageId, commandId: command.commandId, digest: digest(nativeText), createdAt: new Date().toISOString(), turn: alias.turns,
      attachments: attachmentReferences(attachments) }
    index.add(origin); alias.turns++
    // A record that cannot be written takes the origin back out, so the same command can be sent again.
    try { await this.persist() } catch (error) { index.remove(origin); alias.turns--; throw error }
    try {
      if (isHermesChatGptModel(alias.modelId)) {
        if (this.hasChatGptModels() && await this.runtime.chatGptAuthChanged()) await this.refreshChatGptModels()
        if (!this.hasChatGptModels()) throw new Error(CHATGPT_SIGN_IN_REQUIRED)
      }
      current()
      watcherGuard?.()
    } catch (error) { index.remove(origin); alias.turns--; await this.persist(); throw error }
    const thread = this.thread(id)
    delete thread.requestNotice
    const turn: LiveTurn = activeAcpTurn('hermes', origin)
    this.turns.set(id, turn)
    thread.status = 'running'; thread.lastTurn = { id: origin.messageId, status: 'running' }
    const ownServer = this.ownServerTurn(alias)
    thread.activities = markTurnActivity(thread.activities, { provider: 'hermes', turnId: origin.messageId, status: 'running', afterMessageId: origin.messageId, ...(ownServer ? { ownServer } : {}) })
    this.emit()
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt,
      ...(origin.attachments.length ? { attachments: origin.attachments.map(ref => ({ ...ref })) } : {}) })
    this.emit()
    markSendStage(command.commandId, 'written')
    const superseded = (): boolean => generation !== this.generation || this.turns.get(id) !== turn
    void connection.rpc.request('session/prompt', { sessionId: alias.hermesSessionId, prompt: [{ type: 'text', text: nativeText }, ...images] }, value => {
      if (superseded()) return
      const stop = acpPromptAnswerSchema.parse(value).stopReason
      void this.lookBeforeEnd(id, turn.places.key).then(() => {
        if (superseded() || turn.ended) return
        this.endTurn(id, stop === 'end_turn' ? 'completed' : stop === 'cancelled' ? 'interrupted' : stop === 'refusal' ? 'failed' : 'completed',
          stop === 'refusal' ? 'Hermes refused this turn. Nothing else was lost.' : undefined)
        this.emit()
      })
    }, true).catch((error: unknown) => {
      if (superseded() || turn.ended) return
      this.endTurn(id, 'failed', connection.rpc.alive ? error instanceof HermesRejected ? 'Hermes refused this message. Nothing else was lost. Check the thread’s model server, then send again.' : undefined : PROCESS_LOST, connection.rpc.alive)
      this.emit()
    })
    return this.awaitTaken(command.commandId, turn, generation)
  }
  private async answer(command: Extract<AgentHostCommand, { type: 'answer' }>, alias: Alias, connection: Connection): Promise<AgentHostResult> {
    const pending = this.pending.get(command.requestId)
    if (!pending || pending.threadId !== command.threadId) throw new Error('That Hermes request is no longer waiting.')
    if (pending.connection !== connection) return { accepted: false, uncertain: true }
    if (pending.answering) return { accepted: false, uncertain: true }
    const result = hermesAnswer(pending, command.approved, command.permissionChoice)
    pending.answering = true
    const index = this.indexOf(command.threadId, alias)
    index.answer(pending.request.id)
    try { await this.persist() } catch (error) { index.unanswer(pending.request.id); pending.answering = false; throw error }
    if (this.pending.get(command.requestId) !== pending || this.connections.get(command.threadId) !== connection) return { accepted: false, uncertain: true }
    try { await connection.rpc.reply(pending.wireId, result); this.removeRequest(command.requestId) }
    catch { pending.request.delivery = 'uncertain'; this.changed(command.threadId); this.emit(); return { accepted: false, uncertain: true } }
    const turn = this.turns.get(command.threadId)
    if (markThreadRunningAfterAnswer(this.threads.get(command.threadId), turn && !turn.ended ? turn.places.key : undefined)) this.changed(command.threadId)
    this.emit(); return { accepted: true }
  }
}
