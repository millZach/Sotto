// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopClients } from '../../../src/host/desktopClients'
import { startHostPhoneAccess, type HostPhoneAccess, type HostPhoneAccessOptions } from '../../../src/host/phones'
import type { HostService } from '../../../src/main/agents/hostService'
import { PairedClients } from '../../../src/main/agents/pairing'
import type { startConnectListener } from '../../../src/main/connect/connectListener'
import { makeConnectKey } from '../../../src/main/connect/keys'
import type { AppSettings } from '../../../src/shared/settings'
import { heldOperation } from '../../fixtures/deferred'
import { fakeTailscale } from '../../fixtures/phoneAccessFixture'

const HOST_ID = '00000000-0000-4000-8000-000000000042'

type SettingsPatch = Partial<Pick<AppSettings, 'phoneAccess' | 'tailnetConnections' | 'connectEnabled' | 'connectRelayAddress'>>
type StartListener = typeof startConnectListener

let root: string
const opened: HostPhoneAccess[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sotto-host-phones-unit-'))
})

afterEach(async () => {
  for (const phones of opened.splice(0).reverse()) await phones.close().catch(() => undefined)
  if (dirname(root) === tmpdir() && root.includes('sotto-host-phones-unit-')) {
    await rm(root, { recursive: true, force: true })
  }
})

function stubService(): HostService {
  return {
    shell: () => ({
      hostId: HOST_ID,
      version: 1,
      providers: [],
      projects: [],
      threads: [],
    }),
    subscribe: () => () => undefined,
  } as unknown as HostService
}

async function createFixture(options: {
  startup?: Partial<HostPhoneAccessOptions['startup']>
  pairedDesktops?: readonly string[]
  onUpdate?: (patch: SettingsPatch) => Promise<void> | void
  onRemoveDesktop?: (clientId: string) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined
  withConnect?: boolean
  onConnectStart?: () => Promise<void> | void
  onClientRevoked?: (clientId: string) => void
  statusGate?: ReturnType<typeof heldOperation>
  serveGate?: ReturnType<typeof heldOperation>
  unserveGate?: ReturnType<typeof heldOperation>
} = {}) {
  const pairing = new PairedClients(root)
  await pairing.load()
  const pairedIds: string[] = []
  for (const name of options.pairedDesktops ?? []) {
    const issued = pairing.issuePairingCode()
    const client = await pairing.redeem(issued.code, name)
    pairedIds.push(client.clientId)
  }
  const desktopSet = new Set(pairedIds)
  const desktops: DesktopClients = {
    recorded: vi.fn(async () => new Set(desktopSet)),
    remove: vi.fn(async (clientId: string) => {
      if (options.onRemoveDesktop) return options.onRemoveDesktop(clientId)
      if (!desktopSet.delete(clientId)) return undefined
      return new Set(desktopSet)
    }),
  } as unknown as DesktopClients

  const persisted: SettingsPatch[] = []
  const stored: HostPhoneAccessOptions['startup'] = {
    phoneAccess: false,
    phoneAccessName: 'forge',
    tailnetConnections: false,
    connectEnabled: false,
    connectRelayAddress: 'https://relay.example',
    ...options.startup,
  }
  const settings = {
    update: vi.fn(async (patch: Partial<AppSettings>) => {
      const relevant: SettingsPatch = {}
      if (patch.phoneAccess !== undefined) relevant.phoneAccess = patch.phoneAccess
      if (patch.tailnetConnections !== undefined) relevant.tailnetConnections = patch.tailnetConnections
      if (patch.connectEnabled !== undefined) relevant.connectEnabled = patch.connectEnabled
      if (patch.connectRelayAddress !== undefined) relevant.connectRelayAddress = patch.connectRelayAddress
      if (options.onUpdate) await options.onUpdate(relevant)
      persisted.push(relevant)
      Object.assign(stored, relevant)
      return stored as unknown as AppSettings
    }),
  }

  const fake = fakeTailscale()
  if (options.statusGate) {
    const baseStatus = fake.tailscale.status
    let gated = false
    fake.tailscale.status = vi.fn(async () => {
      if (!gated) { gated = true; await options.statusGate!.wait() }
      return baseStatus()
    })
  }
  if (options.serveGate) {
    const baseServe = fake.tailscale.serve
    let gated = false
    fake.tailscale.serve = vi.fn(async (port: number, loopback: number) => {
      if (!gated) { gated = true; await options.serveGate!.wait() }
      return baseServe(port, loopback)
    })
  }
  if (options.unserveGate) {
    const baseUnserve = fake.tailscale.unserve
    fake.tailscale.unserve = vi.fn(async (port: number) => {
      await options.unserveGate!.wait()
      return baseUnserve(port)
    })
  }

  let mintedLinks = 0
  const key = makeConnectKey()
  const startListener: StartListener = async args => {
    let closed = false
    if (options.onConnectStart) await options.onConnectStart()
    args.onStatus({ state: 'attached' })
    return {
      mintLink: () => {
        mintedLinks++
        return { link: `sotto://connect#link-${mintedLinks}`, expiresAt: '2099-01-01T00:00:00.000Z' }
      },
      cancelLink: () => undefined,
      peers: () => 0,
      connectedClients: () => [],
      dropRevoked: () => undefined,
      close: async () => { closed = true },
      get closed() { return closed },
    } as unknown as Awaited<ReturnType<StartListener>>
  }

  const events: string[] = []
  const phones = startHostPhoneAccess({
    directory: root,
    service: stubService(),
    pairing,
    settings,
    startup: { ...stored },
    desktops,
    tailscale: fake.tailscale,
    ...(options.withConnect ? { connect: { keys: { ensure: async () => key, read: async () => key }, startListener } } : {}),
    ...(options.onClientRevoked ? { onClientRevoked: options.onClientRevoked } : {}),
    log: event => events.push(event),
  })
  opened.push(phones)
  return { phones, pairing, pairedIds, desktops, settings, persisted, stored, fake, events, mintedLinks: () => mintedLinks }
}

describe('startHostPhoneAccess lifecycle invariants', () => {
  it('serializes tailnet on then off so the later off toggle is not overwritten by the earlier write', async () => {
    const firstWrite = heldOperation()
    let writes = 0
    const { phones, stored, fake } = await createFixture({
      onUpdate: async () => { if (++writes === 1) await firstWrite.wait() },
    })

    const turnOn = phones.administration.tailnet({ enabled: true })
    try {
      await firstWrite.entered
      const turnOff = phones.administration.tailnet({ enabled: false })
      firstWrite.release()
      await Promise.all([turnOn, turnOff])
    } finally {
      firstWrite.release()
    }

    expect(stored.tailnetConnections).toBe(false)
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: false, state: { phase: 'off' } })
    expect(fake.proxy()).toBeUndefined()
  })

  it('serializes tailnet off then on so the later on toggle is not overwritten by the earlier write', async () => {
    const firstWrite = heldOperation()
    let writes = 0
    const { phones, stored, fake } = await createFixture({
      startup: { tailnetConnections: true },
      onUpdate: async () => { if (++writes === 1) await firstWrite.wait() },
    })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })

    const turnOff = phones.administration.tailnet({ enabled: false })
    try {
      await firstWrite.entered
      const turnOn = phones.administration.tailnet({ enabled: true })
      firstWrite.release()
      await Promise.all([turnOff, turnOn])
    } finally {
      firstWrite.release()
    }

    expect(stored.tailnetConnections).toBe(true)
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })
    expect(fake.proxy()).toBeDefined()
  })

  it('orders tailnet enable behind an in-flight last-desktop revocation instead of letting revocation turn tailnet off afterwards', async () => {
    const removeGate = heldOperation()
    const { phones, pairing, pairedIds, stored, fake } = await createFixture({
      startup: { tailnetConnections: true },
      pairedDesktops: ['Desktop 1'],
      onRemoveDesktop: async () => {
        await removeGate.wait()
        return new Set()
      },
    })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })

    await pairing.revoke(pairedIds[0]!)
    phones.revoked(pairedIds[0]!)
    let answer: Awaited<ReturnType<HostPhoneAccess['administration']['tailnet']>>
    try {
      await removeGate.entered
      const reEnable = phones.administration.tailnet({ enabled: true })
      removeGate.release()
      answer = await reEnable
    } finally {
      removeGate.release()
    }

    expect(answer).toMatchObject({ enabled: true, state: { phase: 'on' } })
    expect(stored.tailnetConnections).toBe(true)
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })
    expect(fake.proxy()).toBeDefined()
  })

  it('preserves arrival order during startup when tailnet enable arrives before a last-desktop revocation', async () => {
    const statusGate = heldOperation()
    const { phones, pairing, pairedIds, stored, fake } = await createFixture({
      startup: { phoneAccess: true, tailnetConnections: false },
      pairedDesktops: ['Desktop 1'],
      statusGate,
    })

    let enableAnswer: Awaited<ReturnType<HostPhoneAccess['administration']['tailnet']>>
    try {
      await statusGate.entered
      const enable = phones.administration.tailnet({ enabled: true })
      await pairing.revoke(pairedIds[0]!)
      phones.revoked(pairedIds[0]!)
      statusGate.release()
      enableAnswer = await enable
    } finally {
      statusGate.release()
    }

    expect(enableAnswer.error).toBeUndefined()
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: false, state: { phase: 'on' } })
    expect(stored.tailnetConnections).toBe(false)
    expect(fake.proxy()).toBeDefined()
  })

  it('waits for an in-flight tailnet toggle to settle Serve before answering a concurrent tailnet read', async () => {
    const serveGate = heldOperation()
    const { phones } = await createFixture({ serveGate })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: false, state: { phase: 'off' } })

    const turnOn = phones.administration.tailnet({ enabled: true })
    let readAnswer: Awaited<ReturnType<HostPhoneAccess['administration']['tailnet']>>
    try {
      await serveGate.entered
      const read = phones.administration.tailnet({})
      serveGate.release()
      ;[readAnswer] = await Promise.all([read, turnOn])
    } finally {
      serveGate.release()
    }

    expect(readAnswer).toMatchObject({ enabled: true, state: { phase: 'on' } })
  })

  it('serializes concurrent set-enabled commands in arrival order even when the first write is slower', async () => {
    const firstWrite = heldOperation()
    let writes = 0
    const { phones, persisted, stored } = await createFixture({
      onUpdate: async () => { if (++writes === 1) await firstWrite.wait() },
    })

    const enable = phones.administration.command({ type: 'set-enabled', enabled: true })
    try {
      await firstWrite.entered
      const disable = phones.administration.command({ type: 'set-enabled', enabled: false })
      firstWrite.release()
      await Promise.all([enable, disable])
    } finally {
      firstWrite.release()
    }

    expect(persisted).toEqual([{ phoneAccess: true }, { phoneAccess: false }])
    expect(stored.phoneAccess).toBe(false)
    expect(phones.administration.get().enabled).toBe(false)
  })

  it('serializes mixed phone-access and Connect settings commands in arrival order', async () => {
    const firstWrite = heldOperation()
    let writes = 0
    const { phones, persisted, stored } = await createFixture({
      withConnect: true,
      onUpdate: async () => { if (++writes === 1) await firstWrite.wait() },
    })

    const setPhone = phones.administration.command({ type: 'set-enabled', enabled: true })
    try {
      await firstWrite.entered
      const setRelay = phones.administration.command({ type: 'set-relay-address', address: 'https://relay-b.example' })
      const setConnect = phones.administration.command({ type: 'set-connect', enabled: false })
      const printLink = phones.administration.command({ type: 'connect-link', action: 'print' })
      firstWrite.release()
      const [, , , printAnswer] = await Promise.all([setPhone, setRelay, setConnect, printLink])
      expect(printAnswer.connectLink?.link).toBe('sotto://connect#link-1')
    } finally {
      firstWrite.release()
    }

    expect(persisted).toEqual([
      { phoneAccess: true },
      { connectRelayAddress: 'https://relay-b.example' },
      { connectEnabled: false },
      { connectEnabled: true },
    ])
    expect(stored).toMatchObject({
      phoneAccess: true,
      connectRelayAddress: 'https://relay-b.example',
      connectEnabled: true,
    })
    expect(phones.administration.get()).toMatchObject({
      enabled: true,
      connectEnabled: true,
      connectRelayAddress: 'https://relay-b.example',
    })
  })

  it('serializes Connect settings writes and prevents minting a link ahead of a pending disable', async () => {
    const disableWrite = heldOperation()
    let writes = 0
    const { phones, persisted, stored, mintedLinks } = await createFixture({
      startup: { connectEnabled: true },
      withConnect: true,
      onUpdate: async () => { if (++writes === 1) await disableWrite.wait() },
    })
    expect((await phones.administration.tailnet({})).state.connectStatus?.state).toBe('attached')

    const disable = phones.administration.command({ type: 'set-connect', enabled: false })
    let disableAnswer: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    let mintAnswer: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    try {
      await disableWrite.entered
      const mint = phones.administration.command({ type: 'connect-link', action: 'mint' })
      disableWrite.release()
      ;[disableAnswer, mintAnswer] = await Promise.all([disable, mint])
    } finally {
      disableWrite.release()
    }

    expect(disableAnswer.error).toBeUndefined()
    expect(persisted).toEqual([{ connectEnabled: false }])
    expect(stored.connectEnabled).toBe(false)
    expect(mintAnswer.connectLink).toBeNull()
    expect(mintedLinks()).toBe(0)
  })

  it('refuses new commands and skips desktop cleanup once close starts while still forwarding onClientRevoked', async () => {
    const unserveGate = heldOperation()
    const revokedCallbacks: string[] = []
    const { phones, pairing, pairedIds, desktops, settings } = await createFixture({
      startup: { tailnetConnections: true },
      pairedDesktops: ['Desktop 1', 'Desktop 2'],
      withConnect: true,
      unserveGate,
      onClientRevoked: id => revokedCallbacks.push(id),
    })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })
    const updatesBeforeClose = settings.update.mock.calls.length

    const closing = phones.close()
    let setEnabled: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    let setConnect: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    let setTailnet: Awaited<ReturnType<HostPhoneAccess['administration']['tailnet']>>
    let remove: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    try {
      await unserveGate.entered
      setEnabled = await phones.administration.command({ type: 'set-enabled', enabled: true })
      setConnect = await phones.administration.command({ type: 'set-connect', enabled: true })
      setTailnet = await phones.administration.tailnet({ enabled: true })
      remove = await phones.administration.command({ type: 'remove', clientId: pairedIds[0]! })
      // Simulate an already-committed pairing revoke arriving while close is tearing Serve down.
      await pairing.revoke(pairedIds[1]!)
      phones.revoked(pairedIds[1]!)
    } finally {
      unserveGate.release()
      await closing
    }

    expect(setEnabled.error).toContain('stopping')
    expect(setConnect.error).toContain('stopping')
    expect(setTailnet.error).toContain('stopping')
    expect(remove.error).toContain('stopping')
    expect(settings.update.mock.calls.length).toBe(updatesBeforeClose)
    expect(desktops.remove).not.toHaveBeenCalled()
    expect(pairing.list().map(client => client.clientId)).toEqual([pairedIds[0]!])
    expect(revokedCallbacks).toEqual([pairedIds[1]!])
  })

  it('cancels queued mutations when close begins and drains an already-started revocation before close resolves', async () => {
    const removeGate = heldOperation()
    const { phones, pairing, pairedIds, stored, settings } = await createFixture({
      startup: { tailnetConnections: true },
      pairedDesktops: ['Desktop 1'],
      onRemoveDesktop: async () => {
        await removeGate.wait()
        return new Set()
      },
    })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: true, state: { phase: 'on' } })

    await pairing.revoke(pairedIds[0]!)
    phones.revoked(pairedIds[0]!)
    let enableAnswer: Awaited<ReturnType<HostPhoneAccess['administration']['tailnet']>>
    try {
      await removeGate.entered
      // Queued behind the in-flight revocation; close begins before it runs.
      const queuedEnable = phones.administration.tailnet({ enabled: true })
      const firstClose = phones.close()
      const secondClose = phones.close()
      removeGate.release()
      ;[enableAnswer] = await Promise.all([queuedEnable, firstClose, secondClose])
    } finally {
      removeGate.release()
    }

    expect(enableAnswer.error).toContain('stopping')
    expect(stored.tailnetConnections).toBe(false)
    expect(settings.update).toHaveBeenCalledTimes(1)
    expect(settings.update).toHaveBeenCalledWith({ tailnetConnections: false })
  })

  it('does not trigger a new turn-on when an in-flight settings write finishes after close starts', async () => {
    const writeGate = heldOperation()
    const { phones, stored, fake } = await createFixture({
      onUpdate: async () => { await writeGate.wait() },
    })
    expect(await phones.administration.tailnet({})).toMatchObject({ enabled: false, state: { phase: 'off' } })
    expect(fake.calls).toEqual([])

    const enable = phones.administration.command({ type: 'set-enabled', enabled: true })
    let closing: Promise<void>
    try {
      await writeGate.entered
      closing = phones.close()
      writeGate.release()
      await Promise.all([enable, closing])
    } finally {
      writeGate.release()
    }

    expect(stored.phoneAccess).toBe(true)
    expect(fake.calls).toEqual([])
    expect(fake.proxy()).toBeUndefined()
  })

  it('reports a truthful stopping error without minting a link when close begins while print waits for Connect to settle', async () => {
    const connectStartGate = heldOperation()
    const { phones, stored, mintedLinks } = await createFixture({
      withConnect: true,
      onConnectStart: async () => { await connectStartGate.wait() },
    })

    const print = phones.administration.command({ type: 'connect-link', action: 'print' })
    let answer: Awaited<ReturnType<HostPhoneAccess['administration']['command']>>
    try {
      await connectStartGate.entered
      const closing = phones.close()
      connectStartGate.release()
      ;[answer] = await Promise.all([print, closing])
    } finally {
      connectStartGate.release()
    }

    expect(stored.connectEnabled).toBe(true)
    expect(answer.connectLink).toBeNull()
    expect(answer.error).toBe('This host is stopping. Sotto Connect was turned on; print a link once it is running.')
    expect(mintedLinks()).toBe(0)
  })

  it('keeps close single-flight when called concurrently and stops post-close writes', async () => {
    const unserveGate = heldOperation()
    const { phones, settings } = await createFixture({
      startup: { phoneAccess: true },
      unserveGate,
    })
    expect((await phones.administration.tailnet({})).state.phase).toBe('on')

    const first = phones.close()
    const second = phones.close()
    try {
      await unserveGate.entered
    } finally {
      unserveGate.release()
    }
    await Promise.all([first, second])

    const afterClose = await phones.administration.command({ type: 'set-enabled', enabled: false })
    expect(afterClose.error).toContain('stopping')
    expect(settings.update).not.toHaveBeenCalled()
  })
})
