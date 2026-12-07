import type { AgentThread } from '../../shared/agents'
import type { ThreadLaunchProfiles, WatcherLaunchProfile } from './host'
import { validateWatcherProfile, WatcherProfileRefusal } from './watcherProfile'

/** Shared Watcher launch-profile verification and refusal handling for per-thread provider hosts (ADR-0073, ADR-0079). */
export interface WatcherLaunchContext<Entry extends { readonly rpc: Rpc; readonly watcher: boolean }, Rpc> {
  readonly generation: () => number
  readonly launchProfiles: () => ThreadLaunchProfiles | undefined
  readonly knownLaunchProfiles: Map<string, WatcherLaunchProfile>
  readonly entryOf: (id: string) => Entry | undefined
  readonly revokeProfile: (id: string, profile: WatcherLaunchProfile | undefined, reason: string) => void
  readonly assertGeneration: (generation: number) => void
  readonly profileCheckChanged: () => Error
  readonly missingWatcherToolsMessage: string
}

export async function resolveWatcherLaunchProfile<Entry extends { readonly rpc: Rpc; readonly watcher: boolean }, Rpc>(
  context: WatcherLaunchContext<Entry, Rpc>,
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

export async function verifyWatcherLaunchProfile<Entry extends { readonly rpc: Rpc; readonly watcher: boolean }, Rpc>(
  context: WatcherLaunchContext<Entry, Rpc>,
  id: string,
): Promise<WatcherLaunchProfile | undefined> {
  const generation = context.generation(), entry = context.entryOf(id)
  const profile = await resolveWatcherLaunchProfile(context, id)
  context.assertGeneration(generation)
  if (profile && entry && !entry.watcher) {
    context.revokeProfile(id, profile, context.missingWatcherToolsMessage)
    throw new WatcherProfileRefusal(context.missingWatcherToolsMessage)
  }
  return profile
}

export function createWatcherProfileRefusalHandler<Entry extends { readonly rpc: Rpc; readonly watcher: boolean }, Rpc>(
  context: WatcherLaunchContext<Entry, Rpc>,
  id: string,
): ((reason: string) => void) | undefined {
  const generation = context.generation(), entry = context.entryOf(id)
  if (!entry) return undefined
  return (reason: string): void => {
    if (generation === context.generation() && context.entryOf(id) === entry) context.revokeProfile(id, context.knownLaunchProfiles.get(id), reason)
  }
}

/** Marks the thread errored, closes its process if present, revokes Watcher's tools, and emits the updated snapshot. */
export function finishWatcherProfileRevocation(
  thread: AgentThread | undefined,
  reason: string,
  changed: () => void,
  closeProcess: () => void,
  profile: WatcherLaunchProfile | undefined,
  emit: () => void,
): void {
  if (thread) { thread.requests = []; thread.status = 'error'; thread.requestNotice = reason; changed() }
  closeProcess()
  try { profile?.revoke(reason) } finally { emit() }
}
