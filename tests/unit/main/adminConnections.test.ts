// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { SignInStopped, type PressConnection } from '../../../src/main/hosts/adminConnection'
import { AdminConnections, type AdminHost, type AdminSignInReport } from '../../../src/main/hosts/adminConnections'
import type { SshApproval, SshCallbacks, SshConnectOptions, SshHostConfiguration, SshHostConnection, SshHostLauncher, SshPrompt } from '../../../src/main/hosts/sshLauncher'
import { deferred, heldOperation } from '../../fixtures/deferred'

afterEach(() => { vi.useRealTimers() })

const route = (target = 'forge'): SshHostConfiguration => ({ target, installPath: '~/.sotto/host' })

const promptOf = (id: string): SshPrompt => ({ id, kind: 'passphrase', text: `Enter passphrase for ${id}` })

const approvalOf = (url: string): SshApproval => ({ url })

const url = (connection: PressConnection) => Promise.resolve(connection.url)

function stubConnection(n: number, overrides?: Partial<SshHostConnection>): SshHostConnection {
  return {
    url: `http://127.0.0.1:${4500 + n}`,
    hostId: 'host-1',
    owned: true,
    route: { hostname: 'forge', identityFiles: [] },
    close: vi.fn(async () => undefined),
    showHostPairingCode: vi.fn(),
    ensureDesktopAnswers: vi.fn(),
    updateHost: vi.fn(),
    boot: vi.fn(),
    revokeClient: vi.fn(),
    hostAdminToken: vi.fn(async () => `token-${n}`),
    stopHost: vi.fn(async () => true),
    ...overrides,
  }
}

interface ConnectCall {
  readonly route: SshHostConfiguration
  readonly callbacks: SshCallbacks
  readonly options: SshConnectOptions | undefined
}

function fakeLauncher(handler: (call: ConnectCall, index: number) => Promise<SshHostConnection>, onDisconnect?: () => Promise<void>) {
  const calls: ConnectCall[] = []
  const answers: { promptId: string; answer: string }[] = []
  let disconnects = 0
  const launcher = {
    connect: vi.fn((target: SshHostConfiguration, callbacks: SshCallbacks = {}, options?: SshConnectOptions) => {
      const call: ConnectCall = { route: target, callbacks, options }
      calls.push(call)
      return handler(call, calls.length)
    }),
    answerPrompt: vi.fn((promptId: string, answer: string) => { answers.push({ promptId, answer }) }),
    disconnect: vi.fn(async () => {
      disconnects++
      await onDisconnect?.()
    }),
  }
  return {
    launcher: launcher as unknown as SshHostLauncher,
    calls,
    answers,
    disconnects: () => disconnects,
  }
}

function setup(launcherFactory: () => SshHostLauncher, idleMs?: number) {
  const reports: { id: string; report: AdminSignInReport }[] = []
  const nodes: { id: string; node: string }[] = []
  const systems: { id: string; system: string }[] = []
  const admins = new AdminConnections({
    launcher: launcherFactory,
    report: (id, report) => { reports.push({ id, report }) },
    node: (id, node) => { nodes.push({ id, node }) },
    system: (id, system) => { systems.push({ id, system }) },
    identityChanged: () => new Error('Host identity changed.'),
    ...(idleMs ? { idleMs } : {}),
  })
  return { admins, reports, nodes, systems }
}

it('uses the latest host route, identity and boot removal setting on later sign-ins for the same saved host', async () => {
  vi.useFakeTimers()
  const fake = fakeLauncher(async (_call, index) => {
    if (index === 3) return stubConnection(3, { hostId: 'wrong-host' })
    return stubConnection(index, { hostId: 'host-1' })
  })
  const { admins } = setup(() => fake.launcher, 1_000)

  // First sign-in: host identity is not yet known and boot removal is off.
  const initial: AdminHost = { id: 'saved-1', route: route('forge-a') }
  expect(await admins.run(initial, url)).toBe('http://127.0.0.1:4501')
  expect(fake.calls[0]!.route.target).toBe('forge-a')
  expect(fake.calls[0]!.options).toEqual({ start: false })

  // Let the admin connection go idle so the next press signs in again.
  await vi.advanceTimersByTimeAsync(1_000)

  // Second sign-in: Forget turns boot removal on and passes an updated route.
  const forgetting: AdminHost = { id: 'saved-1', route: route('forge-b'), hostId: 'host-1', removeBoot: true }
  expect(await admins.run(forgetting, url)).toBe('http://127.0.0.1:4502')
  expect(fake.calls[1]!.route.target).toBe('forge-b')
  expect(fake.calls[1]!.options).toEqual({ start: false, removeBoot: true })

  await vi.advanceTimersByTimeAsync(1_000)

  // Third sign-in: a regular press drops boot removal and checks the learned host identity.
  const regular: AdminHost = { id: 'saved-1', route: route('forge-b'), hostId: 'host-1' }
  await expect(admins.run(regular, url)).rejects.toThrow('Host identity changed.')
  expect(fake.calls[2]!.options).toEqual({ start: false })

  await admins.closeAll()
})

it('keeps a stopped sign-in settling late from clearing a newer sign-in prompt, approval, answer routing or indicator', async () => {
  const first = deferred<SshHostConnection>()
  const second = deferred<SshHostConnection>()
  const fake = fakeLauncher(async (call, index) => {
    if (index === 1) {
      call.callbacks.onPrompt?.(promptOf('prompt-1'))
      call.callbacks.onApproval?.(approvalOf('https://login.tailscale.com/a/1'))
      return first.promise
    }
    call.callbacks.onPrompt?.(promptOf('prompt-2'))
    call.callbacks.onApproval?.(approvalOf('https://login.tailscale.com/a/2'))
    return second.promise
  })
  const { admins, reports } = setup(() => fake.launcher)
  const host: AdminHost = { id: 'saved-1', route: route() }

  // Sign-in 1 starts and puts its prompt and approval on the row.
  const press1 = admins.run(host, url)
  const press1Rejected = expect(press1).rejects.toBeInstanceOf(SignInStopped)
  expect(admins.answer('saved-1', 'prompt-1', 'first-pass')).toBe(true)

  // User stops sign-in 1: row clears immediately and prompt-1 can no longer be answered.
  expect(await admins.stopSigningIn('saved-1')).toBe(true)
  expect(admins.answer('saved-1', 'prompt-1', 'too-late')).toBe(false)
  expect(reports.at(-1)?.report).toEqual({ prompt: null, approval: null, signingIn: false })

  // Sign-in 2 starts before sign-in 1's launcher promise has settled.
  const press2 = admins.run(host, url)
  const reportsBeforeLateEvents = reports.length

  // Late callbacks and settlement from sign-in 1 must not touch sign-in 2's row state or answer routing.
  fake.calls[0]!.callbacks.onPrompt?.(promptOf('prompt-1-late'))
  fake.calls[0]!.callbacks.onApproval?.(approvalOf('https://login.tailscale.com/a/late'))
  first.reject(new Error('ssh cancelled 1'))
  await press1Rejected

  expect(reports.slice(reportsBeforeLateEvents)).toEqual([])
  expect(admins.answer('saved-1', 'prompt-2', 'second-pass')).toBe(true)
  expect(fake.answers).toEqual([
    { promptId: 'prompt-1', answer: 'first-pass' },
    { promptId: 'prompt-2', answer: 'second-pass' },
  ])

  second.resolve(stubConnection(2))
  expect(await press2).toBe('http://127.0.0.1:4502')
  expect(reports.at(-1)?.report).toEqual({ prompt: null, approval: null, signingIn: false })
  await admins.closeAll()
})

it('clears the row on close and suppresses late prompts, approvals, node and system reports when the host matches', async () => {
  const first = deferred<SshHostConnection>()
  const lateClose = vi.fn(async () => undefined)
  const fake = fakeLauncher(async call => {
    call.callbacks.onPrompt?.(promptOf('prompt-1'))
    call.callbacks.onApproval?.(approvalOf('https://login.tailscale.com/a/1'))
    return first.promise
  })
  const { admins, reports, nodes, systems } = setup(() => fake.launcher)
  const host: AdminHost = { id: 'saved-1', route: route(), hostId: 'host-1' }

  const press = admins.run(host, url)
  const pressRejected = expect(press).rejects.toThrow('Sotto closed the connection to the host. Nothing was changed. Try again.')

  // Closing while a sign-in is active clears the row at once, before the launcher settles.
  await admins.close('saved-1')
  expect(reports.at(-1)?.report).toEqual({ prompt: null, approval: null, signingIn: false })
  expect(admins.answer('saved-1', 'prompt-1', 'after-close')).toBe(false)

  const reportsAfterClose = reports.length
  // Late callbacks and a matching late connection must not leak back onto the row or metadata maps.
  fake.calls[0]!.callbacks.onPrompt?.(promptOf('prompt-late'))
  fake.calls[0]!.callbacks.onApproval?.(approvalOf('https://login.tailscale.com/a/late'))
  first.resolve(stubConnection(1, { hostId: 'host-1', node: '/usr/bin/node', system: 'linux-x64', close: lateClose }))
  await pressRejected
  expect(lateClose).toHaveBeenCalledTimes(1)
  expect(nodes).toEqual([])
  expect(systems).toEqual([])
  expect(reports.slice(reportsAfterClose)).toEqual([])
})

it('reports the closed error rather than an identity mismatch when an abandoned sign-in resolves late after close', async () => {
  const first = deferred<SshHostConnection>()
  const lateClose = vi.fn(async () => undefined)
  const fake = fakeLauncher(async () => first.promise)
  const { admins } = setup(() => fake.launcher)
  const host: AdminHost = { id: 'saved-1', route: route(), hostId: 'host-1' }

  const press = admins.run(host, url)
  const pressRejected = expect(press).rejects.toThrow('Sotto closed the connection to the host. Nothing was changed. Try again.')

  await admins.close('saved-1')
  first.resolve(stubConnection(1, { hostId: 'different-host', close: lateClose }))
  await pressRejected
  expect(lateClose).toHaveBeenCalledTimes(1)
})

it('ignores late node and system metadata when a stopped sign-in resolves after the user stops signing in', async () => {
  const first = deferred<SshHostConnection>()
  const lateClose = vi.fn(async () => undefined)
  const fake = fakeLauncher(async () => first.promise)
  const { admins, nodes, systems } = setup(() => fake.launcher)
  const host: AdminHost = { id: 'saved-1', route: route(), hostId: 'host-1' }

  const press = admins.run(host, url)
  const pressRejected = expect(press).rejects.toBeInstanceOf(SignInStopped)
  expect(await admins.stopSigningIn('saved-1')).toBe(true)

  first.resolve(stubConnection(1, { node: '/usr/bin/node', system: 'linux-x64', close: lateClose }))
  await pressRejected
  expect(lateClose).toHaveBeenCalledTimes(1)
  expect(nodes).toEqual([])
  expect(systems).toEqual([])
  await admins.closeAll()
})

it('waits for a close already running when another close or close-all arrives for the same host', async () => {
  vi.useFakeTimers()
  const teardown = heldOperation()
  const fake = fakeLauncher(async () => stubConnection(1), teardown.wait)
  const { admins } = setup(() => fake.launcher)

  expect(await admins.run({ id: 'saved-1', route: route() }, url)).toBe('http://127.0.0.1:4501')

  let firstDone = false
  let secondDone = false
  let allDone = false
  const firstClose = admins.close('saved-1').then(() => { firstDone = true })
  await teardown.entered

  const secondClose = admins.close('saved-1').then(() => { secondDone = true })
  const closeAll = admins.closeAll().then(() => { allDone = true })
  await vi.advanceTimersByTimeAsync(0)
  expect(firstDone).toBe(false)
  expect(secondDone).toBe(false)
  expect(allDone).toBe(false)

  teardown.release()
  await Promise.all([firstClose, secondClose, closeAll])
  expect(firstDone).toBe(true)
  expect(secondDone).toBe(true)
  expect(allDone).toBe(true)
  expect(fake.disconnects()).toBe(1)
})

it('waits for both an earlier close and a newer entry close when the same host reconnects and closes again', async () => {
  vi.useFakeTimers()
  const firstTeardown = heldOperation()
  const secondTeardown = heldOperation()
  const launchers = [
    fakeLauncher(async () => stubConnection(1), firstTeardown.wait),
    fakeLauncher(async () => stubConnection(2), secondTeardown.wait),
  ]
  let created = 0
  const { admins } = setup(() => launchers[created++]!.launcher)
  const host: AdminHost = { id: 'saved-1', route: route() }

  expect(await admins.run(host, url)).toBe('http://127.0.0.1:4501')
  const firstClose = admins.close('saved-1')
  await firstTeardown.entered

  // A new entry opens for the same saved host while the first entry's close is still running.
  expect(await admins.run(host, url)).toBe('http://127.0.0.1:4502')
  let secondDone = false
  let allDone = false
  const secondClose = admins.close('saved-1').then(() => { secondDone = true })
  await secondTeardown.entered
  const closeAll = admins.closeAll().then(() => { allDone = true })

  // Releasing the newer close alone is not enough while the earlier close is still running.
  secondTeardown.release()
  await vi.advanceTimersByTimeAsync(0)
  expect(secondDone).toBe(false)
  expect(allDone).toBe(false)

  firstTeardown.release()
  await Promise.all([firstClose, secondClose, closeAll])
  expect(secondDone).toBe(true)
  expect(allDone).toBe(true)
  expect(launchers[0]!.disconnects()).toBe(1)
  expect(launchers[1]!.disconnects()).toBe(1)
})
