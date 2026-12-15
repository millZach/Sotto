// @vitest-environment node
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findCli, loginShellPath, resetCliLookup, withCliPath, type CliLookupOptions } from '../../../src/main/agents/cliLookup'
import { findClaudeExecutable } from '../../../src/main/agents/subscriptionClaude'
import { findExecutable as findCodexExecutable } from '../../../src/main/agents/subscriptionCodex'
import { findGrokExecutable } from '../../../src/main/agents/grokRpc'
import { findDevinExecutable } from '../../../src/main/agents/devinRpc'
import { findAntigravityExecutable } from '../../../src/main/agents/antigravityLookup'
import { findCursorProgram } from '../../../src/main/agents/cursorRpc'
import { byHandFor, detectClientInstall } from '../../../src/main/agents/providerClients'
import type { ProviderId } from '../../../src/shared/agents'

/**
 * The CLI lookup over a fake home directory (ADR-0036). The platform is given, so the Linux and macOS layouts are
 * checked on the Windows runner too; only the file name and the POSIX-only places follow it.
 */
let root: string, home: string, empty: string
beforeEach(async () => {
  resetCliLookup()
  // The real path: Codex answers with the binary's real path, and macOS keeps its temporary folder behind a link.
  root = await realpath(await mkdtemp(join(tmpdir(), 'sotto-cli-lookup-')))
  home = join(root, 'home'); empty = join(root, 'empty')
  await mkdir(home, { recursive: true }); await mkdir(empty, { recursive: true })
})
afterEach(async () => { resetCliLookup(); await rm(root, { recursive: true, force: true }) })

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])
const MZ = Buffer.from([0x4d, 0x5a, 0x90, 0])
async function file(path: string, contents: Buffer | string): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  await chmod(path, 0o755)
  return path
}
const native = (path: string): Promise<string> => file(path, ELF)
/** What forge's `~/.local/bin` holds: a bash wrapper that runs the tool through mise. */
const wrapper = (path: string, tool: string): Promise<string> => file(path, `#!/bin/bash\nmise use -g --quiet "${tool}" || exit 1\nexec mise x "${tool}" -- "${tool}" "$@"\n`)
/** A symbolic link, or null where this account may not make one (Windows without Developer Mode). */
async function link(target: string, path: string): Promise<string | null> {
  await mkdir(dirname(path), { recursive: true })
  try { await symlink(target, path); return path } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return null; throw error }
}

const linux = (environment: NodeJS.ProcessEnv = {}, loginPath?: string): CliLookupOptions & { environment: NodeJS.ProcessEnv } => ({
  environment: { PATH: empty, ...environment }, home, platform: 'linux', loginShellPath: async () => loginPath,
})
/** Each provider through the finder its adapter uses, so the provider's own rules (Codex's native binary) apply. */
async function find(provider: ProviderId, options: ReturnType<typeof linux>): Promise<string | undefined> {
  const { environment, ...lookup } = options
  switch (provider) {
    case 'claude': return (await findClaudeExecutable(environment, undefined, lookup)) ?? undefined
    case 'codex': return (await findCodexExecutable(options)) ?? undefined
    case 'grok': return findGrokExecutable(environment, lookup)
    case 'devin': return findDevinExecutable(environment, lookup)
  }
}
const PROVIDERS: ProviderId[] = ['claude', 'codex', 'grok', 'devin']

/** Every place a version manager or installer keeps a command, as the folder under the fake home and what points there. */
const LAYOUTS: { name: string; folder: (tool: string) => string; environment?: (tool: string) => NodeJS.ProcessEnv; login?: (tool: string) => string }[] = [
  { name: 'the login shell\'s PATH', folder: () => join('opt', 'login-bin'), login: () => join(home, 'opt', 'login-bin') },
  { name: '~/.local/bin', folder: () => join('.local', 'bin') },
  { name: 'mise installs/<tool>/latest/bin', folder: tool => join('.local', 'share', 'mise', 'installs', tool, 'latest', 'bin') },
  { name: 'mise installs/<tool>/latest (an aqua download)', folder: tool => join('.local', 'share', 'mise', 'installs', tool, 'latest') },
  { name: 'mise installs/npm-<package>/latest/node_modules/.bin', folder: tool => join('.local', 'share', 'mise', 'installs', `npm-vendor-${tool}`, 'latest', 'node_modules', '.bin') },
  { name: 'mise under MISE_DATA_DIR', folder: tool => join('mise-data', 'installs', tool, 'latest', 'bin'), environment: () => ({ MISE_DATA_DIR: join(home, 'mise-data') }) },
  { name: 'asdf, newest version', folder: () => join('.asdf', 'installs', 'nodejs', '22.11.0', 'bin') },
  { name: 'nvm, newest version', folder: () => join('.nvm', 'versions', 'node', 'v24.1.0', 'bin') },
  { name: 'fnm default alias', folder: () => join('.local', 'share', 'fnm', 'aliases', 'default', 'bin') },
  { name: 'Volta package', folder: tool => join('.volta', 'tools', 'image', 'packages', '@vendor', tool, 'bin') },
  { name: 'Homebrew (HOMEBREW_PREFIX)', folder: () => join('brew', 'bin'), environment: () => ({ HOMEBREW_PREFIX: join(home, 'brew') }) },
  { name: 'npm global prefix (npm_config_prefix)', folder: () => join('npm-prefix', 'bin'), environment: () => ({ npm_config_prefix: join(home, 'npm-prefix') }) },
  { name: 'npm global prefix (.npmrc)', folder: () => join('.npm-packages', 'bin') },
]

describe('the CLI lookup', () => {
  for (const layout of LAYOUTS) {
    it.each(PROVIDERS)(`finds %s under ${layout.name} when PATH has nothing`, async provider => {
      if (layout.name.includes('.npmrc')) await writeFile(join(home, '.npmrc'), 'prefix=~/.npm-packages\n')
      const installed = await native(join(home, layout.folder(provider), provider))
      const options = linux(layout.environment?.(provider), layout.login?.(provider))
      expect(await find(provider, options)).toBe(installed)
    })
  }

  it.each(PROVIDERS)('prefers %s on PATH to the login shell, ~/.local/bin and every version manager', async provider => {
    const onPath = await native(join(root, 'on-path', provider))
    await native(join(root, 'login', provider))
    await native(join(home, '.local', 'bin', provider))
    await native(join(home, '.local', 'share', 'mise', 'installs', provider, 'latest', 'bin', provider))
    await native(join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin', provider))
    const loginShell = vi.fn(async () => join(root, 'login'))
    expect(await find(provider, { ...linux({ PATH: [empty, join(root, 'on-path')].join(delimiter) }), loginShellPath: loginShell })).toBe(onPath)
    // Found on PATH, the login shell is never started.
    expect(loginShell).not.toHaveBeenCalled()
  })

  it('tries the login shell before ~/.local/bin, and ~/.local/bin before the version managers', async () => {
    const login = await native(join(root, 'login', 'codex'))
    const local = await native(join(home, '.local', 'bin', 'codex'))
    await native(join(home, '.local', 'share', 'mise', 'installs', 'codex', 'latest', 'bin', 'codex'))
    expect(await find('codex', linux({}, join(root, 'login')))).toBe(login)
    resetCliLookup()
    expect(await find('codex', linux())).toBe(local)
  })

  it('takes the newest nvm version first', async () => {
    await native(join(home, '.nvm', 'versions', 'node', 'v9.11.2', 'bin', 'claude'))
    const newest = await native(join(home, '.nvm', 'versions', 'node', 'v22.3.0', 'bin', 'claude'))
    expect(await find('claude', linux())).toBe(newest)
  })

  it('never searches the mise or asdf shim folders, even on PATH', async () => {
    // A shim folder's `codex` is mise itself; whatever the file holds, the folder is passed over.
    const miseShims = join(home, '.local', 'share', 'mise', 'shims')
    const asdfShims = join(home, '.asdf', 'shims')
    for (const shims of [miseShims, asdfShims]) for (const provider of PROVIDERS) await native(join(shims, provider))
    const installs = await Promise.all(PROVIDERS.map(provider => native(join(home, '.local', 'share', 'mise', 'installs', provider, 'latest', 'bin', provider))))
    for (const [index, provider] of PROVIDERS.entries()) {
      resetCliLookup()
      expect(await find(provider, linux({ PATH: [miseShims, asdfShims].join(delimiter) }, miseShims))).toBe(installs[index])
    }
  })

  it('rejects a command whose real path is the mise binary, wherever it is found', async ({ skip }) => {
    const mise = await native(join(root, 'usr', 'bin', 'mise'))
    const shims = await Promise.all(PROVIDERS.map(provider => link(mise, join(root, 'somewhere', provider))))
    if (shims.some(shim => shim === null)) skip('This account cannot make symbolic links.')
    const installs = await Promise.all(PROVIDERS.map(provider => native(join(home, '.local', 'share', 'mise', 'installs', provider, 'latest', 'bin', provider))))
    for (const [index, provider] of PROVIDERS.entries()) {
      resetCliLookup()
      expect(await find(provider, linux({ PATH: join(root, 'somewhere') }))).toBe(installs[index])
    }
  })

  it.each(PROVIDERS)('passes over a %s wrapper that runs the command through mise, for the install it would run', async provider => {
    // forge on September 28: ~/.local/bin/<tool> runs `mise use -g` and then `mise x`, and is on the login shell's
    // PATH too. The install under mise's `latest` is what the wrapper would have started.
    const miseWrapper = await wrapper(join(home, '.local', 'bin', provider), provider)
    const install = await native(join(home, '.local', 'share', 'mise', 'installs', provider, 'latest', ...(provider === 'claude' ? [] : ['bin']), provider))
    expect(await find(provider, linux({}, dirname(miseWrapper)))).toBe(install)
  })

  it('passes over an asdf exec wrapper and a mise exec wrapper, but takes a script that runs Node', async () => {
    const asdf = await file(join(root, 'asdf-wrapper', 'claude'), '#!/usr/bin/env bash\nexec asdf exec claude "$@"\n')
    const exec = await file(join(root, 'exec-wrapper', 'claude'), '#!/bin/sh\nexec /usr/bin/mise exec claude -- claude "$@"\n')
    const script = await file(join(root, 'npm-bin', 'claude'), '#!/usr/bin/env node\n// The misery of x is not a manager.\nrequire("./cli.js")\n')
    for (const wrapped of [asdf, exec]) {
      resetCliLookup()
      expect(await find('claude', linux({ PATH: dirname(wrapped) }))).toBeUndefined()
    }
    resetCliLookup()
    expect(await find('claude', linux({ PATH: dirname(script) }))).toBe(script)
  })

  it('follows a found Codex link to its native binary, and takes the one inside an npm package', async ({ skip }) => {
    const binary = await native(join(home, '.local', 'share', 'mise', 'installs', 'codex', '0.155.1', 'bin', 'codex'))
    if (!await link(binary, join(home, '.codex', 'bin', 'codex'))) skip('This account cannot make symbolic links.')
    expect(await find('codex', linux())).toBe(binary)
    await rm(join(home, '.codex'), { recursive: true })
    resetCliLookup()
    // npm's POSIX prefix: `bin/codex` is the JavaScript entry point, the binary is in the package's vendor folder.
    await file(join(home, 'npm-prefix', 'bin', 'codex'), '#!/usr/bin/env node\n')
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const vendored = await native(join(home, 'npm-prefix', 'lib', 'node_modules', '@openai', 'codex', 'vendor', `${arch}-unknown-linux-musl`, 'bin', 'codex'))
    expect(await find('codex', linux({ npm_config_prefix: join(home, 'npm-prefix') }))).toBe(vendored)
  })

  it('takes Codex from an npm package a manager installed under node_modules/.bin, and looks above no other folder', async () => {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const modules = join(home, '.local', 'share', 'mise', 'installs', 'npm-openai-codex', 'latest', 'node_modules')
    await file(join(modules, '.bin', 'codex'), '#!/usr/bin/env node\n')
    const vendored = await native(join(modules, '@openai', 'codex', 'vendor', `${arch}-unknown-linux-musl`, 'bin', 'codex'))
    // A PATH folder that is not a prefix's `bin` is never looked above.
    await native(join(root, 'lib', 'node_modules', '@openai', 'codex', 'vendor', `${arch}-unknown-linux-musl`, 'bin', 'codex'))
    expect(await find('codex', linux({ PATH: join(root, 'tools') }))).toBe(vendored)
  })

  it('falls back to the newest whole mise version when `latest` points at an install that never finished, and still reads it as mise\'s', async () => {
    // forge on December 12, 2026: an hourly `mise upgrade` was stopped while downloading Codex 0.177.4, so mise moved
    // `latest` to an empty `0.177.4`, and `~/.local/bin/codex` is a wrapper that runs Codex through mise.
    const data = join(home, '.local', 'share', 'mise'), codex = join(data, 'installs', 'codex')
    await mkdir(join(codex, '0.177.4'), { recursive: true })
    await writeFile(join(codex, '.mise.backend.toml'), 'short = "codex"\nfull = "aqua:openai/codex"\nexplicit_backend = false\n')
    if (process.platform === 'win32') await symlink(join(codex, '0.177.4'), join(codex, 'latest'), 'junction')
    else await symlink('./0.177.4', join(codex, 'latest'))
    await native(join(codex, '0.177.1', 'bin', 'codex'))
    const whole = await native(join(codex, '0.177.3', 'bin', 'codex'))
    await wrapper(join(home, '.local', 'bin', 'codex'), 'codex')
    const found = await find('codex', linux({ MISE_DATA_DIR: data }))
    expect(found).toBe(whole)
    expect(await detectClientInstall('codex', found, { MISE_DATA_DIR: data }, 'linux')).toEqual({ channel: 'mise', miseTool: 'codex' })
    // A whole `latest` of another of mise's Codex tools still comes before an older version of this one.
    resetCliLookup()
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const modules = join(data, 'installs', 'npm-openai-codex', 'latest', 'node_modules')
    await file(join(modules, '.bin', 'codex'), '#!/usr/bin/env node\n')
    const current = await native(join(modules, '@openai', 'codex', 'vendor', `${arch}-unknown-linux-musl`, 'bin', 'codex'))
    expect(await find('codex', linux({ MISE_DATA_DIR: data }))).toBe(current)
  })

  it('finds the Codex OpenAI\'s standalone installer keeps, when neither PATH nor ~/.local/bin leads to it', async () => {
    const release = await native(join(home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex'))
    expect(await find('codex', linux())).toBe(release)
  })

  it('finds Grok Build in its own ~/.grok/bin before PATH', async () => {
    await native(join(root, 'on-path', 'grok'))
    const own = await native(join(home, '.grok', 'bin', 'grok'))
    expect(await find('grok', linux({ PATH: join(root, 'on-path') }))).toBe(own)
  })

  it('answers nothing when a provider is installed nowhere Sotto looks', async () => {
    for (const provider of PROVIDERS) expect(await find(provider, linux())).toBeUndefined()
  })
})

describe('the CLI lookup on Windows', () => {
  const windows = (environment: NodeJS.ProcessEnv): CliLookupOptions & { environment: NodeJS.ProcessEnv } => ({ environment: { PATH: empty, ...environment }, home, platform: 'win32' })

  it('finds each client by its .exe name and passes over npm\'s .cmd shims', async () => {
    const appData = join(root, 'AppData', 'Roaming')
    await file(join(appData, 'npm', 'codex.cmd'), '@echo off\r\n')
    await file(join(appData, 'npm', 'claude.cmd'), '@echo off\r\n')
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const codex = await file(join(appData, 'npm', 'node_modules', '@openai', 'codex', 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe'), MZ)
    const claude = await file(join(home, '.local', 'bin', 'claude.exe'), MZ)
    const grok = await file(join(home, '.grok', 'bin', 'grok.exe'), MZ)
    const devin = await file(join(appData, 'npm', 'devin.exe'), MZ)
    const environment = { APPDATA: appData }
    const options = windows(environment)
    expect(await findCodexExecutable(options)).toBe(codex)
    expect(await findClaudeExecutable(options.environment, undefined, { home, platform: 'win32' })).toBe(claude)
    expect(await findGrokExecutable(options.environment, { home, platform: 'win32' })).toBe(grok)
    expect(await findDevinExecutable(options.environment, { home, platform: 'win32' })).toBe(devin)
  })

  it('finds the Codex OpenAI\'s standalone installer puts in %LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin, off PATH', async () => {
    const local = join(root, 'AppData', 'Local')
    const codex = await file(join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable(windows({ LOCALAPPDATA: local }))).toBe(codex)
  })

  it('takes the Codex OpenAI\'s standalone installer keeps now before the older ~\\.codex\\bin, under CODEX_HOME when it is set', async () => {
    await file(join(home, '.codex', 'bin', 'codex.exe'), MZ)
    const standalone = await file(join(home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable(windows({}))).toBe(standalone)
    // The installer puts Codex under CODEX_HOME, as Codex keeps its own files there.
    resetCliLookup()
    const codexHome = join(root, 'codex-home')
    const own = await file(join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable(windows({ CODEX_HOME: codexHome }))).toBe(own)
  })

  it('finds the Devin its installer copies to %LOCALAPPDATA%\\devin\\cli\\bin, or the older devin\\bin, off PATH', async () => {
    const local = join(root, 'AppData', 'Local')
    // Devin's installer moved its folder and takes the old one off PATH, but leaves the old program where it was.
    const older = await file(join(local, 'devin', 'bin', 'devin.exe'), MZ)
    expect(await findDevinExecutable({ PATH: empty, LOCALAPPDATA: local }, { home, platform: 'win32' })).toBe(older)
    const devin = await file(join(local, 'devin', 'cli', 'bin', 'devin.exe'), MZ)
    expect(await findDevinExecutable({ PATH: empty, LOCALAPPDATA: local }, { home, platform: 'win32' })).toBe(devin)
  })

  it('reads Windows\' folder variables in any case, as Windows does, from an environment given as a plain object', async () => {
    // process.env matches LOCALAPPDATA in any case on Windows; an object built from another source keeps its spelling.
    const local = join(root, 'AppData', 'Local'), appData = join(root, 'AppData', 'Roaming')
    const devin = await file(join(local, 'devin', 'cli', 'bin', 'devin.exe'), MZ)
    expect(await findDevinExecutable({ PATH: empty, LocalAppData: local }, { home, platform: 'win32' })).toBe(devin)
    const agy = await file(join(local, 'agy', 'bin', 'agy.exe'), MZ)
    expect(await findAntigravityExecutable({ PATH: empty, LocalAppData: local }, { home, platform: 'win32' })).toBe(agy)
    const cursor = join(local, 'cursor-agent', 'versions', '2026.10.22-27dcf5f')
    await file(join(cursor, 'node.exe'), MZ); await file(join(cursor, 'index.js'), '')
    expect(await findCursorProgram({ PATH: empty, LocalAppData: local }, { home, platform: 'win32' })).toEqual({ executable: join(cursor, 'node.exe'), args: [join(cursor, 'index.js')] })
    // mise's installs under %LOCALAPPDATA%\mise, and npm's prefix %APPDATA%\npm.
    const mise = await file(join(local, 'mise', 'installs', 'claude', 'latest', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: empty, LocalAppData: local }, undefined, { home, platform: 'win32' })).toBe(mise)
    resetCliLookup()
    const npm = await npmClaude(join(appData, 'npm'))
    expect(await findClaudeExecutable({ PATH: empty, AppData: appData }, undefined, { home, platform: 'win32' })).toBe(npm)
  })

  it('knows a PATH folder however it is spelled, with forward slashes or a trailing one, as Git Bash and MSYS2 write them', async () => {
    // mise's shims are passed over for the program mise installed, even when PATH names their folder with forward slashes.
    const miseData = join(root, 'AppData', 'Local', 'mise')
    await file(join(miseData, 'shims', 'claude.exe'), MZ)
    const installed = await file(join(miseData, 'installs', 'claude', 'latest', 'claude.exe'), MZ)
    for (const shims of [join(miseData, 'shims').replaceAll('\\', '/'), `${join(miseData, 'shims')}\\`]) {
      resetCliLookup()
      expect(await findClaudeExecutable({ PATH: shims, MISE_DATA_DIR: miseData }, undefined, { home, platform: 'win32' })).toBe(installed)
    }
    // One folder is searched once, by whichever spelling reaches it first.
    const tools = join(root, 'tools')
    const accept = vi.fn<(candidate: string) => Promise<string | undefined>>(async () => undefined)
    await findCli({ name: 'tool', accept }, windows({ PATH: [tools, `${tools}\\`, `${tools.replaceAll('\\', '/')}/`, tools.toUpperCase()].join(delimiter) }))
    expect(accept.mock.calls.filter(([candidate]) => candidate.toLowerCase() === join(tools, 'tool.exe').toLowerCase())).toHaveLength(1)
  })

  it('never looks for the Codex npm package above a PATH folder', async () => {
    // A PATH folder just below a drive root, such as C:\tools: its parent's `lib` is one any account may create.
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    await file(join(root, 'lib', 'node_modules', '@openai', 'codex', 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe'), MZ)
    const appData = join(root, 'AppData', 'Roaming')
    const codex = await file(join(appData, 'npm', 'node_modules', '@openai', 'codex', 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable(windows({ PATH: join(root, 'tools'), APPDATA: appData }))).toBe(codex)
  })

  it('accepts only a Windows executable as Codex and never asks a login shell', async () => {
    const loginShell = vi.fn(async () => join(root, 'login'))
    await native(join(root, 'login', 'codex.exe'))
    await native(join(root, 'on-path', 'codex.exe'))
    const binary = await file(join(home, '.local', 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable({ ...windows({ PATH: join(root, 'on-path') }), loginShellPath: loginShell })).toBe(binary)
    expect(loginShell).not.toHaveBeenCalled()
  })

  /** What npm 11 writes for `@anthropic-ai/claude-code`, whose `bin` is `bin/claude.exe`: the three launchers, byte for byte. */
  async function npmClaude(prefix: string, program: Buffer | string = MZ): Promise<string> {
    await file(join(prefix, 'claude.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(prefix, 'claude'), '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\n\nexec "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   "$@"\n')
    await file(join(prefix, 'claude.ps1'), '#!/usr/bin/env pwsh\n& "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args\n')
    const packageFolder = join(prefix, 'node_modules', '@anthropic-ai', 'claude-code')
    await file(join(packageFolder, 'package.json'), '{"name":"@anthropic-ai/claude-code","bin":{"claude":"bin/claude.exe"}}')
    return file(join(packageFolder, 'bin', 'claude.exe'), program)
  }
  /** What Claude Code 2.1.332 ships in `bin/claude.exe` until its install script puts the program there. */
  const CLAUDE_PLACEHOLDER = 'echo "Error: claude native binary not installed." >&2\necho "" >&2\necho "Either postinstall did not run (--ignore-scripts, some pnpm configs)" >&2\nexit 1\n'

  it('follows npm\'s claude.cmd to the program in Claude Code\'s package, on PATH and in npm\'s own folder', async () => {
    // Claude Code installed with npm: %APPDATA%\npm holds only npm's three launchers, and Settings said "Not installed".
    const appData = join(root, 'AppData', 'Roaming')
    const program = await npmClaude(join(appData, 'npm'))
    expect(await findClaudeExecutable({ PATH: join(appData, 'npm') }, undefined, { home, platform: 'win32' })).toBe(program)
    // Found through a launcher on PATH, it keeps the PATH it was given.
    expect(withCliPath({ PATH: join(appData, 'npm') }, program)).toEqual({ PATH: join(appData, 'npm') })
    resetCliLookup()
    expect(await findClaudeExecutable({ PATH: empty, APPDATA: appData }, undefined, { home, platform: 'win32' })).toBe(program)
  })

  it('follows pnpm\'s and Yarn\'s launchers to Claude Code\'s program the same way', async () => {
    const pnpm = join(root, 'AppData', 'Local', 'pnpm')
    await file(join(pnpm, 'claude.cmd'), '@SETLOCAL\r\n@IF NOT DEFINED NODE_PATH (\r\n  @SET "NODE_PATH=%~dp0\\global\\5\\node_modules\\.pnpm\\node_modules"\r\n)\r\n@"%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    const pnpmProgram = await file(join(pnpm, 'global', '5', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: pnpm }, undefined, { home, platform: 'win32' })).toBe(pnpmProgram)
    resetCliLookup()
    // Yarn 1's launcher starts the one in its global node_modules\.bin, which starts the program.
    const yarn = join(root, 'AppData', 'Local', 'Yarn')
    await file(join(yarn, 'bin', 'claude.cmd'), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\claude.cmd"   %*\r\n')
    await file(join(yarn, 'Data', 'global', 'node_modules', '.bin', 'claude.cmd'), '@"%~dp0\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    const yarnProgram = await file(join(yarn, 'Data', 'global', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: join(yarn, 'bin') }, undefined, { home, platform: 'win32' })).toBe(yarnProgram)
  })

  it('keeps the path Yarn\'s launcher names when Yarn\'s global folder is a link elsewhere, so the update check still knows it is Yarn\'s', async () => {
    const yarn = join(root, 'AppData', 'Local', 'Yarn')
    await file(join(yarn, 'bin', 'claude.cmd'), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\claude.cmd"   %*\r\n')
    // The packages themselves are in a folder whose path names no Yarn.
    const elsewhere = join(root, 'packages-elsewhere')
    await file(join(elsewhere, 'node_modules', '.bin', 'claude.cmd'), '@"%~dp0\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(elsewhere, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    await mkdir(join(yarn, 'Data'), { recursive: true })
    await symlink(elsewhere, join(yarn, 'Data', 'global'), 'junction')
    const program = await findClaudeExecutable({ PATH: join(yarn, 'bin') }, undefined, { home, platform: 'win32' })
    expect(program).toBe(join(yarn, 'Data', 'global', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'))
    expect(await detectClientInstall('claude', program!, { MISE_DATA_DIR: join(root, 'no-mise') }, 'win32')).toEqual({ channel: 'unknown' })
  })

  it('follows a launcher in a node_modules\\.bin that PATH names with a trailing separator, either way round', async () => {
    const tools = join(root, 'tools')
    const bin = join(tools, 'node_modules', '.bin')
    await file(join(bin, 'claude.cmd'), '@"%~dp0\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    const program = await file(join(tools, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    for (const spelling of [`${bin}\\`, `${bin.replaceAll('\\', '/')}/`]) {
      resetCliLookup()
      expect(await findClaudeExecutable({ PATH: spelling }, undefined, { home, platform: 'win32' }), spelling).toBe(program)
    }
  })

  it('follows a launcher to another launcher only once, and only into a node_modules\\.bin', async () => {
    const tools = join(root, 'tools')
    // A launcher that names a claude.cmd outside node_modules\.bin is not followed there.
    await file(join(tools, 'claude.cmd'), '@"%~dp0\\other\\claude.cmd"   %*\r\n@"%~dp0\\node_modules\\.bin\\claude.cmd"   %*\r\n')
    await file(join(tools, 'other', 'claude.cmd'), '@"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(tools, 'other', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    // The .bin one names a further launcher, and then itself: neither is followed.
    const bin = join(tools, 'node_modules', '.bin')
    await file(join(bin, 'claude.cmd'), '@"%~dp0\\..\\deeper\\node_modules\\.bin\\claude.cmd"   %*\r\n@"%~dp0\\claude.cmd"   %*\r\n')
    await file(join(tools, 'node_modules', 'deeper', 'node_modules', '.bin', 'claude.cmd'), '@"%~dp0\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(tools, 'node_modules', 'deeper', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: tools }, undefined, { home, platform: 'win32' })).toBeNull()
  })

  it('takes the native Claude Code or npm\'s, whichever comes first on PATH, as a shell would', async () => {
    const npm = join(root, 'AppData', 'Roaming', 'npm')
    const npmProgram = await npmClaude(npm)
    const ownInstall = await file(join(home, '.local', 'bin', 'claude.exe'), MZ)
    const lookup = { home, platform: 'win32' as const }
    expect(await findClaudeExecutable({ PATH: [join(home, '.local', 'bin'), npm].join(delimiter) }, undefined, lookup)).toBe(ownInstall)
    resetCliLookup()
    expect(await findClaudeExecutable({ PATH: [npm, join(home, '.local', 'bin')].join(delimiter) }, undefined, lookup)).toBe(npmProgram)
  })

  it('never follows a launcher to a placeholder, another package, another name or a path of its own', async () => {
    const npm = join(root, 'AppData', 'Roaming', 'npm')
    // An install whose scripts did not run (npm --ignore-scripts, pnpm by default) leaves Claude Code's placeholder.
    await npmClaude(npm, CLAUDE_PLACEHOLDER)
    const tools = join(root, 'tools')
    await file(join(tools, 'claude.cmd'), [
      '"%~dp0\\node_modules\\@someone-else\\claude\\bin\\claude.exe" %*',
      '"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\other.exe" %*',
      '"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\claude.exe\\..\\..\\..\\..\\..\\claude.exe" %*',
      `"${join(root, 'elsewhere', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')}" %*`,
      '"%APPDATA%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
    ].join('\r\n'))
    await file(join(tools, 'node_modules', '@someone-else', 'claude', 'bin', 'claude.exe'), MZ)
    await file(join(tools, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'other.exe'), MZ)
    await file(join(root, 'elsewhere', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    await file(join(root, 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: [npm, tools].join(delimiter) }, undefined, { home, platform: 'win32' })).toBeNull()
  })

  it('never follows a launcher out of the folder its manager lays its packages out in', async () => {
    // npm's and pnpm's launchers name a program below their own folder; one that climbs out of it is not theirs.
    const tools = join(root, 'tools')
    await file(join(tools, 'claude.cmd'), '@"%~dp0\\..\\escaped\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(root, 'escaped', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: tools }, undefined, { home, platform: 'win32' })).toBeNull()
    // Yarn's goes one folder up, to its own folder's global packages, and no further.
    const yarn = join(root, 'Local', 'Yarn')
    await file(join(yarn, 'bin', 'claude.cmd'), '@"%~dp0\\..\\..\\Other\\node_modules\\.bin\\claude.cmd"   %*\r\n')
    await file(join(root, 'Local', 'Other', 'node_modules', '.bin', 'claude.cmd'), '@"%~dp0\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(root, 'Local', 'Other', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: join(yarn, 'bin') }, undefined, { home, platform: 'win32' })).toBeNull()
    // The launcher in its node_modules\.bin names a program in that node_modules, and none above it.
    const global = join(yarn, 'Data', 'global')
    await file(join(yarn, 'bin2', 'claude.cmd'), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\claude.cmd"   %*\r\n')
    await file(join(global, 'node_modules', '.bin', 'claude.cmd'), '@"%~dp0\\..\\..\\..\\outside\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    await file(join(yarn, 'outside', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: join(yarn, 'bin2') }, undefined, { home, platform: 'win32' })).toBeNull()
  })

  it('never reads a launcher for a client that names no package, such as an editor\'s antigravity.cmd', async () => {
    // The Antigravity editor's bin folder, as its installer puts it on PATH: a VS Code style launcher for the editor.
    const editor = join(root, 'Antigravity')
    await file(join(editor, 'bin', 'antigravity.cmd'), '@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Antigravity.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\nendlocal\r\n')
    await file(join(editor, 'Antigravity.exe'), MZ)
    expect(await findAntigravityExecutable({ PATH: join(editor, 'bin') }, { home, platform: 'win32' })).toBeUndefined()
  })

  it('finds a client installed after Sotto started on Windows\' own PATH, before ~\\.local\\bin', async () => {
    // WinGet, Hermes's installer and pnpm's setup add a folder to the account's PATH, which Sotto's own PATH lacks.
    const links = join(root, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links')
    const installed = await file(join(links, 'claude.exe'), MZ)
    await file(join(home, '.local', 'bin', 'claude.exe'), MZ)
    const registryPath = vi.fn(async () => [links])
    expect(await findClaudeExecutable({ PATH: empty }, undefined, { home, platform: 'win32', registryPath })).toBe(installed)
    expect(registryPath).toHaveBeenCalled()
    // Its process gets its own folder ahead of the PATH Sotto was given.
    expect(withCliPath({ PATH: empty }, installed).PATH!.split(delimiter)).toEqual([links, empty])
  })

  it('gives a client found off PATH the folders the registry adds after its own PATH', async () => {
    const tools = join(root, 'tools'), local = join(home, '.local', 'bin')
    const claude = await file(join(local, 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ PATH: empty }, undefined, { home, platform: 'win32', registryPath: async () => [empty, tools] })).toBe(claude)
    expect(withCliPath({ PATH: empty }, claude).PATH!.split(delimiter)).toEqual([local, empty, tools])
  })

  it('finds a client npm installed under fnm\'s or nvm-windows\' Node, which a Sotto started from the Start menu has off PATH', async () => {
    const appData = join(root, 'AppData', 'Roaming')
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    // fnm's default alias, then its versions newest first.
    const fnmDefault = join(appData, 'fnm', 'aliases', 'default')
    const claude = await npmClaude(fnmDefault)
    expect(await findClaudeExecutable({ PATH: empty, APPDATA: appData }, undefined, { home, platform: 'win32' })).toBe(claude)
    // With no default alias, the newest version's copy: by version, where text order would take v22 or v9 first.
    await rm(fnmDefault, { recursive: true, force: true })
    resetCliLookup()
    const fnmVersions = join(appData, 'fnm', 'node-versions')
    for (const old of ['v9.11.2', 'v22.9.0']) await npmClaude(join(fnmVersions, old, 'installation'))
    const newest = join(fnmVersions, 'v24.22.1', 'installation')
    const newestClaude = await npmClaude(newest)
    expect(await findClaudeExecutable({ PATH: empty, APPDATA: appData }, undefined, { home, platform: 'win32' })).toBe(newestClaude)
    resetCliLookup()
    const codex = await file(join(newest, 'node_modules', '@openai', 'codex', 'vendor', `${arch}-pc-windows-msvc`, 'bin', 'codex.exe'), MZ)
    expect(await findCodexExecutable(windows({ APPDATA: appData }))).toBe(codex)
    resetCliLookup()
    // nvm-windows: its link to the current Node, then its versions, newest first.
    const nvmLink = join(root, 'nvm4w', 'nodejs'), nvmHome = join(appData, 'nvm')
    const linked = await npmClaude(nvmLink)
    expect(await findClaudeExecutable({ PATH: empty, NVM_SYMLINK: nvmLink, NVM_HOME: nvmHome }, undefined, { home, platform: 'win32' })).toBe(linked)
    resetCliLookup()
    for (const old of ['v9.11.2', 'v22.9.0']) await npmClaude(join(nvmHome, old))
    const version = await npmClaude(join(nvmHome, 'v24.11.0'))
    expect(await findClaudeExecutable({ PATH: empty, NVM_HOME: nvmHome }, undefined, { home, platform: 'win32' })).toBe(version)
  })

  /** A package as a manager lays it out under `<folder>\node_modules`, with the program its install script put there. */
  async function claudePackage(folder: string): Promise<string> {
    const packageFolder = join(folder, 'node_modules', '@anthropic-ai', 'claude-code')
    await file(join(packageFolder, 'package.json'), '{"name":"@anthropic-ai/claude-code","bin":{"claude":"bin/claude.exe"}}')
    return file(join(packageFolder, 'bin', 'claude.exe'), MZ)
  }

  it('leaves a Claude Code that pnpm, Yarn or Bun installed to that tool, wherever its own folder is, and never updates it with npm', async () => {
    const NO_MISE = { MISE_DATA_DIR: join(root, 'no-mise') }
    // pnpm under a PNPM_HOME of the user's own: the global package is a junction into pnpm's store, and the launcher
    // names the junction, so only the real path shows it is pnpm's.
    const pnpmHome = join(root, 'tools-pnpm')
    await file(join(pnpmHome, 'claude.cmd'), '@SETLOCAL\r\n@"%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
    const store = join(pnpmHome, 'global', '5', 'node_modules', '.pnpm', '@anthropic-ai+claude-code@2.1.332')
    await claudePackage(store)
    await mkdir(join(pnpmHome, 'global', '5', 'node_modules', '@anthropic-ai'), { recursive: true })
    await symlink(join(store, 'node_modules', '@anthropic-ai', 'claude-code'), join(pnpmHome, 'global', '5', 'node_modules', '@anthropic-ai', 'claude-code'), 'junction')
    const pnpm = await findClaudeExecutable({ PATH: pnpmHome }, undefined, { home, platform: 'win32' })
    expect(pnpm).toBe(join(pnpmHome, 'global', '5', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'))
    const copies: [string, NodeJS.ProcessEnv][] = [[pnpm!, NO_MISE]]
    // pnpm with its packages hoisted, Yarn and Bun under folders their own variables name.
    for (const [variable, folder] of [['PNPM_HOME', join('pnpm-hoisted', 'global', '5')], ['YARN_GLOBAL_FOLDER', 'yarn-global'], ['BUN_INSTALL', join('bun-home', 'install', 'global')]] as const) {
      const own = join(root, folder.split(/[\\/]/u)[0]!)
      copies.push([await claudePackage(join(root, folder)), { ...NO_MISE, [variable]: own }])
    }
    // Older Yarn 1 kept its global packages in `Yarn\config\global` on Windows.
    copies.push([await claudePackage(join(root, 'AppData', 'Local', 'Yarn', 'config', 'global')), NO_MISE])
    for (const [program, environment] of copies) {
      const install = await detectClientInstall('claude', program, environment, 'win32')
      expect(install, program).toEqual({ channel: 'unknown' })
      expect(byHandFor('claude', install, 'win32'), program).toBeUndefined()
    }
    // npm's own copy is still npm's, under its prefix.
    const npm = join(root, 'AppData', 'Roaming', 'npm')
    const program = await npmClaude(npm)
    expect(await detectClientInstall('claude', program, NO_MISE, 'win32')).toEqual({ channel: 'npm', npmPrefix: npm })
  })

  it('knows a Claude Code under bun\'s, pnpm\'s or Yarn\'s own folder however that tool\'s variable spells the folder', async () => {
    const NO_MISE = { MISE_DATA_DIR: join(root, 'no-mise') }
    const own = join(root, 'my-manager')
    const program = await claudePackage(own)
    const linked = join(root, 'manager-link')
    await symlink(own, linked, 'junction')
    for (const variable of ['YARN_GLOBAL_FOLDER', 'PNPM_HOME', 'BUN_INSTALL']) {
      // A trailing separator, forward slashes, both, or a link to the folder, as Git Bash and junctions leave them.
      for (const spelling of [`${own}\\`, own.replaceAll('\\', '/'), `${own.replaceAll('\\', '/')}/`, linked]) {
        const install = await detectClientInstall('claude', program, { ...NO_MISE, [variable]: spelling }, 'win32')
        expect(install, `${variable}=${spelling}`).toEqual({ channel: 'unknown' })
        expect(byHandFor('claude', install, 'win32'), `${variable}=${spelling}`).toBeUndefined()
      }
    }
  })
})

describe('the PATH a found client runs with', () => {
  it('puts the client\'s folder and Node\'s ahead of the inherited PATH and the login shell\'s other folders after it', async () => {
    // Grok Build through mise's npm backend runs `#!/usr/bin/env node`, and the host's PATH has no Node.
    const mise = join(home, '.local', 'share', 'mise', 'installs')
    const grok = await file(join(mise, 'npm-xai-official-grok', 'latest', 'node_modules', '.bin', 'grok'), '#!/usr/bin/env node\n')
    const node = await native(join(mise, 'node', 'latest', 'bin', 'node'))
    const inherited = [join(root, 'usr', 'local', 'bin'), join(root, 'usr', 'bin')].join(delimiter)
    const options = linux({ PATH: inherited }, [join(root, 'usr', 'bin'), join(home, '.cargo', 'bin')].join(delimiter))
    expect(await find('grok', options)).toBe(grok)
    const environment = withCliPath({ PATH: inherited, HOME: home }, grok)
    expect(environment.PATH!.split(delimiter)).toEqual([dirname(grok), dirname(node), join(root, 'usr', 'local', 'bin'), join(root, 'usr', 'bin'), join(home, '.cargo', 'bin')])
    // Only PATH changes: nothing the adapter's allow-list dropped comes back.
    expect(Object.keys(environment).sort()).toEqual(['HOME', 'PATH'])
  })

  it('leaves the PATH alone for Codex found on it through a link to a binary elsewhere', async ({ skip }) => {
    const binary = await native(join(home, '.local', 'share', 'mise', 'installs', 'codex', 'latest', 'bin', 'codex'))
    if (!await link(binary, join(root, 'on-path', 'codex'))) skip('This account cannot make symbolic links.')
    const loginShell = vi.fn(async () => undefined)
    expect(await findCodexExecutable({ ...linux({ PATH: join(root, 'on-path') }), loginShellPath: loginShell })).toBe(binary)
    expect(withCliPath({ PATH: join(root, 'on-path') }, binary)).toEqual({ PATH: join(root, 'on-path') })
    expect(loginShell).not.toHaveBeenCalled()
  })

  it('keeps Windows\' own spelling of Path', async () => {
    const claude = await file(join(home, '.local', 'bin', 'claude.exe'), MZ)
    expect(await findClaudeExecutable({ Path: empty }, undefined, { home, platform: 'win32' })).toBe(claude)
    expect(withCliPath({ Path: empty }, claude)).toEqual({ Path: [dirname(claude), empty].join(delimiter) })
  })

  it('leaves the PATH alone for a client found on it, and for one the lookup did not find', async () => {
    const onPath = await native(join(root, 'on-path', 'claude'))
    expect(await find('claude', linux({ PATH: join(root, 'on-path') }))).toBe(onPath)
    expect(withCliPath({ PATH: join(root, 'on-path') }, onPath)).toEqual({ PATH: join(root, 'on-path') })
    expect(withCliPath({ PATH: 'bin' }, join(root, 'given', 'claude'))).toEqual({ PATH: 'bin' })
  })
})

describe.skipIf(process.platform === 'win32')("the login shell's PATH (POSIX login shells; Windows has no login-shell profile)", () => {
  it('is read past anything the profile prints, and a missing shell answers nothing', async () => {
    await writeFile(join(home, '.profile'), 'echo "Welcome to forge"\nPATH="$HOME/from-profile:$PATH"\nexport PATH\n')
    const path = await loginShellPath({ SHELL: '/bin/sh', HOME: home, PATH: '/usr/bin:/bin' })
    expect(path?.split(':')[0]).toBe(join(home, 'from-profile'))
    expect(await loginShellPath({ SHELL: join(root, 'no-such-shell'), HOME: home, PATH: '/usr/bin:/bin' })).toBeUndefined()
  })

  it('is read while a process the profile started still holds the output open', async () => {
    // ssh-agent or keychain started from a profile inherits stdout and outlives the shell, so the pipe stays open
    // past the five seconds the shell is given; the PATH printed before then is still the answer.
    await writeFile(join(home, '.profile'), 'PATH="$HOME/from-profile:$PATH"\nexport PATH\nsleep 8 &\n')
    const path = await loginShellPath({ SHELL: '/bin/sh', HOME: home, PATH: '/usr/bin:/bin' })
    expect(path?.split(':')[0]).toBe(join(home, 'from-profile'))
  })

  it('finds a client the login shell puts on PATH', async () => {
    await writeFile(join(home, '.profile'), 'PATH="$HOME/tools:$PATH"\nexport PATH\n')
    const claude = await native(join(home, 'tools', 'claude'))
    expect(await findCli({ name: 'claude' }, { environment: { SHELL: '/bin/sh', HOME: home, PATH: '/usr/bin:/bin' }, home, platform: process.platform })).toBe(claude)
  })
})
