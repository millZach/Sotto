import { spawn } from 'node:child_process'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'

/**
 * Windows' PATH as it is now, the machine's and the account's, read from the registry (ADR-0036). Sotto's own
 * environment is the one it was started with, so a client installed since, whose installer added its folder to PATH
 * (Claude Code's WinGet package, Hermes's installer, pnpm's setup), is on these and not on it. This is the Windows
 * counterpart of a POSIX login shell's PATH. Nothing here logs: a path can name the user.
 */

const REGISTRY_TIMEOUT_MS = 5_000
/** How long after asking `reg.exe` to stop the reading gives up on it anyway. */
const REGISTRY_STOP_MS = 1_000
/**
 * The most of one key's export that is read. An export is UTF-16 and writes each byte of an expandable value as two hex
 * digits and a comma, about thirteen bytes for each letter, so this holds a PATH of Windows' full 32,767 letters and the
 * key's other values beside it.
 */
const EXPORT_MAX_BYTES = 1024 * 1024
/** How long one reading answers for: long enough for one connect, short enough that the next sees a new install. */
const REGISTRY_FRESH_MS = 15_000
const MACHINE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
const USER_KEY = 'HKCU\\Environment'
/**
 * The variables Windows sets for the whole computer rather than in the machine's key, which the machine's own values
 * may name (`%SystemRoot%\system32`, `%ProgramFiles%\Git\cmd`).
 */
const COMPUTER_VARIABLES = ['systemroot', 'systemdrive', 'windir', 'programfiles', 'programfiles(x86)', 'programw6432', 'commonprogramfiles',
  'commonprogramfiles(x86)', 'commonprogramw6432', 'programdata', 'allusersprofile', 'public', 'computername']
/** How many variables deep one name is followed: further is a loop, `A=%B%` and `B=%A%`. */
const EXPAND_DEPTH = 8
/** A folder named from a drive's root: `C:\…` or `C:/…`, never `\…`, `C:…` or a network path. */
const DRIVE_ROOTED = /^[A-Za-z]:[\\/]/u
let registryReading: { readonly at: number; readonly folders: Promise<readonly string[]> } | undefined

/** One value of an environment key: its text, and whether Windows expands the variables it names (`REG_EXPAND_SZ`). */
interface RegistryValue { readonly text: string; readonly expands: boolean }
type RegistryValues = ReadonlyMap<string, RegistryValue>

function variable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}
const absolute = (value: string | undefined): string | undefined => value && win32.isAbsolute(value) ? value : undefined

/**
 * The folders on PATH as Windows builds a new login's, as the registry holds them now. A variable such as `PNPM_HOME`
 * that an installer set since Sotto started is in the registry too. Each key is exported with `reg.exe` and no shell
 * to a file in a folder of Sotto's own, five seconds and 1 MiB at most for each, and the folder is removed once it is
 * read. An export is UTF-16, so a folder is read exactly whatever letters its name holds; `reg query` writes in the
 * console's code page, which has no letter for most of them. A reading is shared by lookups within fifteen seconds
 * of each other.
 *
 * The registry is this computer's, so it is read for Sotto's own environment and no other: its variables expand what
 * it holds, and the one reading kept is the one every lookup over that environment shares. A lookup over an
 * environment it is given, as a test or a caller supplies one, never calls this (`findClis`).
 */
export function windowsPath(): Promise<readonly string[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  const now = Date.now()
  if (registryReading && now - registryReading.at < REGISTRY_FRESH_MS) return registryReading.folders
  const folders = readWindowsPath(process.env).catch(() => [] as readonly string[])
  registryReading = { at: now, folders }
  return folders
}
async function readWindowsPath(environment: NodeJS.ProcessEnv): Promise<readonly string[]> {
  const root = absolute(variable(environment, 'SystemRoot')) ?? absolute(variable(environment, 'windir'))
  if (!root) return []
  // A Windows folder is read with Windows' path rules on every runner; the export folder is this computer's own.
  const reg = win32.join(root, 'System32', 'reg.exe')
  const folder = await mkdtemp(join(tmpdir(), 'sotto-path-'))
  try {
    const [machine, user] = await Promise.all([MACHINE_KEY, USER_KEY].map((key, index) => exportKey(reg, key, join(folder, `${index}.reg`))))
    return registryPathFolders(machine, user, environment)
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
}

/**
 * The folders on a new login's PATH: the machine's `Path` and then the account's, the order Windows puts them in. A
 * machine folder is expanded with the machine's own variables and the ones Windows sets for the whole computer, never
 * the account's, which any program the account runs may set. An account folder is expanded with Sotto's own
 * variables, the machine's over them and the account's over both, as a new login's are. As Windows does, only an
 * expandable value is expanded, and a variable that names another is followed. A folder that still holds a `%`, one not
 * named from a drive's root and a network folder are dropped: opening a network folder can sign in to its server.
 */
function registryPathFolders(machine: RegistryValues | undefined, user: RegistryValues | undefined, environment: NodeJS.ProcessEnv): string[] {
  const own = new Map(Object.entries(environment).flatMap(([name, text]) => text === undefined ? [] : [[name.toLowerCase(), { text, expands: false }] as const]))
  const withKeys = (scope: Map<string, RegistryValue>, ...keys: (RegistryValues | undefined)[]): Map<string, RegistryValue> => {
    for (const values of keys) for (const [name, value] of values ?? []) if (name !== 'path') scope.set(name, value)
    return scope
  }
  const computer = new Map(COMPUTER_VARIABLES.flatMap(name => own.has(name) ? [[name, own.get(name)!] as const] : []))
  return [...pathFolders(machine?.get('path'), withKeys(computer, machine)), ...pathFolders(user?.get('path'), withKeys(new Map(own), machine, user))]
}
function pathFolders(path: RegistryValue | undefined, scope: RegistryValues): string[] {
  if (!path) return []
  const folder = (entry: string): string => entry.trim().replace(/^"|"$/gu, '')
  // Each entry is expanded on its own, so one that cannot be drops only itself; Windows expands Path as one string,
  // so a variable holding several folders, or a quoted one, is split and unquoted once expanded.
  return path.text.split(';').map(folder)
    .flatMap(entry => (path.expands ? expandWindows(entry, scope) : entry)?.split(';').map(folder) ?? [])
    .filter(entry => DRIVE_ROOTED.test(entry) && !entry.includes('%'))
}
/**
 * Windows' own way of naming a variable in a path, expanded, or undefined when one is unknown or goes too deep. A
 * variable's expandable value may name another, as `PNPM_HOME`'s `%LOCALAPPDATA%\pnpm` does, which is followed in turn;
 * a plain value, and one of Sotto's own, is already what it says.
 */
function expandWindows(text: string, scope: RegistryValues, depth = 0): string | undefined {
  let unknown = false
  const expanded = text.replace(/%([^%]+)%/gu, (whole, name: string) => {
    const value = scope.get(name.toLowerCase())
    const found = value === undefined ? undefined
      : !value.expands || !value.text.includes('%') ? value.text
        : depth < EXPAND_DEPTH ? expandWindows(value.text, scope, depth + 1) : undefined
    if (found === undefined) unknown = true
    return found ?? whole
  })
  return unknown ? undefined : expanded
}

/** One key's string values as `reg export` writes them, by name in lower case, or undefined when it could not. */
function exportKey(reg: string, key: string, file: string): Promise<RegistryValues | undefined> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(reg, ['export', key, file, '/y'], { stdio: 'ignore', windowsHide: true, shell: false })
    } catch { resolve(undefined); return }
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearTimeout(giveUp)
      resolve(code === 0 ? readExport(file) : undefined)
    }
    // Asked to stop, `reg.exe` is waited for a moment longer, so its file is closed before its folder is removed.
    const timer = setTimeout(() => child.kill(), REGISTRY_TIMEOUT_MS)
    const giveUp = setTimeout(() => finish(null), REGISTRY_TIMEOUT_MS + REGISTRY_STOP_MS)
    child.once('error', () => finish(null))
    child.once('close', code => finish(code))
  })
}
/** The values in an export file, when it is the size and the UTF-16 an export is. */
async function readExport(file: string): Promise<RegistryValues | undefined> {
  try {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      if (size > EXPORT_MAX_BYTES) return undefined
      const bytes = Buffer.alloc(size)
      const { bytesRead } = await handle.read(bytes, 0, size, 0)
      if (bytesRead < 2 || bytes[0] !== 0xff || bytes[1] !== 0xfe) return undefined
      return registryExportValues(bytes.subarray(2, bytesRead).toString('utf16le'))
    } finally { await handle.close() }
  } catch { return undefined }
}
/**
 * The string values of the first key in a `.reg` export, by name in lower case: `"Name"="text"` with `\\` and `\"`
 * for a backslash and a quote, or `"Name"=hex(2):43,00,…` for an expandable string, UTF-16 bytes that may run on over
 * lines ending in `\`. The key's subkeys follow it, and their values are not the key's.
 */
function registryExportValues(text: string): Map<string, RegistryValue> {
  const values = new Map<string, RegistryValue>()
  let section = 0
  for (const line of text.replace(/\\\r?\n[ \t]*/gu, '').split(/\r?\n/u)) {
    if (line.startsWith('[')) { section += 1; continue }
    if (section !== 1) continue
    const entry = /^"((?:[^"\\]|\\.)*)"=(.*)$/u.exec(line)
    if (!entry) continue
    const data = entry[2]!
    const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(data)?.[1]
    const bytes = /^hex\(([12])\):([0-9a-f]{2}(?:,[0-9a-f]{2})*)?$/iu.exec(data)
    const value: RegistryValue | undefined = quoted !== undefined ? { text: unescapeExport(quoted), expands: false }
      : bytes ? { text: Buffer.from((bytes[2] ?? '').split(',').filter(Boolean).map(byte => Number.parseInt(byte, 16))).toString('utf16le').split('\0')[0]!, expands: bytes[1] === '2' }
        : undefined
    if (value !== undefined) values.set(unescapeExport(entry[1]!).toLowerCase(), value)
  }
  return values
}
const unescapeExport = (value: string): string => value.replace(/\\(.)/gu, '$1')

/** Forgets the last reading of Windows' PATH, so a test starts clean. */
export function resetWindowsPath(): void { registryReading = undefined }
