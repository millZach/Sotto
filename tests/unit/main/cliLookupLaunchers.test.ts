// @vitest-environment node
import type { Stats } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Windows launchers the CLI lookup reads (ADR-0036), where a link on the way leads to a network share. Opening a
 * file through one can sign in to the server it names, so nothing a network link leads to may be opened. A link to a
 * share needs a privilege a test account seldom has, so these local folders and files answer `lstat` and `readlink`
 * as such a link would, and every call that would pass through one is written down.
 */
const network = vi.hoisted(() => ({ links: new Map<string, string>(), touched: [] as string[] }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const key = (path: unknown): string => String(path).toLowerCase()
  const through = (path: unknown): boolean => [...network.links.keys()].some(link => key(path) === link || key(path).startsWith(`${link}${sep}`))
  const watched = <T extends (path: never, ...rest: never[]) => unknown>(call: T): T => ((path: never, ...rest: never[]) => {
    if (through(path)) network.touched.push(String(path))
    return call(path, ...rest)
  }) as T
  const linkStats = { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } as unknown as Stats
  return {
    ...actual,
    access: watched(actual.access), open: watched(actual.open), readFile: watched(actual.readFile), realpath: watched(actual.realpath), stat: watched(actual.stat),
    lstat: ((path: string, ...rest: never[]) => network.links.has(key(path)) ? Promise.resolve(linkStats) : actual.lstat(path, ...rest)) as typeof actual.lstat,
    readlink: ((path: string, ...rest: never[]) => network.links.has(key(path)) ? Promise.resolve(network.links.get(key(path))!) : actual.readlink(path, ...rest)) as typeof actual.readlink,
  }
})
const { resetCliLookup } = await import('../../../src/main/agents/cliLookup')
const { findClaudeExecutable } = await import('../../../src/main/agents/subscriptionClaude')

let root: string, home: string
beforeEach(async () => {
  resetCliLookup(); network.links.clear(); network.touched = []
  root = await realpath(await mkdtemp(join(tmpdir(), 'sotto-cli-launchers-')))
  home = join(root, 'home'); await mkdir(home, { recursive: true })
})
afterEach(async () => { resetCliLookup(); network.links.clear(); await rm(root, { recursive: true, force: true }) })

const MZ = Buffer.from([0x4d, 0x5a, 0x90, 0])
async function file(path: string, contents: Buffer | string): Promise<string> {
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
}
/** npm's launcher for Claude Code in a prefix, and the package with its program beside it. */
async function npmClaude(prefix: string): Promise<string> {
  await file(join(prefix, 'claude.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n')
  await file(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'), '{"name":"@anthropic-ai/claude-code"}')
  return file(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), MZ)
}
const find = (prefix: string): Promise<string | null> => findClaudeExecutable({ PATH: prefix }, undefined, { home, platform: 'win32' })

describe('a launcher on the way to a network share', () => {
  it('is followed to its program on this computer, which is opened', async () => {
    const prefix = join(root, 'npm')
    expect(await find(prefix)).toBeNull()
    const program = await npmClaude(prefix)
    expect(await find(prefix)).toBe(program)
  })

  it('never has the program it names opened when a link below its folder leads to a share', async () => {
    const prefix = join(root, 'npm')
    await npmClaude(prefix)
    network.links.set(join(prefix, 'node_modules', '@anthropic-ai', 'claude-code').toLowerCase(), '\\\\server\\share\\claude-code')
    expect(await find(prefix)).toBeNull()
    expect(network.touched).toEqual([])
  })

  it('is never read when it is itself a link to a share', async () => {
    const prefix = join(root, 'npm')
    await npmClaude(prefix)
    network.links.set(join(prefix, 'claude.cmd').toLowerCase(), '\\\\server\\share\\claude.cmd')
    expect(await find(prefix)).toBeNull()
    expect(network.touched).toEqual([])
  })
})
