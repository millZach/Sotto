import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { findCli, withCliPath, type CliLookupOptions } from './cliLookup'
import type { InteractiveProcess } from './git/gitLauncher'
import { pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, StdioJsonRpc, TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, type RpcWaiterApply } from './stdioJsonRpc'

/**
 * Grok Build's floor: the oldest client Sotto connects (ADR-0042), and what a host's tile says an update needs
 * (ADR-0035). The reason: the adapter reads the ACP 1 shapes 1.0.5 was checked against (docs/research/
 * 2026-09-11-issue-23-grok-acp-verification.md): `initialize._meta.agentVersion` and `_meta.modelState` for the
 * model catalog, `cached_token` sign-in without an API key, and `session/load` for resuming a thread. An older
 * client was never checked for any of them. Move it only after checking a newer one against the adapter contract.
 */
export const GROK_CLI_VERSION = '1.0.5'
export const GROK_ACP_VERSION = 1
export class GrokUncertain extends Error {}
/**
 * The client answered, and the answer was not one Sotto can use: a version or a protocol it refuses, or
 * a shape it does not know. Separate from a lost connection, because only this one is the client's word.
 */
export class GrokUnreadable extends GrokUncertain {}
/** A client Sotto will not drive: an older CLI, another protocol version, or no subscription sign-in. */
export class GrokUnsupported extends Error {}
/** A client older than the version Sotto checked (ADR-0042), carrying the version it reported. */
export class GrokTooOld extends GrokUnsupported { constructor(message: string, readonly version: string) { super(message) } }
/** A client that offers no cached sign-in: Grok Build is not signed in on this machine. */
export class GrokSignedOut extends GrokUnsupported {}
export class GrokRejected extends Error {}
const safeEnvironment = safeEnvironmentSet(TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS)
export function grokEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = pickSafeEnvironment(safeEnvironment, environment)
  for (const key of ['GROK_HOME', 'GROK_AUTH_PATH']) if (environment[key] && isAbsolute(environment[key]!)) env[key] = environment[key]
  return { ...env, GROK_DISABLE_API_KEY_AUTH: '1', GROK_DISABLE_AUTOUPDATER: '1', GROK_DEFAULT_SELECTED_PERMISSION: 'reject', GROK_REMEMBER_TOOL_APPROVALS: '0' }
}
/**
 * Where Grok Build is: its own `~/.grok/bin` first, where its installer (npm's included) keeps the native binary,
 * then the shared CLI lookup (ADR-0036).
 */
export async function findGrokExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  const home = environment.GROK_HOME && isAbsolute(environment.GROK_HOME) ? environment.GROK_HOME : join(lookup.home ?? homedir(), '.grok')
  return findCli({ name: 'grok', first: [join(home, 'bin')] }, { ...lookup, environment })
}
const frameSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(), error: z.unknown().optional() })
export type GrokFrame = z.infer<typeof frameSchema>

/**
 * How a Grok process is started. By default with `spawn` in the calling thread; Usage's limits probe passes the Git
 * launcher's worker thread instead (`launchInteractiveProcess`), so its start never holds main (`grok.ts`).
 */
export type GrokLaunch = (executable: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => InteractiveProcess
const spawnHere: GrokLaunch = (executable, args, { cwd, env }) => spawnStdioRpcProcess(executable, args, cwd, env, false)
const GROK_RETAINED_TIMEOUT_METHODS = new Set(['session/new', 'session/set_model'])
const GROK_MESSAGES = {
  disconnected: 'Grok disconnected.',
  tooManyPending: 'Grok has too many unacknowledged requests. Reconnect before continuing.',
  timedOut: 'Grok did not acknowledge the operation in time.',
  closedBeforeSend: 'Grok disconnected before acknowledgement.',
  closedBeforeReply: 'Grok disconnected before receiving the answer.',
  replyUncertain: 'Grok answer delivery is uncertain.',
  closedBeforeAnswer: 'Grok disconnected before acknowledgement.',
} as const

/** Bounded stdio transport. Late responses still apply; mutation timeouts never trigger retries. */
export class GrokRpc extends StdioJsonRpc<GrokFrame> {
  constructor(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: GrokFrame) => Promise<void> | void, lost: () => void, launch: GrokLaunch = spawnHere) {
    super({
      child: launch(executable, args, { cwd, env: withCliPath(env, executable) }),
      timeoutMs,
      parseFrame: value => frameSchema.parse(value),
      receive,
      lost,
      messages: GROK_MESSAGES,
      uncertain: message => new GrokUncertain(message),
      rejected: () => new GrokRejected('Grok rejected the operation. Review the thread before retrying.'),
      // Sotto's own refusal is the one answer worth repeating; anything else is a shape it could not read.
      applyError: error => error instanceof GrokUnsupported ? error : new GrokUnreadable('Grok sent an invalid response.'),
      failOnApplyError: true,
      replyViaEncode: false,
      closeKillMs: 200,
      dropPendingOnTimeout: method => !GROK_RETAINED_TIMEOUT_METHODS.has(method),
      writeErrorMode: 'reject-and-fail',
    })
  }
  /** `timeoutMs` replaces this process's deadline for one request; its reply, if it comes later, is ignored. */
  request(method: string, params: unknown, apply: RpcWaiterApply = () => undefined, completionOnly = false, timeoutMs = this.timeoutMs): Promise<void> {
    return this.requestApplied(method, params, apply, completionOnly, timeoutMs)
  }
  reply(id: string | number, result: unknown): Promise<void> { return this.replyFrame(id, result) }
}
