import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { findCli, withCliPath, type CliLookupOptions } from './cliLookup'
import { comparePrereleaseVersions, parsePrereleaseVersion } from './clientVersions'
import { ACP_MAX_WRITE_BYTES, AcpStdioJsonRpc, acpFrameSchema, acpRpcMessages, pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, type AcpFrame } from './stdioJsonRpc'

/** The oldest Hermes this adapter was tested with; a newer one runs and is shown as past the verified version. */
export const HERMES_CLI_VERSION = '0.23.0'
export const HERMES_ACP_VERSION = 1
/** The client did not answer, or answered in a way that leaves the outcome unknown. */
export class HermesUncertain extends Error {}
/** A check of the harness's own answer refused it: a verdict whose sentence the user reads. */
export class HermesRefusal extends Error {}
/** The harness answered a request with a JSON-RPC error. Only the numeric code is kept; its own words are never published. */
export class HermesRejected extends Error {
  readonly code: number | undefined
  constructor(code?: number) {
    super('Hermes refused the operation. Review the thread before retrying.')
    this.code = Number.isSafeInteger(code) ? code : undefined
  }
}

/** A Hermes version: `X.Y.Z`, with a `-name.N` prerelease such as `-rc.2` sorting before its own release. */
export const parseHermesVersion = parsePrereleaseVersion
/** Negative when `a` is older. A version Sotto cannot read sorts before every one it can, so it never passes the floor. */
export const compareHermesVersions = comparePrereleaseVersions

const safeEnvironment = safeEnvironmentSet(['comspec', 'tmpdir'], TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS)

/** Preserve ordinary process settings without adopting other providers' credentials. */
export function hermesEnvironment(homeDirectory: string, keys: Readonly<Record<string, string>> = {}, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...pickSafeEnvironment(safeEnvironment, environment), ...keys, HERMES_HOME: homeDirectory }
}

/**
 * The user's own `hermes`, found as every other provider's CLI is, then followed to the file itself: pipx, uv and a
 * hand-made link put a symlink on PATH, and Hermes's private Python sits beside the real script, not beside the link.
 * Hermes's official installer keeps its own launcher in a folder of its own, tried after every other place:
 * - On Linux it links `~/.local/bin/hermes` to that launcher only when no other file is there. On Omarchy one is, a stub
 *   that runs another Hermes through mise, which the lookup passes over.
 * - On Windows it adds `%LOCALAPPDATA%\hermes\bin` to the account's PATH, which a Sotto started before the install does
 *   not have.
 */
export async function findHermesExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  const platform = lookup.platform ?? process.platform
  const localAppData = platform === 'win32' ? Object.entries(environment).find(([name]) => name.toLowerCase() === 'localappdata')?.[1] : undefined
  const official = platform === 'linux' ? join(lookup.home ?? homedir(), '.hermes', 'hermes-agent', '.hermes', 'bin')
    : localAppData ? join(localAppData, 'hermes', 'bin') : undefined
  const found = await findCli({ name: 'hermes', ...(official ? { last: [official] } : {}) }, { ...lookup, environment })
  return found && await realpath(found).catch(() => found)
}

function hermesPython(executable: string): string | undefined {
  const bin = dirname(executable)
  const names = process.platform === 'win32' ? ['python.exe', 'python'] : ['python']
  return names.map(name => join(bin, name)).find(path => existsSync(path))
}

/** Keep discovered user tools, but not Hermes's private interpreter, on the toolchain PATH. */
export function withHermesPath(environment: NodeJS.ProcessEnv, executable: string): NodeJS.ProcessEnv {
  const env = withCliPath(environment, executable)
  // The official launcher lives among the user's other tools, not in a private venv.
  if (!hermesPython(executable)) return env
  const key = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  const privateBin = dirname(executable)
  return { ...env, [key]: (env[key] ?? '').split(delimiter).filter(folder => folder !== privateBin).join(delimiter) }
}

/** The stock launchers expose --run-module. Keep the working folder off a venv Python's import path, too. */
export function hermesPythonCommand(executable: string, script: string): { executable: string; args: string[] } {
  const python = hermesPython(executable)
  return python ? { executable: python, args: ['-I', '-c', script] }
    : { executable, args: ['--run-module', 'timeit', '--number', '1', '--repeat', '1', script] }
}

/**
 * Hermes builds an editor picker while it answers `session/new`. On Windows, a fresh profile's picker stamps Hermes's
 * version with `git rev-parse HEAD`, which can hang past its own timeout and hold back the session ID for good, for
 * every model. Sotto supplies the picker itself, so on Windows the session answers with the current model only.
 */
export function hermesAcpCommand(executable: string, prefixArgs: readonly string[], platform: NodeJS.Platform = process.platform): { executable: string; args: string[] } {
  if (platform !== 'win32' || prefixArgs.length) return { executable, args: [...prefixArgs, 'acp'] }
  return hermesPythonCommand(executable, `import gc
import sys
from acp_adapter import model_catalog

def current_model_only(model, provider, base_url):
    return None
model_catalog.build_model_state = current_model_only

from hermes_cli.main import main
sys.argv = ["hermes", "acp"]
# The stock launcher's timeit wrapper disables GC and prints timing on exit.
gc.enable()
main()
sys.stdout = sys.stderr`)
}

const OUTPUT_LIMIT = 64 * 1024
/** Read the CLI version before starting a gateway. */
export async function readHermesVersion(executable: string, env: NodeJS.ProcessEnv, prefixArgs: readonly string[] = []): Promise<string> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(executable, [...prefixArgs, '--version'], { env: withHermesPath(env, executable), windowsHide: true, shell: false, timeout: 30_000,
      killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT, encoding: 'utf8' },
    (error, out, err) => {
      if (error && String(err).includes('no dependency environment is committed for this install')) {
        const quote = (value: string): string => process.platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`
        const home = quote(env.HERMES_HOME!)
        const command = process.platform === 'win32'
          ? `$env:HERMES_HOME = ${home}; & ${quote(executable)} pm repair`
          : `HERMES_HOME=${home} ${quote(executable)} pm repair`
        reject(new Error(`Hermes has no Python packages set up for Sotto's folder. Your threads are kept. This command downloads Python packages; run it in ${process.platform === 'win32' ? 'PowerShell' : 'a terminal'}, then connect again: ${command}`))
      } else resolve(error ? '' : typeof out === 'string' ? out : '')
    })
  })
  const version = stdout.match(/(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/u)?.[1] ?? ''
  if (!parseHermesVersion(version)) throw new Error('Sotto could not read the installed Hermes version. Run Hermes in a terminal to check it, then connect again. Your threads are kept.')
  return version
}

export type HermesFrame = AcpFrame
const HERMES_MESSAGES = acpRpcMessages('Hermes')

/** One `hermes acp` viewer over stdio. A timeout leaves a request pending, so a late answer still applies and nothing is retried. */
export class HermesRpc extends AcpStdioJsonRpc<HermesFrame> {
  constructor(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: HermesFrame) => Promise<void> | void, lost: () => void, pathExecutable = executable) {
    super({
      child: spawnStdioRpcProcess(executable, args, cwd, withHermesPath(env, pathExecutable), false),
      timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive,
      lost,
      messages: HERMES_MESSAGES,
      uncertain: message => new HermesUncertain(message),
      rejected: error => new HermesRejected(error?.code),
      applyError: error => error instanceof HermesRefusal ? error : new HermesUncertain('Hermes sent an answer Sotto could not read.'),
      maxWriteBytes: ACP_MAX_WRITE_BYTES,
    })
  }
}
