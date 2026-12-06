import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { environmentFolder, findCli, withCliPath, type CliLookupOptions } from './cliLookup'
import { acpFrameSchema, pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, StdioJsonRpc, TEMP_ENVIRONMENT_KEYS, type AcpFrame, type RpcWaiterApply } from './stdioJsonRpc'

/**
 * Devin's floor: the oldest client Sotto connects (ADR-0042), and what a host's tile says an update needs
 * (ADR-0035). The reason: 3000.14.30821 is the version whose readback of the owned profiles, integration lists and
 * attaching of tool servers passed on `session/new` and `session/load` were checked (ADR-0017, ADR-0022, ADR-0056).
 * 3000.11.92, the floor before it, could no longer be downloaded by November 18, 2026, and every release after it changed
 * what the profile reads back. 3000.10.31 started supplied servers but never attached them, so its threads could not
 * have Sotto's tools. Move it only after checking a newer one against the adapter contract.
 */
export const DEVIN_CLI_VERSION = '3000.14.30821'
export const DEVIN_ACP_VERSION = 1
export class DevinUncertain extends Error {}
/**
 * A check of Devin's own answer refused it, such as the profile readback. It is a verdict whose message the user reads,
 * not a garbled reply, so it reaches the caller as it is instead of as an uncertain response.
 */
export class DevinRefusal extends Error {}
/** Numeric codes and our own method name are diagnostic; native error text/data are never published. */
export class DevinRejected extends Error {
  readonly code: number | undefined
  constructor(code?: number, readonly operation?: string) {
    super('Devin rejected the operation. Review the thread before retrying.')
    this.code = Number.isSafeInteger(code) ? code : undefined
  }
}
const safeEnvironment = safeEnvironmentSet(TEMP_ENVIRONMENT_KEYS)
export function devinEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickSafeEnvironment(safeEnvironment, environment)
}
/**
 * Where Devin's CLI is: the shared CLI lookup (ADR-0036); then on Windows the folder Devin's installer copies its program
 * to, `%LOCALAPPDATA%\devin\cli\bin`, and the older `devin\bin` it leaves in place; then inside the Devin app. The lookup
 * never reads native credentials.
 */
export async function findDevinExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  const app = join('resources', 'app', 'extensions', 'windsurf', 'devin', 'bin')
  const local = environmentFolder(environment, 'LOCALAPPDATA')
  const last = (lookup.platform ?? process.platform) === 'win32'
    ? local ? [join(local, 'devin', 'cli', 'bin'), join(local, 'devin', 'bin'), join(local, 'Programs', 'Devin', app)] : []
    : ['/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin', join(lookup.home ?? homedir(), 'Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin')]
  return findCli({ name: 'devin', last }, { ...lookup, environment })
}
export type DevinFrame = AcpFrame
const DEVIN_MAX_WRITE_BYTES = 1024 * 1024
const DEVIN_MESSAGES = {
  disconnected: 'Devin disconnected.',
  tooManyPending: 'Devin has too many unacknowledged requests. Reconnect before continuing.',
  timedOut: 'Devin did not acknowledge the operation in time.',
  closedBeforeSend: 'Devin disconnected before acknowledgement.',
  encodeFailed: 'Devin could not receive the operation.',
  writeQueueFull: 'Devin could not receive the operation because its output queue is full.',
  replyUncertain: 'Devin answer delivery is uncertain.',
  closedBeforeAnswer: 'Devin disconnected before acknowledgement.',
} as const

/** One bounded ACP process. A timeout leaves the mutation pending so late evidence is applied, never retried. */
export class DevinRpc extends StdioJsonRpc<DevinFrame> {
  constructor(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: DevinFrame) => Promise<void> | void, lost: () => void) {
    super({
      child: spawnStdioRpcProcess(executable, args, cwd, env),
      timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive,
      lost,
      messages: DEVIN_MESSAGES,
      uncertain: message => new DevinUncertain(message),
      rejected: (error, operation) => new DevinRejected(error?.code, operation),
      applyError: error => error instanceof DevinRefusal ? error : new DevinUncertain('Devin sent an invalid response.'),
      failOnApplyError: true,
      failOnEncodeError: true,
      maxWriteBytes: DEVIN_MAX_WRITE_BYTES,
      closeKillMs: 200,
      writeErrorMode: 'fail',
    })
  }
  request(method: string, params: unknown, apply: RpcWaiterApply = () => undefined, completionOnly = false): Promise<void> {
    return this.requestApplied(method, params, apply, completionOnly)
  }
  reply(id: string | number, result: unknown): Promise<void> { return this.replyFrame(id, result) }
}

/** The native --version banner, not ACP agentInfo, establishes the tested CLI build. */
export async function readDevinVersion(executable: string, argsPrefix: string[] = [], env: NodeJS.ProcessEnv = devinEnvironment()): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, [...argsPrefix, '--version'], { env: withCliPath(env, executable), windowsHide: true, shell: false, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 4_096, encoding: 'utf8' }, (error, stdout) => {
      if (error) { reject(new Error('Sotto could not check the installed Devin version. Reinstall Devin and reconnect.')); return }
      const match = /^devin (\d+\.\d+\.\d+)(?: \([a-f0-9]+\))?\s*$/u.exec(stdout)
      if (!match) { reject(new Error('Devin returned an unsupported version banner.')); return }
      resolve(match[1]!)
    })
  })
}
