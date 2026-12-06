import { execFile } from 'node:child_process'
import { findCli, withCliPath, type CliLookupOptions } from './cliLookup'
import { comparePrereleaseVersions, parsePrereleaseVersion } from './clientVersions'
import { ACP_MAX_WRITE_BYTES, AcpStdioJsonRpc, acpFrameSchema, acpRpcMessages, pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, type AcpFrame } from './stdioJsonRpc'

/**
 * DeepSeek's floor: the oldest client Sotto connects (ADR-0042, ADR-0138). 0.2.1-rc.2 is the version whose
 * ACP profile was checked live (docs/research/2026-10-24-deepseek-harness-acp-probe.md): `dsh --profile acp` with
 * `session/new`, `session/resume`, `session/close`, grouped model and `reasoning_effort` config options, sandbox
 * escalation through `session/request_permission` offering one-shot choices only, HTTP MCP mounts, committed
 * message updates and `session/cancel`. Move it only after the adapter contract and the live test pass against a
 * newer client.
 */
export const DEEPSEEK_CLI_VERSION = '0.2.1-rc.2'
export const DEEPSEEK_ACP_VERSION = 1
/** The client did not answer, or answered in a way that leaves the outcome unknown. */
export class DeepSeekUncertain extends Error {}
/** A check of the harness's own answer refused it: a verdict whose sentence the user reads. */
export class DeepSeekRefusal extends Error {}
/** The harness answered a request with a JSON-RPC error. Only the numeric code is kept; its own words are never published. */
export class DeepSeekRejected extends Error {
  readonly code: number | undefined
  constructor(code?: number) {
    super('DeepSeek refused the operation. Review the thread before retrying.')
    this.code = Number.isSafeInteger(code) ? code : undefined
  }
}

/** A `dsh` version: `X.Y.Z`, with a `-name.N` prerelease such as `-rc.2` sorting before its own release. */
export const parseDeepSeekVersion = parsePrereleaseVersion
/** Negative when `a` is older. A version Sotto cannot read sorts before every one it can, so it never passes the floor. */
export const compareDeepSeekVersions = comparePrereleaseVersions

const safeEnvironment = safeEnvironmentSet(['comspec', 'tmpdir'], TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS)

/** The harness's sandbox modes, as its base profile reads them from the process environment (ADR-0138). */
export type DeepSeekSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * The environment every DeepSeek process gets: the shared allow-list, so no provider's key reaches it
 * (`DEEPSEEK_API_KEY` included), Sotto's own harness folder as `DSH_HOME` (ADR-0138), the thread's sandbox mode,
 * and one placeholder key variable per model server route, which the adapter names in `keys`. A keyless server
 * ignores the value; the harness's OpenAI-compatible transport still requires one to be present.
 */
export function deepseekEnvironment(homeDirectory: string, mode: DeepSeekSandboxMode, keys: Readonly<Record<string, string>> = {}, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...pickSafeEnvironment(safeEnvironment, environment), ...keys, DSH_HOME: homeDirectory, DSH_PERMISSION_MODE: mode }
}

/** Where DeepSeek is: `dsh` by the shared CLI lookup (ADR-0036). */
export async function findDeepSeekExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  return findCli({ name: 'dsh' }, { ...lookup, environment })
}

const OUTPUT_LIMIT = 64 * 1024
/** The version `dsh --version` prints. The ACP handshake's agent version is a hardcoded `0.0.1`, so the floor reads this. */
export async function readDeepSeekVersion(executable: string, env: NodeJS.ProcessEnv, prefixArgs: readonly string[] = []): Promise<string> {
  const stdout = await new Promise<string>(resolve => {
    execFile(executable, [...prefixArgs, '--version'], { env: withCliPath(env, executable), windowsHide: true, shell: false, timeout: 30_000,
      killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT, encoding: 'utf8' },
    (error, out) => resolve(error ? '' : typeof out === 'string' ? out : ''))
  })
  const version = stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? ''
  if (!parseDeepSeekVersion(version)) throw new Error('Sotto could not read the installed DeepSeek version. Reinstall it, then connect again.')
  return version
}

export type DeepSeekFrame = AcpFrame
const DEEPSEEK_MESSAGES = acpRpcMessages('DeepSeek')

/** One `dsh --profile acp` process over stdio. A timeout leaves a request pending, so a late answer still applies and nothing is retried. */
export class DeepSeekRpc extends AcpStdioJsonRpc<DeepSeekFrame> {
  constructor(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: DeepSeekFrame) => Promise<void> | void, lost: () => void) {
    super({
      child: spawnStdioRpcProcess(executable, args, cwd, env),
      timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive,
      lost,
      messages: DEEPSEEK_MESSAGES,
      uncertain: message => new DeepSeekUncertain(message),
      rejected: error => new DeepSeekRejected(error?.code),
      applyError: error => error instanceof DeepSeekRefusal ? error : new DeepSeekUncertain('DeepSeek sent an answer Sotto could not read.'),
      maxWriteBytes: ACP_MAX_WRITE_BYTES,
    })
  }
}
