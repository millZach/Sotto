// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Windows' PATH as the registry holds it is this computer's, so the CLI lookup reads it only for a lookup over Sotto's
// own environment (ADR-0036). The reader is replaced, so nothing here reads the real registry.
const windowsPath = vi.hoisted(() => vi.fn(async () => [] as readonly string[]))
vi.mock('../../../src/main/agents/windowsPath', () => ({ windowsPath, resetWindowsPath: () => undefined }))
const { findCli, resetCliLookup } = await import('../../../src/main/agents/cliLookup')

let root: string
beforeEach(async () => {
  resetCliLookup(); windowsPath.mockClear()
  root = await realpath(await mkdtemp(join(tmpdir(), 'sotto-cli-registry-')))
  await mkdir(join(root, 'home'), { recursive: true })
})
afterEach(async () => { resetCliLookup(); await rm(root, { recursive: true, force: true }) })

/** A name no client has, so the lookup goes through every stage on any machine and finds nothing. */
const NOBODY = 'sotto-no-such-client-2b9f'

describe('the registry PATH on Windows', () => {
  it('is read for a lookup over this process\'s own environment', async () => {
    expect(await findCli({ name: NOBODY }, { home: join(root, 'home'), platform: 'win32' })).toBeUndefined()
    expect(windowsPath).toHaveBeenCalledWith(process.env)
  })

  it('is never read for a lookup over an environment it is given, nor off Windows', async () => {
    expect(await findCli({ name: NOBODY }, { environment: { PATH: join(root, 'empty') }, home: join(root, 'home'), platform: 'win32' })).toBeUndefined()
    expect(await findCli({ name: NOBODY }, { environment: process.env, home: join(root, 'home'), platform: 'linux', loginShellPath: async () => undefined })).toBeUndefined()
    expect(windowsPath).not.toHaveBeenCalled()
  })
})
