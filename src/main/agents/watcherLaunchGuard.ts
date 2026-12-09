import type { AgentThread } from '../../shared/agents'
import type { AgentSkillCatalog } from '../../shared/agentSkills'
import {
  AcpSessionHost,
  type AcpAliasRecord,
  type AcpPendingRequest,
  type AcpRpcHandle,
  type AcpSessionConnection,
  type AcpThreadIndexLike,
} from './acpSessionHost'
import { acpPromptAnswerSchema, asRecord, type AcpLiveTurn, type AcpOrigin } from './acpAdapterState'
import { watcherMayWrite, type AgentHostCommand, type AgentSkillScope, type ShortTextPrompt, type ThreadLaunchProfiles, type WatcherLaunchProfile } from './host'
import { SIDE_WRITING_TIMEOUT_MS } from './sideWriting'
import type { AcpFrame } from './stdioJsonRpc'
import { existingWorkingDirectory } from './threadWorktrees'
import { validateWatcherProfile, WatcherProfileRefusal } from './watcherProfile'
import { assertWatcherPermission, assertWatcherPermissionChoice } from './watcherProviderTools'

/** Live process/connection entry checked by Watcher launch-profile guards. */
export interface WatcherLaunchEntry<Rpc> {
  readonly rpc: Rpc
  readonly watcher: boolean
}

/** Shared Watcher launch-profile verification and refusal handling for per-thread provider hosts (ADR-0073, ADR-0079). */
export interface WatcherLaunchContext<Rpc> {
  readonly generation: () => number
  readonly launchProfiles: () => ThreadLaunchProfiles | undefined
  readonly knownLaunchProfiles: Map<string, WatcherLaunchProfile>
  readonly entryOf: (id: string) => WatcherLaunchEntry<Rpc> | undefined
  readonly revokeProfile: (id: string, profile: WatcherLaunchProfile | undefined, reason: string) => void
  readonly assertGeneration: (generation: number) => void
  readonly profileCheckChanged: () => Error
  readonly missingWatcherToolsMessage: string
}

export async function resolveWatcherLaunchProfile<Rpc>(
  context: WatcherLaunchContext<Rpc>,
  id: string,
  rpc?: Rpc,
): Promise<WatcherLaunchProfile | undefined> {
  const generation = context.generation(), resolver = context.launchProfiles(), entry = context.entryOf(id)
  const current = (): boolean => generation === context.generation() && resolver === context.launchProfiles() && (!rpc || context.entryOf(id)?.rpc === rpc)
  try {
    const profile = await resolver?.profileFor(id)
    if (!current()) throw context.profileCheckChanged()
    if (profile) { validateWatcherProfile(profile); context.knownLaunchProfiles.set(id, profile) }
    else if (context.knownLaunchProfiles.has(id)) throw new WatcherProfileRefusal('Watcher’s tools are no longer admitted. Its session was stopped. Reopen Watcher to recover.')
    return profile
  } catch (error) {
    if (!current()) throw context.profileCheckChanged()
    const refusal = error instanceof WatcherProfileRefusal ? error : new WatcherProfileRefusal('Watcher’s saved profile could not be verified. Its session was stopped. Reopen Watcher to recover.')
    if (context.entryOf(id) === entry) {
      try { context.revokeProfile(id, context.knownLaunchProfiles.get(id), refusal.message) } catch { /* A broken server cleanup never keeps the process alive. */ }
    }
    throw refusal
  }
}

export async function verifyWatcherLaunchProfile<Rpc>(
  context: WatcherLaunchContext<Rpc>,
  id: string,
): Promise<WatcherLaunchProfile | undefined> {
  const generation = context.generation(), resolver = context.launchProfiles(), entry = context.entryOf(id)
  const profile = await resolveWatcherLaunchProfile(context, id)
  context.assertGeneration(generation)
  if (resolver !== context.launchProfiles()) throw context.profileCheckChanged()
  const live = context.entryOf(id)
  if (profile && live && !live.watcher) {
    // A refusal cannot close a replacement process (host.ts); fail as uncertain if a different process appeared.
    if (live !== entry) throw context.profileCheckChanged()
    try { context.revokeProfile(id, profile, context.missingWatcherToolsMessage) } catch { /* Cleanup failure never hides WatcherProfileRefusal. */ }
    throw new WatcherProfileRefusal(context.missingWatcherToolsMessage)
  }
  return profile
}

export function createWatcherProfileRefusalHandler<Rpc>(
  context: WatcherLaunchContext<Rpc>,
  id: string,
): ((reason: string) => void) | undefined {
  const generation = context.generation(), entry = context.entryOf(id)
  if (!entry) return undefined
  return (reason: string): void => {
    if (generation === context.generation() && context.entryOf(id) === entry) context.revokeProfile(id, context.knownLaunchProfiles.get(id), reason)
  }
}

export interface WatcherProfileRevocationTeardown {
  readonly thread: AgentThread | undefined
  readonly reason: string
  readonly changed: () => void
  readonly closeProcess: () => void
  readonly profile: WatcherLaunchProfile | undefined
  readonly emit: () => void
}

/** Marks the thread errored, closes its process if present, revokes Watcher's tools, and emits even if closing throws (ADR-0079). */
export function finishWatcherProfileRevocation(teardown: WatcherProfileRevocationTeardown): void {
  const { thread, reason, changed, closeProcess, profile, emit } = teardown
  if (thread) { thread.requests = []; thread.status = 'error'; thread.requestNotice = reason; changed() }
  try { closeProcess() } finally {
    try { profile?.revoke(reason) } finally { emit() }
  }
}

export interface AcpShortTextRpc extends AcpRpcHandle {
  request(method: string, params: unknown, apply?: (value: unknown) => Promise<void> | void, completionOnly?: boolean): Promise<void>
}
/** Provider hooks for `WatcherAcpSessionHost.runShortText` (ADR-0026). */
export interface WatcherShortTextOptions<Alias, SideRpc extends AcpShortTextRpc, Target, Prepared = void> {
  readonly target: () => Target | undefined
  /** Runs after `existingWorkingDirectory` and `assertGeneration` to prepare per-provider launch state (e.g. sign-in or side config). */
  readonly prepare: (generation: number) => Promise<Prepared>
  readonly spawn: (target: Target, cwd: string, prepared: Prepared, receive: (frame: AcpFrame, rpc: SideRpc) => void) => SideRpc
  /** Handshakes, creates the side session (calling `setSessionId` as soon as `session/new` answers), and applies model/effort/mode settings. */
  readonly startSession: (writer: SideRpc, alias: Alias, cwd: string, prepared: Prepared, setSessionId: (sessionId: string) => string) => Promise<void>
  /** When true, an incoming request before `session/new` still marks the call tooled and discards output (Antigravity); otherwise only requests once `sessionId` is known cancel output (Cursor). */
  readonly stopBeforeSession?: boolean
  /** Runs after `writer.close()` in `finally` (e.g. awaiting process exit and removing Antigravity's scratch session). */
  readonly afterClose?: (writer: SideRpc, sessionId: string | undefined) => Promise<void>
}

/** Shared Watcher launch-profile guard, skills catalog, and side short-text runner for ACP hosts (`AntigravityAcpHost`, `CursorAcpHost`). */
export abstract class WatcherAcpSessionHost<
  Alias extends AcpAliasRecord,
  Index extends AcpThreadIndexLike<Alias, Origin>,
  Rpc extends AcpRpcHandle,
  Connection extends AcpSessionConnection<Rpc> & { readonly watcher: boolean; commands?: AgentSkillCatalog['skills'] | undefined },
  Turn extends AcpLiveTurn<Origin>,
  Pending extends AcpPendingRequest<Connection>,
  Origin extends AcpOrigin = AcpOrigin,
> extends AcpSessionHost<Alias, Index, Rpc, Connection, Turn, Pending, WatcherLaunchProfile | undefined, Origin> {
  protected readonly knownLaunchProfiles = new Map<string, WatcherLaunchProfile>()
  /** The skills the newest session listed, for a thread whose own session has not said yet. */
  protected commands: AgentSkillCatalog['skills'] | undefined

  protected profileCheckChanged(): Error {
    return this.createUncertainError(`${this.state.name}’s connection changed while the thread’s profile was checked.`)
  }
  protected get missingWatcherToolsMessage(): string {
    return `This ${this.state.name} process started without Watcher’s tools. Nothing was sent. Reopen Watcher.`
  }
  protected guardSessionAccess(id: string): Promise<WatcherLaunchProfile | undefined> { return this.checkLaunchProfile(id) }
  protected override guardLoadAccess(id: string): Promise<WatcherLaunchProfile | undefined> { return this.launchProfile(id) }
  protected override assertCommandAccess(command: AgentHostCommand & { threadId: string }, profile: WatcherLaunchProfile | undefined): void {
    if (profile) assertWatcherPermission(command)
  }
  protected override assertAnswerAccess(
    pending: Pending,
    command: Extract<AgentHostCommand, { type: 'answer' }>,
    profile: WatcherLaunchProfile | undefined,
  ): void {
    if (profile) assertWatcherPermissionChoice(pending.request, command.permissionChoice)
  }

  private watcherLaunchContext(): WatcherLaunchContext<Rpc> {
    return {
      generation: () => this.generation, launchProfiles: () => this.launchProfiles, knownLaunchProfiles: this.knownLaunchProfiles,
      entryOf: id => this.connections.get(id), revokeProfile: (id, profile, reason) => this.revokeProfile(id, profile, reason),
      assertGeneration: generation => this.assertGeneration(generation),
      profileCheckChanged: () => this.profileCheckChanged(), missingWatcherToolsMessage: this.missingWatcherToolsMessage,
    }
  }

  protected launchProfile(id: string, rpc?: Rpc): Promise<WatcherLaunchProfile | undefined> {
    return resolveWatcherLaunchProfile(this.watcherLaunchContext(), id, rpc)
  }

  protected checkLaunchProfile(id: string): Promise<WatcherLaunchProfile | undefined> {
    return verifyWatcherLaunchProfile(this.watcherLaunchContext(), id)
  }

  profileRefusalHandler(id: string) {
    return createWatcherProfileRefusalHandler(this.watcherLaunchContext(), id)
  }

  protected revokeProfile(id: string, profile: WatcherLaunchProfile | undefined, reason: string): void {
    this.endTurn(id, 'failed', undefined, false)
    const connection = this.connections.get(id)
    this.connections.delete(id); this.loaded.delete(id); this.outdated.delete(id); this.log.release(id); this.reaper.forget(id)
    for (const [requestId, pending] of [...this.pending]) if (pending.threadId === id) {
      this.pending.delete(requestId)
      if (!pending.answering) void pending.connection.rpc.reply(pending.wireId, this.declinePending(pending)).catch(() => undefined)
    }
    finishWatcherProfileRevocation({
      thread: this.threads.get(id), reason, changed: () => this.changed(id),
      closeProcess: () => { if (connection) this.close(connection) }, profile, emit: () => this.emit(),
    })
  }

  protected get noSkillsMessage(): string {
    return `${this.state.name} has not listed its skills yet. Open a ${this.state.name} thread, then try again.`
  }

  /** Native skills and commands, as `/name`, from what the thread's session listed (`available_commands_update`). */
  async listThreadSkills(threadId: string, forceReload = false, scope?: AgentSkillScope): Promise<AgentSkillCatalog> {
    void forceReload
    if (this.aliases[threadId]) await this.checkLaunchProfile(threadId)
    const alias = this.aliases[threadId], providerId = this.providerId as AgentSkillCatalog['providerId']
    const cwd = alias?.cwd ?? (scope?.providerId === providerId ? scope.workingDirectory : undefined) ?? ''
    if (!this.state.connected) return { threadId, providerId, cwd, status: 'error', skills: [], errors: [], error: `Connect ${this.state.name} to read its skills.` }
    let skills = this.connections.get(threadId)?.commands
    if (!skills && alias && this.sessionIdOf(alias)) {
      const connection = await this.open(threadId).catch(() => undefined)
      for (let waited = 0; connection && !connection.commands && waited < 3_000; waited += 100) await new Promise(resolve => setTimeout(resolve, 100))
      skills = connection?.commands
    }
    skills ??= this.commands
    if (!skills) return { threadId, providerId, cwd, status: 'error', skills: [], errors: [], error: this.noSkillsMessage }
    return { threadId, providerId, cwd, status: 'ready', errors: [], skills: skills.map(skill => ({ ...skill })) }
  }

  /** One-shot no-tool side-session short-text runner (ADR-0026): checks Watcher profile, declines requests, cancels on tool calls, and enforces timeout/abort. */
  protected async runShortText<Target, Prepared = void>(
    id: string, prompt: ShortTextPrompt, signal: AbortSignal | undefined, options: WatcherShortTextOptions<Alias, Rpc & AcpShortTextRpc, Target, Prepared>,
  ): Promise<string | null> {
    const generation = this.generation
    if (await this.checkLaunchProfile(id) && !watcherMayWrite(prompt.purpose)) return null
    const alias = this.aliases[id], target = options.target()
    if (!this.state.connected || !target || !alias || !this.sessionIdOf(alias)) return null
    const cwd = await existingWorkingDirectory(alias.cwd)
    this.assertGeneration(generation)
    const prepared = await options.prepare(generation)
    let text = '', sessionId: string | undefined, tooled = false
    const stop = (rpc: Rpc & AcpShortTextRpc): void => {
      if (tooled) return
      tooled = true
      if (sessionId) { try { rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) } catch { /* A closed pipe runs nothing more. */ } }
    }
    const writer = options.spawn(target, cwd, prepared, (frame, rpc) => {
      if (frame.method && frame.id !== undefined) { void rpc.reply(frame.id, { outcome: { outcome: 'cancelled' } }).catch(() => undefined); if (options.stopBeforeSession || sessionId) stop(rpc); return }
      const params = asRecord(frame.params), update = asRecord(params?.update), content = asRecord(update?.content)
      if (frame.method !== 'session/update' || !sessionId || params?.sessionId !== sessionId) return
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') { stop(rpc); return }
      if (!tooled && update?.sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') text += content.text
    })
    const abort = (): void => writer.close()
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, SIDE_WRITING_TIMEOUT_MS); timer.unref()
    try {
      if (signal?.aborted) return null
      await options.startSession(writer, alias, cwd, prepared, next => { sessionId = next; return next })
      let ended = ''
      await writer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: `${prompt.instruction}\n\n${prompt.material}` }] }, value => { ended = acpPromptAnswerSchema.parse(value).stopReason }, true)
      return !tooled && ended === 'end_turn' ? text.trim() || null : null
    } catch (error) {
      if (signal?.aborted) return null
      throw new Error(`${this.state.name} could not write this text. Nothing else changed.`, { cause: error })
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort); writer.close()
      if (options.afterClose) await options.afterClose(writer, sessionId)
    }
  }
}
