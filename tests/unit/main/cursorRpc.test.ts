// @vitest-environment node
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareCursorVersions, cursorEnvironment, cursorProgramOf, cursorPublishedVersion, findCursorProgram, newestCursorVersion, parseCursorVersion,
  writeCursorConfig, CURSOR_CLI_VERSION } from '../../../src/main/agents/cursorRpc'
import { resetCliLookup, withCliPath } from '../../../src/main/agents/cliLookup'

const folders: string[] = []
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }) })
const folder = async (): Promise<string> => { const path = await mkdtemp(join(tmpdir(), 'sotto-cursor-unit-')); folders.push(path); return path }

describe('Cursor versions', () => {
  it('reads both folder-name forms and nothing else', () => {
    expect(parseCursorVersion('2026.10.22-27dcf5f')).toEqual({ date: 20261022, time: 0, commit: '27dcf5f' })
    expect(parseCursorVersion('2026.1.5-11-02-03-abc123')).toEqual({ date: 20260105, time: 110203, commit: 'abc123' })
    for (const value of ['1.0.5', '2026.10.22', '2026.10.22-27dcf5f.new', '2026.10.22-27dcf5f.previous', 'latest']) expect(parseCursorVersion(value)).toBeUndefined()
  })
  it('orders by day, then by the time a newer build adds, never by commit', () => {
    expect(compareCursorVersions('2026.10.22-27dcf5f', '2026.10.23-0000000')).toBeLessThan(0)
    expect(compareCursorVersions('2026.11.1-aaaaaaa', '2026.10.30-bbbbbbb')).toBeGreaterThan(0)
    expect(compareCursorVersions('2026.10.22-01-00-00-ffffff', '2026.10.22-27dcf5f')).toBeGreaterThan(0)
    expect(compareCursorVersions('2026.10.22-09-00-00-aaaaaa', '2026.10.22-10-00-00-aaaaaa')).toBeLessThan(0)
    expect(compareCursorVersions('2026.10.22-27dcf5f', '2026.10.22-1234567')).toBe(0)
    // A version Sotto cannot read never passes the floor.
    expect(compareCursorVersions('unknown', CURSOR_CLI_VERSION)).toBeLessThan(0)
  })
  it('picks the newest version folder the way Cursor’s launcher does, passing staged and old trees over', async () => {
    const root = await folder()
    for (const name of ['2026.10.20-aaaaaaa', '2026.10.22-27dcf5f', '2026.10.22-01-02-03-bbbbbbb', '2026.10.30-ccccccc.new', '2026.10.29-ddddddd.previous', 'notes']) await mkdir(join(root, name))
    expect(await newestCursorVersion(root)).toBe('2026.10.22-01-02-03-bbbbbbb')
    expect(await newestCursorVersion(join(root, 'missing'))).toBeUndefined()
  })
  it('names the version Cursor’s install script downloads', () => {
    const script = 'TEMP="$HOME/.tmp"\nDOWNLOAD_URL="https://downloads.cursor.com/lab/2026.10.22-27dcf5f/${OS}/${ARCH}/agent-cli-package.tar.gz"\n'
    expect(cursorPublishedVersion(script)).toBe('2026.10.22-27dcf5f')
    expect(cursorPublishedVersion('DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.11.02-10-11-12-abc1234/linux/x64/agent.tar.gz"')).toBe('2026.11.02-10-11-12-abc1234')
    expect(cursorPublishedVersion('echo nothing here')).toBeUndefined()
  })
})

/**
 * Whether this computer has an agent or cursor-agent in the system folders the shared order searches last on macOS and
 * Linux (`/opt/homebrew/bin`, `/usr/local/bin`, Linuxbrew's), whatever HOMEBREW_PREFIX says. A lookup that should find
 * nothing would find that one, so the tests that expect nothing are skipped there, as OpenCode's are.
 */
const systemCursor = ['/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']
  .some(folder => existsSync(join(folder, 'agent')) || existsSync(join(folder, 'cursor-agent')))

describe('Finding Cursor', () => {
  it('starts the newest version folder’s own node.exe with its index.js on Windows', async () => {
    const local = await folder()
    for (const version of ['2026.10.21-aaaaaaa', '2026.10.22-27dcf5f']) {
      const directory = join(local, 'cursor-agent', 'versions', version)
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'node.exe'), ''); await writeFile(join(directory, 'index.js'), '')
    }
    const program = await findCursorProgram({ LOCALAPPDATA: local }, { platform: 'win32' })
    const newest = join(local, 'cursor-agent', 'versions', '2026.10.22-27dcf5f')
    expect(program).toEqual({ executable: join(newest, 'node.exe'), args: [join(newest, 'index.js')] })
    expect(cursorProgramOf(join(newest, 'node.exe'))).toEqual(program)
    expect(cursorProgramOf('/home/me/.local/share/cursor-agent/versions/2026.10.22-27dcf5f/cursor-agent')).toEqual({ executable: '/home/me/.local/share/cursor-agent/versions/2026.10.22-27dcf5f/cursor-agent', args: [] })
  })
  it('finds nothing where Cursor is not installed', async () => {
    expect(await findCursorProgram({ LOCALAPPDATA: await folder() }, { platform: 'win32' })).toBeUndefined()
    expect(await findCursorProgram({}, { platform: 'win32' })).toBeUndefined()
  })

  it.skipIf(systemCursor)('takes Cursor’s node and index.js only as files, never folders by those names', async () => {
    const local = await folder()
    const version = join(local, 'cursor-agent', 'versions', '2026.10.22-27dcf5f')
    await mkdir(join(version, 'node.exe'), { recursive: true }); await mkdir(join(version, 'index.js'), { recursive: true })
    expect(await findCursorProgram({ LOCALAPPDATA: local }, { platform: 'win32' })).toBeUndefined()
    const home = await folder(), plain = join(home, 'cursor-plain')
    await mkdir(join(plain, 'node'), { recursive: true }); await mkdir(join(plain, 'index.js'), { recursive: true })
    await writeFile(join(plain, 'agent'), '#!/usr/bin/env bash\n'); await chmod(join(plain, 'agent'), 0o755)
    expect(await findCursorProgram({ PATH: plain, MISE_DATA_DIR: join(home, 'no-mise') }, { home, platform: 'linux', loginShellPath: async () => undefined })).toBeUndefined()
  })

  it.skipIf(systemCursor)('takes an agent on macOS and Linux only from Cursor’s own program folder, never Grok Build’s agent on PATH', async () => {
    const home = await folder()
    const lookup = { home, platform: 'linux' as const, loginShellPath: async () => undefined }
    const program = async (path: string, contents: string | Buffer): Promise<string> => {
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
    }
    // Grok Build's installer keeps an `agent` of its own beside `grok`, and puts that folder on PATH.
    const grokBin = join(home, '.grok', 'bin')
    await program(join(grokBin, 'grok'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
    await program(join(grokBin, 'agent'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
    const environment = { PATH: grokBin, MISE_DATA_DIR: join(home, 'no-mise') }
    expect(await findCursorProgram(environment, lookup)).toBeUndefined()
    // Cursor's installer: the version folder holds its launcher, its own node and index.js, and ~/.local/bin links to it.
    const versionFolder = join(home, '.local', 'share', 'cursor-agent', 'versions', '2026.10.22-27dcf5f')
    const launcher = await program(join(versionFolder, 'cursor-agent'), '#!/usr/bin/env bash\nexec -a "$0" "$(dirname "$(readlink -f "$0")")/node" --use-system-ca "$(dirname "$(readlink -f "$0")")/index.js" "$@"\n')
    await program(join(versionFolder, 'node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
    await writeFile(join(versionFolder, 'index.js'), '')
    await mkdir(join(home, '.local', 'bin'), { recursive: true })
    const linked = await symlink(launcher, join(home, '.local', 'bin', 'agent')).then(() => true, () => false)
    if (linked) expect(await findCursorProgram(environment, lookup)).toEqual({ executable: await realpath(launcher), args: [] })
    // Where this account may not make a link, an `agent` beside Cursor's node and index.js stands for one, after Grok's on PATH.
    const plain = join(home, 'cursor-plain')
    const agent = await program(join(plain, 'agent'), '#!/usr/bin/env bash\n')
    await program(join(plain, 'node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46])); await writeFile(join(plain, 'index.js'), '')
    expect(await findCursorProgram({ ...environment, PATH: [grokBin, plain].join(delimiter) }, { ...lookup, home: join(home, 'elsewhere') }))
      .toEqual({ executable: await realpath(agent), args: [] })
  })

  it.skipIf(systemCursor)('finds the cursor-agent Homebrew’s cask links on macOS, which puts no agent beside it', async () => {
    const home = await folder()
    const lookup = { home, platform: 'darwin' as const, loginShellPath: async () => undefined }
    const program = async (path: string, contents: string | Buffer): Promise<string> => {
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
    }
    // The cask keeps Cursor's package as it ships, launcher beside its node and index.js, and links only cursor-agent.
    const prefix = join(home, 'homebrew')
    const dist = join(prefix, 'Caskroom', 'cursor-cli', '2026.11.22-e9042b2', 'dist-package')
    const launcher = await program(join(dist, 'cursor-agent'), '#!/usr/bin/env bash\n')
    await program(join(dist, 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe])); await writeFile(join(dist, 'index.js'), '')
    const environment = { PATH: join(home, 'empty'), HOMEBREW_PREFIX: prefix, MISE_DATA_DIR: join(home, 'no-mise') }
    await mkdir(join(prefix, 'bin'), { recursive: true })
    const linked = await symlink(launcher, join(prefix, 'bin', 'cursor-agent')).then(() => true, () => false)
    if (linked) expect(await findCursorProgram(environment, lookup)).toEqual({ executable: await realpath(launcher), args: [] })
    // Where this account may not make a link, the cask's own folder on PATH stands for one.
    expect(await findCursorProgram({ ...environment, PATH: dist, HOMEBREW_PREFIX: join(home, 'no-brew') }, lookup))
      .toEqual({ executable: await realpath(launcher), args: [] })
    // A cursor-agent that is not beside Cursor's node and index.js is not Cursor's.
    const stray = join(home, 'stray')
    await program(join(stray, 'cursor-agent'), '#!/usr/bin/env bash\n')
    expect(await findCursorProgram({ ...environment, PATH: stray, HOMEBREW_PREFIX: join(home, 'no-brew') }, lookup)).toBeUndefined()
  })

  it.skipIf(systemCursor)('gives a Cursor found off PATH through a link the PATH its folder needs, under the path it is started by', async () => {
    resetCliLookup()
    const home = await folder()
    const lookup = { home, platform: 'darwin' as const, loginShellPath: async () => undefined }
    // Every macOS and Linux install of Cursor is a link to its program folder. A folder link stands for a file link here,
    // which this account may not make on Windows.
    const dist = join(home, 'Caskroom', 'cursor-cli', '2026.11.22-e9042b2', 'dist-package')
    await mkdir(dist, { recursive: true })
    await writeFile(join(dist, 'cursor-agent'), '#!/usr/bin/env bash\n'); await chmod(join(dist, 'cursor-agent'), 0o755)
    await writeFile(join(dist, 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe])); await chmod(join(dist, 'node'), 0o755)
    await writeFile(join(dist, 'index.js'), '')
    const prefix = join(home, 'homebrew')
    await mkdir(prefix, { recursive: true })
    await symlink(dist, join(prefix, 'bin'), 'junction')
    const empty = join(home, 'empty')
    const program = await findCursorProgram({ PATH: empty, HOMEBREW_PREFIX: prefix, MISE_DATA_DIR: join(home, 'no-mise') }, lookup)
    expect(program).toEqual({ executable: await realpath(join(dist, 'cursor-agent')), args: [] })
    // The process Cursor's adapter starts by that path gets the link's folder ahead of the PATH it was given, as a
    // login with that folder on PATH would, and never Cursor's own folder, whose node and rg would go ahead of the user's.
    const path = withCliPath({ PATH: empty }, program!.executable).PATH!.split(delimiter)
    expect(path[0]).toBe(join(prefix, 'bin'))
    expect(path).not.toContain(dirname(program!.executable))
    expect(path).toContain(empty)
    resetCliLookup()
  })
})

describe('Cursor’s environment', () => {
  it('passes the shared allow-list and Sotto’s Cursor folder, and no provider’s key', () => {
    const env = cursorEnvironment('/data/cursor/config', { PATH: '/bin', HOME: '/home/me', CURSOR_API_KEY: 'key', CURSOR_AUTH_TOKEN: 'token', OPENAI_API_KEY: 'other',
      ANTHROPIC_API_KEY: 'other', CURSOR_CONFIG_DIR: '/home/me/.cursor', XAI_API_KEY: 'other' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/me', CURSOR_CONFIG_DIR: '/data/cursor/config', CURSOR_INVOKED_AS: 'agent', NO_OPEN_BROWSER: '1' })
  })
})

describe('Sotto’s rules in its Cursor folder', () => {
  it('allows Sotto’s tool servers by name, denies nothing, and keeps what Cursor keeps there', async () => {
    const config = await folder()
    await writeFile(join(config, 'cli-config.json'), JSON.stringify({ version: 1, model: { modelId: 'gpt-5.4-nano' }, editor: { vimMode: true, theme: 'dark' },
      permissions: { allow: ['Shell(ls)'], deny: ['Read(.env)'] }, approvalMode: 'unrestricted' }))
    await writeCursorConfig(config, ['sotto_visual', 'sotto_browser', 'sotto_visual'])
    expect(JSON.parse(await readFile(join(config, 'cli-config.json'), 'utf8'))).toEqual({ version: 1, model: { modelId: 'gpt-5.4-nano' }, editor: { vimMode: false, theme: 'dark' },
      permissions: { allow: ['Mcp(sotto_browser:*)', 'Mcp(sotto_visual:*)'], deny: [] }, approvalMode: 'allowlist' })
  })
  it('writes the folder afresh when it has no file yet, or one it cannot read', async () => {
    const config = join(await folder(), 'nested', 'config')
    await writeCursorConfig(config, [])
    expect(JSON.parse(await readFile(join(config, 'cli-config.json'), 'utf8'))).toEqual({ version: 1, editor: { vimMode: false }, permissions: { allow: [], deny: [] }, approvalMode: 'allowlist' })
    await writeFile(join(config, 'cli-config.json'), '{ not json')
    await writeCursorConfig(config, ['sotto_browser'])
    expect(JSON.parse(await readFile(join(config, 'cli-config.json'), 'utf8')).permissions).toEqual({ allow: ['Mcp(sotto_browser:*)'], deny: [] })
  })
})
