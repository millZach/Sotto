import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ProviderId } from '../../shared/providerIds'
import { environmentFolder, executableFile, findCli, type CliLookupOptions } from './cliLookup'

/**
 * Where Antigravity's `agy` comes from, in T3 Code's order (the research note, "Launch"): the binary path the user set,
 * then the copy Sotto downloaded and verified, then `agy` or `antigravity` by Sotto's CLI lookup (ADR-0036), with
 * Google's installer folder `~/.local/bin` first. A program is accepted only by those names, as T3 accepts it, so a
 * binary path that names something else is refused rather than started.
 */
export interface AntigravityLookup extends Omit<CliLookupOptions, 'environment'> {
  /** The binary path from Settings, when the user set one. A path that is not `agy` or `antigravity` finds nothing. */
  readonly binaryPath?: string
  /** The newest verified copy Sotto downloaded, when there is one. */
  readonly managed?: () => Promise<string | undefined>
}

// No `.cmd` or `.bat`: `agy` is started without a shell, and Windows starts a batch file only through one.
const NAMES = /^(?:agy|antigravity)(?:\.exe)?$/iu
/** A file inside a macOS app bundle, which is that app's own and never Google's CLI. */
const APP_BUNDLE = /\.app[\\/]Contents[\\/]/iu

/** Whether a path names Antigravity's program, by its own name or the name its link points at. */
export async function isAntigravityProgram(candidate: string): Promise<boolean> {
  if (NAMES.test(basename(candidate))) return true
  const real = await realpath(candidate).catch(() => undefined)
  return real !== undefined && NAMES.test(basename(real))
}

const expandHome = (value: string, home: string): string => value === '~' ? home : value.replace(/^~(?=[\\/])/u, home)

/**
 * The installed providers with Antigravity among them when only Settings' binary path names its `agy`, which the
 * installed check's own lookup does not read: the adapter starts that program, so it is installed.
 */
export async function withAntigravityBinaryPath(installed: readonly ProviderId[], binaryPath: string | undefined, environment: NodeJS.ProcessEnv = process.env): Promise<ProviderId[]> {
  if (!binaryPath?.trim() || installed.includes('antigravity')) return [...installed]
  return await findAntigravityExecutable(environment, { binaryPath }) ? [...installed, 'antigravity'] : [...installed]
}

/**
 * Folders where Google's own Antigravity CLI installer places `agy`: `~/.local/bin` on macOS and Linux, and
 * `%LOCALAPPDATA%\agy\bin` (plus `~/.local/bin`) on Windows.
 */
export function antigravityInstallFolders(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home?: string): readonly string[] {
  const userHome = home ?? (platform === 'win32'
    ? environmentFolder(environment, 'USERPROFILE') ?? homedir()
    : (environment.HOME && isAbsolute(environment.HOME) ? environment.HOME : homedir()))
  const localAppData = environmentFolder(environment, 'LOCALAPPDATA')
  return platform === 'win32'
    ? [...(localAppData ? [join(localAppData, 'agy', 'bin')] : []), join(userHome, '.local', 'bin')]
    : [join(userHome, '.local', 'bin')]
}

export async function findAntigravityExecutable(environment: NodeJS.ProcessEnv = process.env, lookup: AntigravityLookup = {}): Promise<string | undefined> {
  const home = lookup.home ?? homedir()
  const platform = lookup.platform ?? process.platform
  if (lookup.binaryPath?.trim()) {
    const path = expandHome(lookup.binaryPath.trim(), home)
    if (!await isAntigravityProgram(path)) return undefined
    return executableFile(path, platform)
  }
  const managed = await lookup.managed?.()
  if (managed) return managed
  const first = antigravityInstallFolders(environment, platform, home)
  const found = await findCli({ name: 'agy', first, accept: candidate => agyCli(candidate, platform) }, { ...lookup, environment })
  return found ?? findCli({ name: 'antigravity', first, accept: candidate => antigravityCli(candidate, platform) }, { ...lookup, environment })
}

/**
 * Whether an `agy` is Google's Antigravity CLI rather than a link into the Antigravity editor. The editor's first
 * Homebrew cask linked `$HOMEBREW_PREFIX/bin/agy` to the editor's launcher, the name and folder Google's CLI takes now,
 * so an `agy` whose real file is the editor's, or any file inside an app bundle, is passed over. Homebrew's cask for
 * the CLI writes `agy` as a script that starts the CLI, so a script is not refused for this name.
 */
async function agyCli(candidate: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const executable = await executableFile(candidate, platform)
  if (!executable) return undefined
  const real = await realpath(executable).catch(() => executable)
  return APP_BUNDLE.test(real) || await editorFile(real) ? undefined : executable
}
/**
 * Whether a program found by the name `antigravity` is Google's Antigravity CLI rather than the Antigravity editor. The
 * editor, a VS Code build, is named `antigravity` too: its command on PATH is a script on macOS and Linux
 * (`/usr/local/bin/antigravity` into `Antigravity.app`, `/usr/bin/antigravity` into `/usr/share/antigravity/bin`) and
 * `antigravity.cmd` on Windows, and its own program is `Antigravity.exe` or `/usr/share/antigravity/antigravity` beside
 * its `resources/app`. Google's CLI is one native program, so a script, a program inside an app bundle and an Electron
 * app's own program are passed over, and the editor is never started as `agy`. The program must be built for this
 * system: a Windows program on Windows, ELF or Mach-O elsewhere.
 */
async function antigravityCli(candidate: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const executable = await executableFile(candidate, platform)
  if (!executable) return undefined
  const real = await realpath(executable).catch(() => executable)
  if (APP_BUNDLE.test(real) || await editorFile(real)) return undefined
  return await nativeProgram(real, platform) ? executable : undefined
}
const appFolder = (folder: string): Promise<boolean> => stat(join(folder, 'resources', 'app')).then(info => info.isDirectory(), () => false)
/**
 * Whether a real file is a VS Code build's own: its launcher in the app bundle's `Contents/Resources/app/bin` or in a
 * `bin` folder beside the app's `resources/app`, or its program beside that `resources/app`.
 */
async function editorFile(real: string): Promise<boolean> {
  if (/\.app[\\/]Contents[\\/]Resources[\\/]app[\\/]bin[\\/][^\\/]+$/iu.test(real)) return true
  const folder = dirname(real)
  return await appFolder(folder) || basename(folder).toLowerCase() === 'bin' && await appFolder(dirname(folder))
}
/** The first four bytes of a Mach-O program, of either width and byte order, or universal. */
const MACH_O = ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca']
/** A Windows program on Windows, a Mach-O on macOS, and an ELF elsewhere: a program built for the system it is found on. */
async function nativeProgram(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const handle = await open(file, 'r')
    try {
      const head = Buffer.alloc(4)
      const { bytesRead } = await handle.read(head, 0, 4, 0)
      if (platform === 'win32') return bytesRead >= 2 && head.toString('latin1', 0, 2) === 'MZ'
      if (bytesRead !== 4) return false
      return platform === 'darwin' ? MACH_O.includes(head.toString('hex')) : head.toString('hex') === '7f454c46'
    } finally { await handle.close() }
  } catch { return false }
}
