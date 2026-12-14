export const CONNECT_RENDERER_ARGUMENT = '--sotto-connect-enabled'
export const CONNECT_LINK = 'phones:connect-link'

/** Only the reply to the main window's request carries the one-use secret. */
export interface DesktopConnectLink {
  readonly link: string
  readonly expiresAt: string
}

/** Twin of the Connect relay's close codes in workers/connect/src/wire.ts. */
export const CONNECT_CLOSE = {
  'relay-off': 4000,
  'too-many-attaches': 4001,
  'too-many-relays': 4002,
  'over-budget': 4003,
  'relay-full': 4004,
  'no-computer': 4005,
  'not-admitted': 4006,
  'closed-by-computer': 4007,
  idle: 4008,
  'too-much-data': 4009,
  'not-proven': 4010,
  replaced: 4011,
  malformed: 4012,
  'record-too-large': 4013,
  'computer-gone': 4014,
} as const

export type ConnectRelayStatus =
  | { state: 'connecting' | 'attached' }
  | { state: 'refused'; reason: keyof typeof CONNECT_CLOSE }
  | { state: 'retrying'; delayMs: number }

export type DesktopConnectStatus = ConnectRelayStatus | { state: 'off' } | { state: 'failed'; reason: 'invalid-address' | 'start-failed' }
