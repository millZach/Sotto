import { ownServerAnswer, ownServerDecline, ownServerPending, OWN_SERVER_PERMISSION, type OwnServerPendingBase, type OwnServerToolDetail } from './ownServerAcpHost'

/** Unexpected native requests still reach the user in Full access, with one-time choices only. */
export const HERMES_PERMISSION = OWN_SERVER_PERMISSION
export type HermesToolDetail = OwnServerToolDetail
export type HermesPending = OwnServerPendingBase

export function hermesPending(wireId: string | number, method: string, params: unknown, threadId: string, detail: HermesToolDetail = {}): HermesPending | undefined {
  return ownServerPending({ id: 'hermes', name: 'Hermes', mergeToolCall: true }, wireId, method, params, threadId, detail)
}

export function hermesAnswer(pending: HermesPending, approved?: boolean, permissionChoice?: string): unknown {
  return ownServerAnswer('Hermes', pending, approved, permissionChoice)
}

export function hermesDecline(pending: HermesPending): unknown {
  return ownServerDecline(pending)
}
