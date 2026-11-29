// @vitest-environment node
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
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
  return { ...actual, spawn: (command: string, args: readonly string[], options: object) => basename(command).toLowerCase() === 'reg.exe' ? fakeReg([...args]) : actual.spawn(command, [...args], options) }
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
  if (registry.mode === 'hang') return child
  setImmediate(async () => {
    const [verb, key, file] = args
    const values = valuesOf(key!)
    if (verb === 'query') {
      const lines = values.map(({ name, type, value }) => `    ${name}    ${type}    ${value}`)
      child.stdout.once('end', exit)
      child.stdout.end(oem(`\r\n${fullKey(key!)}\r\n${lines.join('\r\n')}\r\n\r\n`))
      return
    }
    if (verb === 'export' && file) {
      registry.exports.push(file)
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
})
