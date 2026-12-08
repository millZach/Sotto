import { hostEntityKey } from '../../shared/clientIdentity'
import type { CoordinationExchangeView, CoordinationRead, CoordinationReply } from '../../shared/threadCoordination'
import type { HostService } from '../agents/hostService'
import { KEPT_REMOTE_THREAD_READS, RemoteThreadReads, type RemoteThreadReadHosts, type RemoteThreadReadSpec } from './remoteThreadReads'

/** What a remote host's connection offers these reads: its coordination views & on-demand reply reads, when supported. */
export interface RemoteCoordinationHost {
  readonly hostId: string
  readonly service: Pick<HostService, 'supportsCoordinationViews' | 'coordinationViews' | 'coordinationReply'>
}

/** How many threads' last coordination reads are kept, newest read first, so views stay visible while a host reconnects. */
export const KEPT_COORDINATION_READS = KEPT_REMOTE_THREAD_READS

const empty = (threadId: string): CoordinationRead => ({ threadId, sent: [], received: [] })

const COORDINATION_READ_SPEC: RemoteThreadReadSpec<RemoteCoordinationHost, CoordinationRead> = {
  supports: connection => connection.service.supportsCoordinationViews === true && Boolean(connection.service.coordinationViews),
  fetch: (connection, threadId) => connection.service.coordinationViews!(threadId),
  /** Qualifies every peer thread ID using `view.peerHostId ?? hostId` so both same-host and cross-machine peer links open the exact target thread. */
  qualify: (threadKey, hostId, answer) => {
    const qualifyView = (view: CoordinationExchangeView): CoordinationExchangeView => ({ ...view, peerThreadId: hostEntityKey(view.peerHostId ?? hostId, view.peerThreadId) })
    return { threadId: threadKey, sent: answer.sent.map(qualifyView), received: answer.received.map(qualifyView) }
  },
  empty,
  unsupported: empty,
}

/** Window reads of a paired host's parent-to-parent coordination views (ADR-0216, Slice 3), backed by `RemoteThreadReads`. */
export class RemoteCoordinationReads extends RemoteThreadReads<RemoteCoordinationHost, CoordinationRead> {
  constructor(hosts: RemoteThreadReadHosts<RemoteCoordinationHost>) { super(hosts, COORDINATION_READ_SPEC) }

  reply(threadKey: string, exchangeId: string): Promise<CoordinationReply> {
    return this.readConnected(
      threadKey,
      connection => connection.service.supportsCoordinationViews === true && Boolean(connection.service.coordinationReply),
      (connection, threadId) => connection.service.coordinationReply!(threadId, exchangeId),
    )
  }
}
