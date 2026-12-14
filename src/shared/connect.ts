import { z } from 'zod'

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

const connectRelayStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['connecting', 'attached']) }),
  z.object({ state: z.literal('refused'), reason: z.enum(Object.keys(CONNECT_CLOSE) as (keyof typeof CONNECT_CLOSE)[]) }),
  z.object({ state: z.literal('retrying'), delayMs: z.number() }),
])
export type ConnectRelayStatus = z.infer<typeof connectRelayStatusSchema>

export const desktopConnectStatusSchema = z.discriminatedUnion('state', [
  ...connectRelayStatusSchema.options,
  z.object({ state: z.literal('off') }),
  z.object({ state: z.literal('failed'), reason: z.enum(['invalid-address', 'start-failed']) }),
])
export type DesktopConnectStatus = z.infer<typeof desktopConnectStatusSchema>
