import { ownServerAnswer, ownServerDecline, ownServerPending, OWN_SERVER_PERMISSION, type OwnServerPendingBase, type OwnServerToolDetail } from './ownServerAcpHost'

/**
 * What DeepSeek asks the user (ADR-0138, ADR-0004): sandbox escalations built from the buffered `tool_call` update,
 * offering only one-shot allow-once or reject choices.
 */
export const DEEPSEEK_PERMISSION = OWN_SERVER_PERMISSION
export type DeepSeekToolDetail = OwnServerToolDetail
export type DeepSeekPending = OwnServerPendingBase

export function deepseekPending(wireId: string | number, method: string, params: unknown, threadId: string, detail: DeepSeekToolDetail = {}): DeepSeekPending | undefined {
  return ownServerPending({ id: 'deepseek', name: 'DeepSeek', mergeToolCall: false, sandboxBoundary: true }, wireId, method, params, threadId, detail)
}

export function deepseekAnswer(pending: DeepSeekPending, approved?: boolean, permissionChoice?: string): unknown {
  return ownServerAnswer('DeepSeek', pending, approved, permissionChoice)
}

export function deepseekDecline(pending: DeepSeekPending): unknown {
  return ownServerDecline(pending)
}
