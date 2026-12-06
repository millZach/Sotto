import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { AgentHostSnapshot, AgentModel, AgentRuntimeMode, AgentThread } from '../../shared/agents'
import type { AgentActivity } from '../../shared/agentActivity'
import type { HeldProviders } from '../../shared/heldProviders'
import type { OwnServer } from '../../shared/ownModelServers'
import { deepseekPatch, deepseekRouteKeys } from '../ownModelServers/deepseekPatch'
import { AtomicJsonStore, parseEntries } from '../storage/atomicJsonStore'
import { acpAliasBaseShape, acpOriginSchema, acpProjectListSchema, AcpThreadIndex, type AcpOrigin } from './acpAdapterState'
import { deepseekActivities, DEEPSEEK_THINKING_ID_PREFIX } from './deepseekActivity'
import { deepseekCatalog, deepseekModelRoute, deepseekModelValue, deepseekSandboxMode, deepseekSettingsOf, DEEPSEEK_RUNTIME_MODES } from './deepseekModels'
import {
  compareDeepSeekVersions,
  deepseekEnvironment,
  DeepSeekRejected,
  DeepSeekRpc,
  DeepSeekUncertain,
  DEEPSEEK_ACP_VERSION,
  DEEPSEEK_CLI_VERSION,
  findDeepSeekExecutable,
  readDeepSeekVersion,
  type DeepSeekFrame,
} from './deepseekRpc'
import type { AgentHostCommand } from './host'
import { OwnServerAcpHost, type OwnServerAcpActivityContext, type OwnServerAcpConnection } from './ownServerAcpHost'
import { ProviderUnavailable } from './providerProblem'
import type { MediaCapture } from './threadMedia'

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

const aliasSchema = z.object({
  deepseekSessionId: z.string().min(1).max(512).optional(),
  ...acpAliasBaseShape,
  runtimeMode: z.enum(DEEPSEEK_RUNTIME_MODES).default('auto-accept-edits'),
  origins: z.array(acpOriginSchema).default([]),
})
type Alias = z.infer<typeof aliasSchema>
type ThreadIndex = AcpThreadIndex<AcpOrigin, Alias>
const PROCESS_LOST = 'DeepSeek stopped before this reply finished, so it may be cut short. Send a message to carry on.'
/** What Sotto says once to a thread that comes with Auto-accept edits, whose asking stops at the sandbox boundary (ADR-0138). */
export const DEEPSEEK_ALLOW_EDITS_NOTICE = 'On DeepSeek, Auto-accept edits runs commands and network inside the workspace sandbox without asking. It asks before anything crosses that boundary.'
/** What Sotto says once to a thread that comes with Ask for approval on DeepSeek (ADR-0138). */
export const DEEPSEEK_ASK_NOTICE = 'On DeepSeek, Ask for approval denies a first attempt and the model then asks to retry it. A model that does not ask simply fails the write.'

type Connection = OwnServerAcpConnection<DeepSeekRpc>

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

export class DeepSeekAcpHost extends OwnServerAcpHost<Alias, ThreadIndex, DeepSeekRpc, Connection> {
  private readonly patchPath: string

  constructor(private readonly userDataDirectory: string, private readonly options: DeepSeekAcpOptions = {}) {
    const homeDirectory = options.homeDirectory ?? join(userDataDirectory, 'deepseek')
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
      providerId: 'deepseek',
      acpVersion: DEEPSEEK_ACP_VERSION,
      cliVersion: DEEPSEEK_CLI_VERSION,
      thinkingPrefix: DEEPSEEK_THINKING_ID_PREFIX,
      defaultRuntimeMode: 'auto-accept-edits',
      supportedRuntimeModes: DEEPSEEK_RUNTIME_MODES,
      sandboxPermissionBoundary: true,
      heldProviders: options.heldProviders,
      startTimeoutMs: options.startTimeoutMs,
      captureMedia: options.captureMedia,
      homeDirectory,
      tooOldUpdateMessage: version => `DeepSeek was updated, but Sotto cannot run ${version}: ${DEEPSEEK_CLI_VERSION} or newer is needed. Threads that are working carry on and nothing was lost.`,
      isUncertain: error => error instanceof DeepSeekUncertain,
      isRejected: error => error instanceof DeepSeekRejected,
      createUncertain: message => new DeepSeekUncertain(message),
    })
    this.patchPath = join(this.homeDirectory, 'sotto-acp.patch.yml')
  }

  protected sessionIdOf(alias: Alias): string | undefined { return alias.deepseekSessionId }
  protected setSessionId(alias: Alias, sessionId: string): void { alias.deepseekSessionId = sessionId }
  protected createIndex(alias: Alias): ThreadIndex { return new AcpThreadIndex(alias) }
  protected buildCatalog(servers: readonly OwnServer[], images: boolean): AgentModel[] { return deepseekCatalog(servers, images) }
  protected readOwnServers(): Promise<readonly OwnServer[] | undefined> { return this.options.servers ? this.options.servers() : Promise.resolve(undefined) }
  protected overlayFingerprint(servers: readonly OwnServer[]): string | undefined { return deepseekPatch(servers) }
  protected findExecutable(): Promise<string | undefined> { return this.options.executable ? Promise.resolve(this.options.executable) : findDeepSeekExecutable(this.options.environment) }
  protected readVersion(executable: string): Promise<string> { return readDeepSeekVersion(executable, this.options.environment ?? process.env, this.options.executableArgs ?? []) }
  protected compareVersions(a: string, b: string): number { return compareDeepSeekVersions(a, b) }
  protected buildActivities(update: Record<string, unknown>, context: OwnServerAcpActivityContext, existing: readonly AgentActivity[] | undefined): AgentActivity[] {
    return deepseekActivities(update, context, existing, true, this.own.captureMedia)
  }
  protected modelRoute(modelId: string): { readonly serverId: string; readonly model: string } | undefined { return deepseekModelRoute(modelId) }

  // ---- Processes -----------------------------------------------------------------------------------------------------

  private environment(mode: AgentRuntimeMode): NodeJS.ProcessEnv {
    return deepseekEnvironment(this.homeDirectory, deepseekSandboxMode(mode), deepseekRouteKeys(this.servers), this.options.environment)
  }
  private spawn(args: readonly string[], cwd: string, mode: AgentRuntimeMode, receive: (frame: DeepSeekFrame, rpc: DeepSeekRpc) => Promise<void> | void, lost: () => void): DeepSeekRpc {
    const rpc: DeepSeekRpc = new DeepSeekRpc(this.executable!, args, cwd, this.environment(mode), this.options.requestTimeoutMs ?? 30_000, frame => receive(frame, rpc), lost)
    this.processes.add(rpc); void rpc.closed.then(() => this.processes.delete(rpc))
    return rpc
  }
  /** The overlay from the current record, written whenever it changed: one write at a time, so an older overlay never lands on disk after a newer one. */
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
  protected async startProcess(id: string, alias: Alias, cwd: string): Promise<Connection> {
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

  // ---- Connecting & settings -----------------------------------------------------------------------------------------

  async connect(): Promise<AgentHostSnapshot> {
    this.disconnect(); await this.closed()
    const generation = this.generation
    try {
      await mkdir(this.homeDirectory, { recursive: true })
      const executable = this.options.executable ?? await findDeepSeekExecutable(this.options.environment)
      if (!executable || !isAbsolute(executable)) throw new ProviderUnavailable('not-installed', 'Install DeepSeek, then connect it again. Your threads are kept.')
      const version = await this.readVersion(executable)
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
      return await this.finishConnect(generation, version, models)
    } catch (error) {
      this.handleConnectError(generation, error)
    }
  }

  /** The model and effort a session answer names, as the harness last said them. */
  protected readSettings(connection: Connection, value: unknown): void {
    const settings = deepseekSettingsOf(value)
    if (settings.model !== undefined) connection.model = settings.model
    connection.effort = settings.effort
  }
  /** Put the session on the thread's model and effort before a prompt that needs them, read back from the answer. */
  protected async applySettings(alias: Alias, connection: Connection): Promise<void> {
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
  protected override onThreadCreated(thread: AgentThread, alias: Alias): void {
    thread.requestNotice = alias.runtimeMode === 'auto-accept-edits' ? DEEPSEEK_ALLOW_EDITS_NOTICE : alias.runtimeMode === 'approval-required' ? DEEPSEEK_ASK_NOTICE : thread.requestNotice
  }
  protected override onThreadConfigured(thread: AgentThread, command: Extract<AgentHostCommand, { type: 'configure-thread' }>): void {
    if (command.runtimeMode === 'auto-accept-edits') thread.requestNotice = DEEPSEEK_ALLOW_EDITS_NOTICE
    if (command.runtimeMode === 'approval-required') thread.requestNotice = DEEPSEEK_ASK_NOTICE
  }
  protected override beforeDeliverAttachments(command: Extract<AgentHostCommand, { type: 'send' }>): void {
    if (command.skills?.length) throw new Error('DeepSeek takes no skills from the composer in this version.')
  }
}
