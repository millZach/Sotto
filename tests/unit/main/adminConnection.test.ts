// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { ADMIN_IDLE_MS, AdminConnection, SignInStopped, type PressConnection } from '../../../src/main/hosts/adminConnection'
import type { SshHostConnection } from '../../../src/main/hosts/sshLauncher'
import { deferred } from '../../fixtures/deferred'

afterEach(() => { vi.useRealTimers() })

/** One stub SSH connection whose URL and token identify the sign-in number `n`. */
function stubConnection(n: number, overrides?: Partial<SshHostConnection>): SshHostConnection {
  return {
    url: `http://127.0.0.1:${4500 + n}`, hostId: 'host', owned: true, route: { hostname: 'forge', identityFiles: [] }, close: async () => undefined,
    showHostPairingCode: vi.fn(), ensureDesktopAnswers: vi.fn(), updateHost: vi.fn(), boot: vi.fn(),
    revokeClient: vi.fn(), hostAdminToken: vi.fn(async () => `token-${n}`), stopHost: vi.fn(async () => true),
    ...overrides,
  }
}

/** A close callback that holds teardown open until the test lets it finish, optionally recording start and end. */
function gatedClose(order?: string[]) {
  const entered = deferred<void>()
  const gate = deferred<void>()
  let calls = 0
  const close = vi.fn(async () => {
    calls++
    order?.push(`close:${calls}:start`)
    entered.resolve()
    await gate.promise
    order?.push(`close:${calls}:end`)
  })
  return { close, entered: entered.promise, release: () => gate.resolve(), calls: () => calls }
}

/** An admin connection that counts its sign-ins and closes, with revokes that wait until the test lets them finish. */
function fixture() {
  let opened = 0, closed = 0
  const held: (() => void)[] = []
  const drops: (() => void)[] = []
  const wait = <T>(value: T) => () => { const pending = deferred<T>(); held.push(() => pending.resolve(value)); return pending.promise }
  const open = vi.fn(async (dropped: () => void): Promise<SshHostConnection> => {
    opened++
    drops.push(dropped)
    return stubConnection(opened, { revokeClient: vi.fn(wait(true)) })
  })
  const admin = new AdminConnection({ open, close: async () => { closed++ } })
  /** The address a press ran over, which names the sign-in it came from. */
  const url = (connection: PressConnection) => Promise.resolve(connection.url)
  return { admin, open, held, drops, url, opened: () => opened, closed: () => closed }
}

it('opens one admin connection for every press while it is open, and closes it a minute after the last', async () => {
  vi.useFakeTimers()
  const { admin, open, closed, url } = fixture()
  const [first, second] = await Promise.all([admin.run(url), admin.run(url)])
  expect(first).toBe(second)
  expect(open).toHaveBeenCalledTimes(1)
  expect(await admin.run(connection => connection.hostAdminToken())).toBe('token-1')
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS - 1)
  expect(await admin.run(url)).toBe(first)
  expect(closed()).toBe(0)
  // The minute starts again from that press.
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS - 1)
  expect(closed()).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(closed()).toBe(1)
  // The next press signs in again, and its launch hands back the token afresh.
  expect(await admin.run(url)).not.toBe(first)
  expect(await admin.run(connection => connection.hostAdminToken())).toBe('token-2')
})

it('stays open while a press is still running, request and all, however long it takes', async () => {
  vi.useFakeTimers()
  const { admin, held, closed } = fixture()
  const revoking = admin.run(connection => connection.revokeClient('client'))
  // A request sent through the forward after the press's own call is part of the press.
  const request = deferred<void>()
  const reading = admin.run(async connection => { await connection.hostAdminToken(); await request.promise })
  await vi.advanceTimersByTimeAsync(3 * ADMIN_IDLE_MS)
  expect(closed()).toBe(0)
  held.shift()!()
  expect(await revoking).toBe(true)
  await vi.advanceTimersByTimeAsync(3 * ADMIN_IDLE_MS)
  expect(closed()).toBe(0)
  request.resolve()
  await reading
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS)
  expect(closed()).toBe(1)
})

it('runs a press only over a connection already open when asked to open none', async () => {
  const { admin, open, url } = fixture()
  expect(await admin.runIfOpen(url)).toBeUndefined()
  expect(open).not.toHaveBeenCalled()
  const first = await admin.run(url)
  expect(await admin.runIfOpen(url)).toBe(first)
  expect(open).toHaveBeenCalledTimes(1)
})

it('tries again on the next press after a connect that failed, and keeps nothing of it', async () => {
  const { admin, open, url } = fixture()
  open.mockRejectedValueOnce(new Error('SSH could not reach the host.'))
  await expect(admin.run(url)).rejects.toThrow('SSH could not reach the host.')
  await expect(admin.run(url)).resolves.toBe('http://127.0.0.1:4501')
  expect(open).toHaveBeenCalledTimes(2)
})

it('opens another after Stop host ends the connection it ran on, or the connection drops', async () => {
  const { admin, open, drops, url } = fixture()
  const first = await admin.run(url)
  expect(await admin.run(connection => connection.stopHost())).toBe(true)
  const after = await admin.run(url)
  expect(after).not.toBe(first)
  drops.at(-1)!()
  expect(await admin.run(url)).not.toBe(after)
  expect(open).toHaveBeenCalledTimes(3)
})

it('closes the connection that replaced a dropped one once it is idle, whatever the press on the dropped one does', async () => {
  vi.useFakeTimers()
  const { admin, held, drops, closed, url } = fixture()
  const revoking = admin.run(connection => connection.revokeClient('client'))
  await vi.advanceTimersByTimeAsync(0)
  drops[0]!()
  expect(await admin.run(url)).toBe('http://127.0.0.1:4502')
  // The press on the dropped connection ends after its replacement opened.
  held.shift()!()
  await revoking
  await vi.advanceTimersByTimeAsync(5 * ADMIN_IDLE_MS)
  expect(closed()).toBe(1)
})

it('stops a sign-in the user stopped before anything is sent, and opens again on the next press', async () => {
  const { admin, open, url } = fixture()
  const signedIn = deferred<void>()
  open.mockImplementationOnce(async () => { await signedIn.promise; throw new Error('The connection was cancelled.') })
  const press = vi.fn(url)
  const stopping = admin.run(press)
  expect(await admin.stopSigningIn()).toBe(true)
  signedIn.resolve()
  await expect(stopping).rejects.toBeInstanceOf(SignInStopped)
  expect(press).not.toHaveBeenCalled()
  expect(await admin.stopSigningIn()).toBe(false)
  await expect(admin.run(url)).resolves.toBe('http://127.0.0.1:4501')
})

it('closes at once when the host is forgotten or Sotto quits, and opens nothing after', async () => {
  const { admin, closed, url } = fixture()
  await admin.run(url)
  await admin.close()
  expect(closed()).toBe(1)
  await expect(admin.run(url)).rejects.toThrow('Sotto closed the connection to the host. Nothing was changed. Try again.')
})

it('waits for an idle close to finish before opening a replacement and shares one sign-in across waiting presses', async () => {
  vi.useFakeTimers()
  const order: string[] = []
  let opened = 0
  const open = vi.fn(async (): Promise<SshHostConnection> => {
    opened++
    order.push(`open:${opened}`)
    return stubConnection(opened)
  })
  const closing = gatedClose(order)
  const admin = new AdminConnection({ open, close: closing.close })
  const url = (connection: PressConnection) => Promise.resolve(connection.url)

  expect(await admin.run(url)).toBe('http://127.0.0.1:4501')
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS)
  await closing.entered

  // Two presses arrive while the idle close is still running: neither may open until it finishes, and both share one sign-in.
  const first = admin.run(url)
  const second = admin.run(url)
  await vi.advanceTimersByTimeAsync(0)
  expect(open).toHaveBeenCalledTimes(1)

  closing.release()
  expect(await Promise.all([first, second])).toEqual(['http://127.0.0.1:4502', 'http://127.0.0.1:4502'])
  expect(open).toHaveBeenCalledTimes(2)
  expect(order).toEqual(['open:1', 'close:1:start', 'close:1:end', 'open:2'])
})

it('waits for an idle close to finish when closing the admin connection instead of returning early or closing twice', async () => {
  vi.useFakeTimers()
  const teardown = gatedClose()
  const admin = new AdminConnection({ open: vi.fn(async () => stubConnection(1)), close: teardown.close })

  await admin.run(connection => Promise.resolve(connection.url))
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS)
  await teardown.entered

  let closeResolved = false
  const closing = admin.close().then(() => { closeResolved = true })
  await vi.advanceTimersByTimeAsync(0)
  expect(closeResolved).toBe(false)

  teardown.release()
  await closing
  expect(closeResolved).toBe(true)
  expect(teardown.calls()).toBe(1)
})

it('cancels a sign-in waiting on an idle close when the admin connection closes, without opening or closing twice', async () => {
  vi.useFakeTimers()
  const teardown = gatedClose()
  const open = vi.fn(async () => stubConnection(1))
  const admin = new AdminConnection({ open, close: teardown.close })

  await admin.run(connection => Promise.resolve(connection.url))
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS)
  await teardown.entered

  const queued = admin.run(connection => Promise.resolve(connection.url))
  const queuedRejected = expect(queued).rejects.toThrow('Sotto closed the connection to the host. Nothing was changed. Try again.')
  const closing = admin.close()
  await vi.advanceTimersByTimeAsync(0)

  teardown.release()
  await Promise.all([queuedRejected, closing])
  expect(open).toHaveBeenCalledTimes(1)
  expect(teardown.calls()).toBe(1)
})

it('waits for a stopped sign-in to finish closing before the next press signs in', async () => {
  vi.useFakeTimers()
  const order: string[] = []
  const open1 = deferred<SshHostConnection>()
  let opened = 0
  const open = vi.fn(async (): Promise<SshHostConnection> => {
    opened++
    order.push(`open:${opened}`)
    return opened === 1 ? open1.promise : stubConnection(opened)
  })
  const teardown = gatedClose(order)
  const admin = new AdminConnection({ open, close: teardown.close })
  const url = (connection: PressConnection) => Promise.resolve(connection.url)

  const first = admin.run(url)
  const firstRejected = expect(first).rejects.toBeInstanceOf(SignInStopped)
  const stopping = admin.stopSigningIn()
  await teardown.entered

  // A new press arrives while the stopped sign-in's close is still running and waits until it finishes.
  const second = admin.run(url)
  await vi.advanceTimersByTimeAsync(0)
  expect(open).toHaveBeenCalledTimes(1)

  teardown.release()
  expect(await stopping).toBe(true)
  expect(await second).toBe('http://127.0.0.1:4502')
  open1.reject(new Error('ssh cancelled'))
  await firstRejected
  expect(order).toEqual(['open:1', 'close:1:start', 'close:1:end', 'open:2'])
  await admin.close()
})

it('cancels a waiting sign-in when the user stops signing in, waits for the close already running, and skips a second close', async () => {
  vi.useFakeTimers()
  const open1 = deferred<SshHostConnection>()
  const teardown = gatedClose()
  const open = vi.fn(async (): Promise<SshHostConnection> => open1.promise)
  const admin = new AdminConnection({ open, close: teardown.close })
  const url = (connection: PressConnection) => Promise.resolve(connection.url)

  const first = admin.run(url)
  const firstRejected = expect(first).rejects.toBeInstanceOf(SignInStopped)
  const stoppingFirst = admin.stopSigningIn()
  await teardown.entered

  const queued = admin.run(url)
  const queuedRejected = expect(queued).rejects.toBeInstanceOf(SignInStopped)
  let queuedStopped = false
  const stoppingQueued = admin.stopSigningIn().then(result => { queuedStopped = true; return result })
  await vi.advanceTimersByTimeAsync(0)
  expect(queuedStopped).toBe(false)

  teardown.release()
  expect(await stoppingFirst).toBe(true)
  expect(await stoppingQueued).toBe(true)
  expect(queuedStopped).toBe(true)
  await queuedRejected
  open1.reject(new Error('ssh cancelled'))
  await firstRejected
  expect(open).toHaveBeenCalledTimes(1)
  expect(teardown.calls()).toBe(1)
})

it('fails every overlapping stopped sign-in with SignInStopped and closes one that still resolves late', async () => {
  const open1 = deferred<SshHostConnection>()
  const open2 = deferred<SshHostConnection>()
  const lateClose = vi.fn(async () => undefined)
  let opened = 0
  const open = vi.fn(async (): Promise<SshHostConnection> => {
    opened++
    if (opened === 1) return open1.promise
    if (opened === 2) return open2.promise
    return stubConnection(opened)
  })
  const admin = new AdminConnection({ open, close: async () => undefined })
  const url = (connection: PressConnection) => Promise.resolve(connection.url)

  const first = admin.run(url)
  const firstRejected = expect(first).rejects.toBeInstanceOf(SignInStopped)
  expect(await admin.stopSigningIn()).toBe(true)

  // Start and stop a second sign-in before the first settles: both fail with SignInStopped, and a late open is closed.
  const second = admin.run(url)
  const secondRejected = expect(second).rejects.toBeInstanceOf(SignInStopped)
  expect(await admin.stopSigningIn()).toBe(true)

  open2.reject(new Error('ssh cancelled 2'))
  open1.resolve(stubConnection(1, { close: lateClose }))
  await Promise.all([firstRejected, secondRejected])
  expect(lateClose).toHaveBeenCalledTimes(1)
  expect(await admin.run(url)).toBe('http://127.0.0.1:4503')
  await admin.close()
})

it('never runs a waiting press if the admin connection closes right as sign-in finishes', async () => {
  const openGate = deferred<SshHostConnection>()
  const admin = new AdminConnection({ open: () => openGate.promise, close: async () => undefined })
  const secondPress = vi.fn(async (connection: PressConnection) => connection.url)
  // Both presses share the same sign-in; the first closes the admin connection before the second starts.
  let closing: Promise<void> | undefined
  const first = admin.run(async connection => {
    closing = admin.close()
    return connection.url
  })
  const second = admin.run(secondPress)
  const secondRejected = expect(second).rejects.toThrow('Sotto closed the connection to the host. Nothing was changed. Try again.')
  openGate.resolve(stubConnection(1))
  expect(await first).toBe('http://127.0.0.1:4501')
  await Promise.all([secondRejected, closing])
  expect(secondPress).not.toHaveBeenCalled()
})

it('opens another sign-in for a press still waiting when the shared connection drops, even across back-to-back drops', async () => {
  let opened = 0
  const drops: (() => void)[] = []
  const open1 = deferred<SshHostConnection>()
  const open2 = deferred<SshHostConnection>()
  const admin = new AdminConnection({
    open: async dropped => {
      opened++
      drops.push(dropped)
      if (opened === 1) return open1.promise
      if (opened === 2) return open2.promise
      return stubConnection(opened)
    },
    close: async () => undefined,
  })
  const secondUrls: string[] = []
  let third: Promise<string> | undefined
  // Presses 1 and 2 share sign-in 1; press 1 drops it and starts press 3 on sign-in 2 before press 2 resumes.
  const first = admin.run(async connection => {
    drops[0]!()
    third = admin.run(async next => {
      drops[1]!()
      return next.url
    })
    return connection.url
  })
  const second = admin.run(async connection => {
    secondUrls.push(connection.url)
    return connection.url
  })
  open1.resolve(stubConnection(1))
  expect(await first).toBe('http://127.0.0.1:4501')
  // Press 3 drops sign-in 2 before press 2 starts, so press 2 retries a second time onto sign-in 3.
  open2.resolve(stubConnection(2))
  expect(await third).toBe('http://127.0.0.1:4502')
  expect(await second).toBe('http://127.0.0.1:4503')
  expect(secondUrls).toEqual(['http://127.0.0.1:4503'])
  expect(opened).toBe(3)
  await admin.close()
})

it('does not open a second sign-in for a waiting press when Stop host ends the current connection', async () => {
  const stopEntered = deferred<void>()
  const stopGate = deferred<boolean>()
  let opened = 0
  const open = vi.fn(async (): Promise<SshHostConnection> => {
    opened++
    return stubConnection(opened, {
      stopHost: vi.fn(async () => { stopEntered.resolve(); return stopGate.promise }),
    })
  })
  const admin = new AdminConnection({ open, close: async () => undefined })
  const url = (connection: PressConnection) => Promise.resolve(connection.url)

  const stopping = admin.run(connection => connection.stopHost())
  await stopEntered.promise
  // Resolve Stop host and queue the second press in the same tick: end() clears current before the second press resumes.
  stopGate.resolve(true)
  const second = admin.run(url)

  expect(await stopping).toBe(true)
  expect(await second).toBe('http://127.0.0.1:4501')
  expect(open).toHaveBeenCalledTimes(1)
  expect(await admin.runIfOpen(url)).toBeUndefined()
  await admin.close()
})
