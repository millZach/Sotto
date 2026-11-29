import { spawn } from 'node:child_process'
import { isAbsolute, join, win32 } from 'node:path'

/**
 * Windows' PATH as it is now, the account's and the machine's, read from the registry (ADR-0036). Sotto's own
 * environment is the one it was started with, so a client installed since, whose installer added its folder to PATH
 * (Claude Code's WinGet package, Hermes's installer, pnpm's setup), is on these and not on it. This is the Windows
 * counterpart of a POSIX login shell's PATH. Nothing here logs: a path can name the user.
 */

const REGISTRY_TIMEOUT_MS = 5_000
const REGISTRY_MAX_BYTES = 64 * 1024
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
 * that an installer set since Sotto started is in the registry too. Read with `reg.exe` and no shell, five seconds and
 * 64 KiB at most for each, and shared by lookups within fifteen seconds of each other. `reg.exe` writes in the console's
 * code page, so a folder written into PATH with letters outside it is missed; one named through a variable such as
 * `%USERPROFILE%`, the usual way, is expanded and found.
 *
 * The registry is this computer's, so it is read for Sotto's own environment and no other: its variables expand what
 * it holds, and the one reading kept is the one every lookup over that environment shares. A lookup over an
 * environment it is given, as a test or a caller supplies one, never calls this (`findClis`).
 */
export function windowsPath(): Promise<readonly string[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  const now = Date.now()
  if (registryReading && now - registryReading.at < REGISTRY_FRESH_MS) return registryReading.folders
  const environment = process.env
  const root = absolute(variable(environment, 'SystemRoot')) ?? absolute(variable(environment, 'windir'))
  const folders = root ? Promise.all(ENVIRONMENT_KEYS.map(key => readRegistryKey(join(root, 'System32', 'reg.exe'), key)))
    .then(values => parseRegistryPath(values.filter((value): value is string => value !== undefined), environment)) : Promise.resolve([])
  registryReading = { at: now, folders }
  return folders
}
/** The string values of one `reg query` answer, by name in lower case. */
function registryValues(answer: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of answer.split(/\r?\n/u)) {
    const match = /^\s+(\S.*?)\s+REG_(?:EXPAND_)?SZ(?:\s+(.*?))?\s*$/u.exec(line)
    if (match) values.set(match[1]!.toLowerCase(), match[2] ?? '')
  }
  return values
}
/**
 * The PATH folders in `reg query` answers for the account's environment key and then the machine's, each folder's
 * `%VAR%` expanded from the registry's variables (the account's over the machine's) before Sotto's own, which is how a
 * new process would see them. A network folder is dropped: opening one can sign in to the server it names. Exported for
 * its test.
 */
export function parseRegistryPath(answers: readonly string[], environment: NodeJS.ProcessEnv): string[] {
  const keys = answers.map(registryValues)
  const variables = new Map(Object.entries(environment).map(([name, value]) => [name.toLowerCase(), value]))
  for (const values of [...keys].reverse()) for (const [name, value] of values) if (name !== 'path') variables.set(name, value)
  const lookup = (name: string): string | undefined => variables.get(name.toLowerCase())
  return keys.flatMap(values => (values.get('path') ?? '').split(';').map(entry => expandWindows(entry.trim().replace(/^"|"$/gu, ''), lookup))
    .filter((entry): entry is string => Boolean(entry) && win32.isAbsolute(entry!) && !/^[\\/]{2}/u.test(entry!)))
}
function readRegistryKey(reg: string, key: string): Promise<string | undefined> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(reg, ['query', key], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false })
    } catch { resolve(undefined); return }
    let output = ''
    let settled = false
    const finish = (value: string | undefined): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
    const timer = setTimeout(() => { child.kill(); finish(undefined) }, REGISTRY_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > REGISTRY_MAX_BYTES) { child.kill(); finish(undefined) }
    })
    child.once('error', () => finish(undefined))
    child.once('close', code => finish(code === 0 ? output : undefined))
  })
}

/** Forgets the last reading of Windows' PATH, so a test starts clean. */
export function resetWindowsPath(): void { registryReading = undefined }
