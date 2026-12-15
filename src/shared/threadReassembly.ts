import type { AgentThread } from './agents'

/** The thread records this window was last broadcast, as main measures the next broadcast from them. */
interface HeldThreads {
  revision: number
  /** Mutable thread-id -> thread record map owned exclusively by this reassembler. */
  records: Map<string, AgentThread>
  /**
   * Mutable thread-id -> position in `order`/`list` when `order` has unique IDs;
   * `undefined` only when a `base: null` seed contained duplicate IDs.
   */
  indexById: Map<string, number> | undefined
  order: readonly string[]
  /** Mutable array owned exclusively by this reassembler; callers always receive a `.slice()` copy. */
  list: AgentThread[]
  /** Indices whose thread record changed in place when order and length stayed the same; undefined on full/reordered snapshots. */
  replaced?: readonly number[]
}

/**
 * Puts a broadcast's whole ordered thread array back (issue #1330, ADR-0028's October 22 amendment), in the window's page
 * and in the desktop's client of a paired host, whose shell pushes carry the same shape (#996). Main sends the
 * thread records that changed since the last broadcast this window was sent, the IDs of the threads that went and,
 * when it moved, the order; this keeps the records the window was last sent and rebuilds the array every reader
 * already expects. A record that did not change is the very record the window held, so the state sharing that follows
 * finds it by identity rather than walking it.
 *
 * A broadcast measured from a base this window does not hold, or one that names a thread it cannot find, resolves to
 * undefined and changes nothing held: the page then reads the whole state through `AGENT_GET`, which also tells main
 * to list every record in its next broadcast. A complete broadcast, with a null base, always resolves.
 *
 * Nothing downstream writes into a state it is handed, so a held record is handed out as it is, without a copy.
 */
export interface ThreadReassembly {
  /** A broadcast's threads put back, which this then holds; undefined when they cannot be, holding what it held. */
  (wire: unknown): AgentThread[] | undefined
  /**
   * A command reply's threads put back the same way, measured from the broadcast held (ADR-0028, October 30 amendment),
   * holding what it held: main moves nothing for a reply, so the next broadcast is measured from the same one.
   */
  peek(wire: unknown): AgentThread[] | undefined
  /** The whole array last put back from a broadcast, or undefined before the first. */
  current(): AgentThread[] | undefined
  /** Indices replaced in place on the last applied delta when order and length did not change; undefined otherwise. */
  lastReplaced(): readonly number[] | undefined
  /**
   * `peek`, for a reply that may have overtaken the broadcast it was measured from. Main measures a reply from the last
   * broadcast it sent the window, and sends the two separately, so on a busy computer the reply can arrive first (#1939).
   * When the reply names a newer base than the one held, this waits for that broadcast, up to `waitMs`, and puts the
   * reply back from it as soon as it is held, before any later broadcast replaces it. Undefined when the reply names a
   * base this will not hold: an older one, one a later broadcast passed, or one that did not arrive in time.
   */
  peekOnArrival(wire: unknown, waitMs: number): Promise<AgentThread[] | undefined>
}

export function createThreadReassembly(): ThreadReassembly {
  let held: HeldThreads | null = null
  /** Replies waiting for the broadcast they were measured from, each answered when a broadcast is held. */
  const waiting = new Set<() => void>()
  const wakeWaiting = (): void => {
    if (waiting.size === 0) return
    for (const answer of [...waiting]) answer()
  }
  const resolve = (wire: unknown, commit: boolean): AgentThread[] | undefined => {
    if (typeof wire !== 'object' || wire === null || Array.isArray(wire)) return undefined
    const { revision, base, changed, removed, order } = wire as {
      revision?: unknown; base?: unknown; changed?: unknown; removed?: unknown; order?: unknown
    }
    if (typeof revision !== 'number' || !Array.isArray(changed)) return undefined
    for (let i = 0; i < changed.length; i++) {
      if (!isRecord(changed[i])) return undefined
    }
    const records = changed as AgentThread[]
    if (base === null) {
      if (!commit) return records.slice()
      const len = records.length
      const map = new Map<string, AgentThread>()
      const indexById = new Map<string, number>()
      const nextOrder = new Array<string>(len)
      const list = new Array<AgentThread>(len)
      for (let i = 0; i < len; i++) {
        const thread = records[i]!
        const id = thread.id
        map.set(id, thread)
        indexById.set(id, i)
        nextOrder[i] = id
        list[i] = thread
      }
      held = {
        revision,
        records: map,
        indexById: indexById.size === len ? indexById : undefined,
        order: nextOrder,
        list,
      }
      const out = list.slice()
      wakeWaiting()
      return out
    }
    if (held === null || typeof base !== 'number' || base !== held.revision) return undefined
    if (removed !== undefined && !isStringArray(removed)) return undefined
    if (order !== undefined && !isStringArray(order)) return undefined

    // Fast path for in-place streaming updates: same order, nothing removed, unique held IDs.
    // Patches only the k changed slots in O(k) without rebuilding the full records Map or listed Set.
    if (order === undefined && (removed === undefined || removed.length === 0) && held.indexById !== undefined) {
      const count = records.length
      if (count === 0) {
        const out = held.list.slice()
        if (commit) {
          held.revision = revision
          held.replaced = []
          wakeWaiting()
        }
        return out
      }
      if (count === 1) {
        const thread = records[0]!
        const index = held.indexById.get(thread.id)
        if (index === undefined) return undefined
        if (!commit) {
          const out = held.list.slice()
          out[index] = thread
          return out
        }
        held.revision = revision
        held.records.set(thread.id, thread)
        held.list[index] = thread
        held.replaced = [index]
        const out = held.list.slice()
        wakeWaiting()
        return out
      }
      const indices = new Array<number>(count)
      if (count === 2) {
        const i0 = held.indexById.get(records[0]!.id)
        const i1 = held.indexById.get(records[1]!.id)
        if (i0 === undefined || i1 === undefined || i0 === i1) return undefined
        indices[0] = i0
        indices[1] = i1
      } else {
        const seen = new Set<number>()
        for (let i = 0; i < count; i++) {
          const index = held.indexById.get(records[i]!.id)
          if (index === undefined || seen.has(index)) return undefined
          seen.add(index)
          indices[i] = index
        }
      }
      if (!commit) {
        const out = held.list.slice()
        for (let i = 0; i < count; i++) out[indices[i]!] = records[i]!
        return out
      }
      held.revision = revision
      for (let i = 0; i < count; i++) {
        const thread = records[i]!
        held.records.set(thread.id, thread)
        held.list[indices[i]!] = thread
      }
      // Keep ascending index order to match a full scan of `held.order`.
      if (count === 2) {
        if (indices[0]! > indices[1]!) {
          const tmp = indices[0]!
          indices[0] = indices[1]!
          indices[1] = tmp
        }
      } else {
        indices.sort((a, b) => a - b)
      }
      held.replaced = indices
      const out = held.list.slice()
      wakeWaiting()
      return out
    }

    let updates: Map<string, AgentThread> | undefined
    if (records.length > 0) {
      updates = new Map<string, AgentThread>()
      for (let i = 0; i < records.length; i++) {
        const thread = records[i]!
        if (updates.has(thread.id)) return undefined
        updates.set(thread.id, thread)
      }
    }
    let gone: Set<string> | undefined
    if (removed !== undefined && removed.length > 0) {
      gone = new Set<string>()
      for (let i = 0; i < removed.length; i++) {
        const id = removed[i]!
        if (!held.records.has(id)) return undefined
        gone.add(id)
      }
    }
    // Without a new order the threads are the ones held, in the same order: nothing went and nothing is new.
    if (order === undefined) {
      if (gone !== undefined) return undefined
      for (let i = 0; i < records.length; i++) {
        if (!held.records.has(records[i]!.id)) return undefined
      }
    }
    const ids = order ?? held.order
    const len = ids.length
    const list = new Array<AgentThread>(len)
    const nextRecords = commit ? new Map<string, AgentThread>() : undefined
    const nextIndexById = commit ? new Map<string, number>() : undefined
    const listed = commit ? undefined : new Set<string>()
    const seen: { has(id: string): boolean } = nextIndexById ?? listed!
    for (let index = 0; index < len; index++) {
      const id = ids[index]!
      if (seen.has(id)) return undefined
      const updated = updates?.get(id)
      const record = updated ?? (gone?.has(id) ? undefined : held.records.get(id))
      if (record === undefined) return undefined
      list[index] = record
      if (commit) {
        nextRecords!.set(id, record)
        nextIndexById!.set(id, index)
      } else {
        listed!.add(id)
      }
    }
    // Every changed record has its place, and every held thread is either still listed or said to have gone.
    if (updates !== undefined) {
      for (const id of updates.keys()) if (!seen.has(id)) return undefined
    }
    for (let i = 0; i < held.order.length; i++) {
      const id = held.order[i]!
      if ((gone?.has(id) ?? false) === seen.has(id)) return undefined
    }
    if (!commit) return list
    held = {
      revision,
      records: nextRecords!,
      indexById: nextIndexById!,
      order: order !== undefined ? order.slice() : held.order,
      list,
    }
    const out = list.slice()
    wakeWaiting()
    return out
  }
  const peek = (wire: unknown): AgentThread[] | undefined => resolve(wire, false)
  const apply = (wire: unknown): AgentThread[] | undefined => resolve(wire, true)
  const peekOnArrival = (wire: unknown, waitMs: number): Promise<AgentThread[] | undefined> => {
    const now = peek(wire)
    const base = typeof wire === 'object' && wire !== null ? (wire as { base?: unknown }).base : undefined
    if (now !== undefined || typeof base !== 'number' || (held !== null && held.revision >= base)) return Promise.resolve(now)
    return new Promise(settle => {
      const done = (threads: AgentThread[] | undefined): void => { waiting.delete(answer); clearTimeout(timer); settle(threads) }
      // Called as each broadcast is held: the one the reply was measured from answers it, and one past it gives up.
      const answer = (): void => { if (held !== null && held.revision >= base) done(held.revision === base ? peek(wire) : undefined) }
      const timer = setTimeout(() => done(undefined), waitMs)
      waiting.add(answer)
    })
  }
  return Object.assign(apply, {
    peek,
    current: (): AgentThread[] | undefined => held === null ? undefined : held.list.slice(),
    lastReplaced: (): readonly number[] | undefined => held?.replaced,
    peekOnArrival,
  })
}

function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') return false
  }
  return true
}

function isRecord(value: unknown): value is AgentThread {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string'
}
