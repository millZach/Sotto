// @vitest-environment node
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Windows' PATH as the registry holds it (ADR-0036), read through a stand-in for `reg.exe` that answers as the real one
 * does: `reg query` in the console's OEM code page (437 here), which has no letter for most of the world's names, and
 * `reg export` as a UTF-16 `.reg` file. Nothing here reads this computer's registry, and the platform is Windows on
 * every runner.
 */
interface Value { readonly name: string; readonly type: 'REG_SZ' | 'REG_EXPAND_SZ'; readonly value: string }
const registry = vi.hoisted(() => ({
  machine: [] as Value[], user: [] as Value[], calls: [] as string[][], exports: [] as string[],
  /** `hang` never answers until killed; `huge` writes an export larger than any environment key. */
  mode: 'answer' as 'answer' | 'hang' | 'huge',
}))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: (command: string, args: readonly string[], options: object) => win32.basename(command).toLowerCase() === 'reg.exe' ? fakeReg([...args]) : actual.spawn(command, [...args], options) }
})
const { windowsPath, resetWindowsPath } = await import('../../../src/main/agents/windowsPath')
const { findCli, resetCliLookup } = await import('../../../src/main/agents/cliLookup')
const { findOpenCodeExecutable } = await import('../../../src/main/agents/opencodeServer')

const MACHINE = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
const USER = 'HKEY_CURRENT_USER\\Environment'
const fullKey = (key: string): string => key.replace(/^HKLM\\/iu, 'HKEY_LOCAL_MACHINE\\').replace(/^HKCU\\/iu, 'HKEY_CURRENT_USER\\')
const valuesOf = (key: string): Value[] => fullKey(key).toLowerCase() === MACHINE.toLowerCase() ? registry.machine : fullKey(key).toLowerCase() === USER.toLowerCase() ? registry.user : []

/** The letters code page 437 has beyond ASCII that these tests use; `reg.exe` writes `?` for any other. */
const CP437: Record<string, number> = { é: 0x82, É: 0x90, ü: 0x81, ö: 0x94 }
const oem = (text: string): Buffer => Buffer.from([...text].map(letter => letter.charCodeAt(0) < 0x80 ? letter.charCodeAt(0) : CP437[letter] ?? 0x3f))
/** `reg export`'s hex form of an expandable string: UTF-16 with its terminator, wrapped as regedit wraps it. */
function hex(value: string): string {
  const bytes = [...Buffer.from(`${value}\0`, 'utf16le')].map(byte => byte.toString(16).padStart(2, '0'))
  const lines: string[] = []
  for (let index = 0; index < bytes.length; index += 24) lines.push(bytes.slice(index, index + 24).join(','))
  return `hex(2):${lines.join(',\\\r\n  ')}`
}
const quoted = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

function fakeReg(args: string[]): EventEmitter {
  registry.calls.push(args)
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: null, exitCode: null as number | null, signalCode: null as string | null,
    kill: () => { setImmediate(() => { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM') }); return true },
  })
  const exit = (): void => { child.exitCode = 0; child.emit('exit', 0, null); child.emit('close', 0, null) }
  const [verb, key, file] = args
  if (verb === 'export' && file) registry.exports.push(file)
  if (registry.mode === 'hang') return child
  setImmediate(async () => {
    const values = valuesOf(key!)
    if (verb === 'query') {
      const lines = values.map(({ name, type, value }) => `    ${name}    ${type}    ${value}`)
      child.stdout.once('end', exit)
      child.stdout.end(oem(`\r\n${fullKey(key!)}\r\n${lines.join('\r\n')}\r\n\r\n`))
      return
    }
    if (verb === 'export' && file) {
      const lines = values.map(({ name, type, value }) => `${quoted(name)}=${type === 'REG_SZ' ? quoted(value) : hex(value)}`)
      // A subkey follows its key, and its values are not the key's.
      const text = `Windows Registry Editor Version 5.00\r\n\r\n[${fullKey(key!)}]\r\n${lines.join('\r\n')}\r\n\r\n[${fullKey(key!)}\\Sub]\r\n"Path"="C:\\\\Subkey"\r\n\r\n`
      const body = registry.mode === 'huge' ? `${text}${';'.repeat(2 * 1024 * 1024)}` : text
      await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]))
      exit()
    }
  })
  return child
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
let root: string, home: string, empty: string
beforeEach(async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  vi.stubEnv('SystemRoot', 'C:\\Windows'); vi.stubEnv('USERPROFILE', 'C:\\Users\\me')
  registry.machine = []; registry.user = []; registry.calls = []; registry.exports = []; registry.mode = 'answer'
  resetWindowsPath(); resetCliLookup()
  root = await realpath(await mkdtemp(join(tmpdir(), 'sotto-windows-path-')))
  home = join(root, 'home'); empty = join(root, 'empty')
  await mkdir(home, { recursive: true }); await mkdir(empty, { recursive: true })
})
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform)
  vi.unstubAllEnvs(); vi.useRealTimers(); resetWindowsPath(); resetCliLookup()
  await rm(root, { recursive: true, force: true })
})

const sz = (name: string, value: string): Value => ({ name, type: 'REG_SZ', value })
const expand = (name: string, value: string): Value => ({ name, type: 'REG_EXPAND_SZ', value })

describe('Windows\' own PATH', () => {
  it('is read for Sotto\'s own environment only, so a lookup over another changes nothing it reads', async () => {
    registry.user = [expand('Path', '%USERPROFILE%\\bin')]
    // OpenCode's lookup over an environment it is given, as a test or a caller supplies one, never reads the registry...
    await findOpenCodeExecutable({ PATH: empty, SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Elsewhere' }, { home, platform: 'win32', loginShellPath: async () => undefined })
    await findOpenCodeExecutable({ PATH: empty }, { home, platform: 'win32', loginShellPath: async () => undefined })
    await findCli({ name: 'sotto-no-such-client-2b9f' }, { environment: { PATH: empty, SystemRoot: 'C:\\Windows' }, home, platform: 'win32' })
    expect(registry.calls).toEqual([])
    // ...and the next lookup over Sotto's own reads the registry as it is, expanded with Sotto's own variables.
    expect(await windowsPath()).toEqual(['C:\\Users\\me\\bin'])
  })

  it('reads each folder exactly, whatever letters its name holds', async () => {
    // Devin's and Codex's installers write their folder itself into the account's PATH, not through %USERPROFILE%, so
    // an account named in letters the console's code page lacks, or has only as one byte, names its folders that way.
    const folders = ['C:\\Users\\José\\AppData\\Local\\devin\\cli\\bin', 'C:\\Users\\Łukasz\\.local\\bin', 'C:\\Users\\李\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin']
    registry.user = [sz('Path', folders.join(';'))]
    expect(await windowsPath()).toEqual(folders)
  })

  it('expands each folder\'s variables and drops what it cannot', async () => {
    vi.stubEnv('APPDATA', 'C:\\Users\\me\\AppData\\Roaming')
    registry.user = [expand('Path', '%USERPROFILE%\\.opencode\\bin;%APPDATA%\\npm;;%NOT_SET%\\bin;\\\\server\\share\\bin;"C:\\Quoted Folder"')]
    registry.machine = [sz('Path', 'C:\\Windows\\system32;relative\\folder')]
    expect(await windowsPath()).toEqual(['C:\\Windows\\system32', 'C:\\Users\\me\\.opencode\\bin', 'C:\\Users\\me\\AppData\\Roaming\\npm', 'C:\\Quoted Folder'])
  })

  it('expands with the variables the registry holds now, which an installer may have set since Sotto started', async () => {
    // Sotto started before PNPM_HOME was set, and with an older TOOLS: each key's own value wins over it.
    vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\me\\AppData\\Local'); vi.stubEnv('TOOLS', 'C:\\Old Tools')
    registry.user = [expand('PNPM_HOME', '%LOCALAPPDATA%\\pnpm'), sz('TOOLS', 'D:\\New Tools'), expand('Path', '%PNPM_HOME%;%TOOLS%\\bin')]
    registry.machine = [sz('TOOLS', 'C:\\Machine Tools'), expand('Path', '%TOOLS%\\sbin')]
    expect(await windowsPath()).toEqual(['C:\\Machine Tools\\sbin', 'C:\\Users\\me\\AppData\\Local\\pnpm', 'D:\\New Tools\\bin'])
  })

  it('puts the machine\'s folders before the account\'s, as Windows builds a new login\'s PATH', async () => {
    registry.machine = [expand('Path', '%SystemRoot%\\system32;C:\\Program Files\\Git\\cmd')]
    registry.user = [sz('Path', 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links')]
    expect(await windowsPath()).toEqual(['C:\\Windows\\system32', 'C:\\Program Files\\Git\\cmd', 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links'])
  })

  it('expands the machine\'s folders with the machine\'s variables only, and the account\'s as Windows does', async () => {
    // The account's own TOOLS, which any program the account runs may set, never moves a machine folder elsewhere, and a
    // machine folder named through the account's variable is not the machine's.
    registry.machine = [sz('TOOLS', 'C:\\Machine Tools'), expand('Path', '%TOOLS%\\bin;%ProgramFiles%\\Git\\cmd;%MINE%\\bin')]
    registry.user = [sz('TOOLS', 'C:\\Users\\me\\tools'), sz('MINE', 'C:\\Users\\me\\mine'), expand('Path', '%TOOLS%\\bin;%MINE%\\bin;%USERPROFILE%\\bin')]
    vi.stubEnv('ProgramFiles', 'C:\\Program Files')
    expect(await windowsPath()).toEqual(['C:\\Machine Tools\\bin', 'C:\\Program Files\\Git\\cmd', 'C:\\Users\\me\\tools\\bin', 'C:\\Users\\me\\mine\\bin', 'C:\\Users\\me\\bin'])
  })

  it('expands a variable that names another however deep it goes, and drops a folder that still holds a %', async () => {
    registry.user = [
      expand('A', '%B%\\a'), expand('B', '%C%\\b'), sz('C', 'deep'), expand('LOOP', '%LOOP%'), sz('RAW', '%C%'),
      expand('Path', 'C:\\Prefix\\%A%;C:\\Loop\\%LOOP%;C:\\Literal\\100%;C:\\Raw\\%RAW%;C:\\Gone\\%UNSET%'),
    ]
    // A plain string is not expanded, as Windows leaves it: a Path stored as one keeps its %SystemRoot% as written.
    registry.machine = [sz('Path', '%SystemRoot%\\system32;C:\\Plain')]
    expect(await windowsPath()).toEqual(['C:\\Plain', 'C:\\Prefix\\deep\\b\\a'])
  })

  it('splits a variable that holds several folders, and unquotes a quoted one, once it is expanded', async () => {
    // Windows expands Path as one string, so a variable holding `C:\A;C:\B` adds both folders to a new login's PATH.
    registry.user = [expand('TOOLS', 'C:\\A;C:\\B'), sz('QUOTED', '"C:\\Program Files\\Foo"'), expand('Path', '%TOOLS%;%QUOTED%;C:\\Gone\\%UNSET%;C:\\After')]
    expect(await windowsPath()).toEqual(['C:\\A', 'C:\\B', 'C:\\Program Files\\Foo', 'C:\\After'])
  })

  it('takes only a folder named from a drive\'s root, never one relative to the current drive or folder, or on the network', async () => {
    registry.user = [sz('Path', '\\DriveRelative;/PosixPath;relative\\folder;C:relative;\\\\server\\share\\bin;//server/share/bin;\\\\?\\C:\\long;"C:\\Quoted Folder";C:\\ok;D:/forward')]
    expect(await windowsPath()).toEqual(['C:\\Quoted Folder', 'C:\\ok', 'D:/forward'])
  })

  it('reads each key from a file of its own that is gone once read, and only the key itself, not its subkeys', async () => {
    registry.user = [sz('Path', 'C:\\Users\\me\\bin'), sz('Quoted "name" \\ value', 'x')]
    expect(await windowsPath()).toEqual(['C:\\Users\\me\\bin'])
    expect(registry.calls.map(([verb, key, , overwrite]) => `${verb} ${key} ${overwrite}`).sort()).toEqual([
      'export HKCU\\Environment /y', 'export HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment /y',
    ])
    expect(new Set(registry.exports.map(file => dirname(file))).size).toBe(1)
    for (const file of registry.exports) expect(existsSync(dirname(file)), file).toBe(false)
  })

  it('gives up on a key reg.exe does not answer for in five seconds, or answers for with more than an environment holds', async () => {
    registry.mode = 'huge'
    registry.user = [sz('Path', 'C:\\Users\\me\\bin')]
    expect(await windowsPath()).toEqual([])
    resetWindowsPath()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    registry.mode = 'hang'
    const reading = windowsPath()
    await vi.waitFor(() => expect(registry.calls).toHaveLength(4))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await reading).toEqual([])
    for (const file of registry.exports) expect(existsSync(dirname(file)), file).toBe(false)
  })
})
