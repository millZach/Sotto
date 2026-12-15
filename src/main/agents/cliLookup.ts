import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { resetWindowsPath, windowsPath } from './windowsPath'

/**
 * The CLI lookup: where Sotto looks for a provider's command-line client, the same way for Claude Code, Codex,
 * Grok Build and Devin (ADR-0036). A host is often started from a non-interactive SSH shell whose PATH is
 * `/usr/local/bin:/usr/bin:/bin`, and a desktop started from the Dock or Finder has a PATH much like it, so
 * PATH alone misses every client a version manager installed. The order:
 *
 * 1. the provider's own install folder, when it has one it prefers (Grok Build's `~/.grok/bin`);
 * 2. PATH;
 * 3. the PATH a new login would get: the login shell's (`$SHELL -l -c`, once per process, bounded), and on Windows the
 *    account's and the machine's as the registry holds them now, so a client installed after Sotto started is found;
 * 4. `~/.local/bin`;
 * 5. the version managers: mise's `installs/<tool>/latest`, asdf, nvm, fnm, Volta and Homebrew (Linuxbrew too), and on
 *    Windows mise, fnm and nvm-windows;
 * 6. the npm global prefix;
 * 7. the provider's other install folders (Codex's `~/.codex/bin`, the Devin app).
 *
 * A manager's shims are never the client. A mise shim's real path is the `mise` binary and a Volta shim's is
 * `volta-shim`, and started by that path either one runs the manager rather than the tool, so a candidate whose
 * real path is one of them is passed over, and the mise and asdf shim folders are not searched at all. Nor is a script
 * that runs its command through a manager (forge's `~/.local/bin/claude` runs `mise use -g` and then `mise x`): the
 * lookup goes on to the install that script would have run.
 *
 * On Windows a client whose npm package ships it as a program (Claude Code's `bin/claude.exe`) has only a `.cmd`
 * launcher in npm's folder, which Sotto never starts, since Windows runs one only through a shell. The lookup reads
 * that launcher and takes the program it names, when that is a real Windows program inside the client's own package.
 *
 * Nothing here logs: a path can name the user.
 */
export interface CliLookupOptions {
  /** Where PATH, SHELL and the managers' own variables are read. The process's environment by default. */
  readonly environment?: NodeJS.ProcessEnv
  /** The account's home folder. The process's by default; a test gives a fake one. */
  readonly home?: string
  /** Decides the file name (`.exe` on Windows) and the POSIX-only places. The running platform by default. */
  readonly platform?: NodeJS.Platform
  /** The login shell's PATH. By default the shell is asked once per process; a test answers for it. Not asked on Windows. */
  readonly loginShellPath?: () => Promise<string | undefined>
  /**
   * On Windows, the folders on the account's and the machine's PATH as the registry holds them now. By default they
   * are read with `reg.exe` for a lookup over this process's own environment, and none for a lookup over an
   * environment it is given, so a test never reads the computer's registry unless it answers for it.
   */
  readonly registryPath?: () => Promise<readonly string[]>
}

export interface CliSpec {
  /** The command's name without an extension: `claude`, `codex`, `grok`, `devin`, `node`. */
  readonly name: string
  /** The provider's own install folders, tried before PATH. */
  readonly first?: readonly string[]
  /** The provider's own install folders, tried after everything else, or a reader for them, asked only when it is reached. */
  readonly last?: readonly string[] | (() => Promise<readonly string[]>)
  /** Further files to try in each folder besides `<folder>/<file>`, such as an npm package's native binary. */
  readonly within?: (directory: string, file: string) => readonly string[]
  /**
   * Whether a candidate is the client, and the path to start it by. By default a regular file that may be
   * executed, started by the path it was found at.
   */
  readonly accept?: (candidate: string) => Promise<string | undefined>
  /**
   * Further clients an accepted candidate leads to, handed over after it and only if the caller asks for more, each
   * found in the same folder as it: OpenCode's other builds of one package.
   */
  readonly more?: (executable: string) => AsyncIterable<string>
  /**
   * The npm packages whose `bin` is this client's own Windows program, as Claude Code's `bin/claude.exe` is. npm, pnpm
   * and Yarn put only a `.cmd` launcher for it in their folder; on Windows the lookup follows `<folder>\<name>.cmd` to
   * the program it starts, and takes it only inside one of these packages (`launchedPrograms`).
   */
  readonly packages?: readonly string[]
}

/** Manager binaries a shim resolves to. Started by that path they run the manager, not the tool. */
const DISPATCHERS = new Set(['mise', 'volta-shim'])
const LOGIN_SHELL_TIMEOUT_MS = 5_000
const LOGIN_SHELL_MAX_BYTES = 64 * 1024
const MARKER = '__SOTTO_LOGIN_PATH__'
/** How much of a script is read to see whether it runs its command through a manager. */
const WRAPPER_READ_BYTES = 4 * 1024
const MANAGER_RUN = /(?:^|[\s;&|(`"'/])(?:(?:mise|rtx)["']?\s+(?:x|exec)|asdf["']?\s+exec)\b/mu

const pathValue = (environment: NodeJS.ProcessEnv): string | undefined =>
  Object.entries(environment).find(([key]) => key.toLowerCase() === 'path')?.[1]
const entries = (value: string | undefined): string[] =>
  (value ?? '').split(delimiter).map(entry => entry.trim().replace(/^"|"$/gu, '')).filter(entry => entry && isAbsolute(entry))
/**
 * A folder as it is compared, without a trailing separator. Windows reads `/` as `\` and ignores case, and Git Bash and
 * MSYS2 write PATH with forward slashes, so there both are made one.
 */
const folderKey = (windows: boolean) => (folder: string): string => {
  const clean = folder.replace(/[\\/]+$/u, '')
  return windows ? clean.replaceAll('/', '\\').toLowerCase() : clean
}
const sameFolder = (windows: boolean) => {
  const key = folderKey(windows)
  return (a: string, b: string): boolean => key(a) === key(b)
}
const absolute = (value: string | undefined): string | undefined => value && isAbsolute(value) ? value : undefined
/**
 * The absolute folder a variable names, by its name in any case. Windows matches variable names that way and so does
 * process.env there, but an environment built as a plain object keeps the spelling it came with (`LocalAppData`).
 */
export function environmentFolder(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = environment[name] ?? Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
  return absolute(value)
}

async function list(directory: string): Promise<string[]> {
  try { return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name) }
  catch { return [] }
}
/** Version folders newest first: `v24.1.0` before `v22.9.0`, `26.8.1` before `24.21.0`. */
export function newestFirst(names: readonly string[]): string[] {
  const parts = (name: string): number[] => (name.match(/\d+/gu) ?? []).map(Number)
  return [...names].sort((a, b) => {
    const [x, y] = [parts(a), parts(b)]
    for (let index = 0; index < Math.max(x.length, y.length); index++) {
      const difference = (y[index] ?? -1) - (x[index] ?? -1)
      if (difference) return difference
    }
    return a.localeCompare(b)
  })
}
/** A manager's tools with the one named for the command first: `codex` before `npm-openai-codex` before the rest. */
function namedFirst(tools: readonly string[], name: string): string[] {
  const rank = (tool: string): number => tool === name ? 0 : tool.endsWith(`-${name}`) || tool.includes(name) ? 1 : 2
  return [...tools].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

/** The prefix npm installs global packages under, from npm's own variable or the account's `.npmrc`. */
async function npmPrefixes(environment: NodeJS.ProcessEnv, home: string): Promise<string[]> {
  const prefixes: string[] = []
  const fromEnvironment = absolute(Object.entries(environment).find(([key]) => key.toLowerCase() === 'npm_config_prefix')?.[1])
  if (fromEnvironment) prefixes.push(fromEnvironment)
  try {
    const line = (await readFile(join(home, '.npmrc'), 'utf8')).split(/\r?\n/u).find(entry => /^\s*prefix\s*=/u.test(entry))
    const value = line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/gu, '')
    const expanded = value?.startsWith('~/') ? join(home, value.slice(2)) : value
    if (expanded && isAbsolute(expanded)) prefixes.push(expanded)
  } catch { /* No .npmrc, or one without a prefix. */ }
  return prefixes
}

/** mise's data folder: its own variable, then the XDG data home, then `%LOCALAPPDATA%\mise` on Windows. */
export function miseDataFolder(environment: NodeJS.ProcessEnv, home: string, windows: boolean): string | undefined {
  const own = absolute(environment.MISE_DATA_DIR)
  if (own) return own
  if (!windows) return join(absolute(environment.XDG_DATA_HOME) ?? join(home, '.local', 'share'), 'mise')
  const local = environmentFolder(environment, 'LOCALAPPDATA')
  return local ? join(local, 'mise') : undefined
}

/** The folders each version manager keeps installed commands in, in the order they are tried. */
async function managerFolders(name: string, environment: NodeJS.ProcessEnv, home: string, windows: boolean): Promise<string[]> {
  const folders: string[] = []
  const miseData = miseDataFolder(environment, home, windows)
  if (miseData) {
    // `latest` is mise's own link to the newest install. A tool keeps its command in `bin`, at the top of its
    // folder (an aqua download such as Claude Code), or in `node_modules/.bin` (an npm package such as Grok Build).
    const commandFolders = (install: string): string[] => [join(install, 'bin'), install, join(install, 'node_modules', '.bin')]
    const olderVersionFolders: string[] = []
    for (const tool of namedFirst(await list(join(miseData, 'installs')), name)) {
      const latest = join(miseData, 'installs', tool, 'latest')
      folders.push(...commandFolders(latest))
      if (tool !== name) continue
      // A GitHub release unpacks into a folder of its own: forge's gh is `installs/gh/latest/gh_2.102.0_linux_amd64/bin/gh`,
      // which a host whose gh is a `mise x` wrapper reached nowhere else, so it linked no pull request (#2430's fix
      // found nothing there). Only the command's own tool is listed one level down, so a lookup reads one more folder.
      for (const unpacked of await list(latest)) if (unpacked !== 'bin' && unpacked !== 'node_modules') folders.push(join(latest, unpacked, 'bin'), join(latest, unpacked))
      // mise moves `latest` to a version whose install never finished, and lists it as installed: on forge on December
      // 12, 2026 an hourly `mise upgrade` was stopped while downloading Codex 0.177.4, leaving `installs/codex/0.177.4`
      // empty and `latest` pointing at it. The command's own tool then falls back to its other versions, newest first,
      // after every tool's `latest`, so a whole `latest` of another of its tools (`npm-openai-codex`) still comes first.
      // A tool with no `latest` at all is not that case, so its versions are not searched, and a client installed
      // elsewhere, such as npm's, is still found.
      const versions = await list(join(miseData, 'installs', tool))
      if (versions.includes('latest')) for (const version of newestFirst(versions)) if (version !== 'latest') olderVersionFolders.push(...commandFolders(join(miseData, 'installs', tool, version)))
    }
    folders.push(...olderVersionFolders)
  }
  if (windows) return [...folders, ...await windowsNodeFolders(environment)]
  const asdf = absolute(environment.ASDF_DATA_DIR) ?? join(home, '.asdf')
  for (const tool of namedFirst(await list(join(asdf, 'installs')), name)) {
    for (const version of newestFirst(await list(join(asdf, 'installs', tool)))) folders.push(join(asdf, 'installs', tool, version, 'bin'))
  }
  const nvm = absolute(environment.NVM_DIR) ?? join(home, '.nvm')
  for (const version of newestFirst(await list(join(nvm, 'versions', 'node')))) folders.push(join(nvm, 'versions', 'node', version, 'bin'))
  const fnmHomes = [absolute(environment.FNM_DIR), join(home, '.local', 'share', 'fnm'), join(home, 'Library', 'Application Support', 'fnm'), join(home, '.fnm')]
  for (const fnm of [...new Set(fnmHomes.filter((value): value is string => Boolean(value)))]) {
    folders.push(join(fnm, 'aliases', 'default', 'bin'))
    for (const version of newestFirst(await list(join(fnm, 'node-versions')))) folders.push(join(fnm, 'node-versions', version, 'installation', 'bin'))
  }
  // Volta's own `bin` holds only shims; the installs are under `tools/image`.
  const volta = absolute(environment.VOLTA_HOME) ?? join(home, '.volta')
  const packages = join(volta, 'tools', 'image', 'packages')
  for (const entry of namedFirst(await list(packages), name)) {
    if (entry.startsWith('@')) for (const scoped of await list(join(packages, entry))) folders.push(join(packages, entry, scoped, 'bin'))
    else folders.push(join(packages, entry, 'bin'))
  }
  for (const version of newestFirst(await list(join(volta, 'tools', 'image', 'node')))) folders.push(join(volta, 'tools', 'image', 'node', version, 'bin'))
  const homebrew = absolute(environment.HOMEBREW_PREFIX)
  folders.push(...(homebrew ? [join(homebrew, 'bin')] : []), '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin', join(home, '.linuxbrew', 'bin'))
  return folders
}

/**
 * The Node folders Windows' version managers keep, in which npm installs a global package under that Node: the Node
 * they unpack is Node's `.zip`, whose npm names no prefix of its own (the installer's says `%APPDATA%\npm`), so npm's
 * prefix is the Node folder itself, its launchers there and its packages in `node_modules` beside them. A Sotto started
 * from the Start menu has none of them on PATH: fnm's is a folder made for each shell. fnm's default alias, then its
 * versions newest first (`%FNM_DIR%`, else `%APPDATA%\fnm`); then nvm-windows' link to its current Node
 * (`%NVM_SYMLINK%`) and its versions newest first (`%NVM_HOME%`).
 */
async function windowsNodeFolders(environment: NodeJS.ProcessEnv): Promise<string[]> {
  const variable = (name: string): string | undefined => environmentFolder(environment, name)
  const folders: string[] = []
  const appData = variable('APPDATA')
  const fnm = variable('FNM_DIR') ?? (appData ? join(appData, 'fnm') : undefined)
  if (fnm) {
    folders.push(join(fnm, 'aliases', 'default'))
    for (const version of newestFirst(await list(join(fnm, 'node-versions')))) folders.push(join(fnm, 'node-versions', version, 'installation'))
  }
  const nvmLink = variable('NVM_SYMLINK'), nvmHome = variable('NVM_HOME')
  if (nvmLink) folders.push(nvmLink)
  if (nvmHome) for (const version of newestFirst((await list(nvmHome)).filter(entry => /^v\d/u.test(entry)))) folders.push(join(nvmHome, version))
  return folders
}

async function npmFolders(environment: NodeJS.ProcessEnv, home: string, windows: boolean): Promise<string[]> {
  const prefixes = await npmPrefixes(environment, home)
  // npm puts a global command in the prefix itself on Windows and in its `bin` elsewhere.
  const appData = windows ? environmentFolder(environment, 'APPDATA') : undefined
  if (windows) return [...prefixes, ...(appData ? [join(appData, 'npm')] : [])]
  return [...prefixes.map(prefix => join(prefix, 'bin')), join(home, '.npm-global', 'bin'), join(home, '.local', 'share', 'npm', 'bin')]
}

const loginPaths = new Map<string, Promise<string | undefined>>()
/**
 * The PATH the account's login shell sets up, asked once per shell and home for the life of the process. The
 * shell is given nothing on stdin and five seconds; a profile that prints is ignored up to the marker line.
 *
 * PATH is printed by `printenv`, the variable the shell exports, so fish, whose own `$PATH` is a list, answers the
 * same as sh. The answer is taken as soon as the marker line is complete: a profile that starts a background
 * process holding stdout (ssh-agent, keychain) keeps the pipe open long after the shell exits.
 */
export function loginShellPath(environment: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const shell = absolute(environment.SHELL) ?? '/bin/sh'
  const key = `${shell}\0${environment.HOME ?? ''}`
  let pending = loginPaths.get(key)
  if (!pending) {
    pending = new Promise<string | undefined>(resolve => {
      let output = ''
      let settled = false
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(shell, ['-l', '-c', `printf '\\n${MARKER}'; printenv PATH`], { env: environment, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false })
      } catch { resolve(undefined); return }
      /** The PATH from the last complete marker line that has arrived, if one has. */
      const answer = (): string | undefined => {
        const line = output.split('\n').slice(0, -1).reverse().find(entry => entry.startsWith(MARKER))
        return line ? line.slice(MARKER.length).trim() || undefined : undefined
      }
      const settle = (value: string | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        // Whatever still holds the pipe is the profile's, not Sotto's: stop reading so it cannot keep this process busy.
        child.stdout?.destroy()
        resolve(value)
      }
      const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); settle(answer()) }, LOGIN_SHELL_TIMEOUT_MS)
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
        if (output.length > LOGIN_SHELL_MAX_BYTES) { child.kill('SIGKILL'); output = ''; settle(undefined); return }
        const path = answer()
        if (path) settle(path)
      })
      child.on('error', () => settle(undefined))
      child.on('close', () => settle(answer()))
    })
    loginPaths.set(key, pending)
  }
  return pending
}

/**
 * A regular file that may be executed and is neither a manager's shim nor a script that hands the command to a
 * manager. Started by the path it was found at.
 */
export async function executableFile(candidate: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  try {
    if (!(await stat(candidate)).isFile()) return undefined
    await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK)
    const real = await realpath(candidate)
    if (isDispatcher(real) || await runsThroughManager(real)) return undefined
    return candidate
  } catch { return undefined }
}
/**
 * Whether a script runs its command through a version manager (`mise x`, `mise exec`, `asdf exec`), the way forge's
 * `~/.local/bin/claude` does. Such a wrapper can change the manager's own settings on every start (`mise use -g`)
 * and makes the client look like its installer's, so the lookup passes it over for the install it would run.
 */
async function runsThroughManager(file: string): Promise<boolean> {
  const handle = await open(file, 'r')
  try {
    const head = Buffer.alloc(WRAPPER_READ_BYTES)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    const text = head.subarray(0, bytesRead).toString('utf8')
    return text.startsWith('#!') && MANAGER_RUN.test(text)
  } finally { await handle.close() }
}
/** Whether a real path is a version manager's own binary, which is what a shim resolves to. */
export function isDispatcher(real: string): boolean {
  return DISPATCHERS.has(basename(real).replace(/\.exe$/iu, '').toLowerCase())
}

/** How much of a `.cmd` launcher is read for the program it starts. npm's is under 400 bytes, pnpm's about 1 KiB. */
const LAUNCHER_READ_BYTES = 8 * 1024
/** A launcher's path relative to its own folder: npm writes `%dp0%\…`, pnpm and Yarn `%~dp0\…`. */
const FROM_LAUNCHER = /^%~?dp0%?[\\/]*(.*)$/iu
/** A network path, `\\server\share` or `\\?\UNC\…`: opening anything there can sign in to the server. */
const NETWORK = /^[\\/]{2}/u
/** The folder a package manager keeps its packages' own launchers in. */
const BIN_FOLDER = /[\\/]node_modules[\\/]\.bin$/iu
/** How many links one path may lead through before the lookup gives up on it. */
const MAX_LINKS = 16

/** Whether a path lies below a folder, by its words alone: `..` that climbs out of the folder does not. */
function below(folder: string, path: string): boolean {
  const rest = relative(folder, path)
  return rest !== '' && !isAbsolute(rest) && rest.split(/[\\/]+/u)[0] !== '..'
}
/**
 * The real path of a path below `folder`, found by reading each link on the way with `lstat` and `readlink` rather
 * than following it, or undefined when one leads to a network path, a part is missing or the links go on too long.
 * Nothing a link leads to is opened before its target is known to be on this computer.
 */
async function realPathBelow(folder: string, path: string, links = { left: MAX_LINKS }): Promise<string | undefined> {
  let current = folder
  for (const part of relative(folder, path).split(/[\\/]+/u).filter(Boolean)) {
    const next = join(current, part)
    const info = await lstat(next).catch(() => undefined)
    if (!info) return undefined
    if (!info.isSymbolicLink()) { current = next; continue }
    if (--links.left < 0) return undefined
    const target = await readlink(next).catch(() => undefined)
    if (target === undefined || NETWORK.test(target)) return undefined
    const resolved = resolve(dirname(next), target)
    // The target's own folders may be links too, so it is read the same way from its root.
    const real = await realPathBelow(parse(resolved).root, resolved, links)
    if (!real) return undefined
    current = real
  }
  return current
}

/** Whether a path lies inside one of these npm packages, in a `node_modules` folder, with the file somewhere below it. */
function insidePackage(path: string, packages: readonly string[]): boolean {
  const parts = path.split(/[\\/]+/u).map(part => part.toLowerCase())
  return packages.some(name => {
    const wanted = name.toLowerCase().split('/')
    return parts.some((part, index) => part === 'node_modules' && index + wanted.length + 1 < parts.length
      && wanted.every((piece, offset) => parts[index + 1 + offset] === piece))
  })
}

/**
 * The programs a Windows `.cmd` launcher in this folder starts for the client, read and never run. npm writes
 * `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*` and pnpm `"%~dp0\global\5\node_modules\…"`, each
 * relative to the launcher's own folder. Yarn 1's starts the launcher of the same name in its global
 * `node_modules\.bin` (`"%~dp0\..\Data\global\node_modules\.bin\claude.cmd"`), which names the program, so one such
 * step into a `node_modules\.bin` is followed and read the same way.
 *
 * Each path stays where its manager lays its packages out: a program below the launcher's own folder, or for a
 * launcher in a `node_modules\.bin` below that `node_modules`; Yarn's step below the folder that holds the launcher's
 * folder, Yarn's own, and never a drive's root. A program is taken only when it is named for the client, lies inside
 * one of the client's packages both by the path the launcher gives and by its real path, and is a Windows program: an
 * install whose scripts did not run leaves Claude Code's text placeholder where its program goes, and another app's
 * launcher of the same name (an editor's `antigravity.cmd`) names no package of the client's. The launcher and the
 * program are opened only once their real paths are known to be on this computer.
 */
async function launchedPrograms(given: string, file: string, packages: readonly string[], steps = 1): Promise<string[]> {
  if (!packages.length || NETWORK.test(given)) return []
  // PATH may name the folder with a trailing separator, `…\node_modules\.bin\`; a drive's root keeps its own.
  const folder = given.replace(/(?<=[^\\/:])[\\/]+$/u, '')
  const name = `${file.replace(/\.exe$/iu, '')}.cmd`
  const launcher = await realPathBelow(folder, join(folder, name))
  if (!launcher || NETWORK.test(launcher)) return []
  let text: string
  try {
    const info = await stat(launcher)
    if (!info.isFile() || info.size > LAUNCHER_READ_BYTES) return []
    text = await readFile(launcher, 'utf8')
  } catch { return [] }
  const own = BIN_FOLDER.test(folder) ? dirname(folder) : folder
  const programs: string[] = []
  for (const [, quoted] of text.matchAll(/"([^"\r\n]+)"/gu)) {
    const named = FROM_LAUNCHER.exec(quoted!)?.[1]
    if (!named || named.includes('%')) continue
    const program = join(folder, ...named.split(/[\\/]+/u))
    if (steps > 0 && basename(program).toLowerCase() === name.toLowerCase() && BIN_FOLDER.test(dirname(program))) {
      const manager = dirname(folder)
      if (manager === dirname(manager) || !below(manager, program)) continue
      const next = await realPathBelow(manager, program)
      if (!next || NETWORK.test(next) || !BIN_FOLDER.test(dirname(next))) continue
      // Read on from the path the launcher names, not the real one, so a global folder Yarn reaches through a link is
      // still named as Yarn's and the update check leaves it to Yarn; its real path was checked above.
      for (const found of await launchedPrograms(dirname(program), file, packages, steps - 1)) if (!programs.includes(found)) programs.push(found)
      continue
    }
    if (basename(program).toLowerCase() !== file.toLowerCase() || programs.includes(program) || !below(own, program) || !insidePackage(program, packages)) continue
    const real = await realPathBelow(own, program)
    if (real && !NETWORK.test(real) && insidePackage(real, packages) && await windowsProgram(real)) programs.push(program)
  }
  return programs
}
/** A regular file that starts as a Windows program does (`MZ`), not a script or a placeholder given an `.exe` name. */
async function windowsProgram(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false
    const handle = await open(file, 'r')
    try {
      const head = Buffer.alloc(2)
      const { bytesRead } = await handle.read(head, 0, 2, 0)
      return bytesRead === 2 && head.toString('latin1') === 'MZ'
    } finally { await handle.close() }
  } catch { return false }
}

/**
 * Where a found client came from, for the PATH its process gets: the folders the lookup found outside the
 * inherited PATH, which go ahead of it, and the login shell's folders the inherited PATH lacks, which follow it.
 */
interface ClientPath { readonly ahead: readonly string[]; readonly after: readonly string[] }
const clientPaths = new Map<string, ClientPath>()

/** Finds one client the way the order above says, or undefined when it is not installed anywhere Sotto looks. */
export async function findCli(spec: CliSpec, options: CliLookupOptions = {}): Promise<string | undefined> {
  for await (const executable of findClis(spec, options)) return executable
  return undefined
}

/**
 * Every client the lookup finds, in the order above, each one as soon as it is found: a caller that stops early never
 * searches the places after it. Each is remembered for `withCliPath` before it is handed over. One file can come more
 * than once, by two paths that lead to it.
 */
export async function* findClis(spec: CliSpec, options: CliLookupOptions = {}): AsyncGenerator<string, void, undefined> {
  const environment = options.environment ?? process.env
  const platform = options.platform ?? process.platform
  const windows = platform === 'win32'
  const home = options.home ?? homedir()
  const file = windows ? `${spec.name}.exe` : spec.name
  const same = sameFolder(windows), keyOf = folderKey(windows)
  const inherited = entries(pathValue(environment))
  const miseData = miseDataFolder(environment, home, windows)
  const shimFolders = [...(miseData ? [join(miseData, 'shims')] : []), join(absolute(environment.ASDF_DATA_DIR) ?? join(home, '.asdf'), 'shims')]
  const shared: LookupContext = {
    environment, platform, home,
    loginShellPath: options.loginShellPath ?? (() => loginShellPath(environment)),
    // The registry is this computer's, so it stands for this process's own environment and no other.
    registryPath: options.registryPath ?? (environment === process.env ? windowsPath : async () => []),
  }
  const accept = spec.accept ?? ((candidate: string) => executableFile(candidate, platform))
  const tried = new Set<string>()
  const stages: (() => Promise<readonly string[]>)[] = [
    async () => spec.first ?? [],
    async () => inherited,
    async () => newLoginPath(shared),
    async () => [join(home, '.local', 'bin')],
    async () => managerFolders(spec.name, environment, home, windows),
    async () => npmFolders(environment, home, windows),
    async () => typeof spec.last === 'function' ? spec.last() : spec.last ?? [],
  ]
  for (const stage of stages) {
    for (const folder of await stage()) {
      const key = keyOf(folder)
      if (tried.has(key) || shimFolders.some(shims => same(shims, folder))) continue
      tried.add(key)
      const launched = windows && spec.packages ? await launchedPrograms(folder, file, spec.packages) : []
      for (const candidate of [join(folder, file), ...(spec.within?.(folder, file) ?? []), ...launched]) {
        const executable = await accept(candidate)
        if (!executable) continue
        // The path it was found at and the folder it was found in, which for a followed link or launcher is not the
        // client's own folder.
        await rememberClientPath(executable, candidate, folder, spec.name, shared, inherited)
        yield executable
        for await (const next of spec.more?.(executable) ?? []) {
          await rememberClientPath(next, next, folder, spec.name, shared, inherited)
          yield next
        }
      }
    }
  }
}

/** What one lookup reads besides its folders, handed on to the Node lookup a found client's PATH needs. */
type LookupContext = Required<Pick<CliLookupOptions, 'environment' | 'platform' | 'home' | 'loginShellPath' | 'registryPath'>>
/** Stage 3: the folders a new login would have on PATH, the login shell's or, on Windows, the registry's. */
async function newLoginPath(context: LookupContext): Promise<readonly string[]> {
  return context.platform === 'win32' ? context.registryPath() : entries(await context.loginShellPath())
}

/**
 * A client found outside the inherited PATH can still need what its manager puts on PATH: an npm-installed
 * client runs `#!/usr/bin/env node`. Its own folder and Node's go ahead of the inherited PATH, and the other folders
 * a new login would have (the login shell's, or on Windows the registry's) after it. A client found on the inherited
 * PATH is left with that PATH as it is. Its own folder is the one it was found at: a client whose check hands back the
 * file a link leads to, as Cursor's does, gets the link's folder, never the program folder behind it, where Cursor's own
 * `node` and `rg` would go ahead of the user's.
 */
async function rememberClientPath(executable: string, foundAt: string, foundIn: string, name: string, context: LookupContext, inherited: readonly string[]): Promise<void> {
  const same = sameFolder(context.platform === 'win32')
  const onPath = (folder: string): boolean => inherited.some(entry => same(entry, folder))
  const folder = dirname(foundAt)
  if (onPath(foundIn)) { clientPaths.delete(executable); return }
  const ahead = [folder]
  if (name !== 'node') {
    const node = await findCli({ name: 'node' }, context)
    if (node && !onPath(dirname(node)) && !same(dirname(node), folder)) ahead.push(dirname(node))
  }
  const after = (await newLoginPath(context)).filter(entry => !onPath(entry) && !ahead.some(value => same(value, entry)))
  clientPaths.set(executable, { ahead, after: [...new Set(after)] })
}

/**
 * The environment a client's process gets: the adapter's own allow-list, with PATH extended by what the lookup
 * found for this executable. Only PATH changes; nothing the allow-list dropped comes back. An executable the
 * lookup did not find (a test's fixture, a path given in settings) keeps the PATH it was given.
 */
export function withCliPath(environment: NodeJS.ProcessEnv, executable: string): NodeJS.ProcessEnv {
  const extra = clientPaths.get(executable)
  if (!extra) return environment
  const key = Object.keys(environment).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  const inherited = (environment[key] ?? '').split(delimiter).filter(Boolean)
  const value = [...new Set([...extra.ahead, ...inherited, ...extra.after])].join(delimiter)
  return { ...environment, [key]: value }
}

/** Forgets what earlier lookups found and asked, so a test starts clean. */
export function resetCliLookup(): void {
  clientPaths.clear()
  loginPaths.clear()
  resetWindowsPath()
}
