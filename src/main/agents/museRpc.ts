import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { CliLookupOptions } from './cliLookup'
import { findMuseNativeExecutable } from './museClientInstall'
import { pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, StdioJsonRpc, TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS } from './stdioJsonRpc'

/**
 * Muse's floor: the oldest client Sotto connects (ADR-0042), and what a host's tile says an update needs
 * (ADR-0035). 1.1.1 is the client this adapter was checked against (ADR-0079): MSP envelope schema 1 over
 * `muse serve`, with `session/resume` serving folded history and the view stream carrying turns live.
 * Move it only after checking a newer client against the adapter contract.
 */
export const MUSE_CLI_VERSION = '1.1.1'
export const MUSE_MSP_VERSION = 1
export class MuseUncertain extends Error {}
/** The client answered, and the answer was not a shape Sotto can read. Only this one is the client's word. */
export class MuseUnreadable extends MuseUncertain {}
/** A client Sotto will not drive: an older CLI or another MSP version. */
export class MuseUnsupported extends Error {}
/** A client older than the version Sotto checked (ADR-0042), carrying the version it reported. */
export class MuseTooOld extends MuseUnsupported { constructor(message: string, readonly version: string) { super(message) } }
/**
 * The client refused a command outright. `kind` and `reason` are the wire error's own stable words, which the
 * adapter branches on (an approval-mode ceiling is `commandRejected`/`approval_mode_ceiling`); the sentence a
 * user reads is always Sotto's, never the client's message.
 */
export class MuseRejected extends Error {
  /** `code` is the wire error's JSON-RPC code: -32601 is a method this client does not have. */
  constructor(message: string, readonly kind?: string, readonly reason?: string, readonly code?: number) { super(message) }
}
const safeEnvironment = safeEnvironmentSet(['tmpdir'], TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS)
/**
 * The environment a Muse process gets: the shared allow-list and nothing else. `META_API_KEY` is not on it, so a
 * thread always runs on the sign-in Muse itself holds (`muse login`, or credentials stored with `muse auth`),
 * never on a key that happened to be in Sotto's own environment (ADR-0079).
 */
export function museEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickSafeEnvironment(safeEnvironment, environment)
}
/** The shared lookup order, resolving maker launchers to their current native binary (ADR-0079). */
export async function findMuseExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  return findMuseNativeExecutable(environment, lookup)
}
/** A UUIDv7, which every MSP command carries as its idempotency handle. Time-ordered, so retries sort after the first try. */
export function museCommandId(): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
const errorSchema = z.object({ code: z.number(), message: z.string(),
  data: z.looseObject({ kind: z.string().optional(), reason: z.string().optional() }).optional() })
const frameSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(), error: errorSchema.optional() })
export type MuseFrame = z.infer<typeof frameSchema>
const MUSE_MESSAGES = {
  disconnected: 'Muse disconnected.',
  tooManyPending: 'Muse has too many unacknowledged requests. Reconnect before continuing.',
  timedOut: 'Muse did not acknowledge the operation in time.',
  closedBeforeSend: 'Muse disconnected before acknowledgement.',
  closedBeforeAnswer: 'Muse disconnected before acknowledgement.',
} as const

/** Bounded stdio transport for one `muse serve` host. A timeout never retries: the adapter reconciles instead. */
export class MuseRpc {
  private readonly rpc: StdioJsonRpc<MuseFrame>
  readonly closed: Promise<void>
  constructor(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: MuseFrame) => Promise<void> | void, lost: () => void) {
    this.rpc = new StdioJsonRpc({
      child: spawnStdioRpcProcess(executable, args, cwd, env),
      timeoutMs,
      parseFrame: value => frameSchema.parse(value),
      receive,
      lost,
      messages: MUSE_MESSAGES,
      uncertain: message => new MuseUncertain(message),
      rejected: error => new MuseRejected('Muse rejected the operation. Review the thread before retrying.', error?.data?.kind, error?.data?.reason, error?.code),
      closeKillMs: 200,
      dropPendingOnTimeout: () => true,
      writeErrorMode: 'reject-and-fail',
    })
    this.closed = this.rpc.closed
  }
  /** The client process's ID, for telling one thread's process from another's. */
  get pid(): number | undefined { return this.rpc.pid }
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> { return this.rpc.requestValue(method, params, timeoutMs) }
  notify(method: string, params?: unknown): void { this.rpc.notify(method, params) }
  write(frame: unknown): void { this.rpc.write(frame) }
  close(): void { this.rpc.close() }
}
