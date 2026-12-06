// @vitest-environment node
/**
 * Deterministic property tests for Windows registry `PATH` sanitization and
 * expansion in `src/main/agents/windowsPath.ts`.
 *
 * Targets historical bug classes:
 * - UTF-16LE `.reg` export parsing (multi-line `hex(2):` continuations, `hex(1):`,
 *   escaped quotes/backslashes, non-ASCII Unicode folder names, subkey isolation,
 *   missing UTF-16 BOM refusal, and temp-folder cleanup) (`86268866a`).
 * - Machine-before-user ordering and scope isolation (`COMPUTER_VARIABLES` +
 *   machine keys only for machine PATH; `process.env` < machine < user for user
 *   PATH; non-expanding `REG_SZ` values) (`1491534c2`).
 * - Post-expansion `;` splitting and outer quote stripping (`271d79984`).
 * - Strict drive-rooted + no-`%` filtering (dropping UNC, extended-length,
 *   drive-relative, root-relative, relative, and unresolved `%VAR%` entries).
 * - Exact recursion depth boundary (`EXPAND_DEPTH = 8`) and cycle termination
 *   without dropping sibling valid folders (`1b7b8db34`).
 */
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRng, type SeededRng } from '../../shared/seededProperty'

interface RegEntry {
  readonly name: string
  readonly kind: 'REG_SZ' | 'REG_EXPAND_SZ' | 'HEX_SZ'
  readonly value: string
}

const fakeRegistry = vi.hoisted(() => ({
  machine: [] as RegEntry[],
  user: [] as RegEntry[],
  calls: [] as string[][],
  exportFiles: [] as string[],
  omitBomForKey: null as 'machine' | 'user' | null,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: object) =>
      win32.basename(command).toLowerCase() === 'reg.exe'
        ? fakeReg([...args])
        : actual.spawn(command, [...args], options),
  }
})

const { windowsPath, resetWindowsPath } = await import('../../../../src/main/agents/windowsPath')

const MACHINE_FULL = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
const USER_FULL = 'HKEY_CURRENT_USER\\Environment'

function fullKey(key: string): string {
  return key.replace(/^HKLM\\/iu, 'HKEY_LOCAL_MACHINE\\').replace(/^HKCU\\/iu, 'HKEY_CURRENT_USER\\')
}

function encodeHex(kindCode: '1' | '2', value: string): string {
  const bytes = [...Buffer.from(`${value}\0`, 'utf16le')].map(byte => byte.toString(16).padStart(2, '0'))
  const lines: string[] = []
  for (let index = 0; index < bytes.length; index += 18) {
    lines.push(bytes.slice(index, index + 18).join(','))
  }
  return `hex(${kindCode}):${lines.join(',\\\r\n  ')}`
}

function encodeQuoted(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function fakeReg(args: string[]): EventEmitter {
  fakeRegistry.calls.push(args)
  const child = Object.assign(new EventEmitter(), {
    stdout: null,
    stderr: null,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: () => true,
  })
  const [verb, key, file] = args
  if (verb === 'export' && file) fakeRegistry.exportFiles.push(file)
  setImmediate(async () => {
    if (verb !== 'export' || !file || !key) {
      child.exitCode = 1
      child.emit('close', 1, null)
      return
    }
    const expandedKey = fullKey(key)
    const isMachine = expandedKey.toLowerCase() === MACHINE_FULL.toLowerCase()
    const isUser = expandedKey.toLowerCase() === USER_FULL.toLowerCase()
    const entries = isMachine ? fakeRegistry.machine : isUser ? fakeRegistry.user : []
    const lines = entries.map(({ name, kind, value }) => {
      const encoded = kind === 'REG_SZ'
        ? encodeQuoted(value)
        : encodeHex(kind === 'REG_EXPAND_SZ' ? '2' : '1', value)
      return `${encodeQuoted(name)}=${encoded}`
    })
    const subkeyNoise = `[${expandedKey}\\Subkey]\r\n"Path"="C:\\\\ShouldNeverBeRead"\r\n`
    const body = `Windows Registry Editor Version 5.00\r\n\r\n[${expandedKey}]\r\n${lines.join('\r\n')}\r\n\r\n${subkeyNoise}\r\n`
    const omitBom = (isMachine && fakeRegistry.omitBomForKey === 'machine') || (!isMachine && fakeRegistry.omitBomForKey === 'user')
    const raw = omitBom
      ? Buffer.from(body, 'utf16le')
      : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')])
    await writeFile(file, raw)
    child.exitCode = 0
    child.emit('close', 0, null)
  })
  return child
}

const DRIVE_LETTERS = ['C', 'D', 'E', 'c', 'd'] as const
const UNICODE_SEGMENTS = ['bin', 'Tools', 'José', 'Łukasz', '李', 'Program Files', 'app-1'] as const
const UNSAFE_OR_RELATIVE_ENTRIES = [
  '\\\\server\\share\\bin',
  '//server/share/bin',
  '\\\\?\\C:\\extended\\bin',
  '\\root-relative\\bin',
  '/posix/bin',
  'relative\\bin',
  'C:drive-relative',
  'C:\\Unresolved\\%NO_SUCH_VAR%\\bin',
  'C:\\Literal\\100%\\bin',
  '',
  '   ',
] as const

function makeDriveFolder(rng: SeededRng): string {
  const drive = rng.pick(DRIVE_LETTERS)
  const sep = rng.bool(0.8) ? '\\' : '/'
  const segCount = rng.int(1, 3)
  const parts = Array.from({ length: segCount }, () => rng.pick(UNICODE_SEGMENTS))
  return `${drive}:${sep}${parts.join(sep)}`
}

function makeExpansionChain(prefix: string, hops: number, terminal: string): RegEntry[] {
  const entries: RegEntry[] = []
  for (let i = 0; i < hops; i++) {
    entries.push({ name: `${prefix}_${i}`, kind: 'REG_EXPAND_SZ', value: `%${prefix}_${i + 1}%` })
  }
  entries.push({ name: `${prefix}_${hops}`, kind: 'REG_EXPAND_SZ', value: terminal })
  return entries
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
let savedNoSuchVar: string | undefined

describe('windowsPath property tests', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' })
    savedNoSuchVar = process.env.NO_SUCH_VAR
    delete process.env.NO_SUCH_VAR
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    vi.stubEnv('ProgramFiles', 'C:\\Program Files')
    vi.stubEnv('USERPROFILE', 'C:\\Users\\owner')
    vi.stubEnv('CUSTOM_OWN', 'C:\\FromProcessEnv')
    vi.stubEnv('MACHINE_OVER_ENV', 'C:\\StaleOwnEnv')
    fakeRegistry.machine = []
    fakeRegistry.user = []
    fakeRegistry.calls = []
    fakeRegistry.exportFiles = []
    fakeRegistry.omitBomForKey = null
    resetWindowsPath()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor)
    vi.unstubAllEnvs()
    if (savedNoSuchVar === undefined) delete process.env.NO_SUCH_VAR
    else process.env.NO_SUCH_VAR = savedNoSuchVar
    resetWindowsPath()
  })

  it('enforces machine-before-user order, scope isolation, post-expansion splitting/unquoting, Unicode fidelity, and drive-root filtering across randomized exports (86268866a, 1491534c2, 271d79984)', async () => {
    const seed = 0x8626_8866
    const rng = createRng(seed)
    const seenBadEntries = new Set<string>()

    for (let trial = 0; trial < 20; trial++) {
      resetWindowsPath()
      fakeRegistry.calls = []
      fakeRegistry.exportFiles = []
      const label = `seed=${seed} trial=${trial}`

      const machineLiteral = makeDriveFolder(rng)
      const machineMultiA = makeDriveFolder(rng)
      const machineMultiB = makeDriveFolder(rng)
      const userLiteral = makeDriveFolder(rng)
      const userMultiA = makeDriveFolder(rng)
      const userMultiB = makeDriveFolder(rng)
      // Cover every invalid path category deterministically before sampling randomly.
      const badMachine = trial < UNSAFE_OR_RELATIVE_ENTRIES.length
        ? UNSAFE_OR_RELATIVE_ENTRIES[trial]!
        : rng.pick(UNSAFE_OR_RELATIVE_ENTRIES)
      const badUser = trial < UNSAFE_OR_RELATIVE_ENTRIES.length
        ? UNSAFE_OR_RELATIVE_ENTRIES[UNSAFE_OR_RELATIVE_ENTRIES.length - 1 - trial]!
        : rng.pick(UNSAFE_OR_RELATIVE_ENTRIES)
      seenBadEntries.add(badMachine)
      seenBadEntries.add(badUser)
      const machinePathCasing = rng.pick(['Path', 'PATH', 'pAtH'] as const)
      const userPathCasing = rng.pick(['Path', 'PATH', 'pAtH'] as const)

      // Machine scope sees COMPUTER_VARIABLES (%SystemRoot%, %ProgramFiles%) and machine registry vars,
      // NEVER user registry vars (%USER_ONLY%) and NEVER non-computer process.env (%CUSTOM_OWN%, %USERPROFILE%).
      fakeRegistry.machine = [
        { name: 'SHARED_VAR', kind: 'REG_SZ', value: 'C:\\MachineShared' },
        { name: 'MACHINE_OVER_ENV', kind: 'REG_SZ', value: 'C:\\FreshMachineWins' },
        { name: 'M_MULTI', kind: 'REG_EXPAND_SZ', value: `"${machineMultiA}";${machineMultiB}` },
        { name: 'HEX_PLAIN', kind: 'HEX_SZ', value: '%SystemRoot%\\not-expanded' },
        {
          name: machinePathCasing,
          kind: 'REG_EXPAND_SZ',
          value: [
            `"${machineLiteral}"`,
            '%SystemRoot%\\System32',
            '%SHARED_VAR%\\bin',
            '%M_MULTI%',
            '%USER_ONLY%\\must-drop',
            '%CUSTOM_OWN%\\must-drop',
            '%USERPROFILE%\\must-drop',
            '%HEX_PLAIN%',
            badMachine,
          ].join(';'),
        },
      ]

      // User scope sees process.env < machine < user (case-insensitive) and splits/unquotes expanded multi-folder vars.
      // `%MACHINE_OVER_ENV%` has no user override, so machine registry must override `process.env`.
      fakeRegistry.user = [
        { name: 'SHARED_VAR', kind: 'REG_SZ', value: 'D:\\UserWinsShared' },
        { name: 'USER_ONLY', kind: 'REG_EXPAND_SZ', value: '%USERPROFILE%\\Tools' },
        { name: 'U_MULTI', kind: 'REG_SZ', value: ` ${userMultiA} ; "${userMultiB}" ` },
        {
          name: userPathCasing,
          kind: 'REG_EXPAND_SZ',
          value: [
            userLiteral,
            '%SHARED_VAR%\\bin',
            '%MACHINE_OVER_ENV%\\bin',
            '%USER_ONLY%\\bin',
            '%CUSTOM_OWN%\\bin',
            '%U_MULTI%',
            badUser,
          ].join(';'),
        },
      ]

      const actual = await windowsPath()
      const expected = [
        // Machine folders first:
        machineLiteral,
        'C:\\Windows\\System32',
        'C:\\MachineShared\\bin',
        machineMultiA,
        machineMultiB,
        // User folders second:
        userLiteral,
        'D:\\UserWinsShared\\bin',
        'C:\\FreshMachineWins\\bin',
        'C:\\Users\\owner\\Tools\\bin',
        'C:\\FromProcessEnv\\bin',
        userMultiA,
        userMultiB,
      ]
      expect(actual, label).toEqual(expected)

      // Every returned folder is strictly drive-rooted and contains no leftover `%` or subkey leakage.
      for (const folder of actual) {
        expect(folder, label).toMatch(/^[A-Za-z]:[\\/]/u)
        expect(folder, label).not.toContain('%')
        expect(folder, label).not.toContain('ShouldNeverBeRead')
      }

      // Temporary export directory is removed once read.
      expect(fakeRegistry.exportFiles, label).toHaveLength(2)
      for (const file of fakeRegistry.exportFiles) {
        expect(existsSync(dirname(file)), `${label}: temp dir cleaned`).toBe(false)
      }
    }
    expect(seenBadEntries.size).toBe(UNSAFE_OR_RELATIVE_ENTRIES.length)
  })

  it('never expands REG_SZ Path entries, enforces exact EXPAND_DEPTH=8 recursion boundary and cycle termination, and rejects non-BOM exports', async () => {
    // 1. REG_SZ and hex(1) Path entries never expand `%VAR%` (dropped because `%` remains), while plain drive-rooted entries survive.
    fakeRegistry.machine = [
      { name: 'Path', kind: 'REG_SZ', value: '%SystemRoot%\\System32;C:\\PlainMachine\\bin' },
    ]
    fakeRegistry.user = [
      { name: 'Path', kind: 'HEX_SZ', value: '%USERPROFILE%\\bin;D:\\PlainHex1\\bin' },
    ]
    expect(await windowsPath()).toEqual(['C:\\PlainMachine\\bin', 'D:\\PlainHex1\\bin'])

    // 2. Exact EXPAND_DEPTH=8 boundary: chain of 8 recursive expandable hops + terminal value succeeds;
    //    9 recursive expandable hops, self-cycle, and 2-cycle drop ONLY themselves without dropping sibling entries.
    resetWindowsPath()
    fakeRegistry.machine = []
    fakeRegistry.user = [
      ...makeExpansionChain('OK', 8, 'C:\\DepthEightOk'),
      ...makeExpansionChain('DEEP', 9, 'C:\\DepthNineTooDeep'),
      { name: 'SELF', kind: 'REG_EXPAND_SZ', value: '%SELF%\\x' },
      { name: 'PING', kind: 'REG_EXPAND_SZ', value: '%PONG%' },
      { name: 'PONG', kind: 'REG_EXPAND_SZ', value: '%PING%' },
      { name: 'Path', kind: 'REG_EXPAND_SZ', value: '%OK_0%\\bin;%DEEP_0%\\bin;%SELF%;%PING%;E:\\SiblingSurvives' },
    ]
    expect(await windowsPath()).toEqual(['C:\\DepthEightOk\\bin', 'E:\\SiblingSurvives'])

    // 3. Missing UTF-16LE BOM drops only the corrupted hive without breaking the other hive.
    resetWindowsPath()
    fakeRegistry.omitBomForKey = 'machine'
    fakeRegistry.machine = [{ name: 'Path', kind: 'REG_SZ', value: 'C:\\CorruptHive' }]
    fakeRegistry.user = [{ name: 'Path', kind: 'REG_SZ', value: 'D:\\HealthyUserHive' }]
    expect(await windowsPath()).toEqual(['D:\\HealthyUserHive'])
  })
})
