// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostRouter } from '../../../src/main/hosts/desktopHostRouter'
import { DesktopHosts } from '../../../src/main/hosts/desktopHosts'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import { hostHelloSchema, hostRequestSchema } from '../../../src/shared/hostProtocol'
import { DEFAULT_SETTINGS, parseSettings, settingsSchema } from '../../../src/shared/settings'
import { testCredentials } from '../../fixtures/testCredentials'
import { HostCredentialEncryption } from '../../../src/host/credentials'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

describe('legacy Rust host configuration coercion (ADR-0214 retired)', () => {
  it('loads legacy remote-hosts.json entries carrying runtime or hostProgram set to rust without errors or warnings and strips them on save', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sotto-legacy-rust-hosts-'))
    directories.push(root)
    const desktopDir = join(root, 'desktop')
    await mkdir(desktopDir, { recursive: true })
    const hostA = randomUUID()
    const hostB = randomUUID()
    await writeFile(join(desktopDir, 'remote-hosts.json'), JSON.stringify([
      {
        id: hostA,
        name: 'Forge',
        target: 'forge',
        identityFile: '',
        installPath: '/opt/sotto',
        dataDirectory: '/data/sotto',
        enabled: false,
        runtime: 'rust',
        hostProgram: 'rust',
      },
      {
        id: hostB,
        name: 'Lab',
        target: 'lab',
        identityFile: '',
        installPath: '/opt/sotto',
        dataDirectory: '/data/sotto',
        enabled: false,
        runtime: 'node',
      },
    ]))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const credentials = await testCredentials(desktopDir, { encryption: new HostCredentialEncryption('synthetic-legacy-key') })
    const router = new DesktopHostRouter(emptyDesktopState)
    const manager = new DesktopHosts({
      directory: desktopDir,
      credentials,
      router,
      localHostRunning: false,
      localHostEnabled: () => false,
      restart: () => undefined,
    })

    try {
      await manager.start()
      const state = manager.get()
      expect(state.hosts.map(host => ({ id: host.id, name: host.name, enabled: host.enabled }))).toEqual([
        { id: hostA, name: 'Forge', enabled: false },
        { id: hostB, name: 'Lab', enabled: false },
      ])
      expect('runtime' in state.hosts[0]!).toBe(false)
      expect('hostProgram' in state.hosts[0]!).toBe(false)
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()

      // Editing a saved host writes clean Node-only records without legacy runtime/hostProgram keys.
      await manager.command({
        type: 'save',
        host: {
          id: hostA,
          name: 'Forge updated',
          target: 'forge',
          identityFile: '',
          installPath: '/opt/sotto',
          dataDirectory: '/data/sotto',
        },
      })
      const persisted = JSON.parse(await readFile(join(desktopDir, 'remote-hosts.json'), 'utf8')) as Record<string, unknown>[]
      expect(persisted).toHaveLength(2)
      expect(persisted[0]!.name).toBe('Forge updated')
      for (const entry of persisted) {
        expect('runtime' in entry).toBe(false)
        expect('hostProgram' in entry).toBe(false)
      }
    } finally {
      warn.mockRestore()
      error.mockRestore()
      await manager.close()
      router.dispose()
    }
  })

  it('ignores retired hostProgram and runtime fields in persisted settings.json', () => {
    const legacyInput = {
      ...DEFAULT_SETTINGS,
      hostProgram: 'rust',
      runtime: 'rust',
    }
    const parsed = parseSettings(legacyInput) as unknown as Record<string, unknown>
    expect('hostProgram' in parsed).toBe(false)
    expect('runtime' in parsed).toBe(false)
    const schemaParsed = settingsSchema.parse(legacyInput) as unknown as Record<string, unknown>
    expect('hostProgram' in schemaParsed).toBe(false)
    expect('runtime' in schemaParsed).toBe(false)
  })

  it('accepts retired hostProgram in hello frames and retired useRustHost in host-update requests for rolling compatibility', () => {
    const hello = hostHelloSchema.parse({
      hostId: '11111111-1111-4111-8111-111111111111',
      clientId: 'client-1',
      shell: emptyDesktopState('11111111-1111-4111-8111-111111111111'),
      capabilities: { mayAnswer: true },
      sottoVersion: '0.1.43',
      features: ['host-update'],
      events: [],
      latestSeq: 0,
      hasMore: false,
      hostProgram: 'rust',
    }) as Record<string, unknown>
    expect('hostProgram' in hello).toBe(false)

    const request = hostRequestSchema.parse({
      v: 1,
      id: 'req-1',
      session: 'session-1',
      op: 'host-update',
      action: 'restart',
      version: '0.1.44',
      useRustHost: true,
    })
    expect(request.op).toBe('host-update')
  })
})
