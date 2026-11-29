import { spawn } from 'node:child_process'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, win32 } from 'node:path'

/**
 * Windows' PATH as it is now, the account's and the machine's, read from the registry (ADR-0036). Sotto's own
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
const ENVIRONMENT_KEYS = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']
let registryReading: { readonly at: number; readonly folders: Promise<readonly string[]> } | undefined

function variable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}
const absolute = (value: string | undefined): string | undefined => value && isAbsolute(value) ? value : undefined

/**
 * Windows' own way of naming a variable in a path, expanded, or undefined when one is unknown. A variable's value may
 * name another, as `PNPM_HOME`'s `%LOCALAPPDATA%\pnpm` does, and is expanded once more.
 */
function expandWindows(value: string, lookup: (name: string) => string | undefined, depth = 0): string | undefined {
  let unknown = false
  const expanded = value.replace(/%([^%]+)%/gu, (_whole, name: string) => {
    const raw = lookup(name)
    const found = raw !== undefined && raw.includes('%') && depth < 1 ? expandWindows(raw, lookup, depth + 1) : raw
    if (found === undefined) unknown = true
    return found ?? ''
  })
  return unknown ? undefined : expanded
}

/**
 * The folders on the account's PATH and the machine's, as the registry holds them now. A variable such as `PNPM_HOME`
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
  const reg = join(root, 'System32', 'reg.exe')
  const folder = await mkdtemp(join(tmpdir(), 'sotto-path-'))
  try {
    const keys = await Promise.all(ENVIRONMENT_KEYS.map((key, index) => exportKey(reg, key, join(folder, `${index}.reg`))))
    return parseRegistryPath(keys.filter((values): values is Map<string, string> => values !== undefined), environment)
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
}

/**
 * The PATH folders in the account's environment key and then the machine's, each folder's `%VAR%` expanded from the
 * registry's variables (the account's over the machine's) before Sotto's own, which is how a new process would see
 * them. A network folder is dropped: opening one can sign in to the server it names.
 */
function parseRegistryPath(keys: readonly ReadonlyMap<string, string>[], environment: NodeJS.ProcessEnv): string[] {
  const variables = new Map(Object.entries(environment).map(([name, value]) => [name.toLowerCase(), value]))
  for (const values of [...keys].reverse()) for (const [name, value] of values) if (name !== 'path') variables.set(name, value)
  const lookup = (name: string): string | undefined => variables.get(name.toLowerCase())
  return keys.flatMap(values => (values.get('path') ?? '').split(';').map(entry => expandWindows(entry.trim().replace(/^"|"$/gu, ''), lookup))
    .filter((entry): entry is string => Boolean(entry) && win32.isAbsolute(entry!) && !/^[\\/]{2}/u.test(entry!)))
}

/** One key's string values as `reg export` writes them, by name in lower case, or undefined when it could not. */
function exportKey(reg: string, key: string, file: string): Promise<Map<string, string> | undefined> {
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
async function readExport(file: string): Promise<Map<string, string> | undefined> {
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
function registryExportValues(text: string): Map<string, string> {
  const values = new Map<string, string>()
  let section = 0
  for (const line of text.replace(/\\\r?\n[ \t]*/gu, '').split(/\r?\n/u)) {
    if (line.startsWith('[')) { section += 1; continue }
    if (section !== 1) continue
    const entry = /^"((?:[^"\\]|\\.)*)"=(.*)$/u.exec(line)
    if (!entry) continue
    const data = entry[2]!
    const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(data)?.[1]
    const bytes = /^hex\([12]\):([0-9a-f]{2}(?:,[0-9a-f]{2})*)?$/iu.exec(data)
    const value = quoted !== undefined ? unescapeExport(quoted)
      : bytes ? Buffer.from((bytes[1] ?? '').split(',').filter(Boolean).map(byte => Number.parseInt(byte, 16))).toString('utf16le').split('\0')[0]
        : undefined
    if (value !== undefined) values.set(unescapeExport(entry[1]!).toLowerCase(), value)
  }
  return values
}
const unescapeExport = (value: string): string => value.replace(/\\(.)/gu, '$1')

/** Forgets the last reading of Windows' PATH, so a test starts clean. */
export function resetWindowsPath(): void { registryReading = undefined }
