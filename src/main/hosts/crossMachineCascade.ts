import { join } from 'node:path'
import { plural } from '@lingui/core/macro'
import { z } from 'zod'
import type { AgentProject, AgentThread } from '../../shared/agents'
import { parseHostEntityKey } from '../../shared/clientIdentity'
import { DELEGATION_LEVELS_MAX } from '../../shared/delegation'
import { isThreadTurnRunning } from '../../shared/threadActivity'
import { AtomicJsonStore } from '../storage/atomicJsonStore'

/**
 * Stop and settle reaching every machine (#1316 part 3, #1726, Owl `cross-machine-work`). Stopping or settling a thread
 * stops or settles the threads it delegated to, at both levels, as on one machine (ADR-0081 decisions 6 and 11, #1253).
 * Delegation stops those on another machine through the asks it already makes there; settling one there is the same Settle
 * sent to that thread's machine, whether triggered from the desktop window, Watcher, auto-settle, a phone, new work
 * reopening a thread, or reconnect reconciliation. These are the desktop's side of both: which delegated threads its own
 * machine's cascade does not reach, what Stop, Settle and Restore say of those they could not move, and the record of
 * which ones a Settle settled, which its Restore brings back.
 */

/** A non-empty ISO timestamp, or null. */
export const stampOrNull = (value: string | null | undefined): string | null => typeof value === 'string' && value.length > 0 ? value : null

/** Effective workspace settlement timestamp for a thread: its own stamp, or its project's when inherited. */
export function effectiveSettledAt(thread: Pick<AgentThread, 'workspaceSettledAt'>, project?: Pick<AgentProject, 'workspaceSettledAt'> | string | null): string | null {
  const projectStamp = typeof project === 'string' || project === null || project === undefined ? project : project.workspaceSettledAt
  return stampOrNull(thread.workspaceSettledAt) ?? stampOrNull(projectStamp)
}

/**
 * Latest work activity timestamp recorded on a thread, in ms, or NaN when none is valid. Prefers actual conversation/turn
 * timestamps (`lastMessageAt`, `runningTurnStartedAt`, newest message) so metadata-only `updatedAt` refreshes do not look
 * like newer work; falls back to `updatedAt` only when no conversation timestamp exists.
 */
export function latestThreadActivityMs(thread: Pick<AgentThread, 'updatedAt' | 'summary' | 'messages'>): number {
  let latest = Number.NaN
  for (const raw of [thread.summary?.lastMessageAt, thread.summary?.runningTurnStartedAt, thread.messages.at(-1)?.createdAt]) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && (!Number.isFinite(latest) || parsed > latest)) latest = parsed
  }
  if (Number.isFinite(latest)) return latest
  if (typeof thread.updatedAt === 'string' && thread.updatedAt.length > 0) {
    const parsed = Date.parse(thread.updatedAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return Number.NaN
}

/**
 * A thread below another, at either level, that the cascade on that thread's own machine does not reach: one on a different
 * machine, or one back on the same machine that was delegated to through a thread on another.
 */
export interface DelegatedElsewhere {
  /** The window's key for it. */
  readonly key: string
  readonly hostId: string
  /** Its machine's own ID for it. */
  readonly id: string
  readonly running: boolean
  readonly settledAt: string | null
  /** True when the child's own project is settled, so it is already effectively settled without an individual stamp. */
  readonly projectSettled: boolean
  /** Latest known activity on the child thread, in ms (NaN when unknown), used by reconnect reconciliation. */
  readonly activityAt: number
}

/** Groups threads by `delegatedBy` in one pass so callers checking many parents avoid quadratic scans. */
export function buildDelegationChildren(threads: readonly AgentThread[]): Map<string, AgentThread[]> {
  const children = new Map<string, AgentThread[]>()
  for (const thread of threads) {
    if (!thread.delegatedBy) continue
    const siblings = children.get(thread.delegatedBy)
    if (siblings) siblings.push(thread); else children.set(thread.delegatedBy, [thread])
  }
  return children
}

/**
 * The threads below `parentKey`, both levels, using a prebuilt `delegatedBy` children map from `buildDelegationChildren`.
 */
export function delegatedElsewhereFrom(children: ReadonlyMap<string, readonly AgentThread[]>, parentKey: string,
  projectSettledAt?: ReadonlyMap<string, string | null>): DelegatedElsewhere[] {
  const parentHost = parseHostEntityKey(parentKey)?.hostId
  const elsewhere: DelegatedElsewhere[] = [], seen = new Set([parentKey])
  let level = (children.get(parentKey) ?? []).map(thread => ({ thread, through: false }))
  for (let depth = 0; depth < DELEGATION_LEVELS_MAX && level.length; depth++) {
    const next: { thread: AgentThread; through: boolean }[] = []
    for (const { thread, through } of level) {
      if (seen.has(thread.id)) continue
      seen.add(thread.id)
      const key = parseHostEntityKey(thread.id)
      const across = through || key !== null && key.hostId !== parentHost
      if (key && across) {
        elsewhere.push({
          key: thread.id,
          hostId: key.hostId,
          id: key.id,
          running: isThreadTurnRunning(thread),
          settledAt: stampOrNull(thread.workspaceSettledAt),
          projectSettled: stampOrNull(projectSettledAt?.get(thread.projectId)) !== null,
          activityAt: latestThreadActivityMs(thread),
        })
      }
      for (const child of children.get(thread.id) ?? []) next.push({ thread: child, through: across })
    }
    level = next
  }
  return elsewhere
}

/**
 * The threads below `parentKey`, both levels, from the window's own links, that the cascade on its own machine does not
 * reach: every one on another machine, and one back on its machine whose link runs through a thread on another, as a check
 * a thread on forge delegated back to this computer for a thread here. Only those whose whole chain stays on the parent's
 * machine are left to that machine. One pass over the threads the window holds, whatever the history.
 */
export function delegatedElsewhere(threads: readonly AgentThread[], parentKey: string, projectSettledAt?: ReadonlyMap<string, string | null>): DelegatedElsewhere[] {
  return delegatedElsewhereFrom(buildDelegationChildren(threads), parentKey, projectSettledAt)
}

/**
 * How far apart the two machines' clocks may stamp a settle that went with its parent's. Settling a thread settles its
 * delegated threads elsewhere with that machine's own time, so restoring it brings back those its settle settled there
 * that are still settled within this of it, as on one machine it brings back those carrying its timestamp. Settled with
 * Zach on October 28, 2026 (#1316 part 3); named here so it changes in one place.
 */
export const SETTLE_CASCADE_SKEW_MS = 2 * 60_000

/**
 * Whether a delegated thread on another machine is still settled as its parent's settle left it, so restoring the parent
 * restores it: its settle stamp within `SETTLE_CASCADE_SKEW_MS` of the parent's. Asked only of one the parent's settle
 * settled (`CascadedSettles`), so one settled on its own just before is not taken for it.
 */
export function settledWithParent(parentSettledAt: string | null | undefined, childSettledAt: string | null): boolean {
  if (!parentSettledAt || !childSettledAt) return false
  const parent = Date.parse(parentSettledAt), child = Date.parse(childSettledAt)
  return Number.isFinite(parent) && Number.isFinite(child) && Math.abs(child - parent) <= SETTLE_CASCADE_SKEW_MS
}

/**
 * Whether a cascaded child is still settled as its parent's settle (or reconnect reconciliation) left it: either its exact
 * recorded cascade stamp still stands, or its stamp sits within `SETTLE_CASCADE_SKEW_MS` of the parent's settlement.
 */
export function childSettledWithParent(parentSettledAt: string | null | undefined, childSettledAt: string | null, recordedStamp?: string | undefined): boolean {
  if (!childSettledAt) return false
  if (recordedStamp !== undefined && childSettledAt === recordedStamp) return true
  return settledWithParent(parentSettledAt, childSettledAt)
}

/**
 * Whether a child had activity strictly after its parent's settlement beyond the cross-machine clock skew window, meaning
 * it may have been reopened or worked on independently after the parent settled while disconnected.
 */
export function childActiveAfterSettle(activityAt: number, parentSettledAt: string | null | undefined): boolean {
  if (!parentSettledAt || !Number.isFinite(activityAt)) return false
  const parent = Date.parse(parentSettledAt)
  return Number.isFinite(parent) && activityAt > parent + SETTLE_CASCADE_SKEW_MS
}

/**
 * Whether an unsettled cross-machine child should be settled during connect/reconnect reconciliation for a settled parent:
 * never while the child is running or has newer work past `SETTLE_CASCADE_SKEW_MS`; otherwise, either it was previously
 * unreached (`left`), or this parent settlement has not been reconciled yet (and the child is not already recorded as
 * `settled`/`uncertain`).
 */
export function isReconcileSettleCandidate(child: Pick<DelegatedElsewhere, 'key' | 'running' | 'settledAt' | 'projectSettled' | 'activityAt'>,
  parentSettledAt: string | null | undefined, record: CascadedSettle | undefined): boolean {
  if (child.settledAt !== null || child.projectSettled) return false
  if (child.running || childActiveAfterSettle(child.activityAt, parentSettledAt)) return false
  if (record?.left.has(child.key)) return true
  if (record?.parentSettledAt === parentSettledAt) return false
  if (record?.settled.has(child.key) || record?.uncertain.has(child.key)) return false
  return true
}

/**
 * What Stop says when delegated threads it would have stopped run on machines this computer is not connected to: how many
 * on each, by the name the user gave the machine, that they may still be working, and what to do. Nothing is queued, and
 * nothing else was left. Settled with Zach on October 28, 2026 (#1316 part 3).
 */
export function stopUnreachedWords(left: readonly { readonly name: string; readonly count: number }[]): string {
  const parts = left.map(({ name, count }) => plural(count, {
    one: `Sotto couldn't stop # delegated thread on ${name}, because ${name} isn't connected.`,
    other: `Sotto couldn't stop # delegated threads on ${name}, because ${name} isn't connected.`,
  }))
  const total = left.reduce((sum, item) => sum + item.count, 0)
  const next = plural(total, {
    one: 'It may still be working there. Open it from Tools › Agents and stop it once its machine is back.',
    other: 'They may still be working there. Open them from Tools › Agents and stop them once their machine is back.',
  })
  return [...parts, next].join(' ')
}

/**
 * What Stop says of delegated threads on machines that are connected but did not say they stopped (#1316 part 3): a cancel
 * the machine refused, one that could not name its delegation, or one whose answer was lost. How many on each machine, that
 * they may still be working, and where to see. It never says they stopped, and nothing is sent again. Settled with Zach
 * on October 28, 2026.
 */
export function stopUnconfirmedWords(left: readonly { readonly name: string; readonly count: number }[]): string {
  const parts = left.map(({ name, count }) => plural(count, {
    one: `Sotto couldn't confirm that # delegated thread on ${name} stopped.`,
    other: `Sotto couldn't confirm that # delegated threads on ${name} stopped.`,
  }))
  const total = left.reduce((sum, item) => sum + item.count, 0)
  const next = plural(total, {
    one: 'It may still be working there. Open it from Tools › Agents to see where it stands.',
    other: 'They may still be working there. Open them from Tools › Agents to see where they stand.',
  })
  return [...parts, next].join(' ')
}

/**
 * The delegated threads a Stop, Settle or Restore left on each machine (#1316 part 3), each counted once, by its machine's
 * key and name in the order first met.
 */
export class LeftTally {
  private readonly machines = new Map<string, { readonly name: string; readonly threads: Set<string> }>()
  add(machine: string, name: string, thread: string): void {
    const entry = this.machines.get(machine)
    if (entry) entry.threads.add(thread); else this.machines.set(machine, { name, threads: new Set([thread]) })
  }
  holds(machine: string, thread: string): boolean { return this.machines.get(machine)?.threads.has(thread) === true }
  counts(): { readonly name: string; readonly count: number }[] { return [...this.machines.values()].map(({ name, threads }) => ({ name, count: threads.size })) }
}
/** What Stop says it left on other machines: those it could not reach, then those it did not see stop; nothing when it left none. */
export function stopLeftWords(away: LeftTally, unconfirmed: LeftTally): string | undefined {
  const unreached = away.counts(), unsure = unconfirmed.counts()
  const said = [...unreached.length ? [stopUnreachedWords(unreached)] : [], ...unsure.length ? [stopUnconfirmedWords(unsure)] : []]
  return said.length ? said.join(' ') : undefined
}

/**
 * What the window's Settle of a thread did to its delegated threads elsewhere (#1316 part 3), by the window's keys: the ones
 * it settled there, which its Restore brings back; the ones it never got a settle to, its machine away or refusing, or the
 * request never leaving this computer, which a later Settle of the same thread tries again while they are open; and the
 * ones whose settle went but whose answer was lost, which its Restore brings back only if they are seen settled with it,
 * and which are never sent a settle again.
 */
export interface CascadedSettle {
  readonly settled: ReadonlySet<string>
  readonly left: ReadonlySet<string>
  readonly uncertain: ReadonlySet<string>
  /** Parent's effective settlement timestamp when this cascade record was written, used to avoid re-cascading on reconnect. */
  readonly parentSettledAt?: string | undefined
  /** Exact settlement timestamp stamped on each cascaded child (for Restore after a delayed reconnect cascade). */
  readonly settledStamps?: ReadonlyMap<string, string> | undefined
}
/**
 * A guard against a runaway or corrupt file, far above what anyone settles and has not restored, deleted or cleared: past
 * it the oldest record goes, and that thread's Restore brings back none of its delegated threads elsewhere. A record
 * otherwise lasts until its thread's Restore, its deletion or clearing, or its next Settle.
 */
const SETTLES_GUARD = 10_000
/** The window's key for a thread: `host:<hostId>:<id>`, with a host's thread ID of up to 512 characters. */
const KEY_MAX = 600
const STAMP_MAX = 64
const keySchema = z.string().min(1).max(KEY_MAX)
const stampSchema = z.string().min(1).max(STAMP_MAX)
/**
 * The file as it is read. Every bound here is one `keep` holds to as it writes, so what is written can always be read: a
 * thread's lists have no bound of their own, since each key is bounded and one Settle lists only the threads below it.
 */
const settlesFileSchema = z.object({ version: z.literal(1), settles: z.array(z.object({ parent: keySchema, settled: z.array(keySchema), left: z.array(keySchema),
  uncertain: z.array(keySchema).optional(), parentSettledAt: stampSchema.optional(), settledStamps: z.record(keySchema, stampSchema).optional() }).strict()).max(SETTLES_GUARD) }).strict()
/** Whether a key is one the file can hold. One that is not is left out of the record, and its thread is not restored. */
const fits = (key: string): boolean => key.length >= 1 && key.length <= KEY_MAX
const fitsStamp = (stamp: string): boolean => stamp.length >= 1 && stamp.length <= STAMP_MAX
type SettlesFile = z.infer<typeof settlesFileSchema>

/**
 * The desktop's record of its cascaded settles (#1316 part 3, #1726), so a Restore brings back only the delegated threads
 * elsewhere that its parent's Settle settled, not one settled on its own a minute before, and reconnect reconciliation knows
 * which settlements have already been cascaded. Kept in `cross-machine-settles.json` in Sotto's data folder, since a Restore
 * often comes after a restart: thread keys and ISO timestamps only, never a title, a brief or a reply. Without a folder, as
 * in a test, it is kept in memory.
 */
export class CascadedSettles {
  private readonly settles = new Map<string, CascadedSettle>()
  private readonly store: AtomicJsonStore<SettlesFile> | undefined

  constructor(directory?: string) {
    this.store = directory === undefined ? undefined
      : new AtomicJsonStore(join(directory, 'cross-machine-settles.json'), input => settlesFileSchema.parse(input), (): SettlesFile => ({ version: 1, settles: [] }))
  }
  async load(): Promise<void> {
    const file = await this.store?.read().catch((): SettlesFile => ({ version: 1, settles: [] }))
    for (const settle of file?.settles ?? []) {
      const settledStamps = settle.settledStamps && Object.keys(settle.settledStamps).length
        ? new Map(Object.entries(settle.settledStamps)) : undefined
      this.settles.set(settle.parent, {
        settled: new Set(settle.settled),
        left: new Set(settle.left),
        uncertain: new Set(settle.uncertain),
        ...(settle.parentSettledAt ? { parentSettledAt: settle.parentSettledAt } : {}),
        ...(settledStamps ? { settledStamps } : {}),
      })
    }
  }
  /** What the newest Settle of `parent` did elsewhere, until its Restore. */
  of(parent: string): CascadedSettle | undefined { return this.settles.get(parent) }
  /** Keeps what a Settle of `parent` did elsewhere, in place of what an earlier one did, and saves it. */
  async keep(parent: string, settle: CascadedSettle): Promise<void> {
    this.settles.delete(parent)
    if (!fits(parent)) { await this.save(); return }
    const held = (keys: ReadonlySet<string>): ReadonlySet<string> => [...keys].every(fits) ? keys : new Set([...keys].filter(fits))
    const settled = held(settle.settled)
    const uncertain = held(settle.uncertain)
    let settledStamps: Map<string, string> | undefined
    if (settle.settledStamps?.size) {
      for (const [key, stamp] of settle.settledStamps) {
        if ((settled.has(key) || uncertain.has(key)) && fits(key) && fitsStamp(stamp)) (settledStamps ??= new Map()).set(key, stamp)
      }
    }
    const parentSettledAt = settle.parentSettledAt && fitsStamp(settle.parentSettledAt) ? settle.parentSettledAt : undefined
    this.settles.set(parent, {
      settled,
      left: held(settle.left),
      uncertain,
      ...(parentSettledAt ? { parentSettledAt } : {}),
      ...(settledStamps ? { settledStamps } : {}),
    })
    if (this.settles.size > SETTLES_GUARD) this.settles.delete(this.settles.keys().next().value!)
    await this.save()
  }
  /** Lets go of `parent`'s record once its Restore has brought back what it settled. */
  async forget(parent: string): Promise<void> {
    if (this.settles.delete(parent)) await this.save()
  }
  /** Lets go of the records of threads that were deleted or cleared, saving once, and only when one was kept. */
  async forgetAll(parents: Iterable<string>): Promise<void> {
    let gone = false
    for (const parent of parents) if (this.settles.delete(parent)) gone = true
    if (gone) await this.save()
  }
  private async save(): Promise<void> {
    await this.store?.writeLatest(() => ({
      version: 1,
      settles: [...this.settles].map(([parent, { settled, left, uncertain, parentSettledAt, settledStamps }]) => ({
        parent,
        settled: [...settled],
        left: [...left],
        ...(uncertain.size ? { uncertain: [...uncertain] } : {}),
        ...(parentSettledAt ? { parentSettledAt } : {}),
        ...(settledStamps?.size ? { settledStamps: Object.fromEntries(settledStamps) } : {}),
      })),
    })).catch(() => undefined)
  }
}

/**
 * What Settle says when it could not settle delegated threads on other machines (#1316 part 3): how many on each machine,
 * and what to do. A machine not connected, one that refused, and one whose answer was lost read alike: the thread may be
 * open there. Settled with Zach on October 28, 2026.
 */
export function settleLeftWords(left: readonly { readonly name: string; readonly count: number }[]): string {
  const parts = left.map(({ name, count }) => plural(count, {
    one: `Sotto couldn't settle # delegated thread on ${name}.`,
    other: `Sotto couldn't settle # delegated threads on ${name}.`,
  }))
  const total = left.reduce((sum, item) => sum + item.count, 0)
  const next = plural(total, {
    one: 'Open it from Tools › Agents to settle it yourself.',
    other: 'Open them from Tools › Agents to settle them yourself.',
  })
  return [...parts, next].join(' ')
}
/**
 * What Restore says when it could not restore delegated threads on other machines that the thread's Settle settled (#1316
 * part 3). Settled with Zach on October 28, 2026.
 */
export function restoreLeftWords(left: readonly { readonly name: string; readonly count: number }[]): string {
  const parts = left.map(({ name, count }) => plural(count, {
    one: `Sotto couldn't restore # delegated thread on ${name}.`,
    other: `Sotto couldn't restore # delegated threads on ${name}.`,
  }))
  const total = left.reduce((sum, item) => sum + item.count, 0)
  const next = plural(total, {
    one: 'Open it from Tools › Agents to restore it yourself.',
    other: 'Open them from Tools › Agents to restore them yourself.',
  })
  return [...parts, next].join(' ')
}
