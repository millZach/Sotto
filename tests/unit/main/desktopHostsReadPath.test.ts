// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostRouter } from '../../../src/main/hosts/desktopHostRouter'
import { DesktopHosts } from '../../../src/main/hosts/desktopHosts'
import { emptyDesktopState } from '../../../src/main/hosts/inactiveLocalHost'
import type { AgentCredentials } from '../../../src/main/agents/credentials'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('DesktopHosts read path avoids deep shell clones', () => {
  it('reads router.view() instead of router.shell() in get() and returns saved terminalHosts() without reading router', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-hosts-read-'))
    dirs.push(dir)
    const hostId = '22222222-2222-4222-8222-222222222222'
    await writeFile(join(dir, 'remote-hosts.json'), JSON.stringify([
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'forge',
        target: 'zach@forge',
        identityFile: '',
        installPath: '/home/zach/.local/share/sotto-host',
        dataDirectory: '/home/zach/.sotto',
        sshPort: 2222,
        hostId,
        enabled: false,
      },
    ]), 'utf8')
    const router = new DesktopHostRouter(emptyDesktopState)
    const shellSpy = vi.spyOn(router, 'shell')
    const viewSpy = vi.spyOn(router, 'view')
    const store = new Map<string, string>()
    const credentials = {
      get: (key: string) => store.get(key) ?? '',
      set: (key: string, value: string) => { store.set(key, value) },
      delete: (key: string) => { store.delete(key) },
    } as unknown as AgentCredentials
    const hosts = new DesktopHosts({
      directory: dir,
      router,
      credentials,
      localHostRunning: true,
      localHostEnabled: () => true,
      restart: () => undefined,
    })
    await hosts.start()
    shellSpy.mockClear()
    viewSpy.mockClear()

    hosts.get()
    expect(shellSpy).not.toHaveBeenCalled()
    expect(viewSpy).toHaveBeenCalledTimes(1)

    viewSpy.mockClear()
    expect(hosts.terminalHosts()).toEqual([[hostId, { target: 'zach@forge', identityFile: '', sshPort: 2222 }]])
    expect(shellSpy).not.toHaveBeenCalled()
    expect(viewSpy).not.toHaveBeenCalled()

    await hosts.close()
    router.dispose()
  })
})
