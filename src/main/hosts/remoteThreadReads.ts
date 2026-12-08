import { hostEntityKey, parseHostEntityKey } from '../../shared/clientIdentity'
import type { CoordinationViewsChange, DelegationViewsChange } from '../agents/hostService'

/** How many threads' last reads are kept, newest read first, so views stay visible while a host is away. */
export const KEPT_REMOTE_THREAD_READS = 256

export interface RemoteThreadReadHosts<Host> {
  /** The host's connection the router holds now, if any. */
  connection(hostId: string): Host | undefined
  /** Whether that connection is up: not reconnecting, not dropped. */
  connected(hostId: string): boolean
  /** Monotonic session run of the current connection, preserved across rename and changed on remove/replace. */
  run?(hostId: string): number | undefined
}

export interface RemoteThreadReadSpec<Host, ViewRead> {
  readonly supports: (connection: Host) => boolean
  readonly fetch: (connection: Host, threadId: string) => Promise<ViewRead>
  readonly qualify: (threadKey: string, hostId: string, answer: ViewRead) => ViewRead
  readonly empty: (threadKey: string) => ViewRead
  readonly unsupported: (threadKey: string) => ViewRead
}

/**
 * On-demand window reads of a paired host's thread views (`RemoteDelegationReads`, `RemoteCoordinationReads`), and
 * word of which threads changed. Keeps the last answer for each thread while its host is away, remembers every thread
 * asked for so reconnect tells the window to read it afresh, and drops answers from replaced connections. Nothing here
 * runs on the update path: it reads only when the window asks, and copies only the answer it was given.
 */
export class RemoteThreadReads<Host, ViewRead> {
  /** By the window's key for each thread, oldest read first. */
  private readonly kept = new Map<string, ViewRead>()
  /**
   * Every thread the window has asked for, oldest ask first, whether or not Sotto could read it then, so a view first
   * opened while its host was away is told when the host connects again, as one read earlier is.
   */
  private readonly asked = new Set<string>()
  private readonly listeners = new Set<(threadIds: readonly string[]) => void>()

  protected constructor(
    private readonly hosts: RemoteThreadReadHosts<Host>,
    private readonly spec: RemoteThreadReadSpec<Host, ViewRead>,
  ) {}

  /** What the window shows of `threadKey`: read from its host now, or as Sotto last read it there. */
  async views(threadKey: string): Promise<ViewRead> {
    const key = parseHostEntityKey(threadKey)
    if (!key) return this.spec.empty(threadKey)
    this.asked.delete(threadKey)
    this.asked.add(threadKey)
    if (this.asked.size > KEPT_REMOTE_THREAD_READS) this.asked.delete(this.asked.values().next().value!)
    const connection = this.hosts.connection(key.hostId)
    const run = this.hosts.run?.(key.hostId)
    if (!connection || !this.hosts.connected(key.hostId)) return this.fallback(threadKey, key.hostId)
    if (!this.spec.supports(connection)) return this.spec.unsupported(threadKey)
    let answer: ViewRead
    try { answer = await this.spec.fetch(connection, key.id) } catch { return this.fallback(threadKey, key.hostId) }
    // An answer from a connection a reconnect or forget has since replaced belongs to that connection, not the new one (renaming keeps the same run).
    if (this.hosts.run ? this.hosts.run(key.hostId) !== run : this.hosts.connection(key.hostId) !== connection) return this.fallback(threadKey, key.hostId)
    const read = this.spec.qualify(threadKey, key.hostId, answer)
    this.kept.delete(threadKey)
    this.kept.set(threadKey, read)
    if (this.kept.size > KEPT_REMOTE_THREAD_READS) this.kept.delete(this.kept.keys().next().value!)
    return read
  }

  /** Hears the window keys of threads whose views changed, or whose host was lost or taken again. */
  subscribe(listener: (threadIds: readonly string[]) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** What a host's connection hears: threads it names as changed, or the connection closing. */
  heard(hostId: string, change: DelegationViewsChange | CoordinationViewsChange): void {
    if ('threadIds' in change) this.tell(change.threadIds.map(id => hostEntityKey(hostId, id)))
    else if (!change.connected) this.lostHost(hostId)
  }

  /** The host's connection is lost or reconnecting: its kept reads stand as they were then. */
  lostHost(hostId: string): void { this.tell(this.keysOf(hostId)) }

  /** The router took a connection for the host, new or in place of one: everything kept or asked of it is read afresh. */
  taken(hostId: string): void { this.tell(this.keysOf(hostId)) }

  /** The host is gone from the router: nothing of it is kept. */
  removed(hostId: string): void {
    const keys = this.keysOf(hostId)
    for (const key of keys) { this.kept.delete(key); this.asked.delete(key) }
    this.tell(keys)
  }

  protected keptFallback(kept: ViewRead, hostId: string): ViewRead { void hostId; return kept }

  protected async readConnected<Result>(
    threadKey: string,
    supports: (connection: Host) => boolean,
    read: (connection: Host, threadId: string) => Promise<Result | null>,
  ): Promise<Result | null> {
    const key = parseHostEntityKey(threadKey)
    const connection = key ? this.hosts.connection(key.hostId) : undefined
    if (!key || !connection || !this.hosts.connected(key.hostId) || !supports(connection)) return null
    try { return await read(connection, key.id) } catch { return null }
  }

  private fallback(threadKey: string, hostId: string): ViewRead {
    const kept = this.kept.get(threadKey)
    return kept ? this.keptFallback(kept, hostId) : this.spec.empty(threadKey)
  }

  /** The threads of `hostId` the window has asked for or Sotto has kept a read of. */
  private keysOf(hostId: string): string[] {
    return [...new Set([...this.asked, ...this.kept.keys()])].filter(key => parseHostEntityKey(key)?.hostId === hostId)
  }

  private tell(threadIds: readonly string[]): void {
    if (!threadIds.length) return
    for (const listener of [...this.listeners]) { try { listener(threadIds) } catch { /* A listener's failure is its own. */ } }
  }
}
