import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { environmentFolder, executableFile, findCli, withCliPath, type CliLookupOptions } from './cliLookup'
import { ACP_MAX_WRITE_BYTES, AcpStdioJsonRpc, acpFrameSchema, acpRpcMessages, pickSafeEnvironment, safeEnvironmentSet, spawnStdioRpcProcess, TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS, type AcpFrame } from './stdioJsonRpc'

/**
 * Cursor's floor: the oldest client Sotto connects (ADR-0042, ADR-0128). 2026.10.22-27dcf5f is the version whose ACP
 * agent was checked live: the parameterized model picker, `cursor/list_available_models`, `session/set_config_option`
 * for the model and its effort, `session/load` replaying a whole conversation, `cursor/ask_question` and
 * `cursor/create_plan` as client methods, and `CURSOR_CONFIG_DIR` moving the whole config folder. Move it only after
 * the adapter contract and the live test pass against a newer client.
 */
export const CURSOR_CLI_VERSION = '2026.10.22-27dcf5f'
export const CURSOR_ACP_VERSION = 1
/** The client did not answer, or answered in a way that leaves the outcome unknown. */
export class CursorUncertain extends Error {}
/** A check of Cursor's own answer refused it: a verdict whose sentence the user reads. */
export class CursorRefusal extends Error {}
/** Cursor answered a request with a JSON-RPC error. Only the numeric code is kept; Cursor's own words are never published. */
export class CursorRejected extends Error {
  readonly code: number | undefined
  constructor(code?: number) {
    super('Cursor refused the operation. Review the thread before retrying.')
    this.code = Number.isSafeInteger(code) ? code : undefined
  }
}

/**
 * A Cursor version: `YYYY.MM.DD-<commit>`, or `YYYY.MM.DD-HH-MM-SS-<commit>` from builds that add the time between the
 * date and the commit. Undefined for anything else, which is never compared.
 */
export interface CursorVersion { readonly date: number; readonly time: number; readonly commit: string }
const VERSION = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-([a-f0-9]+)$/u
export function parseCursorVersion(value: string): CursorVersion | undefined {
  const match = VERSION.exec(value.trim())
  if (!match) return undefined
  const [, year, month, day, hours, minutes, seconds, commit] = match
  return { date: Number(year) * 10_000 + Number(month) * 100 + Number(day),
    time: hours === undefined ? 0 : Number(hours) * 10_000 + Number(minutes) * 100 + Number(seconds), commit: commit! }
}
/**
 * Compare two Cursor versions by day, then by the time a newer build adds. The commit decides nothing: two builds of
 * the same moment are the same age. A version Sotto cannot read sorts before every one it can, so it is never newest
 * and never passes the floor. Negative when `a` is older.
 */
export function compareCursorVersions(a: string, b: string): number {
  const left = parseCursorVersion(a), right = parseCursorVersion(b)
  if (!left || !right) return left ? 1 : right ? -1 : 0
  return left.date - right.date || left.time - right.time
}

const safeEnvironment = safeEnvironmentSet(['comspec', 'tmpdir'], TEMP_ENVIRONMENT_KEYS, USER_ENVIRONMENT_KEYS, XDG_ENVIRONMENT_KEYS)
/**
 * The environment every Cursor process gets: the shared allow-list, so no other provider's key and no Cursor key
 * (`CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`) reaches it, Sotto's own Cursor folder (ADR-0128), so nothing a thread does
 * changes the user's own Cursor, and `NO_OPEN_BROWSER`, so a sign-in prints its page instead of opening one.
 * `CURSOR_INVOKED_AS` is what Cursor's own launchers set.
 */
export function cursorEnvironment(configDirectory: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...pickSafeEnvironment(safeEnvironment, environment), CURSOR_CONFIG_DIR: configDirectory, CURSOR_INVOKED_AS: 'agent', NO_OPEN_BROWSER: '1' }
}

/**
 * How a Cursor process is started: the program and the arguments before Cursor's own. On Windows that is the newest
 * version folder's own `node.exe` running its `index.js`, with no shell between; elsewhere `agent`, followed to its
 * version folder so a process keeps the version it started from.
 */
export interface CursorProgram { readonly executable: string; readonly args: readonly string[] }

/** Where Cursor's installer keeps its version folders on this platform. */
export function cursorInstallRoot(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string | undefined {
  if (platform === 'win32') { const local = environmentFolder(environment, 'LOCALAPPDATA'); return local ? join(local, 'cursor-agent') : undefined }
  return join(home, '.local', 'share', 'cursor-agent')
}

/** The newest version folder that holds a program, the way Cursor's own launcher picks it; staged and old trees are passed over. */
export async function newestCursorVersion(versions: string): Promise<string | undefined> {
  const names = await readdir(versions).catch(() => [] as string[])
  return names.filter(name => parseCursorVersion(name)).sort((a, b) => compareCursorVersions(b, a))[0]
}

/**
 * Cursor's program on this computer (ADR-0128): on Windows, the newest version folder's `node.exe` and `index.js`;
 * elsewhere `agent` by the shared CLI lookup (ADR-0036) with `~/.local/bin` first, followed to its real file, or by its
 * other name `cursor-agent`, the only one Homebrew's cask links.
 */
export async function findCursorProgram(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<CursorProgram | undefined> {
  const platform = lookup.platform ?? process.platform
  if (platform === 'win32') {
    const root = cursorInstallRoot(environment, platform)
    if (!root) return undefined
    const version = await newestCursorVersion(join(root, 'versions'))
    if (!version) return undefined
    const folder = join(root, 'versions', version), node = join(folder, 'node.exe'), index = join(folder, 'index.js')
    return await isFile(node) && await isFile(index) ? { executable: node, args: [index] } : undefined
  }
  const first = [join(lookup.home ?? homedir(), '.local', 'bin')], accept = (candidate: string) => cursorAgent(candidate, platform)
  const found = await findCli({ name: 'agent', first, accept }, { ...lookup, environment })
    ?? await findCli({ name: 'cursor-agent', first, accept }, { ...lookup, environment })
  return found ? { executable: found, args: [] } : undefined
}
/**
 * An `agent` or `cursor-agent` that is Cursor's: its real file sits in Cursor's program folder, beside the `node` and
 * `index.js` it runs. That real file is the one handed back, so the PATH the lookup remembers for it (`withCliPath`) is
 * found under the path Cursor is started by.
 * `agent` is a common name, and other programs use it: Grok Build's installer puts an `agent` of its own beside `grok`
 * in `~/.grok/bin`, which its installer adds to PATH, and that one must never be started as Cursor.
 */
async function cursorAgent(candidate: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const executable = await executableFile(candidate, platform)
  if (!executable) return undefined
  const real = await realpath(executable).catch(() => executable)
  return await isFile(join(dirname(real), 'index.js')) && await isFile(join(dirname(real), 'node')) ? real : undefined
}
const isFile = (path: string): Promise<boolean> => stat(path).then(info => info.isFile(), () => false)
/** Cursor's program as one path, for the checks that need only that: its `node.exe` on Windows, its `agent` elsewhere. */
export async function findCursorExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: Omit<CliLookupOptions, 'environment'> = {}): Promise<string | undefined> {
  return (await findCursorProgram(environment, lookup))?.executable
}
/** The program a path names: Cursor's `node.exe` runs the `index.js` beside it; anything else runs as it is. */
export function cursorProgramOf(executable: string): CursorProgram {
  return /^node(?:\.exe)?$/iu.test(basename(executable)) ? { executable, args: [join(dirname(executable), 'index.js')] } : { executable, args: [] }
}

const OUTPUT_LIMIT = 64 * 1024
function run(program: CursorProgram, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number, cwd?: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve => {
    execFile(program.executable, [...program.args, ...args], { env: withCliPath(env, program.executable), windowsHide: true, shell: false, timeout: timeoutMs,
      killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT, encoding: 'utf8', ...(cwd ? { cwd } : {}) },
    (error, stdout) => resolve({ ok: !error, stdout: typeof stdout === 'string' ? stdout : '' }))
  })
}
/** The version Cursor prints for `--version`, which is its version folder's name. */
export async function readCursorVersion(program: CursorProgram, env: NodeJS.ProcessEnv): Promise<string> {
  const { ok, stdout } = await run(program, ['--version'], env, 30_000)
  const version = stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? ''
  if (!ok || !parseCursorVersion(version)) throw new Error('Sotto could not read the installed Cursor version. Reinstall Cursor’s CLI, then connect again.')
  return version
}
const statusSchema = z.object({ status: z.string().optional(), isAuthenticated: z.boolean().optional() }).passthrough()
/**
 * Whether Cursor is signed in on this computer, from `agent status --format json`. Only the verdict is read: the
 * account's name and email in the same answer are never kept. Cursor asks its servers, which takes a few seconds.
 */
export async function readCursorSignIn(program: CursorProgram, env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<'signed-in' | 'signed-out' | 'unknown'> {
  const { stdout } = await run(program, ['status', '--format', 'json'], env, timeoutMs)
  try {
    const status = statusSchema.parse(JSON.parse(stdout.slice(stdout.indexOf('{'))))
    if (status.isAuthenticated === true || status.status === 'authenticated') return 'signed-in'
    if (status.isAuthenticated === false || status.status === 'unauthenticated') return 'signed-out'
  } catch { /* Anything else says nothing about the sign-in. */ }
  return 'unknown'
}

/**
 * Sotto's rules in its Cursor folder (ADR-0128), written before every Cursor process starts: Sotto's own tool servers
 * allowed by name and nothing denied, Cursor's allowlist mode, and no vim keys. Everything else Cursor keeps in the
 * file is Cursor's and stays as it was, except a rule a past answer saved, which Sotto never gives. One folder serves
 * every thread, so the rules name every Sotto server; a thread can still reach only the servers it was given.
 */
export async function writeCursorConfig(configDirectory: string, servers: readonly string[]): Promise<void> {
  await writeCursorRules(configDirectory, { allow: [...new Set(servers)].sort().map(name => `Mcp(${name}:*)`), deny: [] })
}
/**
 * What Sotto's side-call Cursor folder denies (ADR-0128, ADR-0026): a side call uses no tools. Checked live against
 * 2026.10.22-27dcf5f in `ask` mode and `agent` mode: `Read(**)` stops reads, searches and file listings (each completes
 * with nothing), `Shell(*)` stops commands and `Write(**)` edits, with no permission asked. `WebFetch(*)` and `Mcp(*:*)`
 * only take fetches and tools off the allowlist, so Cursor asks about them, and a side call answers every request
 * `cancelled`. Deny wins over allow.
 */
export const CURSOR_SIDE_DENY = ['Read(**)', 'Write(**)', 'Shell(*)', 'WebFetch(*)', 'Mcp(*:*)'] as const
/** Sotto's side-call Cursor folder, written before each side call starts: nothing allowed, every tool denied. */
export async function writeCursorSideConfig(configDirectory: string): Promise<void> {
  await writeCursorRules(configDirectory, { allow: [], deny: [...CURSOR_SIDE_DENY] })
}
async function writeCursorRules(configDirectory: string, permissions: { allow: string[]; deny: string[] }): Promise<void> {
  await mkdir(configDirectory, { recursive: true })
  const path = join(configDirectory, 'cli-config.json')
  let current: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>
  } catch { /* A missing or unreadable file is written afresh. */ }
  const editor = current.editor && typeof current.editor === 'object' && !Array.isArray(current.editor) ? current.editor as Record<string, unknown> : {}
  const next = { ...current, version: 1, editor: { ...editor, vimMode: false },
    permissions, approvalMode: 'allowlist' }
  const text = JSON.stringify(next, null, 2) + '\n'
  if (JSON.stringify(current, null, 2) + '\n' === text) return
  // Written beside and moved into place, so a Cursor process starting meanwhile never reads half a file.
  const staged = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(staged, text, 'utf8')
  try { await rename(staged, path) }
  catch {
    // Windows refuses the move while another process holds the file; the rules are written in place instead.
    await rm(staged, { force: true }).catch(() => undefined)
    await writeFile(path, text, 'utf8')
  }
}

export type CursorFrame = AcpFrame
const CURSOR_MESSAGES = acpRpcMessages('Cursor')

/** One Cursor `agent acp` process over stdio. A timeout leaves a request pending, so a late answer still applies and nothing is retried. */
export class CursorRpc extends AcpStdioJsonRpc<CursorFrame> {
  constructor(program: CursorProgram, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number,
    receive: (frame: CursorFrame) => Promise<void> | void, lost: () => void) {
    super({
      child: spawnStdioRpcProcess(program.executable, [...program.args, ...args], cwd, env),
      timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive,
      lost,
      messages: CURSOR_MESSAGES,
      uncertain: message => new CursorUncertain(message),
      rejected: error => new CursorRejected(error?.code),
      applyError: error => error instanceof CursorRefusal ? error : new CursorUncertain('Cursor sent an answer Sotto could not read.'),
      maxWriteBytes: ACP_MAX_WRITE_BYTES,
    })
  }
}

/**
 * The newest version Cursor's install script downloads, which it names in its download address (ADR-0128): the one
 * place Cursor says what it has published.
 */
export function cursorPublishedVersion(script: string): string | undefined {
  const match = /downloads\.cursor\.com\/lab\/([0-9.]+(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+)\//u.exec(script)
  return match && parseCursorVersion(match[1]!) ? match[1] : undefined
}
