import { z } from 'zod'
import { version as appVersion } from '../../../package.json'
import { attachmentReferences, type AgentHostSnapshot, type AgentModel, type AgentRequest, type AgentRuntimeMode, type AgentThread } from '../../shared/agents'
import { mergeAgentActivities, type AgentActivity, type OwnServerTurn } from '../../shared/agentActivity'
import { heldProvidersOf, type HeldProviders } from '../../shared/heldProviders'
import type { OwnServer } from '../../shared/ownModelServers'
import { watcherProvidersInWords } from '../../shared/workerRoles'
import { acpInitializeSchema, acpPromptAnswerSchema, acpSessionIdSchema, AcpThreadIndex, activeAcpTurn, asRecord as record, settledAcpTurn, sha256Digest as digest, type AcpLiveTurn, type AcpOrigin } from './acpAdapterState'
import { AcpSessionHost, type AcpAliasRecord, type AcpPendingRequest, type AcpRpcHandle, type AcpSessionConnection, type AcpSessionHostConfig } from './acpSessionHost'
import { acpImageBlocks, deliverAttachments, withAttachedFilesNote } from './attachedFiles'
import type { AgentHostCommand, AgentHostResult } from './host'
import { permissionValue, unreadableRequest } from './nativeRequests'
import { markThreadRunningAfterAnswer } from './postAnswerRunning'
import { verifyFileMentions } from './promptFiles'
import { ProviderUnavailable } from './providerProblem'
import { cardUnderHeadline, commandCard, modelSummary, otherRequestCard } from './requestInput'
import { markSendStage } from './sendStages'
import { settledThinking, thinkingSettledAs } from './thinkingActivity'
import type { MediaCapture } from './threadMedia'
import { effortAfterChange, validatePromptAttachments, validateThreadOptions } from './threadOptions'
import { scopedThreadServers, type ThreadMcpServer } from './threadToolServer'
import { existingWorkingDirectory } from './threadWorktrees'
import { markTurnActivity } from './turnActivity'
import { WatcherProfileRefusal } from './watcherProfile'

/** What the tool update that preceded a permission request said, buffered by tool call ID. */
export interface OwnServerToolDetail { readonly title?: string | undefined; readonly rawInput?: unknown }

export const OWN_SERVER_PERMISSION = 'session/request_permission'
const REQUEST_TEXT_LIMIT = 20_000
const permissionOptionsSchema = z.array(z.object({ optionId: z.string().min(1).max(512), name: z.string().max(512),
  kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']) })).min(1).max(32)
const deepseekPermissionSchema = z.object({
  sessionId: z.string().min(1).max(512),
  toolCall: z.object({ toolCallId: z.string().min(1).max(512) }).passthrough(),
  options: permissionOptionsSchema,
})
const hermesPermissionSchema = z.object({
  sessionId: z.string().min(1).max(512),
  toolCall: z.object({ toolCallId: z.string().min(1).max(512), title: z.string().optional(), rawInput: z.unknown().optional() }).passthrough(),
  options: permissionOptionsSchema,
})
export type OwnServerPermission = z.infer<typeof deepseekPermissionSchema>
export interface OwnServerPendingBase {
  readonly wireId: string | number
  readonly threadId: string
  readonly toolCallId: string
  readonly request: AgentRequest
  readonly permission: OwnServerPermission
  answering?: boolean
}
const requestWords = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

/** Build one own-server escalation request card, or undefined for an unreadable frame. */
export function ownServerPending(
  provider: { readonly id: 'deepseek' | 'hermes'; readonly name: string; readonly mergeToolCall?: boolean; readonly sandboxBoundary?: boolean },
  wireId: string | number,
  method: string,
  params: unknown,
  threadId: string,
  detail: OwnServerToolDetail = {},
): OwnServerPendingBase | undefined {
  if (method !== OWN_SERVER_PERMISSION) return undefined
  const parsed = (provider.mergeToolCall ? hermesPermissionSchema : deepseekPermissionSchema).safeParse(params)
  if (!parsed.success) return undefined
  const permission = parsed.data
  if (provider.mergeToolCall) detail = { ...detail, ...permission.toolCall }
  const input = record(detail.rawInput)
  const command = requestWords(input?.command)
  const path = requestWords(input?.file_path) ?? requestWords(input?.filePath) ?? requestWords(input?.path)
  const boundary = provider.sandboxBoundary ? requestWords(input?.sandbox_permissions) : undefined
  const justification = requestWords(input?.justification)
  const tool = detail.title?.trim() || 'a tool'
  const headline = provider.sandboxBoundary
    ? (command ? `Run in ${boundary ?? 'a wider sandbox'}: ${command}`
      : path ? `${tool} ${path} outside the sandbox`
      : `${provider.name} asks to use ${tool} outside the sandbox.`)
    : (command ? `Run: ${command}` : path ? `${tool}: ${path}` : `${provider.name} asks to use ${tool}.`)
  // The escalation's own fields are said in words below; everything else in the input is an ordinary card's.
  const rest = input ? Object.fromEntries(Object.entries(input).filter(([name]) => name !== 'sandbox_permissions' && name !== 'justification')) : undefined
  const card = command ? commandCard(command.slice(0, REQUEST_TEXT_LIMIT), rest).context
    : rest ? cardUnderHeadline(otherRequestCard(rest, detail.title?.trim()), headline.slice(0, REQUEST_TEXT_LIMIT)) : undefined
  // The description says what a command does and the justification why it must cross. The summary takes the first it has.
  const reasonIsSummary = Boolean(command && !card?.summary && modelSummary(justification, command))
  const summary = card?.summary ?? (reasonIsSummary ? modelSummary(justification, command) : undefined)
  const detailLines = [
    ...(boundary ? [`Sandbox it asks for: ${boundary}`] : []),
    ...(justification && !reasonIsSummary ? [`The model’s reason: ${justification}`] : []),
    ...(card?.details ? [card.details] : []),
  ]
  const id = `${provider.id}-request-${JSON.stringify(wireId)}`
  return {
    wireId, threadId, toolCallId: permission.toolCall.toolCallId, permission,
    request: {
      id, kind: 'permission',
      text: headline.slice(0, REQUEST_TEXT_LIMIT),
      options: [],
      permissionChoices: permission.options.flatMap((option): NonNullable<AgentRequest['permissionChoices']> => option.kind === 'allow_once' ? [{ id: option.optionId, label: 'Allow once', kind: 'allow-once' }]
        : option.kind === 'reject_once' ? [{ id: option.optionId, label: 'Reject', kind: 'deny' }] : []),
      context: {
        toolCallId: permission.toolCall.toolCallId,
        ...(detail.title ? { toolName: detail.title.slice(0, REQUEST_TEXT_LIMIT) } : {}),
        ...card,
        ...(summary ? { summary } : {}),
        ...(detailLines.length ? { details: detailLines.join('\n').slice(0, 100_000) } : {}),
      },
    },
  }
}

/** The answer to send for the user's reply: the allow-once or reject-once choice they made, never anything wider. */
export function ownServerAnswer(providerName: string, pending: OwnServerPendingBase, approved?: boolean, permissionChoice?: string): unknown {
  if (permissionChoice) return { outcome: { outcome: 'selected', optionId: permissionValue(pending.request, permissionChoice, approved) } }
  const selected = pending.permission.options.find(option => option.kind === (approved === true ? 'allow_once' : 'reject_once'))
  if (approved === true && !selected) throw new Error(`${providerName} did not offer to allow this once. Nothing was approved.`)
  return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : { outcome: { outcome: 'cancelled' } }
}

/** What a request is answered when the user did not answer it: the thread stopped, or Sotto disconnected. It grants nothing. */
export function ownServerDecline(pending: OwnServerPendingBase): unknown {
  void pending
  return { outcome: { outcome: 'cancelled' } }
}

export interface OwnServerAcpFrame { readonly id?: string | number | undefined; readonly method?: string | undefined; readonly params?: unknown }
export interface OwnServerAcpRpc extends AcpRpcHandle {
  readonly alive: boolean
  refuse(id: string | number): void
  request(method: string, params: unknown, onResult?: (value: unknown) => Promise<void> | void, allowLate?: boolean, timeoutMs?: number): Promise<void>
}
export interface OwnServerAcpAlias extends AcpAliasRecord {
  modelId: string; runtimeMode: AgentRuntimeMode; reasoningEffort?: string | undefined
  turns: number; origins: AcpOrigin[]; answeredRequestIds: string[]
}
export interface OwnServerAcpConnection<Rpc extends OwnServerAcpRpc> extends AcpSessionConnection<Rpc> {
  readonly nonce: string; readonly patchRevision: number; readonly mode: AgentRuntimeMode
  replaying?: boolean | undefined; model: string | undefined; effort: string | undefined
  tools: Map<string, OwnServerToolDetail>
}
export interface OwnServerAcpActivityContext {
  readonly turnId: string; readonly afterMessageId: string | undefined; readonly cwd: string; readonly key: string | undefined
}
export interface OwnServerAcpHostConfig<Alias extends OwnServerAcpAlias> extends AcpSessionHostConfig<Alias> {
  readonly providerId: 'deepseek' | 'hermes'
  readonly acpVersion: number
  readonly cliVersion: string
  readonly thinkingPrefix: string
  readonly defaultRuntimeMode: AgentRuntimeMode
  readonly supportedRuntimeModes: readonly AgentRuntimeMode[]
  readonly acceptHttpToolsWithoutCapability?: boolean | undefined
  readonly mergePermissionToolCall?: boolean | undefined
  readonly sandboxPermissionBoundary?: boolean | undefined
  readonly rollbackOriginOnSendConnectionChange?: boolean | undefined
  readonly servers?: (() => Promise<readonly OwnServer[]>) | undefined
  readonly heldProviders?: HeldProviders | undefined
  readonly startTimeoutMs?: number | undefined
  readonly captureMedia?: MediaCapture | undefined
  readonly homeDirectory: string
  readonly tooOldUpdateMessage: (version: string) => string
  readonly isUncertain: (error: unknown) => boolean
  readonly isRejected: (error: unknown) => boolean
  readonly createUncertain: (message: string) => Error
}

const LIVE_CONTENT_UPDATES = new Set(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'])

/**
 * Shared base host for Sotto's own-model-server ACP harnesses (DeepSeek and Hermes). Both run one per-thread ACP
 * process against a generated config overlay, refuse Watcher profiles, stream updates and permission cards identically,
 * and share the same session lifecycle, command routing, configure, send, and answer mechanics.
 */
export abstract class OwnServerAcpHost<
  Alias extends OwnServerAcpAlias,
  Index extends AcpThreadIndex<AcpOrigin, Alias>,
  Rpc extends OwnServerAcpRpc,
  Connection extends OwnServerAcpConnection<Rpc>,
  Pending extends OwnServerPendingBase & AcpPendingRequest<Connection> = OwnServerPendingBase & { readonly connection: Connection },
> extends AcpSessionHost<Alias, Index, Rpc, Connection, AcpLiveTurn<AcpOrigin>, Pending> {
  protected executable: string | undefined
  protected patchRevision = 0
  protected patchText: string | undefined
  protected patching = Promise.resolve()
  protected servers: readonly OwnServer[] = []
  /** Whether the harness advertised image prompts on the current overlay: unknown until a process has started on it. */
  protected harnessImages = false
  protected readonly homeDirectory: string
  protected readonly own: OwnServerAcpHostConfig<Alias>

  protected constructor(config: OwnServerAcpHostConfig<Alias>) {
    super(config)
    this.own = config
    this.homeDirectory = config.homeDirectory
  }

  get folder(): string { return this.homeDirectory }
  isConnected(): boolean { return this.state.connected }

  protected abstract setSessionId(alias: Alias, sessionId: string): void
  protected abstract buildCatalog(servers: readonly OwnServer[], images: boolean): AgentModel[]
  protected abstract overlayFingerprint(servers: readonly OwnServer[]): string | undefined
  protected abstract findExecutable(): string | Promise<string | undefined>
  protected abstract readVersion(executable: string): Promise<string>
  protected abstract compareVersions(a: string, b: string): number
  protected abstract startProcess(id: string, alias: Alias, cwd: string): Promise<Connection>
  protected abstract readSettings(connection: Connection, value: unknown): void
  protected abstract applySettings(alias: Alias, connection: Connection, id: string): Promise<void>
  protected abstract buildActivities(update: Record<string, unknown>, context: OwnServerAcpActivityContext, existing: readonly AgentActivity[] | undefined): AgentActivity[]
  protected abstract modelRoute(modelId: string): { readonly serverId: string; readonly model: string } | undefined

  protected readOwnServerKeys(): Promise<Readonly<Record<string, string>>> | undefined { return undefined }
  protected mapOwnServers(saved: readonly OwnServer[], keys: Readonly<Record<string, string>> | undefined): readonly OwnServer[] {
    void keys
    return saved
  }

  protected declinePending(pending: Pending): unknown { return ownServerDecline(pending) }
  protected guardSessionAccess(id: string): Promise<void> { return this.refuseWatcher(id) }
  protected assertGeneration(generation: number): void {
    if (generation !== this.generation) throw this.own.createUncertain(`${this.state.name}’s connection changed before this could finish.`)
  }
  /** Whether a process started before the newest client or overlay. */
  protected override stale(connection: Connection): boolean {
    return super.stale(connection) || connection.patchRevision < this.patchRevision
  }

  /** Watcher is not hosted on this own-server harness, so a Watcher thread is refused before its process starts. */
  protected async refuseWatcher(id: string): Promise<void> {
    const generation = this.generation
    let profile
    try { profile = await this.launchProfiles?.profileFor(id) }
    catch (error) {
      if (generation !== this.generation) throw this.own.createUncertain(`${this.state.name}’s connection changed.`)
      throw error instanceof WatcherProfileRefusal ? error : new WatcherProfileRefusal('Watcher’s saved profile could not be verified. Nothing was sent.')
    }
    if (generation !== this.generation) throw this.own.createUncertain(`${this.state.name}’s connection changed.`)
    if (!profile) return
    const reason = `${this.state.name} cannot host Watcher. Nothing was sent. Choose a ${watcherProvidersInWords(this.own.heldProviders ?? heldProvidersOf({}))} model for Watcher.`
    try { profile.revoke(reason) } catch { /* The refusal stands either way. */ }
    throw new WatcherProfileRefusal(reason)
  }

  /** Sotto's own tool servers for this thread, each with the thread's bearer token, as the other ACP adapters pass them. */
  protected async toolServers(id: string): Promise<ThreadMcpServer[]> {
    if (!this.httpToolServers) return []
    const servers: ThreadMcpServer[] = []
    if (this.browserTools) servers.push(await this.browserTools.mcpServer(id))
    for (const { server } of await scopedThreadServers(this.threadTools, id)) servers.push(server)
    return servers
  }

  protected async handshake(rpc: Rpc): Promise<boolean> {
    let protocol: number | undefined, images = false
    await rpc.request('initialize', { protocolVersion: this.own.acpVersion, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'sotto', version: appVersion } }, value => {
      const client = acpInitializeSchema.parse(value)
      protocol = client.protocolVersion
      this.httpToolServers = this.own.acceptHttpToolsWithoutCapability ? true : client.agentCapabilities.mcpCapabilities?.http === true
      images = client.agentCapabilities.promptCapabilities?.image === true
    }, false, this.own.startTimeoutMs ?? 30_000)
    if (protocol !== this.own.acpVersion) throw new ProviderUnavailable('cannot-start', `Sotto speaks ACP ${this.own.acpVersion}, and this ${this.state.name} client answered ACP ${protocol}.`)
    return images
  }

  /** What a process on the current overlay and client advertised decides whether any model offers images. */
  protected readHarnessImages(connection: Connection, images: boolean): void {
    if (this.stale(connection) || images === this.harnessImages) return
    this.harnessImages = images
    this.state.models = this.buildCatalog(this.servers, images)
    this.emit()
  }

  // ---- Connecting & client updates -----------------------------------------------------------------------------------

  protected async runConnect(
    prepare: (generation: number) => Promise<{ readonly version: string; readonly models: AgentModel[]; readonly beforeConnected?: () => void }>,
  ): Promise<AgentHostSnapshot> {
    this.disconnect(); await this.closed()
    const generation = this.generation
    try {
      const { version, models, beforeConnected } = await prepare(generation)
      const [aliases, projects] = await Promise.all([this.aliasStore.read(), this.projectStore.read()])
      this.assertGeneration(generation)
      for (const id of this.forgottenAliasIds) delete aliases[id]
      this.aliases = aliases; this.aliasesLoaded = true; this.indexes.clear(); this.state.projects = projects; this.state.models = models
      this.threads.clear(); this.threadChanges.markAll(); this.log.forgetAll()
      for (const id of Object.keys(this.aliases)) { this.thread(id); this.log.seed(id, this.history?.messageIdentities(id) ?? []) }
      beforeConnected?.()
      this.state.connected = true; this.state.version = `${version} / ACP ${this.own.acpVersion}`
      delete this.state.error; delete this.state.problem; delete this.state.requiredVersion
      if (this.compareVersions(version, this.own.cliVersion) > 0) this.state.verifiedVersion = this.own.cliVersion
      else delete this.state.verifiedVersion
      // A thread that cannot open is that thread's error, not the provider's: the rest stay usable.
      await Promise.all([...this.observed].filter(id => { const alias = this.aliases[id]; return Boolean(alias && this.sessionIdOf(alias)) }).map(id => this.open(id).catch((error: unknown) => {
        if (generation !== this.generation) return
        this.markOpenFailed(id, error)
      })))
      this.assertGeneration(generation)
      this.reaper.start(); this.emit(); return this.current()
    } catch (error) {
      if (generation === this.generation) this.disconnect()
      if (error instanceof WatcherProfileRefusal) throw error
      const refused = error instanceof ProviderUnavailable
      const detail = refused || this.own.isUncertain(error) ? (error as Error).message : error instanceof Error && /^Sotto could not read/u.test(error.message) ? error.message : ''
      const message = [`Could not connect ${this.state.name}.`, detail, refused ? '' : 'Connect again to retry.'].filter(Boolean).join(' ')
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
      const saved = await this.own.servers?.()
      const keysPromise = saved ? this.readOwnServerKeys() : undefined
      const servers = saved ? this.mapOwnServers(saved, keysPromise ? await keysPromise : undefined) : undefined
      if (!servers || generation !== this.generation) return
      this.servers = servers
      this.state.models = this.buildCatalog(servers, this.harnessImages)
      // Only a new overlay outdates a process: a save that leaves it the same, such as a keyed server's, restarts nothing.
      if (this.overlayFingerprint(servers) !== this.patchText) {
        this.patchRevision++
        for (const [id, connection] of this.connections) if (this.stale(connection)) this.outdated.add(id)
      }
      this.emit()
    })().catch(() => undefined)
  }

  /**
   * The client on disk was updated while Sotto stayed connected (ADR-0042, ADR-0038): find it again and hold it to the
   * floor; every new process starts from it, and each thread moves onto it as it goes idle.
   */
  async clientUpdated(): Promise<void> {
    if (!this.state.connected) return
    const generation = this.generation
    const found = this.findExecutable()
    const executable = typeof found === 'string' ? found : await found.catch(() => undefined)
    if (generation !== this.generation || !this.state.connected) return
    if (!executable) throw new Error(`${this.state.name} was updated, but Sotto cannot find it now. Threads that are working carry on and nothing was lost. Check ${this.state.name}, then connect it again.`)
    let version: string
    try { version = await this.readVersion(executable) }
    catch (error) {
      if (generation !== this.generation || !this.state.connected) return
      throw new Error(`${this.state.name} was updated, but the new version did not answer. Threads that are working carry on and nothing was lost. Connect ${this.state.name} again to try the new version.`, { cause: error })
    }
    if (generation !== this.generation || !this.state.connected) return
    if (this.compareVersions(version, this.own.cliVersion) < 0) throw new Error(this.own.tooOldUpdateMessage(version))
    this.executable = executable; this.clientRevision++
    this.state.version = `${version} / ACP ${this.own.acpVersion}`
    if (this.compareVersions(version, this.own.cliVersion) > 0) this.state.verifiedVersion = this.own.cliVersion
    else delete this.state.verifiedVersion
    for (const [id, connection] of this.connections) if (connection.clientRevision < this.clientRevision) this.outdated.add(id)
    this.emit()
  }

  // ---- Sessions ------------------------------------------------------------------------------------------------------

  protected beforeSessionResume(connection: Connection): void { void connection }
  protected afterSessionResume(connection: Connection): void { void connection }

  protected async load(id: string): Promise<Connection> {
    const generation = this.generation
    await this.refuseWatcher(id)
    this.assertGeneration(generation)
    const alias = this.aliases[id]
    const sessionId = alias ? this.sessionIdOf(alias) : undefined
    if (!alias || !sessionId) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept. Start a new thread to carry on.`)
    const cwd = await existingWorkingDirectory(alias.cwd)
    this.assertGeneration(generation)
    const connection = await this.startProcess(id, alias, cwd)
    if (generation !== this.generation) { this.close(connection); throw this.own.createUncertain(`${this.state.name}’s connection changed while the thread was opening.`) }
    this.connections.set(id, connection)
    if (this.stale(connection)) this.outdated.add(id)
    try {
      const mcpServers = await this.toolServers(id)
      this.assertGeneration(generation)
      this.beforeSessionResume(connection)
      await connection.rpc.request('session/resume', { sessionId, cwd: alias.cwd, mcpServers }, value => {
        this.readSettings(connection, value); this.afterSessionResume(connection)
      })
      if (generation !== this.generation || this.connections.get(id) !== connection) throw this.own.createUncertain(`${this.state.name}’s connection changed while the thread was opening.`)
      await this.applySettings(alias, connection, id)
      this.log.pin(id); this.reaper.touch(id)
      const thread = this.thread(id)
      if (!this.turns.get(id) || this.turns.get(id)!.ended) thread.status = 'idle'
      return connection
    } catch (error) {
      if (this.connections.get(id) === connection) this.connections.delete(id)
      this.close(connection)
      if (this.own.isRejected(error)) throw new Error(`${this.state.name} could not open this thread’s saved session. Your Sotto history is kept. Start a new thread to carry on; Sotto will not resend earlier work.`, { cause: error })
      throw error
    }
  }

  // ---- What the harness says -----------------------------------------------------------------------------------------

  protected isEchoedUserPrompt(id: string, alias: Alias, turn: AcpLiveTurn<AcpOrigin> | undefined, words: string): boolean {
    void id; void alias
    return Boolean(turn?.origin && !turn.ended && digest(words) === turn.origin.digest)
  }
  protected afterEndTurn(id: string): void { void id }

  /** Every frame from one thread's process. A request is answered on the process that asked, never another. */
  protected frame(id: string, connection: Connection, frame: OwnServerAcpFrame): void {
    const alias = this.aliases[id]
    if (!alias || connection.closing) return
    const sessionId = this.sessionIdOf(alias)
    const params = record(frame.params)
    if (frame.method === 'session/update') {
      if (!params || (sessionId && params.sessionId !== sessionId)) return
      const update = record(params.update)
      if (!update || this.connections.get(id) !== connection) return
      if (connection.replaying && LIVE_CONTENT_UPDATES.has(String(update.sessionUpdate))) return
      this.liveUpdate(id, alias, update)
      return
    }
    if (!frame.method || frame.id === undefined) return
    if (this.connections.get(id) !== connection) { connection.rpc.refuse(frame.id); return }
    this.taken(id)
    const toolCallId = typeof record(params?.toolCall)?.toolCallId === 'string' ? record(params?.toolCall)!.toolCallId as string : undefined
    const asked = ownServerPending({ id: this.own.providerId, name: this.state.name, mergeToolCall: this.own.mergePermissionToolCall ?? false, sandboxBoundary: this.own.sandboxPermissionBoundary ?? false }, frame.id, frame.method, frame.params, id, toolCallId ? connection.tools.get(toolCallId) : undefined)
    if (!asked) {
      connection.rpc.refuse(frame.id)
      const notice = unreadableRequest(this.state.name); const thread = this.thread(id)
      thread.requestNotice = notice; this.state.error = notice; this.emit()
      return
    }
    if (sessionId && params?.sessionId !== sessionId) { connection.rpc.refuse(frame.id); return }
    const requestId = `${this.own.providerId}-request-${digest(JSON.stringify([id, connection.nonce, frame.id]))}`
    const pending = { ...asked, request: { ...asked.request, id: requestId }, connection } as Pending
    if (this.pending.has(requestId)) return
    if (this.indexOf(id, alias).wasAnswered(requestId)) { void connection.rpc.reply(frame.id, this.declinePending(pending)).catch(() => undefined); return }
    if (this.pending.size >= 128) { void connection.rpc.reply(frame.id, this.declinePending(pending)).catch(() => undefined); return }
    this.pending.set(requestId, pending)
    this.thread(id).requests.push(pending.request)
    this.reaper.touch(id); this.emit()
  }

  /** A live update from the thread's own stream: its reply, its work, its context, or something typed into the session elsewhere. */
  protected liveUpdate(id: string, alias: Alias, update: Record<string, unknown>): void {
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
        const thread = this.thread(id), now = new Date().toISOString()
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
    if (!LIVE_CONTENT_UPDATES.has(kind)) { this.taken(id); return }
    const content = record(update.content)
    const words = content?.type === 'text' && typeof content.text === 'string' ? content.text : undefined
    if (kind === 'user_message_chunk') {
      if (words === undefined) return
      const turn = this.turns.get(id)
      // The harness does not echo a prompt; one that comes back anyway is the prompt Sotto sent, not new input.
      if (this.isEchoedUserPrompt(id, alias, turn, words)) { this.taken(id); return }
      // Something typed into this session elsewhere starts a turn of its own.
      const index = alias.turns; alias.turns++
      void this.persist().catch(() => undefined)
      const key = `${this.own.providerId}-user-${index}-${digest(words).slice(0, 16)}`
      this.log.add(id, { id: key, role: 'user', text: words, createdAt: new Date().toISOString() })
      // A turn still running keeps its place, so its prompt's answer still ends it.
      if (!turn || turn.ended) this.turns.set(id, settledAcpTurn(this.own.providerId, key))
      this.emit()
      return
    }
    this.taken(id)
    let turn = this.turns.get(id)
    if (!turn) {
      turn = settledAcpTurn(this.own.providerId, this.log.lastUserMessageId(id) ?? `${this.own.providerId}-history`)
      this.turns.set(id, turn)
    }
    const thread = this.thread(id)
    if (kind === 'agent_message_chunk') {
      if (words === undefined) return
      const reply = turn.places.reply()
      if (reply.opened || !this.log.has(id, reply.id)) {
        this.log.add(id, { id: reply.id, role: 'assistant', text: words, createdAt: new Date().toISOString(), turnMessageId: turn.places.key })
        const settled = settledThinking(this.own.thinkingPrefix, thread.activities ?? [], 'completed', true)
        if (settled.length) thread.activities = mergeAgentActivities(thread.activities, settled)
        this.emit()
      } else { this.log.appendText(id, reply.id, words); this.emit(true) }
      return
    }
    const key = kind === 'agent_thought_chunk' ? turn.places.thought()
      : typeof update.toolCallId === 'string' && (kind === 'tool_call' || kind === 'tool_call_update') ? turn.places.tool(update.toolCallId, kind === 'tool_call') : undefined
    const rows = this.buildActivities(update, { turnId: turn.places.key, afterMessageId: this.log.lastMessageId(id), cwd: alias.cwd, key }, thread.activities)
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
    const thoughts = settledThinking(this.own.thinkingPrefix, thread.activities ?? [], thinkingSettledAs(status), true)
    const settled = thoughts.length ? mergeAgentActivities(thread.activities, thoughts) : thread.activities
    const closed = settled?.map(row => row.status === 'running' && row.kind !== 'turn' && row.kind !== 'plan' && row.turnId === turn.places.key
      ? { ...row, status: status === 'completed' ? 'completed' as const : status === 'interrupted' ? 'interrupted' as const : 'unknown' as const } : row)
    thread.activities = markTurnActivity(closed, { provider: this.own.providerId, turnId: turn.places.key, status, ...(error ? { error } : {}) })
    this.changed(id); this.reaper.touch(id); this.afterEndTurn(id)
  }

  /** The thread's own server as its turn record names it (ADR-0124). */
  protected ownServerTurn(alias: Alias): OwnServerTurn | undefined {
    const route = this.modelRoute(alias.modelId)
    const server = route ? this.servers.find(item => item.id === route.serverId) : undefined
    if (!server || !route) return undefined
    const model = server.models.find(item => item.id === route.model)?.name ?? route.model
    let host: string
    try { host = new URL(server.address).host } catch { host = server.address }
    return { name: server.name, model, host }
  }

  // ---- Commands ------------------------------------------------------------------------------------------------------

  protected handleSteer(command: Extract<AgentHostCommand, { type: 'steer' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    void command; void generation; void watcherGuard
    throw new Error(`${this.state.name} takes no message while it works. Queue this follow-up instead.`)
  }

  protected async executeGuarded(command: AgentHostCommand, watcherGuard?: () => void): Promise<AgentHostResult> {
    const generation = this.generation
    if ('threadId' in command && command.type !== 'interrupt') {
      try { await this.refuseWatcher(command.threadId) }
      catch (error) { if (this.own.isUncertain(error)) return { accepted: false, uncertain: true }; throw error }
      this.assertGeneration(generation)
    }
    if (command.type === 'steer') return this.handleSteer(command, generation, watcherGuard)
    if (command.type === 'compact-thread') throw new Error(`${this.state.name} cannot compact a thread.`)
    if (!this.state.connected) throw new Error(`Connect ${this.state.name} before managing threads.`)
    if (command.type !== 'send' && command.type !== 'create-thread') return this.run(command, generation, watcherGuard)
    if (this.dispatching.has(command.threadId)) throw new Error(`${this.state.name} is already receiving work for this thread. Wait for its delivery result.`)
    this.dispatching.add(command.threadId)
    try { return await this.run(command, generation, watcherGuard) } finally { this.dispatching.delete(command.threadId); this.stopOutdated() }
  }

  private async run(command: AgentHostCommand, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    try {
      if (command.type === 'create-project') return await this.createProject(command)
      if (command.type === 'create-thread') return await this.create(command, generation, watcherGuard)
      if (command.type === 'configure-thread') return await this.configure(command, generation, watcherGuard)
      const id = command.threadId, alias = this.aliases[id]
      if (!alias || !this.sessionIdOf(alias)) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept. Do not repeat its creation automatically.`)
      if (command.type === 'interrupt') return await this.interrupt(id, alias, watcherGuard)
      const connection = await this.open(id)
      if (generation !== this.generation || this.connections.get(id) !== connection) throw this.own.createUncertain(`${this.state.name}’s connection changed.`)
      this.reaper.touch(id)
      if (command.type === 'send') return await this.send(command, alias, connection, generation, watcherGuard)
      if (command.type === 'answer') return await this.answer(command, alias, connection)
      throw new Error(`${this.state.name} does not take that action.`)
    } catch (error) {
      if (this.own.isUncertain(error)) return { accepted: false, uncertain: true }
      throw error
    }
  }

  protected runtimeModeOf(command: { runtimeMode?: AgentRuntimeMode | undefined }): AgentRuntimeMode {
    const mode = command.runtimeMode ?? this.own.defaultRuntimeMode
    if (!this.own.supportedRuntimeModes.includes(mode)) throw new Error('That permission mode is not supported by this provider.')
    return mode
  }
  protected model(modelId: string): AgentModel | undefined { return this.state.models.find(model => model.id === modelId) }
  protected deferToolsUntilSessionLoad(alias: Alias, mcpServers: readonly ThreadMcpServer[]): boolean {
    void alias; void mcpServers
    return false
  }
  protected onThreadCreated(thread: AgentThread, alias: Alias): void { void thread; void alias }
  protected onThreadConfigured(thread: AgentThread, command: Extract<AgentHostCommand, { type: 'configure-thread' }>): void { void thread; void command }

  private async create(command: Extract<AgentHostCommand, { type: 'create-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const saved = this.aliases[command.threadId]
    if (saved) return this.sessionIdOf(saved) ? { accepted: true } : { accepted: false, uncertain: true }
    const runtimeMode = this.runtimeModeOf(command)
    validateThreadOptions(this.state, { ...command, runtimeMode })
    const project = this.state.projects.find(item => item.id === command.projectId)
    if (!project) throw new Error(`Choose a ${this.state.name} project first.`)
    // A create that names no effort starts on the model's default and says so, so the chip names the effort it runs at.
    const reasoningEffort = command.reasoningEffort ?? this.model(command.modelId)?.defaultReasoningEffort
    const alias = { projectId: project.id, cwd: await existingWorkingDirectory(command.workingDirectory ?? project.path), title: command.title, createdAt: new Date().toISOString(),
      modelId: command.modelId, ...(reasoningEffort ? { reasoningEffort } : {}), runtimeMode, turns: 0, origins: [], answeredRequestIds: [] } as unknown as Alias
    this.assertGeneration(generation)
    const connection = await this.startProcess(command.threadId, alias, alias.cwd)
    if (generation !== this.generation) { this.close(connection); throw this.own.createUncertain(`${this.state.name}’s connection changed.`) }
    // The process is the thread's from here, so what it says while its session is made reaches the thread.
    this.connections.set(command.threadId, connection)
    if (this.stale(connection)) this.outdated.add(command.threadId)
    try {
      this.aliases[command.threadId] = alias; await this.persist()
      const mcpServers = await this.toolServers(command.threadId)
      this.assertGeneration(generation)
      watcherGuard?.()
      const attachAfterCreate = this.deferToolsUntilSessionLoad(alias, mcpServers)
      await connection.rpc.request('session/new', { cwd: alias.cwd, mcpServers: attachAfterCreate ? [] : mcpServers }, async value => {
        this.setSessionId(alias, acpSessionIdSchema.parse(value).sessionId); this.readSettings(connection, value); await this.persist()
      })
      this.assertGeneration(generation)
      if (attachAfterCreate) {
        await connection.rpc.request('session/load', { sessionId: this.sessionIdOf(alias), cwd: alias.cwd, mcpServers },
          value => this.readSettings(connection, value))
        this.assertGeneration(generation)
      }
      await this.applySettings(alias, connection, command.threadId)
    } catch (error) {
      if (this.connections.get(command.threadId) === connection) this.connections.delete(command.threadId)
      this.close(connection)
      if (this.aliases[command.threadId] === alias && this.sessionIdOf(alias)) this.thread(command.threadId).status = 'error'
      throw error
    }
    const thread = this.thread(command.threadId)
    thread.status = 'idle'; thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort
    this.onThreadCreated(thread, alias)
    this.loaded.add(command.threadId); this.log.pin(command.threadId); this.reaper.touch(command.threadId)
    this.emit(); return { accepted: true }
  }

  private async configure(command: Extract<AgentHostCommand, { type: 'configure-thread' }>, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId, alias = this.aliases[id]
    if (!alias || !this.sessionIdOf(alias)) throw new Error(`${this.state.name} did not confirm this thread’s session. Your thread is kept.`)
    if (command.providerMode !== undefined) throw new Error('That permission mode is not supported by this provider.')
    const runtimeMode = command.runtimeMode === undefined ? undefined : this.runtimeModeOf(command)
    const modelId = command.modelId ?? alias.modelId
    const reasoningEffort = effortAfterChange(this.state, command, alias.reasoningEffort)
    validateThreadOptions(this.state, { modelId, ...(command.reasoningEffort !== undefined ? { reasoningEffort: command.reasoningEffort } : {}), ...(runtimeMode ? { runtimeMode } : {}) }, alias.modelId)
    const thread = this.thread(id)
    const modeChanges = runtimeMode !== undefined && runtimeMode !== alias.runtimeMode
    watcherGuard?.()
    if (modeChanges) { await this.loading.get(id)?.catch(() => undefined); await this.stopping.get(id); this.assertGeneration(generation) }
    // A process takes its sandbox/mode when it starts, so a new mode means a new process, once the thread is quiet.
    if (modeChanges && this.busy(id)) throw new Error(`${this.state.name} is working on this thread. Its permission mode is unchanged. Change it once the thread is idle.`)
    const settingsChange = modelId !== alias.modelId || reasoningEffort !== alias.reasoningEffort
    watcherGuard?.()
    alias.modelId = modelId
    if (reasoningEffort) alias.reasoningEffort = reasoningEffort; else delete alias.reasoningEffort
    if (runtimeMode) alias.runtimeMode = runtimeMode
    await this.persist()
    this.assertGeneration(generation)
    thread.modelId = alias.modelId; thread.runtimeMode = alias.runtimeMode
    if (alias.reasoningEffort) thread.reasoningEffort = alias.reasoningEffort; else delete thread.reasoningEffort
    this.onThreadConfigured(thread, command)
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

  protected beforeDeliverAttachments(command: Extract<AgentHostCommand, { type: 'send' }>): void { void command }
  protected formatPromptText(id: string, alias: Alias, sessionId: string, command: Extract<AgentHostCommand, { type: 'send' }>, note: string, checkCurrent: () => void): Promise<string> | string {
    void id; void alias; void sessionId; void checkCurrent
    return withAttachedFilesNote(command.text, note)
  }
  protected beforeSendCommit(alias: Alias): Promise<unknown> | undefined {
    void alias
    return undefined
  }
  protected assertSendReady(alias: Alias): void { void alias }
  protected settlePromptAnswer(id: string, turn: AcpLiveTurn<AcpOrigin>, stop: string | undefined, superseded: () => boolean): void {
    void turn; void superseded; this.finishPromptAnswer(id, stop)
  }
  protected finishPromptAnswer(id: string, stop: string | undefined): void {
    this.endTurn(id, stop === 'end_turn' ? 'completed' : stop === 'cancelled' ? 'interrupted' : stop === 'refusal' ? 'failed' : 'completed',
      stop === 'refusal' ? `${this.state.name} refused this turn. Nothing else was lost.` : undefined)
    this.emit()
  }

  private async send(command: Extract<AgentHostCommand, { type: 'send' }>, alias: Alias, connection: Connection, generation: number, watcherGuard?: () => void): Promise<AgentHostResult> {
    const id = command.threadId, sessionId = this.sessionIdOf(alias)!
    const current = (): void => {
      if (generation !== this.generation || this.connections.get(id) !== connection || !this.state.connected) throw this.own.createUncertain(`${this.state.name}’s connection changed. Delivery has not been confirmed.`)
    }
    const index = this.indexOf(id, alias), previous = index.sent(command.commandId, command.messageId)
    if (previous) {
      if (previous.messageId !== command.messageId || previous.commandId !== command.commandId) throw new Error(`This ${this.state.name} message identity is already in use.`)
      return this.log.has(id, previous.messageId) ? { accepted: true } : { accepted: false, uncertain: true }
    }
    if (command.expectedLastUserMessageId !== undefined && (this.log.lastUserMessageId(id) ?? null) !== command.expectedLastUserMessageId) throw new Error('The latest user message changed. Review the thread before replying.')
    const running = this.turns.get(id)
    if (running && !running.ended) throw new Error(`${this.state.name} is still working on this thread. Queue this follow-up.`)
    if (this.thread(id).requests.length) throw new Error(`Answer ${this.state.name}’s pending request before sending another message.`)
    // An image is refused here, before any bytes are read, unless the model's record and the harness both take images.
    const attachments = validatePromptAttachments(this.state, alias.modelId, command.attachments, { workingDirectory: alias.cwd })
    verifyFileMentions(command.text, command.files)
    this.beforeDeliverAttachments(command)
    // Images go as ACP image blocks after the words; files that are not images are saved into the thread's folder and
    // named in a note after the words (ADR-0131).
    const delivered = await deliverAttachments(alias.cwd, attachments)
    const formatted = this.formatPromptText(id, alias, sessionId, command, delivered.note, current)
    const nativeText = typeof formatted === 'string' ? formatted : await formatted
    const images = await acpImageBlocks(delivered.images)
    await this.applySettings(alias, connection, id)
    current()
    const origin: AcpOrigin = { messageId: command.messageId, commandId: command.commandId, digest: digest(nativeText), createdAt: new Date().toISOString(), turn: alias.turns,
      attachments: attachmentReferences(attachments) }
    index.add(origin); alias.turns++
    // A record that cannot be written takes the origin back out, so the same command can be sent again.
    try { await this.persist() } catch (error) { index.remove(origin); alias.turns--; throw error }
    const preCommit = this.beforeSendCommit(alias)
    if (preCommit) {
      try {
        await preCommit
        this.assertSendReady(alias)
        current()
        watcherGuard?.()
      } catch (error) { index.remove(origin); alias.turns--; await this.persist(); throw error }
    } else if (this.own.rollbackOriginOnSendConnectionChange) {
      try {
        this.assertSendReady(alias)
        current()
        watcherGuard?.()
      } catch (error) { index.remove(origin); alias.turns--; await this.persist(); throw error }
    } else {
      this.assertSendReady(alias)
      current()
      try { watcherGuard?.() } catch (error) { index.remove(origin); alias.turns--; await this.persist(); throw error }
    }
    const thread = this.thread(id)
    delete thread.requestNotice
    const turn = activeAcpTurn(this.own.providerId, origin)
    this.turns.set(id, turn)
    thread.status = 'running'; thread.lastTurn = { id: origin.messageId, status: 'running' }
    const ownServer = this.ownServerTurn(alias)
    thread.activities = markTurnActivity(thread.activities, { provider: this.own.providerId, turnId: origin.messageId, status: 'running', afterMessageId: origin.messageId, ...(ownServer ? { ownServer } : {}) })
    this.emit()
    this.log.add(id, { id: origin.messageId, role: 'user', text: command.text, commandId: origin.commandId, createdAt: origin.createdAt,
      ...(origin.attachments.length ? { attachments: origin.attachments.map(ref => ({ ...ref })) } : {}) })
    this.emit()
    markSendStage(command.commandId, 'written')
    const superseded = (): boolean => generation !== this.generation || this.turns.get(id) !== turn
    void connection.rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: nativeText }, ...images] }, value => {
      if (superseded()) return
      const stop = acpPromptAnswerSchema.parse(value).stopReason
      this.settlePromptAnswer(id, turn, stop, superseded)
    }, true).catch((error: unknown) => {
      if (superseded() || turn.ended) return
      this.endTurn(id, 'failed', connection.rpc.alive ? this.own.isRejected(error) ? `${this.state.name} refused this message. Nothing else was lost. Check the thread’s model server, then send again.` : undefined : this.own.processLostMessage, connection.rpc.alive)
      this.emit()
    })
    return this.awaitTaken(command.commandId, turn, generation)
  }

  private async answer(command: Extract<AgentHostCommand, { type: 'answer' }>, alias: Alias, connection: Connection): Promise<AgentHostResult> {
    const pending = this.pending.get(command.requestId)
    if (!pending || pending.threadId !== command.threadId) throw new Error(`That ${this.state.name} request is no longer waiting.`)
    if (pending.connection !== connection) return { accepted: false, uncertain: true }
    if (pending.answering) return { accepted: false, uncertain: true }
    const result = ownServerAnswer(this.state.name, pending, command.approved, command.permissionChoice)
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
