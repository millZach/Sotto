import type { AgentThread } from '../../shared/agents'
import {
  AcpSessionHost,
  type AcpAliasRecord,
  type AcpPendingRequest,
  type AcpRpcHandle,
  type AcpSessionConnection,
  type AcpThreadIndexLike,
} from './acpSessionHost'
import type { AcpLiveTurn, AcpOrigin } from './acpAdapterState'
import type { AgentHostCommand, ThreadLaunchProfiles, WatcherLaunchProfile } from './host'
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

/** Shared Watcher launch-profile guard and revocation for ACP hosts that can run Watcher (`AntigravityAcpHost`, `CursorAcpHost`). */
export abstract class WatcherAcpSessionHost<
  Alias extends AcpAliasRecord,
  Index extends AcpThreadIndexLike<Alias, Origin>,
  Rpc extends AcpRpcHandle,
  Connection extends AcpSessionConnection<Rpc> & { readonly watcher: boolean },
  Turn extends AcpLiveTurn<Origin>,
  Pending extends AcpPendingRequest<Connection>,
  Origin extends AcpOrigin = AcpOrigin,
> extends AcpSessionHost<Alias, Index, Rpc, Connection, Turn, Pending, WatcherLaunchProfile | undefined, Origin> {
  protected readonly knownLaunchProfiles = new Map<string, WatcherLaunchProfile>()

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
}
