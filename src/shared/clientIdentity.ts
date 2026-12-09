import { noteThreadsReplaced, threadsReplacedSince } from './threadListPatches'
import type { AgentState, AgentThread } from './agents'

/** Client-only keys. The host continues to address its entities by their original Sotto IDs. */
export function hostEntityKey(hostId: string | undefined, id: string): string {
  return hostId === undefined ? id : `host:${hostId}:${id}`
}

function isAsciiHex(code: number): boolean {
  return (code >= 48 && code <= 57) || ((code | 32) >= 97 && (code | 32) <= 102)
}

export function parseHostEntityKey(key: string): { hostId: string; id: string } | null {
  // Matches /^host:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}):([\s\S]+)$/iu without regex allocation.
  if (key.length < 43) return null
  const c2 = key.charCodeAt(2)
  if (
    key.charCodeAt(4) !== 58
    || key.charCodeAt(41) !== 58
    || (key.charCodeAt(0) | 32) !== 104
    || (key.charCodeAt(1) | 32) !== 111
    || ((c2 | 32) !== 115 && c2 !== 0x17f)
    || (key.charCodeAt(3) | 32) !== 116
    || key.charCodeAt(13) !== 45
    || key.charCodeAt(18) !== 45
    || key.charCodeAt(23) !== 45
    || key.charCodeAt(28) !== 45
  ) {
    return null
  }
  for (let i = 5; i < 41; i++) {
    if (i === 13 || i === 18 || i === 23 || i === 28) continue
    if (!isAsciiHex(key.charCodeAt(i))) return null
  }
  return { hostId: key.slice(5, 41), id: key.slice(42) }
}

/**
 * Whether a tool request names its thread by a client key. The window's bridge hands this computer's own threads to
 * main by their own IDs, so a key that reaches main names a thread on a paired host, which only that host can read.
 */
export function namesHostThread(request: unknown): boolean {
  return request !== null && typeof request === 'object' && 'threadId' in request && typeof request.threadId === 'string' && parseHostEntityKey(request.threadId) !== null
}

/** Local project defaults use the host's own ID; remote defaults keep their client routing key. */
export function projectWorkingCopyDefaultKey(state: AgentState | null | undefined, projectId: string): string {
  const localHostId = state?.connections ? state.connections.find(host => host.kind === 'local')?.hostId : state?.hostId
  const key = parseHostEntityKey(projectId)
  return key && key.hostId === localHostId ? key.id : projectId
}

const references = new Set(['threadId', 'projectId', 'activeThreadId', 'activeProjectId', 'draftThreadId'])
const referenceLists = new Set(['threadIds', 'busyThreadIds'])
// These are provider observations or user content, never client routing references.
const opaque = new Set(['messages', 'activities', 'messageDeltas', 'activityDeltas', 'attachments', 'draftAttachments', 'questionAnswers', 'payload'])

/** Only named Sotto references cross the identity boundary; arbitrary strings are never rewritten. Copy-on-write when nothing changes. */
export function mapHostReferences<T>(value: T, map: (id: string) => string): T {
  return mapValue(value, map) as T
}
function isMappableObject(value: object, proto: unknown): boolean {
  if ((proto === Object.prototype || proto === null) && !(Symbol.toStringTag in value)) return true
  return Object.prototype.toString.call(value) === '[object Object]'
}

function mapValue(input: unknown, map: (id: string) => string): unknown {
  if (typeof input !== 'object' || input === null) return input
  if (Array.isArray(input)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < input.length; i++) {
      const item = input[i]
      if (typeof item !== 'object' || item === null) continue
      const mapped = mapValue(item, map)
      if (!Object.is(mapped, item)) {
        copy ??= input.slice()
        copy[i] = mapped
      }
    }
    return copy ?? input
  }
  const proto = Object.getPrototypeOf(input) as unknown
  if (!isMappableObject(input, proto)) return input
  const record = input as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const name in record) {
    if (!Object.hasOwn(record, name)) continue
    const child = record[name]
    const mapped = mapEntry(record, name, child, map)
    if (!Object.is(mapped, child)) {
      copy ??= proto === null ? Object.assign(Object.create(null) as Record<string, unknown>, record) : { ...record }
      copy[name] = mapped
    }
  }
  return copy ?? record
}
/** One field of `parent` as `mapHostReferences` writes it: a reference keyed, a list of references keyed, anything else walked. */
function mapEntry(parent: Record<string, unknown>, name: string, child: unknown, map: (id: string) => string): unknown {
  if (typeof child === 'string') {
    return references.has(name) || (name === 'ownerId' && parent.kind === 'thread') ? map(child) : child
  }
  if (typeof child !== 'object' || child === null) return child
  if (referenceLists.has(name) && Array.isArray(child)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < child.length; i++) {
      const item = child[i]
      if (typeof item !== 'string') continue
      const mapped = map(item)
      if (mapped !== item) {
        copy ??= child.slice()
        copy[i] = mapped
      }
    }
    return copy ?? child
  }
  return opaque.has(name) ? child : mapValue(child, map)
}

/**
 * The ID a client gives a thread of a host whose state names `hostId`: keyed by the host the thread names, else that host,
 * and left as it is when the state names no host. `clientAgentState` gives every thread this ID, and the router finds one
 * thread by it without projecting the state.
 */
export function clientThreadId(hostId: string | undefined, id: string, threadHostId?: string): string {
  return hostId === undefined ? id : hostEntityKey(threadHostId ?? hostId, id)
}

/**
 * Project one host's state before combining it with other hosts or putting it in client stores. Threads are keyed from
 * the host's own list and models name no Sotto entity, so neither is walked: the router projects every host's state at
 * its broadcast rate, and the catalog keeps its identity for the revision check at the IPC boundary (#917).
 */
export function clientAgentState(state: AgentState): AgentState {
  return projectClientAgentState(state).output
}

/**
 * One host's state projected for clients (`clientAgentState`), with what it was projected from, so the next projection
 * of that host can reuse each part whose input holds the same values.
 */
export interface ClientAgentStateProjection {
  readonly hostId: string | undefined
  readonly input: AgentState
  readonly output: AgentState
  /** The state's own fields and its host's across the identity boundary, before the host's projects and threads are keyed. */
  readonly fields: Readonly<Record<string, unknown>>
  readonly hostFields: Readonly<Record<string, unknown>>
  /** The records the output's threads were made from, in order: a list of its own, so reading it visits no host's list. */
  readonly threads: readonly AgentThread[]
  /** Original `input.host.threads` array reference when this projection was built, to detect in-place array replacement on the same state object. */
  readonly inputThreads?: readonly AgentThread[] | undefined
  /** How its delegation links were keyed across machines, if they were (`DelegatingKeys`). */
  readonly across?: DelegatingKeys | undefined
}

/**
 * What a desktop with Work across machines on (#1316 part 3, Owl `cross-machine-work`) tells the projection of one host's
 * state, so a delegated thread's link to the thread that delegated to it finds that thread on whichever machine it runs:
 * this computer's own host ID, and the client ID that host knows this computer by. Without it, as in Stable, every link is
 * keyed by the thread's own host, as before #1316.
 */
export interface DelegatingKeys {
  readonly desktopHostId?: string | undefined
  readonly clientId?: string | undefined
  /** Previous client IDs that same host knew this desktop by before a re-pair (#2863). */
  readonly previousClientIds?: readonly string[] | undefined
  /** Whether this desktop's own remote delegation store proves it created `threadId` on this host for `caller` (#2863). */
  readonly ownsThread?: ((threadId: string, caller: string) => boolean) | undefined
  /** Monotonic revision of `ownsThread` so projection memoization stays O(1) when unchanged. */
  readonly ownsThreadRevision?: number | undefined
}
const sameClientIds = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
  left === right || (left !== undefined && right !== undefined && left.length === right.length && left.every((id, index) => id === right[index]))
const sameKeys = (left: DelegatingKeys | undefined, right: DelegatingKeys | undefined): boolean =>
  left === right || (left !== undefined && right !== undefined && left.desktopHostId === right.desktopHostId && left.clientId === right.clientId
    && sameClientIds(left.previousClientIds, right.previousClientIds) && left.ownsThread === right.ownsThread && left.ownsThreadRevision === right.ownsThreadRevision)

type Fields = Readonly<Record<string, unknown>>

/**
 * `clientAgentState(state)`, reusing what `previous`, a projection of the same host, made wherever the input holds the
 * same values: each field of the state and of its host that is the same object or the same plain data, the projects
 * when those are, and each thread whose record holds the same values field for field. The router projects every host
 * on every broadcast, and a host that had not changed was rewritten whole each time (#1335). The values are the ones
 * `clientAgentState` gives; only unchanged parts keep their identity, and nothing in a projection is written into.
 */
export function projectClientAgentState(state: AgentState, previous?: ClientAgentStateProjection, across?: DelegatingKeys): ClientAgentStateProjection {
  const hostId = state.hostId ?? state.host.hostId
  if (hostId === undefined) return { hostId, input: state, output: state, fields: {}, hostFields: {}, threads: [] }
  // A projection keyed across machines otherwise, or not at all, keyed its links otherwise: none of it is reused.
  const last = previous?.hostId === hostId && sameKeys(previous.across, across) ? previous : undefined
  const sameThreadLength = last !== undefined && state.host.threads.length === last.output.host.threads.length
  if (last?.input === state && sameThreadLength && state.host.threads === last.inputThreads) return last
  const key = (id: string): string => hostEntityKey(hostId, id)
  const field = (before: Fields | undefined, made: Fields | undefined, parent: Fields, name: string): unknown =>
    before && made && Object.hasOwn(before, name) && samePlainData(before[name], parent[name]) ? made[name] : mapEntry(parent, name, parent[name], key)
  const host = state.host as unknown as Fields
  const hostFields: Record<string, unknown> = {}
  const lastHostInput = last?.input.host as unknown as Fields | undefined
  for (const name in host) {
    if (!Object.hasOwn(host, name) || name === 'threads' || name === 'models') continue
    hostFields[name] = field(lastHostInput, last?.hostFields, host, name)
  }
  const stateRecord = state as unknown as Fields
  const fields: Record<string, unknown> = {}
  const lastStateInput = last?.input as unknown as Fields | undefined
  for (const name in stateRecord) {
    if (!Object.hasOwn(stateRecord, name)) continue
    fields[name] = name === 'host' ? hostFields : field(lastStateInput, last?.fields, stateRecord, name)
  }
  const mapped = fields as unknown as AgentState, mappedHost = hostFields as unknown as AgentState['host']
  const projects = last && mappedHost.projects === last.hostFields.projects ? last.output.host.projects
    : mappedHost.projects.map(project => ({ ...project, id: hostEntityKey(project.hostId ?? hostId, project.id) }))
  // A host whose list is the one it had keeps every record of it: nothing in a published list is written into.
  const kept = sameThreadLength && state.host.threads === last.inputThreads
  // One whose list was made from the last one's in place is projected again only where it was (#925).
  const replaced = !kept && sameThreadLength && state.host !== last.input.host ? threadsReplacedSince(state.host, last.input.host) : undefined
  let threads: AgentThread[], projected: AgentThread[], moved: number[] | undefined
  if (kept) { threads = last.threads as AgentThread[]; projected = last.output.host.threads }
  else if (replaced && last) ({ threads, projected, moved } = projectReplaced(state.host.threads, replaced, hostId, last, across))
  else { threads = [...state.host.threads]; projected = projectThreads(threads, hostId, last, across) }
  const output = { ...mapped, hostId, host: { ...mappedHost, models: state.host.models, projects, threads: projected } }
  if (kept && last) noteThreadsReplaced(output.host, last.output.host, [])
  else if (moved && last) noteThreadsReplaced(output.host, last.output.host, moved)
  return { hostId, input: state, fields, hostFields, threads, inputThreads: state.host.threads, output, across }
}

/**
 * The host's threads as clients name them, from a list that is the last projection's input with the records at `replaced`
 * replaced in place: only those are read and projected again, each as `projectThreads` would, and every other is the last
 * projection's record. `moved` names the positions whose projected record changed.
 */
function projectReplaced(input: readonly AgentThread[], replaced: ReadonlySet<number>, hostId: string, last: ClientAgentStateProjection, across?: DelegatingKeys): { threads: AgentThread[]; projected: AgentThread[]; moved: number[] } {
  const made = last.output.host.threads, before = last.threads
  const threads = before.slice(), moved: number[] = []
  let projected: AgentThread[] | undefined
  for (const position of replaced) {
    const thread = input[position]!
    threads[position] = thread
    const prior = before[position]!
    if (prior.id === thread.id && sameThreadRecord(prior, thread)) continue
    ;(projected ??= made.slice())[position] = clientThread(thread, hostId, across)
    moved.push(position)
  }
  return { threads, projected: projected ?? made, moved }
}

/** The host's threads as clients name them, each reused from `last` while its record holds the same values. */
function projectThreads(threads: readonly AgentThread[], hostId: string, last: ClientAgentStateProjection | undefined, across?: DelegatingKeys): AgentThread[] {
  const made = last?.output.host.threads
  const before = last?.threads
  let positions: Map<string, number> | undefined
  let unchanged = before !== undefined && made !== undefined && threads.length === made.length
  const projected = threads.map((thread, position) => {
    if (before && made) {
      let at = position
      if (before[at]?.id !== thread.id) {
        if (positions === undefined) {
          positions = new Map<string, number>()
          for (let i = 0; i < before.length; i++) positions.set(before[i]!.id, i)
        }
        at = positions.get(thread.id) ?? -1
      }
      const prior = at < 0 ? undefined : before[at]
      if (prior && sameThreadRecord(prior, thread)) {
        if (at !== position) unchanged = false
        return made[at]!
      }
    }
    unchanged = false
    return clientThread(thread, hostId, across)
  })
  return unchanged ? made! : projected
}

/** One thread as clients name it, from a host whose state names `hostId`. */
function clientThread(thread: AgentThread, hostId: string, across?: DelegatingKeys): AgentThread {
  const own = thread.hostId ?? hostId
  return { ...thread, id: clientThreadId(hostId, thread.id, thread.hostId), projectId: hostEntityKey(own, thread.projectId),
    // The thread that delegated to this one (ADR-0081), and the threads a continuation links (ADR-0089), are named as the
    // window names threads, so their links find them; across machines only where the desktop keys them so (#1316 part 3).
    ...(thread.delegatedBy ? { delegatedBy: across ? delegatingKey(own, thread.delegatedBy, across, thread.id) : hostEntityKey(own, thread.delegatedBy) } : {}),
    ...(thread.swarm ? { swarm: { ...thread.swarm, leadThreadId: hostEntityKey(own, thread.swarm.leadThreadId) } } : {}),
    ...(thread.continuedFrom ? { continuedFrom: keyedLinks(thread.continuedFrom, own) } : {}),
    ...(thread.continuedIn ? { continuedIn: keyedLinks(thread.continuedIn, own) } : {}),
    // So is the thread one began from (#1028), so its note opens it.
    ...(thread.startedFrom ? { startedFrom: keyedLinks(thread.startedFrom, own) } : {}),
    // And the thread holding the folder a bring-back was refused for (#1866), so the hold's Open finds it. The holder
    // works on the same machine as that folder, so it is keyed by this thread's host, as a Git action's hold is.
    ...(thread.bringBack?.heldBy !== undefined ? { bringBack: keyedHolder(thread.bringBack, own) } : {}),
    ...(thread.broughtBack?.heldBy !== undefined ? { broughtBack: keyedHolder(thread.broughtBack, own) } : {}) }
}

/** A bring-back record with the thread holding its folder named as the window names threads. */
function keyedHolder(record: NonNullable<AgentThread['bringBack']>, own: string): NonNullable<AgentThread['bringBack']> {
  return record.heldBy === undefined ? record : { ...record, heldBy: hostEntityKey(own, record.heldBy) }
}

/** How a headless host keys a thread on another machine that delegated to one of its threads through a desktop (#1316 part 2). */
const REMOTE_CALLER = /^relay:([^:]+):([\s\S]+)$/u
/**
 * The window's key for the thread that delegated to a thread on `own` (ADR-0081), with Work across machines on. A thread on
 * the same machine is keyed by that machine, as every link is. One on another machine (#1316) already carries the window's
 * key: a child the desktop relay started here names its parent `host:<hostId>:<threadId>`, and a child a desktop started on
 * a host names its caller `relay:<client>:<caller>`, where the caller is that key or, for the desktop's own thread, its own
 * ID. That ID is this computer's thread only when `<client>` is the client ID the host knows this computer by: another
 * desktop's thread may carry the same ID, and its child stays keyed under its own host, as before. So a delegated thread is
 * found under the thread that delegated to it, whichever machine each runs on (#1316 part 3).
 */
export function delegatingKey(own: string, delegatedBy: string, across: DelegatingKeys, threadId?: string): string {
  // A key is made again exactly as it was written; a link that names no machine stays keyed under its own host.
  const parent = delegatingThreadOfLink(own, delegatedBy, across, threadId)
  return parent.hostId === undefined ? hostEntityKey(own, delegatedBy) : hostEntityKey(parent.hostId, parent.id)
}

/**
 * The thread a `delegatedBy` link on `own` names, by its machine and that machine's ID for it, read as `delegatingKey`
 * reads it: the same machine's thread, one another machine keys, or a desktop's own thread a relay caller names by its
 * bare ID. That last is on `across.desktopHostId` only when its client matches this desktop's current or prior client ID
 * on that host, or when this desktop's own remote delegation store proves it created `threadId` for `caller` (#2863);
 * another desktop's thread names no machine here, so `hostId` is left out (#1217, Watcher naming the thread to direct).
 */
export function delegatingThreadOfLink(own: string, delegatedBy: string, across: DelegatingKeys, threadId?: string): { readonly hostId?: string; readonly id: string } {
  const keyed = parseHostEntityKey(delegatedBy)
  if (keyed) return keyed
  const remote = REMOTE_CALLER.exec(delegatedBy)
  if (!remote) return { hostId: own, id: delegatedBy }
  const client = remote[1]!, caller = remote[2]!
  const keyedCaller = parseHostEntityKey(caller)
  if (keyedCaller) return keyedCaller
  if (across.desktopHostId !== undefined) {
    const ownedByDesktop = across.clientId !== undefined && client === across.clientId
      || across.previousClientIds !== undefined && across.previousClientIds.includes(client)
      || threadId !== undefined && across.ownsThread?.(threadId, caller) === true
    if (ownedByDesktop) return { hostId: across.desktopHostId, id: caller }
  }
  return { id: caller }
}

/**
 * Whether two thread records hold the same fields with the same values: each the same value, or two empty lists. A
 * host builds a new record around the same fields for every thread on each broadcast, and what a published field holds
 * is never written into, so the same object holds the same values.
 */
function sameThreadRecord(left: AgentThread, right: AgentThread): boolean {
  if (left === right) return true
  const a = left as unknown as Fields, b = right as unknown as Fields
  // Counted rather than listed, so the comparison makes nothing: each of one record's fields is on the other with the
  // same value, and the other has no more fields than it.
  let fields = 0
  for (const name in a) {
    fields++
    const value = a[name], other = b[name]
    if (value !== other && !(Array.isArray(value) && Array.isArray(other) && value.length === 0 && other.length === 0)) return false
    if (other === undefined && !Object.hasOwn(b, name)) return false
  }
  for (const name in b) { void name; if (--fields < 0) return false }
  return fields === 0
}

/**
 * Whether two values are the same plain data: equal primitives, the same object, or lists and plain objects whose
 * entries are equal. Anything else, such as a date or a map, must be the same object.
 */
function samePlainData(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) if ((index in left) !== (index in right) || !samePlainData(left[index], right[index])) return false
    return true
  }
  if (Array.isArray(right)) return false
  if (!isMappableObject(left, Object.getPrototypeOf(left)) || !isMappableObject(right, Object.getPrototypeOf(right))) return false
  const a = left as Fields, b = right as Fields
  let keys = 0
  for (const name in a) {
    if (!Object.hasOwn(a, name)) continue
    keys++
    const av = a[name], bv = b[name]
    if (av === bv ? av === undefined && !Object.hasOwn(b, name) : !samePlainData(av, bv)) return false
  }
  for (const name in b) {
    if (Object.hasOwn(b, name) && --keys < 0) return false
  }
  return keys === 0
}

/**
 * A continuation's links (ADR-0089) as the window names threads. Each record's links are keyed once and the copy reused
 * while the record holds the same links, so a broadcast copies none of them and the window's memoised notes stay put.
 */
const keyedLinkCopies = new WeakMap<object, { readonly hostId: string; readonly keyed: unknown }>()
function keyedLinks<T extends { readonly threadId: string } | readonly { readonly threadId: string }[]>(links: T, hostId: string): T {
  const held = keyedLinkCopies.get(links)
  if (held?.hostId === hostId) return held.keyed as T
  const key = <L extends { readonly threadId: string }>(link: L): L => ({ ...link, threadId: hostEntityKey(hostId, link.threadId) })
  const keyed = (Array.isArray(links) ? links.map(key) : key(links as { readonly threadId: string })) as T
  keyedLinkCopies.set(links, { hostId, keyed })
  return keyed
}
