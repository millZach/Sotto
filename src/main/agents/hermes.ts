import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentModel } from '../../shared/agents'
import type { AgentActivity } from '../../shared/agentActivity'
import type { AgentSkillCatalog } from '../../shared/agentSkills'
import type { HeldProviders } from '../../shared/heldProviders'
import type { OwnServer } from '../../shared/ownModelServers'
import { nearestModelEffort } from '../../shared/reasoningEfforts'
import { AtomicJsonStore, parseEntries } from '../storage/atomicJsonStore'
import {
  acpAliasBaseShape,
  acpOriginSchema,
  acpProjectListSchema,
  acpSessionIdSchema,
  asRecord as record,
  DigestAcpThreadIndex,
  sha256Digest as digest,
  type AcpLiveTurn,
  type AcpOrigin,
} from './acpAdapterState'
import { withAttachedFilesNote } from './attachedFiles'
import { BackgroundCommandWatch, hermesBackgroundCommand } from './backgroundCommandWatch'
import { childProcesses } from './detachedRunScan'
import { hermesActivities, HERMES_THINKING_ID_PREFIX } from './hermesActivity'
import { hermesCatalog, hermesEffortValue, hermesHasEffort, hermesModelRoute, hermesModelValue, hermesSettingsOf, isHermesChatGptModel, HERMES_CHATGPT_SOURCE, HERMES_RUNTIME_MODES } from './hermesModels'
import {
  compareHermesVersions,
  findHermesExecutable,
  hermesAcpCommand,
  HermesRejected,
  HermesRpc,
  HermesUncertain,
  HERMES_ACP_VERSION,
  HERMES_CLI_VERSION,
  readHermesVersion,
  type HermesFrame,
} from './hermesRpc'
import { HermesRuntime, hermesProjectHome, hermesServers, hermesSharedSkills } from './hermesRuntime'
import { discoverHermesSkills, hermesSkillPrompt, invokedHermesSkill } from './hermesSkills'
import type { AgentHostCommand, AgentHostResult, AgentSkillScope } from './host'
import { OwnServerAcpHost, type OwnServerAcpActivityContext, type OwnServerAcpConnection } from './ownServerAcpHost'
import { verifyFileMentions } from './promptFiles'
import { ProviderUnavailable } from './providerProblem'
import { busyHolds, type SessionBusyHold } from './sessionReaper'
import type { MediaCapture } from './threadMedia'
import type { ThreadMcpServer } from './threadToolServer'

/** One managed gateway, project homes, and one ACP viewer per thread. Sotto keeps message identity
 * and history; Hermes keeps native sessions, memory and skills. Sotto runs it with Full access only. */

/** Words that open with a slash word that could name a skill: a path (`/tmp/x`) cannot, and costs no skill folder read. */
const SLASH_WORD = /^\s*\/[^\s/]+(?:\s|$)/u
const aliasSchema = z.object({
  hermesSessionId: z.string().min(1).max(512).optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(HERMES_RUNTIME_MODES).default('full-access'),
  origins: z.array(acpOriginSchema).default([]),
})
type Alias = z.infer<typeof aliasSchema>
/** Reads `hermes-threads.json`. */
export const parseHermesThreadStore = parseEntries(aliasSchema)
type ThreadIndex = DigestAcpThreadIndex<AcpOrigin, Alias>
const PROCESS_LOST = 'Hermes stopped before this reply finished, so it may be cut short. Send a message to carry on.'
const CHATGPT_SIGN_IN_REQUIRED = 'Sign in with ChatGPT for Hermes on this computer, then try again. Your thread is kept.'
/** How long a turn's end waits for a look at what it left running, at most (#2637). */
const LOOK_BEFORE_END_MS = 5_000
type LiveTurn = AcpLiveTurn<AcpOrigin>

/** One thread's own harness process: its patch and client revisions, its mode, and what its session last said. */
interface Connection extends OwnServerAcpConnection<HermesRpc> {
  replaying: boolean
  appliedEffort?: string
  supportsEffort?: boolean
}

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

export class HermesAcpHost extends OwnServerAcpHost<Alias, ThreadIndex, HermesRpc, Connection> {
  /**
   * Each thread's commands Hermes left running in the background, which it never says have ended over ACP (#2637): found
   * as its process's own children, looked for once each turn ends.
   */
  private readonly backgroundCommands = new Map<string, BackgroundCommandWatch>()
  private harnessEffort = false
  private chatGptModels: readonly string[] = []
  private readonly runtime: HermesRuntime

  constructor(private readonly userDataDirectory: string, private readonly options: HermesAcpOptions = {}) {
    const homeDirectory = options.homeDirectory ?? join(userDataDirectory, 'hermes')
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
      providerId: 'hermes',
      acpVersion: HERMES_ACP_VERSION,
      cliVersion: HERMES_CLI_VERSION,
      thinkingPrefix: HERMES_THINKING_ID_PREFIX,
      defaultRuntimeMode: 'full-access',
      supportedRuntimeModes: HERMES_RUNTIME_MODES,
      // Hermes accepts HTTP MCP despite omitting the capability in v0.23.0.
      acceptHttpToolsWithoutCapability: true,
      mergePermissionToolCall: true,
      heldProviders: options.heldProviders,
      startTimeoutMs: options.startTimeoutMs,
      captureMedia: options.captureMedia,
      homeDirectory,
      tooOldUpdateMessage: version => `Hermes was updated, but Sotto needs ${HERMES_CLI_VERSION} or later and this one is ${version}. Threads that are working carry on and nothing was lost.`,
      isUncertain: error => error instanceof HermesUncertain,
      isRejected: error => error instanceof HermesRejected,
      createUncertain: message => new HermesUncertain(message),
    })
    this.runtime = new HermesRuntime(this.homeDirectory, () => this.disconnect(), options.environment)
  }

  hasChatGptModels(): boolean { return this.chatGptModels.length > 0 }
  protected sessionIdOf(alias: Alias): string | undefined { return alias.hermesSessionId }
  protected setSessionId(alias: Alias, sessionId: string): void { alias.hermesSessionId = sessionId }
  protected createIndex(alias: Alias): ThreadIndex { return new DigestAcpThreadIndex(alias) }
  protected buildCatalog(servers: readonly OwnServer[], images: boolean): AgentModel[] { return hermesCatalog(servers, images, this.harnessEffort, this.chatGptModels) }
  protected async readOwnServers(): Promise<readonly OwnServer[] | undefined> {
    const saved = await this.options.servers?.()
    return saved ? hermesServers(saved, await this.runtime.keys.read()) : undefined
  }
  protected overlayFingerprint(servers: readonly OwnServer[]): string { return JSON.stringify(servers) }
  protected findExecutable(): Promise<string | undefined> { return this.options.executable ? Promise.resolve(this.options.executable) : findHermesExecutable(this.options.environment) }
  protected readVersion(executable: string): Promise<string> { return readHermesVersion(executable, this.runtime.env(), this.options.executableArgs ?? []) }
  protected compareVersions(a: string, b: string): number { return compareHermesVersions(a, b) }
  protected buildActivities(update: Record<string, unknown>, context: OwnServerAcpActivityContext, existing: readonly AgentActivity[] | undefined): AgentActivity[] {
    return hermesActivities(update, context, existing, true, this.own.captureMedia)
  }
  protected modelRoute(modelId: string): { readonly serverId: string; readonly model: string } | undefined { return hermesModelRoute(modelId) }
  // Background commands hold the session from the reaper, which would leave them unwatched, but nothing else (#2652).
  protected override isReaperBusy(id: string): boolean { return this.busy(id) || this.inBackground(id) }
  protected override whyReaperBusy(id: string): readonly SessionBusyHold[] { return busyHolds({ busy: this.working(id), request: this.asking(id), background: this.inBackground(id) }) }
  protected override beforeStopSession(id: string): void { this.backgroundGone(id) }
  protected override beforeProcessLost(id: string): void { this.backgroundGone(id) }
  protected override afterDisconnectEndTurns(): void { for (const id of [...this.backgroundCommands.keys()]) this.backgroundGone(id) }
  protected override afterDisconnectClose(): void { this.runtime.stop() }
  override async closed(): Promise<void> { await this.runtime.closed(); await super.closed() }
  protected override beforeSessionResume(connection: Connection): void { connection.replaying = true }
  protected override afterSessionResume(connection: Connection): void { connection.replaying = false }
  protected override isEchoedUserPrompt(id: string, alias: Alias, _turn: LiveTurn | undefined, words: string): boolean {
    void _turn
    return this.indexOf(id, alias).containsDigest(digest(words))
  }
  protected override afterEndTurn(id: string): void { this.watchBackground(id) }
  protected override handleSteer(command: Extract<AgentHostCommand, { type: 'steer' }>, generation: number): Promise<AgentHostResult> {
    return this.steer(command, generation)
  }

  // ---- Processes -----------------------------------------------------------------------------------------------------

  private spawn(executable: string, command: ReturnType<typeof hermesAcpCommand>, cwd: string, home: string, receive: (frame: HermesFrame) => void, lost: () => void): HermesRpc {
    const rpc = new HermesRpc(command.executable, command.args, cwd, this.runtime.env(home, cwd), this.options.requestTimeoutMs ?? 30_000, receive, lost, executable)
    this.processes.add(rpc); void rpc.closed.then(() => this.processes.delete(rpc))
    return rpc
  }
  /** The overlay from the current record, written whenever it changed: one write at a time, so an older overlay never lands on disk after a newer one. */
  private writePatch(): Promise<void> {
    this.patching = this.patching.catch(() => undefined).then(async () => {
      await this.runtime.writeConfig(this.homeDirectory, this.servers, undefined, this.chatGptModels[0])
      this.patchText = JSON.stringify(this.servers)
    })
    return this.patching
  }
  /** This thread's own process, started in the thread's permission mode with the current overlay, ready for a session. */
  protected async startProcess(id: string, alias: Alias, cwd: string): Promise<Connection> {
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

  // ---- Connecting & own servers --------------------------------------------------------------------------------------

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
      const version = await this.readVersion(executable)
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
      return await this.finishConnect(generation, version, models, () => {
        if (chatGptModels.length) this.state.account = HERMES_CHATGPT_SOURCE
        else delete this.state.account
      })
    } catch (error) {
      this.handleConnectError(generation, error)
    }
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

  // ---- Background commands -------------------------------------------------------------------------------------------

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

  // ---- Settings, skills, steering, and Hermes-specific prompt hooks --------------------------------------------------

  /** The model and effort a session answer names, as the harness last said them. */
  protected readSettings(connection: Connection, value: unknown): void {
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
  protected override async createSession(alias: Alias, connection: Connection, mcpServers: readonly ThreadMcpServer[], generation: number): Promise<void> {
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
  }
  /** Put the session on the thread's model and effort before a prompt that needs them, read back from the answer. */
  protected async applySettings(alias: Alias, connection: Connection, id: string): Promise<void> {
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
    const origin: AcpOrigin = { messageId: command.messageId, commandId: command.commandId, digest: digest(text), createdAt: new Date().toISOString(), turn: alias.turns, attachments: [] }
    index.add(origin)
    try { await this.persist() } catch (error) { index.remove(origin); throw error }
    this.assertGeneration(generation)
    try { await connection.rpc.request('session/prompt', { sessionId: alias.hermesSessionId, prompt: [{ type: 'text', text }] }) }
    catch (error) { if (error instanceof HermesUncertain) return { accepted: false, uncertain: true }; throw error }
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt })
    this.emit()
    return { accepted: true }
  }
  protected override async formatPromptText(
    id: string,
    alias: Alias,
    sessionId: string,
    command: Extract<AgentHostCommand, { type: 'send' }>,
    note: string,
    checkCurrent: () => void,
  ): Promise<string> {
    // A skill is read only for a message that picked one or opens with a slash, so ordinary words cost no folder read.
    const skill = command.skills?.length || SLASH_WORD.test(command.text) ? invokedHermesSkill(command.text, command.skills ?? [], await this.listThreadSkills(id)) : undefined
    const words = skill ? hermesSkillPrompt(command.text, skill, await readFile(skill.path, 'utf8').catch(() => {
      throw new Error(`Hermes’s ${skill.name} skill could not be read. Nothing was sent. Check the skill’s file, then send again.`)
    }), sessionId) : command.text
    checkCurrent()
    return `Work in this project directory: ${alias.cwd}\nUse this directory for relative file paths and command working directories.\n\n${withAttachedFilesNote(words, note)}`
  }
  protected override async guardAfterOriginPersist(
    alias: Alias,
    checkCurrent: () => void,
    watcherGuard: (() => void) | undefined,
    rollback: () => Promise<void>,
  ): Promise<void> {
    try {
      if (isHermesChatGptModel(alias.modelId)) {
        if (this.hasChatGptModels() && await this.runtime.chatGptAuthChanged()) await this.refreshChatGptModels()
        if (!this.hasChatGptModels()) throw new Error(CHATGPT_SIGN_IN_REQUIRED)
      }
      checkCurrent()
      watcherGuard?.()
    } catch (error) { await rollback(); throw error }
  }
  protected override settlePromptAnswer(id: string, turn: LiveTurn, stop: string | undefined, superseded: () => boolean): void {
    void this.lookBeforeEnd(id, turn.places.key).then(() => {
      if (superseded() || turn.ended) return
      this.finishPromptAnswer(id, stop)
    })
  }
}
