import { hostEntityKey } from '../../shared/clientIdentity'
import type { DelegationBrief, DelegationsRead, DelegationView } from '../../shared/delegation'
import type { HostService } from '../agents/hostService'
import { KEPT_REMOTE_THREAD_READS, RemoteThreadReads, type RemoteThreadReadHosts, type RemoteThreadReadSpec } from './remoteThreadReads'

/** What a remote host's connection offers these reads: its service's delegation reads, when it has them. */
export interface RemoteDelegationHost {
  readonly hostId: string
  readonly service: Pick<HostService, 'supportsDelegationViews' | 'delegationViews' | 'delegationBrief'>
}

/** How many threads' last reads are kept, newest read first, so a thread's roster still shows them while its host is away. */
export const KEPT_DELEGATION_READS = KEPT_REMOTE_THREAD_READS

const none = (threadId: string, unread: NonNullable<DelegationsRead['unread']>): DelegationsRead => ({ threadId, delegations: [], received: [], unread })

const DELEGATION_READ_SPEC: RemoteThreadReadSpec<RemoteDelegationHost, DelegationsRead> = {
  supports: connection => connection.service.supportsDelegationViews === true && Boolean(connection.service.delegationViews),
  fetch: (connection, threadId) => connection.service.delegationViews!(threadId),
  /** A host's answer with every thread it names keyed by that host, as the window names them. */
  qualify: (threadKey, hostId, answer) => {
    const keyed = <View extends DelegationView>(view: View): View => view.thread === undefined ? view : { ...view, thread: hostEntityKey(hostId, view.thread) }
    return { threadId: threadKey, delegations: answer.delegations.map(keyed), received: answer.received.map(keyed) }
  },
  empty: threadKey => none(threadKey, 'not-connected'),
  unsupported: threadKey => none(threadKey, 'older-host'),
}

/**
 * The window's reads of a remote host's own threads' delegations (#1310), backed by `RemoteThreadReads`. While the
 * host is not connected the window still shows what Sotto last read there, as it stood when the connection was lost
 * (`lastRead`), never an outcome guessed from nothing; once it connects again every kept thread is read afresh,
 * `unknown` included.
 */
export class RemoteDelegationReads extends RemoteThreadReads<RemoteDelegationHost, DelegationsRead> {
  /** When Sotto lost each host it no longer hears, until it connects again. */
  private readonly lost = new Map<string, string>()

  constructor(hosts: RemoteThreadReadHosts<RemoteDelegationHost>, private readonly now: () => Date = () => new Date()) { super(hosts, DELEGATION_READ_SPEC) }

  /** The newest brief `threadKey` was sent, read from its host while it is connected; none while it is not. */
  async brief(threadKey: string): Promise<DelegationBrief> {
    const brief = await this.readConnected(
      threadKey,
      connection => connection.service.supportsDelegationViews === true && Boolean(connection.service.delegationBrief),
      (connection, threadId) => connection.service.delegationBrief!(threadId),
    )
    return brief === null ? null : { threadId: threadKey, text: brief.text }
  }

  override lostHost(hostId: string): void {
    if (this.lost.has(hostId)) return
    this.lost.set(hostId, this.now().toISOString())
    super.lostHost(hostId)
  }

  override taken(hostId: string): void { this.lost.delete(hostId); super.taken(hostId) }
  override removed(hostId: string): void { this.lost.delete(hostId); super.removed(hostId) }

  protected override keptFallback(kept: DelegationsRead, hostId: string): DelegationsRead {
    return { ...kept, lastRead: this.lost.get(hostId) ?? this.now().toISOString() }
  }
}
