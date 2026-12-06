import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { retryWindowsFileOperation } from '../storage/windowsFileRetry'
import { ANTIGRAVITY_APP_DATA, type AntigravityFolders } from './antigravityFolders'
import { withCliPath } from './cliLookup'
import { ANTIGRAVITY_SIGN_IN_METHODS, type AntigravitySignInMethod } from '../../shared/antigravity'
export { ANTIGRAVITY_SIGN_IN_METHODS, type AntigravitySignInMethod }
import { ACP_MAX_WRITE_BYTES, AcpStdioJsonRpc, acpFrameSchema, acpRpcMessages, pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS, type AcpFrame } from './stdioJsonRpc'

/** Antigravity's `agy acp` over stdio, as T3 Code drives it (the research note, "Launch" and "The protocol"). */
export { ANTIGRAVITY_CLI_FLOOR, compareAntigravityVersions, meetsAntigravityFloor } from './antigravityRelease'
export const ANTIGRAVITY_ACP_VERSION = 1

/** The client did not answer, or answered in a way that leaves the outcome unknown. */
export class AntigravityUncertain extends Error {}
/** Antigravity answered a request with a JSON-RPC error. Only the numeric code is kept; its own words are never published. */
export class AntigravityRejected extends Error {
  readonly code: number | undefined
  /** Whether the error says no one is signed in: `-32000`, or 1.5's `-32603` when it has no sign-in and no browser. */
  readonly signInRequired: boolean
  constructor(code?: number, message?: string) {
    super('Antigravity refused the operation. Review the thread before retrying.')
    this.code = Number.isSafeInteger(code) ? code : undefined
    this.signInRequired = code === -32000 || (code === -32603 && typeof message === 'string' && message.startsWith('No browser is available here'))
  }
}

/** A version `agy --version` prints: `major.minor.patch`. */
const VERSION = /^\d+\.\d+\.\d+$/u

/**
 * The sign-in a process starts with. The key is held in main only, from the credential store, and goes to `agy` in its
 * environment, never in a file, a log or an argument. Project and location are written to `agy`'s own settings.
 */
export interface AntigravitySignIn {
  readonly method: AntigravitySignInMethod
  readonly apiKey?: string | undefined
  readonly project?: string | undefined
  readonly location?: string | undefined
}
export const GOOGLE_ACCOUNT: AntigravitySignIn = { method: 'oauth-personal' }

/** What a sign-in still needs before `agy` can use it, in T3's words, or undefined when it has what it needs. */
export function antigravitySignInIssue(signIn: AntigravitySignIn): string | undefined {
  switch (signIn.method) {
    case 'oauth-personal': return undefined
    case 'oauth-business': return signIn.project && signIn.location ? undefined : 'Gemini Enterprise needs a Google Cloud project and location. Add them in Antigravity’s row in Settings › Providers.'
    case 'gemini-api-key': return signIn.apiKey ? undefined : 'Add a Gemini API key in Antigravity’s row in Settings › Providers.'
    case 'agent-platform': return signIn.apiKey || (signIn.project && signIn.location) ? undefined
      : 'Agent Platform needs an API key, or a Google Cloud project and location. Add them in Antigravity’s row in Settings › Providers.'
  }
}

const safeEnvironment = safeEnvironmentSet(['comspec'], USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS)
/**
 * The environment every `agy` process gets: the shared allow-list, so no other provider's key and no Google credential
 * of the user's (`GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, project variables) reaches it, and then T3's:
 * Sotto's own Gemini folder, file storage, no self-update, and for a Google account the SSH marker that makes 1.5 keep
 * the sign-in in that folder rather than the system keyring. Temporary files go under Sotto's own folder, since each
 * launch unpacks about a gigabyte. `BROWSER` is left unset, so a sign-in prints its page and opens nothing.
 */
export function antigravityEnvironment(folders: AntigravityFolders, signIn: AntigravitySignIn, environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = pickSafeEnvironment(safeEnvironment, environment)
  const temporary = join(folders.root, 'tmp')
  const credential = signIn.method === 'gemini-api-key' && signIn.apiKey ? { GEMINI_API_KEY: signIn.apiKey }
    : signIn.method === 'agent-platform' && signIn.apiKey ? { GOOGLE_API_KEY: signIn.apiKey } : {}
  const ssh = Object.entries(environment).find(([key]) => key.toUpperCase() === 'SSH_CONNECTION')?.[1]
  return { ...env, ...credential,
    ...(signIn.method === 'oauth-personal' ? { SSH_CONNECTION: ssh || '127.0.0.1 0 127.0.0.1 0' } : {}),
    GEMINI_HOME: folders.gemini, AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1', PYTHONUNBUFFERED: '1',
    ...(platform === 'win32' ? { TEMP: temporary, TMP: temporary } : { TMPDIR: temporary }) }
}

/** The arguments every `agy acp` gets: Sotto's Gemini folder and its app data name (relative, as `agy` requires). */
export function antigravityArguments(folders: AntigravityFolders, extra: readonly string[] = []): string[] {
  return ['acp', '--gemini-dir', folders.gemini, '--app-data-dir', ANTIGRAVITY_APP_DATA, ...extra]
}

const settingsWrites = new Map<string, Promise<void>>()

/**
 * `agy`'s own settings in Sotto's app data folder, written before each start as T3 writes them: the sign-in method and,
 * where it has them, the Google Cloud project and location. Never a credential. Everything else `agy` keeps there,
 * such as permission rules a past answer saved, stays as it was.
 *
 * Writes for the same profile serialize behind each other, stage to a unique synced temp file and replace atomically
 * with Windows lock retries so overlapping thread or sign-in starts never lose updates or leave a half-written file.
 */
export async function writeAntigravitySettings(folders: AntigravityFolders, signIn: AntigravitySignIn): Promise<void> {
  const path = join(folders.appData, 'settings.json')
  const key = resolve(path)
  const previous = settingsWrites.get(key) ?? Promise.resolve()
  const run = previous.then(() => writeAntigravitySettingsOnce(folders, path, signIn))
  const tail = run.catch(() => undefined)
  settingsWrites.set(key, tail)
  try {
    await run
  } finally {
    if (settingsWrites.get(key) === tail) settingsWrites.delete(key)
  }
}

async function writeAntigravitySettingsOnce(folders: AntigravityFolders, path: string, signIn: AntigravitySignIn): Promise<void> {
  await mkdir(folders.appData, { recursive: true })
  await mkdir(join(folders.root, 'tmp'), { recursive: true })
  let current: Record<string, unknown> = {}
  let raw: string | undefined
  try {
    raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>
  } catch { /* A missing or unreadable file is written afresh. */ }
  const gcp = { ...(signIn.project ? { project: signIn.project } : {}), ...(signIn.location ? { location: signIn.location } : {}) }
  const { gcp: _previous, ...rest } = current
  void _previous
  const next = { ...rest, auth: { type: signIn.method }, ...(Object.keys(gcp).length ? { gcp } : {}) }
  const text = JSON.stringify(next, null, 2) + '\n'
  if (raw !== undefined && (raw === text || JSON.stringify(current, null, 2) + '\n' === text)) return
  const staged = `${path}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(staged, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await retryWindowsFileOperation(() => rename(staged, path))
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined)
    await rm(staged, { force: true }).catch(() => undefined)
    throw error
  }
}

export type AntigravityFrame = AcpFrame
const ANTIGRAVITY_MESSAGES = acpRpcMessages('Antigravity')

/** One `agy acp` process over stdio. A timeout leaves a request pending, so a late answer still applies and nothing is retried. */
export class AntigravityRpc extends AcpStdioJsonRpc<AntigravityFrame> {
  constructor(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: AntigravityFrame) => Promise<void> | void, lost: () => void) {
    super({
      child: spawnStdioRpcProcess(executable, args, cwd, env),
      timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive,
      lost,
      messages: ANTIGRAVITY_MESSAGES,
      uncertain: message => new AntigravityUncertain(message),
      rejected: error => new AntigravityRejected(error?.code, error?.message),
      applyError: () => new AntigravityUncertain('Antigravity sent an answer Sotto could not read.'),
      // `agy` can print a line of its own before its first frame; only JSON is read.
      ignoreNonJsonLines: true,
      maxWriteBytes: ACP_MAX_WRITE_BYTES,
    })
  }
}

/** The version `agy --version` prints, or undefined when it prints none Sotto can read. */
export function readAntigravityVersion(executable: string, prefix: readonly string[], env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(executable, [...prefix, '--version'], { env: withCliPath(env, executable), windowsHide: true, shell: false, timeout: timeoutMs, killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => {
      const version = (typeof stdout === 'string' ? stdout : '').trim().split(/\r?\n/u).at(-1)?.trim()
      resolve(!error && version && VERSION.test(version) ? version : undefined)
    })
  })
}
