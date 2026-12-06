import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { version as appVersion } from '../../../package.json'
import { attachmentReferences, type AgentHostSnapshot, type AgentModel, type AgentRuntimeMode } from '../../shared/agents'
import { mergeAgentActivities, type OwnServerTurn } from '../../shared/agentActivity'
import type { MediaCapture } from './threadMedia'
import type { OwnServer } from '../../shared/ownModelServers'
import { watcherProvidersInWords } from '../../shared/workerRoles'
import { AtomicJsonStore, parseEntries } from '../storage/atomicJsonStore'
import { acpAliasBaseShape, acpInitializeSchema, acpOriginSchema, acpProjectListSchema, acpPromptAnswerSchema, acpSessionIdSchema, AcpThreadIndex, activeAcpTurn, asRecord as record, settledAcpTurn, sha256Digest as digest, type AcpLiveTurn, type AcpOrigin } from './acpAdapterState'
import { AcpSessionHost } from './acpSessionHost'
import { acpImageBlocks, deliverAttachments, withAttachedFilesNote } from './attachedFiles'
import { deepseekActivities, DEEPSEEK_THINKING_ID_PREFIX } from './deepseekActivity'
import { deepseekCatalog, deepseekModelRoute, deepseekModelValue, deepseekSandboxMode, deepseekSettingsOf, DEEPSEEK_RUNTIME_MODES } from './deepseekModels'
import { deepseekAnswer, deepseekDecline, deepseekPending, type DeepSeekPending, type DeepSeekToolDetail } from './deepseekRequests'
import { compareDeepSeekVersions, deepseekEnvironment, DeepSeekRejected, DeepSeekRpc, DeepSeekUncertain, DEEPSEEK_ACP_VERSION, DEEPSEEK_CLI_VERSION,
  findDeepSeekExecutable, readDeepSeekVersion, type DeepSeekFrame } from './deepseekRpc'
import { deepseekPatch, deepseekRouteKeys } from '../ownModelServers/deepseekPatch'
import type { AgentHostCommand, AgentHostResult } from './host'
import { unreadableRequest } from './nativeRequests'
import { verifyFileMentions } from './promptFiles'
import { ProviderUnavailable } from './providerProblem'
import { markSendStage } from './sendStages'
import { settledThinking, thinkingSettledAs } from './thinkingActivity'
import { effortAfterChange, validatePromptAttachments, validateThreadOptions } from './threadOptions'
import { scopedThreadServers, type ThreadMcpServer } from './threadToolServer'
import { existingWorkingDirectory } from './threadWorktrees'
import { markThreadRunningAfterAnswer } from './postAnswerRunning'
import { markTurnActivity } from './turnActivity'
import { WatcherProfileRefusal } from './watcherProfile'
import { heldProvidersOf, type HeldProviders } from '../../shared/heldProviders'

/**
 * DeepSeek as a thread provider (ADR-0138): one `dsh --profile acp` process per thread, started in the
 * thread's folder with Sotto's own harness folder as `DSH_HOME` and a `--patch` overlay generated from the user's
 * own model servers, speaking ACP on stdio. The harness keeps the sessions and the tools, and runs only the user's
 * keyless servers in this version; Sotto keeps each thread's session ID, its settings and what it sent, by digest,
 * never by its words.
 *
 * A resumed session replays nothing, so a thread's history is Sotto's event store's and the adapter's log of what
 * the process said live, the way the other ACP adapters keep theirs. Replies and thoughts arrive as committed
 * messages; a message's identity is its turn and its place in the turn, so a thread resumed after a restart keeps
 * the messages and rows it showed.
 */

type Origin = AcpOrigin
const aliasSchema = z.object({
  deepseekSessionId: z.string().min(1).max(512).optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(DEEPSEEK_RUNTIME_MODES).default('auto-accept-edits'),
  origins: z.array(acpOriginSchema).default([]),
})
type Alias = z.infer<typeof aliasSchema>
type ThreadIndex = AcpThreadIndex<Origin, Alias>
const PROCESS_LOST = 'DeepSeek stopped before this reply finished, so it may be cut short. Send a message to carry on.'
/** What Sotto says once to a thread that comes with Auto-accept edits, whose asking stops at the sandbox boundary (ADR-0138). */
export const DEEPSEEK_ALLOW_EDITS_NOTICE = 'On DeepSeek, Auto-accept edits runs commands and network inside the workspace sandbox without asking. It asks before anything crosses that boundary.'
/** What Sotto says once to a thread that comes with Ask for approval on DeepSeek (ADR-0138). */
export const DEEPSEEK_ASK_NOTICE = 'On DeepSeek, Ask for approval denies a first attempt and the model then asks to retry it. A model that does not ask simply fails the write.'

type LiveTurn = AcpLiveTurn<Origin>
/** One thread's own harness process: its patch and client revisions, its mode, and what its session last said. */
interface Connection {
  readonly rpc: DeepSeekRpc
  readonly nonce: string
  readonly clientRevision: number
  readonly patchRevision: number
  readonly mode: AgentRuntimeMode
  closing: boolean
  /** The model and effort this process's session is on, as the harness last said. */
  model: string | undefined
  effort: string | undefined
  /** The tool calls this process has shown, by ID: a permission request names only its call, and its card is built from this. */
  tools: Map<string, DeepSeekToolDetail>
}
type Pending = DeepSeekPending & { readonly connection: Connection }

export interface DeepSeekAcpOptions {
  /** The `dsh` to start, in place of finding the user's own: a test's fake client. */
  executable?: string
  /** Extra arguments ahead of `--profile`: a test's fake client process. */
  executableArgs?: readonly string[]
  environment?: NodeJS.ProcessEnv
  /** Sotto's DeepSeek folder (ADR-0138): `<userData>/deepseek` by default. */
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

export class DeepSeekAcpHost extends AcpSessionHost<Alias, ThreadIndex, DeepSeekRpc, Connection, LiveTurn, Pending> {
  private executable: string | undefined
  private patchRevision = 0
  private patchText: string | undefined
  private patching = Promise.resolve()
  private servers: readonly OwnServer[] = []
  /** Whether the harness advertised image prompts on the current overlay: unknown until a process has started on it. */
  private harnessImages = false
  private readonly homeDirectory: string
  private readonly patchPath: string

  constructor(private readonly userDataDirectory: string, private readonly options: DeepSeekAcpOptions = {}) {
    super({
      state: { connected: false, name: 'DeepSeek', version: '', projects: [], models: [], threads: [],
        capabilities: { projects: true, threads: true, submit: true, observe: true, questions: false, permissions: true, interrupt: true, messageOrigin: true,
          reconcile: true, configureThread: true, configureThreadModel: true, skills: false, steer: false, compact: false } },
      aliasStore: new AtomicJsonStore(join(userDataDirectory, 'deepseek-threads.json'), parseEntries(aliasSchema), () => ({})),
      projectStore: new AtomicJsonStore(join(userDataDirectory, 'deepseek-projects.json'), acpProjectListSchema.parse, () => []),
      requestTimeoutMs: () => options.requestTimeoutMs,
      reaperSweepMs: options.reaperSweepMs,
      sessionIdleMs: options.sessionIdleMs,
      processLostMessage: PROCESS_LOST,
      openFailedMessage: 'A DeepSeek thread could not be opened. Your thread is kept. Reconnect DeepSeek to try again.',
    })
    this.homeDirectory = options.homeDirectory ?? join(userDataDirectory, 'deepseek')
    this.patchPath = join(this.homeDirectory, 'sotto-acp.patch.yml')
  }

  /** Sotto's DeepSeek folder, which every process runs as `DSH_HOME` (ADR-0138). */
  get folder(): string { return this.homeDirectory }
  isConnected(): boolean { return this.state.connected }
  protected sessionIdOf(alias: Alias): string | undefined { return alias.deepseekSessionId }
  protected createIndex(alias: Alias): ThreadIndex { return new AcpThreadIndex(alias) }
  protected guardSessionAccess(id: string): Promise<void> { return this.refuseWatcher(id) }
  protected declinePending(pending: Pending): unknown { return deepseekDecline(pending) }
  protected assertGeneration(generation: number): void {
    if (generation !== this.generation) throw new DeepSeekUncertain('DeepSeek’s connection changed before this could finish.')
  }

  /**
   * DeepSeek cannot host Watcher in this version: its ACP surface carries no instructions channel and its
   * sandbox asks only at its boundary, so a Watcher thread is refused before its process starts (ADR-0138).
   */
  private async refuseWatcher(id: string): Promise<void> {
    const generation = this.generation
    let profile
    try { profile = await this.launchProfiles?.profileFor(id) }
    catch (error) {
      if (generation !== this.generation) throw new DeepSeekUncertain('DeepSeek’s connection changed.')
      throw error instanceof WatcherProfileRefusal ? error : new WatcherProfileRefusal('Watcher’s saved profile could not be verified. Nothing was sent.')
    }
    if (generation !== this.generation) throw new DeepSeekUncertain('DeepSeek’s connection changed.')
    if (!profile) return
    const reason = `DeepSeek cannot host Watcher. Nothing was sent. Choose a ${watcherProvidersInWords(this.options.heldProviders ?? heldProvidersOf({}))} model for Watcher.`
    try { profile.revoke(reason) } catch { /* The refusal stands either way. */ }
    throw new WatcherProfileRefusal(reason)
  }

  /** Sotto's own tool servers for this thread, each with the thread's Bearer [REDACTED], as the other ACP adapters pass them. */
  private async toolServers(id: string): Promise<ThreadMcpServer[]> {
    if (!this.httpToolServers) return []
    const servers: ThreadMcpServer[] = []
    if (this.browserTools) servers.push(await this.browserTools.mcpServer(id))
    for (const { server } of await scopedThreadServers(this.threadTools, id)) servers.push(server)
    return servers
  }

  // ---- Processes -----------------------------------------------------------------------------------------------------

  private environment(mode: AgentRuntimeMode): NodeJS.ProcessEnv {
    return deepseekEnvironment(this.homeDirectory, deepseekSandboxMode(mode), deepseekRouteKeys(this.servers), this.options.environment)
  }
  private spawn(args: readonly string[], cwd: string, mode: AgentRuntimeMode, receive: (frame: DeepSeekFrame, rpc: DeepSeekRpc) => Promise<void> | void, lost: () => void): DeepSeekRpc {
    const rpc: DeepSeekRpc = new DeepSeekRpc(this.executable!, args, cwd, this.environment(mode), this.options.requestTimeoutMs ?? 30_000, frame => receive(frame, rpc), lost)
    this.processes.add(rpc); void rpc.closed.then(() => this.processes.delete(rpc))
    return rpc
  }
  private async handshake(rpc: DeepSeekRpc): Promise<boolean> {
    let protocol: number | undefined, images = false
    await rpc.request('initialize', { protocolVersion: DEEPSEEK_ACP_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'sotto', version: appVersion } }, value => {
      const client = acpInitializeSchema.parse(value)
      protocol = client.protocolVersion
      this.httpToolServers = client.agentCapabilities.mcpCapabilities?.http === true
      images = client.agentCapabilities.promptCapabilities?.image === true
    }, false, this.options.startTimeoutMs ?? 30_000)
    if (protocol !== DEEPSEEK_ACP_VERSION) throw new ProviderUnavailable('cannot-start', `Sotto speaks ACP ${DEEPSEEK_ACP_VERSION}, and this DeepSeek client answered ACP ${protocol}.`)
    return images
  }
  /**
   * What a process on the current overlay and client advertised decides whether any model offers images: the harness
   * takes them only when the overlay's default model declares image input, and refuses every image block otherwise.
   */
  private readHarnessImages(connection: Connection, images: boolean): void {
    if (this.stale(connection) || images === this.harnessImages) return
    this.harnessImages = images
    this.state.models = deepseekCatalog(this.servers, images)
    this.emit()
  }
  /** The overlay from the current record, written whenever it changed: a record change makes processes outdated. */
  /** One write at a time, so an older overlay never lands on disk after a newer one. */
  private writePatch(): Promise<void> {
    this.patching = this.patching.catch(() => undefined).then(async () => {
      const text = deepseekPatch(this.servers)
      if (text === this.patchText) return
      // With no keyless server left there is nothing to write, and the last overlay must not start a process again.
      if (text) await writeFile(this.patchPath, text, 'utf8')
      this.patchText = text
    })
    return this.patching
  }
  /** This thread's own process, started in the thread's permission mode with the current overlay, ready for a session. */
  private async startProcess(id: string, alias: Alias, cwd: string): Promise<Connection> {
    if (!this.executable || !this.state.connected) throw new Error('Connect DeepSeek before using its threads.')
    // The revision is read before the overlay is written, so a change during the write leaves this process outdated.
    const patchRevision = this.patchRevision
    await this.writePatch()
    if (!this.patchText) throw new Error('DeepSeek has no model server it can run. Your thread is kept. Add a server without a key under Your own model servers, then send again.')
    const connection: Connection = { rpc: undefined as unknown as DeepSeekRpc, nonce: randomUUID(), clientRevision: this.clientRevision,
      patchRevision, mode: alias.runtimeMode, closing: false, model: undefined, effort: undefined, tools: new Map() }
    const rpc = this.spawn([...(this.options.executableArgs ?? []), '--profile', 'acp', '--patch', this.patchPath], cwd, alias.runtimeMode, frame => this.frame(id, connection, frame), () => this.processLost(id, connection))
    ;(connection as { rpc: DeepSeekRpc }).rpc = rpc
    try { this.readHarnessImages(connection, await this.handshake(rpc)) }
    catch (error) { connection.closing = true; rpc.close(); throw error }
    return connection
  }

  // ---- Connecting ----------------------------------------------------------------------------------------------------

  async connect(): Promise<AgentHostSnapshot> {
    this.disconnect(); await this.closed()
    const generation = this.generation
    try {
      await mkdir(this.homeDirectory, { recursive: true })
      const executable = this.options.executable ?? await findDeepSeekExecutable(this.options.environment)
      if (!executable || !isAbsolute(executable)) throw new ProviderUnavailable('not-installed', 'Install DeepSeek, then connect it again. Your threads are kept.')
      const version = await readDeepSeekVersion(executable, this.options.environment ?? process.env, this.options.executableArgs ?? [])
      this.assertGeneration(generation)
      if (compareDeepSeekVersions(version, DEEPSEEK_CLI_VERSION) < 0) throw new ProviderUnavailable('too-old', `DeepSeek ${DEEPSEEK_CLI_VERSION} or newer is needed, and this one is ${version}. Update it, then connect again. Your threads are kept.`, version, DEEPSEEK_CLI_VERSION)
      this.servers = await this.options.servers?.() ?? []
      this.assertGeneration(generation)
      // Images wait for the harness to say it takes them, which a process started on this overlay does.
      this.harnessImages = false
      const models = deepseekCatalog(this.servers)
      if (!models.length) throw new ProviderUnavailable('signed-out', 'DeepSeek runs your own model servers, and none it can run is saved yet. Add one under Your own model servers, then connect again. Your threads are kept.', version)
      this.executable = executable
      await this.writePatch()
      const [aliases, projects] = await Promise.all([this.aliasStore.read(), this.projectStore.read()])
      this.assertGeneration(generation)
      for (const id of this.forgottenAliasIds) delete aliases[id]
      this.aliases = aliases; this.aliasesLoaded = true; this.indexes.clear(); this.state.projects = projects; this.state.models = models
      this.threads.clear(); this.threadChanges.markAll(); this.log.forgetAll()
      for (const id of Object.keys(this.aliases)) { this.thread(id); this.log.seed(id, this.history?.messageIdentities(id) ?? []) }
      this.state.connected = true; this.state.version = `${version} / ACP ${DEEPSEEK_ACP_VERSION}`
      delete this.state.error; delete this.state.problem; delete this.state.requiredVersion
      if (compareDeepSeekVersions(version, DEEPSEEK_CLI_VERSION) > 0) this.state.verifiedVersion = DEEPSEEK_CLI_VERSION
      else delete this.state.verifiedVersion
      // A thread that cannot open is that thread's error, not the provider's: the rest stay usable.
      await Promise.all([...this.observed].filter(id => this.aliases[id]?.deepseekSessionId).map(id => this.open(id).catch((error: unknown) => {
        if (generation !== this.generation) return
        this.markOpenFailed(id, error)
      })))
      this.assertGeneration(generation)
      this.reaper.start(); this.emit(); return this.current()
    } catch (error) {
      if (generation === this.generation) this.disconnect()
      if (error instanceof WatcherProfileRefusal) throw error
      const refused = error instanceof ProviderUnavailable
      const detail = refused || error instanceof DeepSeekUncertain ? error.message : error instanceof Error && /^Sotto could not read/u.test(error.message) ? error.message : ''
      const message = ['Could not connect DeepSeek.', detail, refused ? '' : 'Connect again to retry.'].filter(Boolean).join(' ')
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
      const servers = await this.options.servers?.()
      if (!servers || generation !== this.generation) return
      this.servers = servers
      this.state.models = deepseekCatalog(servers, this.harnessImages)
      // Only a new overlay outdates a process: a save that leaves it the same, such as a keyed server's, restarts nothing.
      if (deepseekPatch(servers) !== this.patchText) {
        this.patchRevision++
        for (const [id, connection] of this.connections) if (this.stale(connection)) this.outdated.add(id)
      }
      this.emit()
    })().catch(() => undefined)
  }
  /**
   * DeepSeek's client on disk was updated while Sotto stayed connected (ADR-0042, ADR-0038): find it again
   * and hold it to the floor; every new process starts from it, and each thread moves onto it as it goes idle.
   */
  async clientUpdated(): Promise<void> {
    if (!this.state.connected) return
    const generation = this.generation
    const executable = this.options.executable ?? await findDeepSeekExecutable(this.options.environment).catch(() => undefined)
    if (generation !== this.generation || !this.state.connected) return
    if (!executable) throw new Error('DeepSeek was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check DeepSeek, then connect it again.')
    let version: string
    try { version = await readDeepSeekVersion(executable, this.options.environment ?? process.env, this.options.executableArgs ?? []) }
    catch (error) {
      if (generation !== this.generation || !this.state.connected) return
      throw new Error('DeepSeek was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect DeepSeek again to try the new version.', { cause: error })
    }
    if (generation !== this.generation || !this.state.connected) return
    if (compareDeepSeekVersions(version, DEEPSEEK_CLI_VERSION) < 0) throw new Error(`DeepSeek was updated, but Sotto cannot run ${version}: ${DEEPSEEK_CLI_VERSION} or newer is needed. Threads that are working carry on and nothing was lost.`)
    this.executable = executable; this.clientRevision++
    this.state.version = `${version} / ACP ${DEEPSEEK_ACP_VERSION}`
    if (compareDeepSeekVersions(version, DEEPSEEK_CLI_VERSION) > 0) this.state.verifiedVersion = DEEPSEEK_CLI_VERSION
    else delete this.state.verifiedVersion
    for (const [id, connection] of this.connections) if (connection.clientRevision < this.clientRevision) this.outdated.add(id)
    this.emit()
  }
  /** Whether a process started before the newest client or overlay. */
  protected override stale(connection: Connection): boolean { return super.stale(connection) || connection.patchRevision < this.patchRevision }

  // ---- Sessions ------------------------------------------------------------------------------------------------------

  protected async load(id: string): Promise<Connection> {
    const generation = this.generation
    await this.refuseWatcher(id)
    this.assertGeneration(generation)
    const alias = this.aliases[id]
    if (!alias?.deepseekSessionId) throw new Error('DeepSeek did not confirm this thread’s session. Your thread is kept. Start a new thread to carry on.')
    const cwd = await existingWorkingDirectory(alias.cwd)
    this.assertGeneration(generation)
    const connection = await this.startProcess(id, alias, cwd)
    if (generation !== this.generation) { this.close(connection); throw new DeepSeekUncertain('DeepSeek’s connection changed while the thread was opening.') }
    this.connections.set(id, connection)
    if (this.stale(connection)) this.outdated.add(id)
    try {
      const mcpServers = await this.toolServers(id)
      this.assertGeneration(generation)
      // A resumed session replays nothing (ADR-0138): the thread's history stays Sotto's, and the session continues.
      await connection.rpc.request('session/resume', { sessionId: alias.deepseekSessionId, cwd: alias.cwd, mcpServers }, value => { this.readSettings(connection, value) })
      if (generation !== this.generation || this.connections.get(id) !== connection) throw new DeepSeekUncertain('DeepSeek’s connection changed while the thread was opening.')
      await this.applySettings(alias, connection)
      this.log.pin(id); this.reaper.touch(id)
      const thread = this.thread(id)
      if (!this.turns.get(id) || this.turns.get(id)!.ended) thread.status = 'idle'
      return connection
    } catch (error) {
      if (this.connections.get(id) === connection) this.connections.delete(id)
      this.close(connection)
      if (error instanceof DeepSeekRejected) throw new Error('DeepSeek could not open this thread’s saved session. Your Sotto history is kept. Start a new thread to carry on; Sotto will not resend earlier work.', { cause: error })
      throw error
    }
  }

  // ---- What the harness says -------------------------------------------------------------------------------------------

  /** The model and effort a session answer names, as the harness last said them. */
  private readSettings(connection: Connection, value: unknown): void {
    const settings = deepseekSettingsOf(value)
    if (settings.model !== undefined) connection.model = settings.model
    connection.effort = settings.effort
  }
  /** Every frame from one thread's process. A request is answered on the process that asked, never another. */
  private frame(id: string, connection: Connection, frame: DeepSeekFrame): void {
    const alias = this.aliases[id]
    if (!alias || connection.closing) return
    const params = record(frame.params)
    if (frame.method === 'session/update') {
      if (!params || (alias.deepseekSessionId && params.sessionId !== alias.deepseekSessionId)) return
      const update = record(params.update)
      if (!update || this.connections.get(id) !== connection) return
      this.liveUpdate(id, alias, update)
      return
    }
    if (!frame.method || frame.id === undefined) return
    if (this.connections.get(id) !== connection) { connection.rpc.refuse(frame.id); return }
    this.taken(id)
    const toolCallId = typeof record(params?.toolCall)?.toolCallId === 'string' ? record(params?.toolCall)!.toolCallId as string : undefined
    const asked = deepseekPending(frame.id, frame.method, frame.params, id, toolCallId ? connection.tools.get(toolCallId) : undefined)
    if (!asked) {
      connection.rpc.refuse(frame.id)
      const notice = unreadableRequest('DeepSeek'); const thread = this.thread(id)
      thread.requestNotice = notice; this.state.error = notice; this.emit()
      return
    }
    if (alias.deepseekSessionId && params?.sessionId !== alias.deepseekSessionId) { connection.rpc.refuse(frame.id); return }
    const requestId = `deepseek-request-${digest(JSON.stringify([id, connection.nonce, frame.id]))}`
    const pending: Pending = { ...asked, request: { ...asked.request, id: requestId }, connection }
    if (this.pending.has(requestId)) return
    if (this.indexOf(id, alias).wasAnswered(requestId)) { void connection.rpc.reply(frame.id, deepseekDecline(pending)).catch(() => undefined); return }
    if (this.pending.size >= 128) { void connection.rpc.reply(frame.id, deepseekDecline(pending)).catch(() => undefined); return }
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
      if (connection) this.readSettings(connection, update)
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
      if (turn?.origin && !turn.ended && digest(words) === turn.origin.digest) { this.taken(id); return }
      // Something typed into this session elsewhere starts a turn of its own.
      const index = alias.turns; alias.turns++
      void this.persist().catch(() => undefined)
      const key = `deepseek-user-${index}-${digest(words).slice(0, 16)}`
      this.log.add(id, { id: key, role: 'user', text: words, createdAt: new Date().toISOString() })
      // A turn still running keeps its place, so its prompt's answer still ends it.
      if (!turn || turn.ended) this.turns.set(id, settledAcpTurn('deepseek', key))
      this.emit()
      return
    }
    this.taken(id)
    let turn = this.turns.get(id)
    if (!turn) {
      turn = settledAcpTurn('deepseek', this.log.lastUserMessageId(id) ?? 'deepseek-history')
      this.turns.set(id, turn)
    }
    const thread = this.thread(id)
    if (kind === 'agent_message_chunk') {
      if (words === undefined) return
      const reply = turn.places.reply()
      if (reply.opened || !this.log.has(id, reply.id)) {
        this.log.add(id, { id: reply.id, role: 'assistant', text: words, createdAt: new Date().toISOString(), turnMessageId: turn.places.key })
        const settled = settledThinking(DEEPSEEK_THINKING_ID_PREFIX, thread.activities ?? [], 'completed', true)
        if (settled.length) thread.activities = mergeAgentActivities(thread.activities, settled)
        this.emit()
      } else { this.log.appendText(id, reply.id, words); this.emit(true) }
      return
    }
    const key = kind === 'agent_thought_chunk' ? turn.places.thought()
      : typeof update.toolCallId === 'string' && (kind === 'tool_call' || kind === 'tool_call_update') ? turn.places.tool(update.toolCallId, kind === 'tool_call') : undefined
    const rows = deepseekActivities(update, { turnId: turn.places.key, afterMessageId: this.log.lastMessageId(id), cwd: alias.cwd, key }, thread.activities, true, this.options.captureMedia)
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
    const thoughts = settledThinking(DEEPSEEK_THINKING_ID_PREFIX, thread.activities ?? [], thinkingSettledAs(status), true)
    const settled = thoughts.length ? mergeAgentActivities(thread.activities, thoughts) : thread.activities
    const closed = settled?.map(row => row.status === 'running' && row.kind !== 'turn' && row.kind !== 'plan' && row.turnId === turn.places.key
      ? { ...row, status: status === 'completed' ? 'completed' as const : status === 'interrupted' ? 'interrupted' as const : 'unknown' as const } : row)
    thread.activities = markTurnActivity(closed, { provider: 'deepseek', turnId: turn.places.key, status, ...(error ? { error } : {}) })
    this.changed(id)
    this.reaper.touch(id)
  }
  /** The thread's own server as its turn record names it (ADR-0124): every DeepSeek turn runs on one. */
  private ownServerTurn(alias: Alias): OwnServerTurn | undefined {
    const route = deepseekModelRoute(alias.modelId)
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
      catch (error) { if (error instanceof DeepSeekUncertain) return { accepted: false, uncertain: true }; throw error }
      this.assertGeneration(generation)
    }
    if (command.type === 'steer') throw new Error('DeepSeek takes no message while it works. Queue this follow-up instead.')
    if (command.type === 'compact-thread') throw new Error('DeepSeek cannot compact a thread.')
    if (!this.state.connected) throw new Error('Connect DeepSeek before managing threads.')
    if (command.type !== 'send' && command.type !== 'create-thread') return this.run(command, generation, watcherGuard)
    if (this.dispatching.has(command.threadId)) throw new Error('DeepSeek is already receiving work for this thread. Wait for its delivery result.')
    this.dispatching.add(command.threadId)
    try { return await this.run(command, generation, watcherGuard) } finally { this.dispatching.delete(command.threadId); this.stopOutdated() }
  }
  private async run(command: AgentHostCommand, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    try {
      if (command.type === 'create-project') return await this.createProject(command)
      if (command.type === 'create-thread') return await this.create(command, generation, watcherGuard)
      if (command.type === 'configure-thread') return await this.configure(command, generation, watcherGuard)
      const id = command.threadId, alias = this.aliases[id]
      if (!alias?.deepseekSessionId) throw new Error('DeepSeek did not confirm this thread’s session. Your thread is kept. Do not repeat its creation automatically.')
      if (command.type === 'interrupt') return await this.interrupt(id, alias, watcherGuard)
      const connection = await this.open(id)
      if (generation !== this.generation || this.connections.get(id) !== connection) throw new DeepSeekUncertain('DeepSeek’s connection changed.')
      this.reaper.touch(id)
      if (command.type === 'send') return await this.send(command, alias, connection, generation, watcherGuard)
      if (command.type === 'answer') return await this.answer(command, alias, connection)
      throw new Error('DeepSeek does not take that action.')
    } catch (error) {
      if (error instanceof DeepSeekUncertain) return { accepted: false, uncertain: true }
      throw error
    }
  }
  private runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): AgentRuntimeMode {
    const mode = command.runtimeMode ?? 'auto-accept-edits'
    if (!DEEPSEEK_RUNTIME_MODES.includes(mode)) throw new Error('That permission mode is not supported by this provider.')
    return mode
  }
  private async create(command: Extract<AgentHostCommand, { type: 'create-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const saved = this.aliases[command.threadId]
    if (saved) return saved.deepseekSessionId ? { accepted: true } : { accepted: false, uncertain: true }
    const runtimeMode = this.runtimeModeOf(command)
    validateThreadOptions(this.state, { ...command, runtimeMode })
    const project = this.state.projects.find(item => item.id === command.projectId)
    if (!project) throw new Error('Choose a DeepSeek project first.')
    // A create that names no effort starts on the model's default and says so, so the chip names the effort it runs at.
    const reasoningEffort = command.reasoningEffort ?? this.model(command.modelId)?.defaultReasoningEffort
    const alias: Alias = { projectId: project.id, cwd: await existingWorkingDirectory(command.workingDirectory ?? project.path), title: command.title, createdAt: new Date().toISOString(),
      modelId: command.modelId, ...(reasoningEffort ? { reasoningEffort } : {}), runtimeMode, turns: 0, origins: [], answeredRequestIds: [] }
    this.assertGeneration(generation)
    const connection = await this.startProcess(command.threadId, alias, alias.cwd)
    if (generation !== this.generation) { this.close(connection); throw new DeepSeekUncertain('DeepSeek’s connection changed.') }
    // The process is the thread's from here, so what it says while its session is made reaches the thread.
    this.connections.set(command.threadId, connection)
    if (this.stale(connection)) this.outdated.add(command.threadId)
    try {
      this.aliases[command.threadId] = alias; await this.persist()
      const mcpServers = await this.toolServers(command.threadId)
      this.assertGeneration(generation)
      watcherGuard?.()
      await connection.rpc.request('session/new', { cwd: alias.cwd, mcpServers }, async value => {
        alias.deepseekSessionId = acpSessionIdSchema.parse(value).sessionId; this.readSettings(connection, value); await this.persist()
      })
      this.assertGeneration(generation)
      await this.applySettings(alias, connection)
    } catch (error) {
      if (this.connections.get(command.threadId) === connection) this.connections.delete(command.threadId)
      this.close(connection)
      if (this.aliases[command.threadId] === alias && alias.deepseekSessionId) this.thread(command.threadId).status = 'error'
      throw error
    }
    const thread = this.thread(command.threadId)
    thread.status = 'idle'; thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort
    thread.requestNotice = alias.runtimeMode === 'auto-accept-edits' ? DEEPSEEK_ALLOW_EDITS_NOTICE : alias.runtimeMode === 'approval-required' ? DEEPSEEK_ASK_NOTICE : thread.requestNotice
    this.loaded.add(command.threadId); this.log.pin(command.threadId); this.reaper.touch(command.threadId)
    this.emit(); return { accepted: true }
  }
  private model(modelId: string): AgentModel | undefined { return this.state.models.find(model => model.id === modelId) }
  /** Put the session on the thread's model and effort before a prompt that needs them, read back from the answer. */
  private async applySettings(alias: Alias, connection: Connection): Promise<void> {
    const value = deepseekModelValue(alias.modelId)
    if (value === undefined) throw new Error('This thread’s model is not one of your own model servers. Choose a model your servers offer, then send.')
    if (connection.model !== alias.modelId) {
      await connection.rpc.request('session/set_config_option', { sessionId: alias.deepseekSessionId, configId: 'model', value }, result => { this.readSettings(connection, result) })
      if (connection.model !== alias.modelId) throw new Error('DeepSeek did not confirm this thread’s model. Your thread and draft are kept. Choose the model again, then send.')
    }
    const efforts = this.model(alias.modelId)?.reasoningEfforts
    if (efforts?.length && alias.reasoningEffort && connection.effort !== alias.reasoningEffort) {
      await connection.rpc.request('session/set_config_option', { sessionId: alias.deepseekSessionId, configId: 'reasoning_effort', value: alias.reasoningEffort }, result => { this.readSettings(connection, result) })
      if (connection.effort !== alias.reasoningEffort) throw new Error('DeepSeek did not confirm this thread’s effort. Your thread and draft are kept. Choose the effort again, then send.')
    }
  }
  private async configure(command: Extract<AgentHostCommand, { type: 'configure-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId, alias = this.aliases[id]
    if (!alias?.deepseekSessionId) throw new Error('DeepSeek did not confirm this thread’s session. Your thread is kept.')
    if (command.providerMode !== undefined) throw new Error('That permission mode is not supported by this provider.')
    const runtimeMode = command.runtimeMode === undefined ? undefined : this.runtimeModeOf(command)
    const modelId = command.modelId ?? alias.modelId
    const reasoningEffort = effortAfterChange(this.state, command, alias.reasoningEffort)
    validateThreadOptions(this.state, { modelId, ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}), ...(runtimeMode ? { runtimeMode } : {}) }, alias.modelId)
    const thread = this.thread(id)
    const modeChanges = runtimeMode !== undefined && runtimeMode !== alias.runtimeMode
    watcherGuard?.()
    if (modeChanges) { await this.loading.get(id)?.catch(() => undefined); await this.stopping.get(id); this.assertGeneration(generation) }
    // A process takes its sandbox when it starts, so a new mode means a new process, once the thread is quiet.
    if (modeChanges && this.busy(id)) throw new Error('DeepSeek is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.')
    const settingsChange = modelId !== alias.modelId || reasoningEffort !== alias.reasoningEffort
    watcherGuard?.()
    alias.modelId = modelId
    if (reasoningEffort) alias.reasoningEffort = reasoningEffort; else delete alias.reasoningEffort
    if (runtimeMode) alias.runtimeMode = runtimeMode
    await this.persist()
    this.assertGeneration(generation)
    thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort; else delete thread.reasoningEffort
    if (command.runtimeMode === 'auto-accept-edits') thread.requestNotice = DEEPSEEK_ALLOW_EDITS_NOTICE
    if (command.runtimeMode === 'approval-required') thread.requestNotice = DEEPSEEK_ASK_NOTICE
    this.changed(id)
    if (modeChanges && this.connections.has(id)) {
      await this.stopSession(id)
      this.assertGeneration(generation)
      if (this.observed.has(id)) void this.open(id).catch((error: unknown) => { if (generation === this.generation) this.markOpenFailed(id, error) })
    } else if (settingsChange) {
      // Model and effort reach the running session in place, before its next prompt, and are read back now.
      const connection = this.connections.get(id)
      if (connection && !this.busy(id)) await this.applySettings(alias, connection)
    }
    this.emit()
    return { accepted: true, snapshot: this.current(command.historyFromEvents) }
  }
  private async send(command: Extract<AgentHostCommand, { type: 'send' }>, alias: Alias, connection: Connection, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId
    const current = (): void => {
      if (generation !== this.generation || this.connections.get(id) !== connection || !this.state.connected) throw new DeepSeekUncertain('DeepSeek’s connection changed. Delivery has not been confirmed.')
    }
    const index = this.indexOf(id, alias)
    const previous = index.sent(command.commandId, command.messageId)
    if (previous) {
      if (previous.messageId !== command.messageId || previous.commandId !== command.commandId) throw new Error('This DeepSeek message identity is already in use.')
      return this.log.has(id, previous.messageId) ? { accepted: true } : { accepted: false, uncertain: true }
    }
    if (command.expectedLastUserMessageId !== undefined && (this.log.lastUserMessageId(id) ?? null) !== command.expectedLastUserMessageId) throw new Error('The latest user message changed. Review the thread before replying.')
    const running = this.turns.get(id)
    if (running && !running.ended) throw new Error('DeepSeek is still working on this thread. Queue this follow-up.')
    if (this.thread(id).requests.length) throw new Error('Answer DeepSeek’s pending request before sending another message.')
    // An image is refused here, before any bytes are read, unless the model's record and the harness both take images.
    const attachments = validatePromptAttachments(this.state, alias.modelId, command.attachments, { workingDirectory: alias.cwd })
    verifyFileMentions(command.text, command.files)
    if (command.skills?.length) throw new Error('DeepSeek takes no skills from the composer in this version.')
    // Images go as ACP image blocks after the words; files that are not images are saved into the thread's folder and
    // named in a note after the words (ADR-0131).
    const delivered = await deliverAttachments(alias.cwd, attachments)
    const nativeText = withAttachedFilesNote(command.text, delivered.note)
    const images = await acpImageBlocks(delivered.images)
    await this.applySettings(alias, connection)
    current()
    const origin: Origin = { messageId: command.messageId, commandId: command.commandId, digest: digest(nativeText), createdAt: new Date().toISOString(), turn: alias.turns,
      attachments: attachmentReferences(attachments) }
    index.add(origin); alias.turns++
    // A record that cannot be written takes the origin back out, so the same command can be sent again.
    try { await this.persist() } catch (error) { index.remove(origin); alias.turns--; throw error }
    current()
    try { watcherGuard?.() } catch (error) { index.remove(origin); alias.turns--; await this.persist(); throw error }
    const thread = this.thread(id)
    delete thread.requestNotice
    const turn: LiveTurn = activeAcpTurn('deepseek', origin)
    this.turns.set(id, turn)
    thread.status = 'running'; thread.lastTurn = { id: origin.messageId, status: 'running' }
    const ownServer = this.ownServerTurn(alias)
    thread.activities = markTurnActivity(thread.activities, { provider: 'deepseek', turnId: origin.messageId, status: 'running', afterMessageId: origin.messageId, ...(ownServer ? { ownServer } : {}) })
    this.emit()
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt,
      ...(origin.attachments.length ? { attachments: origin.attachments.map(ref => ({ ...ref })) } : {}) })
    this.emit()
    markSendStage(command.commandId, 'written')
    const superseded = (): boolean => generation !== this.generation || this.turns.get(id) !== turn
    void connection.rpc.request('session/prompt', { sessionId: alias.deepseekSessionId, prompt: [{ type: 'text', text: nativeText }, ...images] }, value => {
      if (superseded()) return
      const stop = acpPromptAnswerSchema.parse(value).stopReason
      this.endTurn(id, stop === 'end_turn' ? 'completed' : stop === 'cancelled' ? 'interrupted' : stop === 'refusal' ? 'failed' : 'completed',
        stop === 'refusal' ? 'DeepSeek refused this turn. Nothing else was lost.' : undefined)
      this.emit()
    }, true).catch((error: unknown) => {
      if (superseded() || turn.ended) return
      this.endTurn(id, 'failed', connection.rpc.alive ? error instanceof DeepSeekRejected ? 'DeepSeek refused this message. Nothing else was lost. Check the thread’s model server, then send again.' : undefined : PROCESS_LOST, connection.rpc.alive)
      this.emit()
    })
    return this.awaitTaken(command.commandId, turn, generation)
  }
  private async answer(command: Extract<AgentHostCommand, { type: 'answer' }>, alias: Alias, connection: Connection): Promise<AgentHostResult> {
    const pending = this.pending.get(command.requestId)
    if (!pending || pending.threadId !== command.threadId) throw new Error('That DeepSeek request is no longer waiting.')
    if (pending.connection !== connection) return { accepted: false, uncertain: true }
    if (pending.answering) return { accepted: false, uncertain: true }
    const result = deepseekAnswer(pending, command.approved, command.permissionChoice)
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
