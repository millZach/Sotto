// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { HOST_PHONES_WATCH_MS, HostPhones, type HostPhonesLink } from '../../../src/main/hosts/hostPhones'
import { ADMIN_IDLE_MS, AdminConnection, type PressConnection } from '../../../src/main/hosts/adminConnection'
import type { SshHostConnection } from '../../../src/main/hosts/sshLauncher'
import type { PhonesState } from '../../../src/shared/phones'
import { deferred, heldOperation } from '../../fixtures/deferred'

const HOST_ID = '11111111-1111-4111-8111-111111111111'
const ID = '22222222-2222-4222-8222-222222222222'
const state = (patch: Partial<PhonesState> = {}): PhonesState => ({
  enabled: false, localHostRunning: true, phase: 'off', tailscale: { status: 'waiting' }, serve: { status: 'waiting' }, address: null,
  computerName: 'forge', defaultName: 'forge', code: null, phones: [], answersAvailable: true, ...patch,
})

/** A connected host behind a stand-in for the forwarded port: what each request asked for, and what the host says next. */
function fixture(options: { connectAvailable?: boolean } = {}) {
  let tokens = 0
  const sshConnection = (): PressConnection => ({ url: 'http://127.0.0.1:4500', hostId: HOST_ID, hostAdminToken: vi.fn(async () => `token-${++tokens}-0000000000000000`) }) as unknown as PressConnection
  const connection = sshConnection()
  /** What each request goes over: the connection the host is on, until a test hands out another, or none is open. */
  let current: PressConnection | undefined = connection
  /** How many times a request had to open a connection because none was open. */
  let signIns = 0
  const requests: { route: string; token: string; body: unknown }[] = []
  type Reply = { status?: number; body?: unknown }
  let answer: (route: string, body: unknown) => Reply | Promise<Reply> = () => ({ body: { v: 1, hostId: HOST_ID, state: state() } })
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace('http://127.0.0.1:4500/v1/admin/', '')
    const body = JSON.parse(String(init?.body)) as unknown
    requests.push({ route, token: (init?.headers as Record<string, string>).Authorization!, body })
    const reply = await answer(route, body)
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 })
  }) as unknown as typeof globalThis.fetch
  const press = vi.fn(async <T>(request: (connection: PressConnection) => Promise<T>): Promise<T> => {
    if (!current) { signIns++; current = sshConnection() }
    return request(current)
  })
  const pressIfOpen = vi.fn(async <T>(request: (connection: PressConnection) => Promise<T>): Promise<T | undefined> => current ? request(current) : undefined)
  let links: HostPhonesLink[] = [{ id: ID, name: 'forge', hostId: HOST_ID, generation: 1, press: press as HostPhonesLink['press'], pressIfOpen: pressIfOpen as HostPhonesLink['pressIfOpen'] }]
  const listeners = new Set<() => void>()
  const opened: string[] = []
  const logs: string[] = []
  const phones = new HostPhones({ hosts: { links: () => links, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) } },
    ...(options.connectAvailable !== undefined ? { connectAvailable: options.connectAvailable } : {}),
    openExternal: async url => { opened.push(url) }, fetch, pollMs: 1000, log: event => { logs.push(event) } })
  return {
    phones, requests, opened, logs, connection, press,
    answer: (next: typeof answer) => { answer = next },
    /** The admin connection closed while idle, and the next press opened another. */
    reopen: () => { current = sshConnection(); return current },
    /** The host's socket is on no SSH connection and its admin connection is closed, so a request has to open one. */
    closeAll: () => { current = undefined },
    signIns: () => signIns,
    disconnect: () => { links = []; for (const listener of listeners) listener() },
    reconnect: () => { links = links.map(link => ({ ...link, generation: link.generation + 1 })); for (const listener of listeners) listener() },
  }
}

/** A host whose socket is on no SSH connection, behind a real admin connection that counts its sign-ins. */
function adminFixture() {
  let signIns = 0, closes = 0
  const admin = new AdminConnection({
    open: async () => { signIns++; return { url: 'http://127.0.0.1:4500', hostId: HOST_ID, hostAdminToken: async () => `token-${signIns}-0000000000000000`, close: async () => undefined } as unknown as SshHostConnection },
    close: async () => { closes++ },
  })
  const fetch = vi.fn(async () => new Response(JSON.stringify({ v: 1, hostId: HOST_ID, state: state() }))) as unknown as typeof globalThis.fetch
  const link: HostPhonesLink = { id: ID, name: 'forge', hostId: HOST_ID, generation: 1, press: request => admin.run(request), pressIfOpen: request => admin.runIfOpen(request) }
  const phones = new HostPhones({ hosts: { links: () => [link], subscribe: () => () => undefined }, openExternal: async () => undefined, fetch, pollMs: 2000 })
  return { phones, fetch, signIns: () => signIns, closes: () => closes }
}

afterEach(() => { vi.useRealTimers() })

it('reads a host once when it connects, and keeps what it said after it disconnects', async () => {
  const { phones, requests, disconnect, answer } = fixture()
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }))
  await vi.waitFor(() => expect(phones.state()).toMatchObject([{ id: ID, state: { enabled: true, phase: 'on' } }]))
  expect(requests.map(item => item.route)).toEqual(['phones'])
  disconnect()
  expect(phones.state()[0]!.state).toMatchObject({ enabled: true })
  await expect(phones.command(ID, { type: 'retry' })).rejects.toThrow('This host is not connected')
  phones.close()
})

it('finishes an older read before executing a phone command', async () => {
  vi.useFakeTimers()
  const { phones, requests, answer } = fixture()
  const { promise: waiting, resolve: started } = deferred<void>()
  const { promise: gate, resolve: release } = deferred<void>()
  answer(async route => {
    if (route === 'phones') {
      started()
      await gate
      return { body: { v: 1, hostId: HOST_ID, state: state() } }
    }
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }
  })
  await waiting
  const changing = phones.command(ID, { type: 'set-enabled', enabled: true })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(requests.map(request => request.route)).toEqual(['phones'])
  } finally { release() }
  await changing
  expect(requests.map(request => request.route)).toEqual(['phones', 'phones-command'])
  expect(phones.state()[0]?.state).toMatchObject({ enabled: true, phase: 'on' })
  phones.close()
})

it('stays busy from command admission behind a read until every queued command finishes, including a failure', async () => {
  const { phones, requests, answer } = fixture()
  const read = heldOperation(), first = heldOperation(), second = heldOperation()
  let commands = 0
  answer(async route => {
    if (route === 'phones') {
      await read.wait()
      return { body: { v: 1, hostId: HOST_ID, state: state() } }
    }
    if (++commands === 1) {
      await first.wait()
      return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }
    }
    await second.wait()
    throw new Error('The host connection closed.')
  })
  await read.entered
  const busy: boolean[] = []
  const off = phones.subscribe(() => { busy.push(phones.state()[0]?.busy === true) })
  const firstCommand = phones.command(ID, { type: 'show-code' })
  const secondCommand = phones.command(ID, { type: 'show-code' })
  const rejected = expect(secondCommand).rejects.toThrow('Phone access on forge could not be reached')
  try {
    expect(phones.state()[0]?.busy).toBe(true)
    expect(requests.map(request => request.route)).toEqual(['phones'])
    read.release()
    await first.entered
    expect(phones.state()[0]?.busy).toBe(true)
    first.release()
    await firstCommand
    await second.entered
    expect(phones.state()[0]?.busy).toBe(true)
    expect(busy.every(Boolean)).toBe(true)
    second.release()
    await rejected
    expect(phones.state()[0]?.busy).toBe(false)
    expect(requests.map(request => request.route)).toEqual(['phones', 'phones-command', 'phones-command'])
  } finally {
    read.release(); first.release(); second.release()
    await Promise.allSettled([firstCommand, rejected])
    off()
    phones.close()
  }
})

it('reads a new connection after an older connection finishes its read', async () => {
  vi.useFakeTimers()
  const { phones, requests, answer, reconnect } = fixture()
  const { promise: waiting, resolve: started } = deferred<void>()
  const { promise: gate, resolve: release } = deferred<void>()
  let reads = 0
  answer(async () => {
    if (++reads === 1) {
      started()
      await gate
      return { body: { v: 1, hostId: HOST_ID, state: state() } }
    }
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }
  })
  await waiting
  reconnect()
  release()
  await vi.advanceTimersByTimeAsync(0)
  expect(requests.map(request => request.route)).toEqual(['phones', 'phones'])
  expect(phones.state()[0]?.state).toMatchObject({ enabled: true, phase: 'on' })
  phones.close()
})

it('reads an open dialog’s host every couple of seconds, and stops when the dialog closes or stops saying it is open', async () => {
  vi.useFakeTimers()
  const { phones, requests } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  phones.watch(ID, true)
  await vi.advanceTimersByTimeAsync(3000)
  const watched = requests.length
  expect(watched).toBeGreaterThanOrEqual(4)
  phones.watch(ID, false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests.length).toBe(watched)
  // A window that went away without closing the dialog: the watch runs out by itself.
  phones.watch(ID, true)
  await vi.advanceTimersByTimeAsync(HOST_PHONES_WATCH_MS + 2000)
  const lapsed = requests.length
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests.length).toBe(lapsed)
  phones.close()
})

it('reads a host that is still starting its phone access again until it says how that went, with no dialog open', async () => {
  vi.useFakeTimers()
  const { phones, answer, requests } = fixture()
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }))
  await vi.advanceTimersByTimeAsync(0)
  expect(phones.state()[0]!.state).toMatchObject({ phase: 'starting' })
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(phones.state()[0]!.state).toMatchObject({ phase: 'on' })
  const settled = requests.length
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests.length).toBe(settled)
  phones.close()
})

it('asks the connection for the token again once when the host no longer takes the one held', async () => {
  const { phones, requests, answer, connection } = fixture()
  await vi.waitFor(() => expect(phones.state()[0]?.state).toBeDefined())
  answer(() => requests.at(-1)!.token.endsWith('token-1-0000000000000000') ? { status: 401 } : { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true }) } })
  await phones.command(ID, { type: 'set-enabled', enabled: true })
  expect(connection.hostAdminToken).toHaveBeenCalledTimes(2)
  expect(phones.state()[0]!.state).toMatchObject({ enabled: true })
  phones.close()
})

it('asks the connection each request runs over for its token, and keeps none of it', async () => {
  const { phones, requests, press, connection, reopen } = fixture()
  await vi.waitFor(() => expect(phones.state()[0]?.state).toBeDefined())
  await phones.command(ID, { type: 'retry' })
  expect(press).toHaveBeenCalledTimes(1)
  expect(connection.hostAdminToken).toHaveBeenCalledTimes(2)
  // Another connection, after the admin connection closed while idle: its own launch's token, and none of the old one's.
  const next = reopen()
  await phones.command(ID, { type: 'retry' })
  expect(next.hostAdminToken).toHaveBeenCalledTimes(1)
  expect(connection.hostAdminToken).toHaveBeenCalledTimes(2)
  expect(requests.map(item => item.token)).toEqual(['Bearer token-1-0000000000000000', 'Bearer token-2-0000000000000000', 'Bearer token-3-0000000000000000'])
  phones.close()
})

it('never signs in for a read nobody asked for, and signs in for the open dialog', async () => {
  vi.useFakeTimers()
  const { phones, closeAll, signIns, requests } = fixture()
  closeAll()
  // A host that has just connected over a connection with no SSH beside it is not read.
  await vi.advanceTimersByTimeAsync(5000)
  expect(signIns()).toBe(0)
  expect(requests).toEqual([])
  expect(phones.state()).toEqual([{ id: ID }])
  phones.watch(ID, true)
  await vi.advanceTimersByTimeAsync(0)
  expect(signIns()).toBe(1)
  expect(phones.state()[0]!.state).toBeDefined()
  phones.close()
})

it('keeps one admin connection open while the dialog reads its host every couple of seconds, and lets it close after', async () => {
  vi.useFakeTimers()
  const { phones, fetch, signIns, closes } = adminFixture()
  phones.watch(ID, true)
  // The dialog says it is still open every half minute, for three times the idle time.
  for (let elapsed = 0; elapsed < 3 * ADMIN_IDLE_MS; elapsed += 30_000) {
    await vi.advanceTimersByTimeAsync(30_000)
    phones.watch(ID, true)
  }
  expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(80)
  expect(signIns()).toBe(1)
  expect(closes()).toBe(0)
  phones.watch(ID, false)
  await vi.advanceTimersByTimeAsync(ADMIN_IDLE_MS)
  expect(closes()).toBe(1)
  phones.close()
})

it('says the host cannot be reached when no connection to it opens, and changes nothing', async () => {
  const { phones, press, requests } = fixture()
  await vi.waitFor(() => expect(phones.state()[0]?.state).toBeDefined())
  press.mockRejectedValueOnce(new Error('SSH could not reach the host.'))
  await expect(phones.command(ID, { type: 'set-enabled', enabled: true })).rejects.toThrow('Phone access on forge could not be reached. Nothing was changed.')
  expect(requests).toHaveLength(1)
  phones.close()
})

it('shows what the host answered with, and throws the sentence it refused with', async () => {
  const { phones, answer } = fixture()
  await vi.waitFor(() => expect(phones.state()[0]?.state).toBeDefined())
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }), error: 'That phone is no longer paired. Nothing was changed.' } }))
  await expect(phones.command(ID, { type: 'remove', clientId: 'gone' })).rejects.toThrow('That phone is no longer paired. Nothing was changed.')
  expect(phones.state()[0]).toMatchObject({ state: { phase: 'on' }, busy: false })
  phones.close()
})

it('opens only Tailscale’s own page for turning Serve on', async () => {
  const { phones, answer, opened } = fixture()
  await vi.waitFor(() => expect(phones.state()[0]?.state).toBeDefined())
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state(), url: 'https://login.tailscale.com/f/serve?node=forge1' } }))
  await phones.command(ID, { type: 'open-serve-setup' })
  answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state(), url: 'https://example.com/login.tailscale.com/f/serve' } }))
  await expect(phones.command(ID, { type: 'open-serve-setup' })).rejects.toThrow('Tailscale did not give a page to open')
  expect(opened).toEqual(['https://login.tailscale.com/f/serve?node=forge1'])
  phones.close()
})

it('says a host that cannot answer about phones needs updating, and one that answers for another host is refused', async () => {
  const { phones, answer } = fixture()
  answer(() => ({ status: 400, body: { v: 1, error: { code: 'invalid_request' } } }))
  await vi.waitFor(() => expect(phones.state()[0]?.error).toBe('The host on forge can’t share phone access with this computer. Nothing was changed. Update the host on forge from the Threads page, then try again.'))
  answer(() => ({ body: { v: 1, hostId: '33333333-3333-4333-8333-333333333333', state: state() } }))
  await expect(phones.command(ID, { type: 'retry' })).rejects.toThrow('Phone access on forge could not be reached')
  phones.close()
})

it('opens an admin connection immediately when the dialog opens during a passive startup read, while passive reads coalesce onto an open dialog read', async () => {
  vi.useFakeTimers()
  const { phones, signIns, fetch } = adminFixture()
  // Opening the dialog in the same tick as connect must not coalesce onto the passive pressIfOpen read.
  phones.watch(ID, true)
  await vi.advanceTimersByTimeAsync(0)
  expect(signIns()).toBe(1)
  expect(phones.state()[0]?.state).toBeDefined()
  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  phones.close()

  // Conversely, a passive read triggered while a dialog read is in flight coalesces onto that dialog read.
  const coalesced = fixture()
  const dialogRead = heldOperation()
  let readCalls = 0
  coalesced.answer(async () => {
    readCalls++
    if (readCalls === 2) await dialogRead.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(readCalls).toBe(1)
    coalesced.phones.watch(ID, true)
    await dialogRead.entered
    // A second watch ping (or passive read) on the same generation joins the in-flight dialog read instead of queuing another request.
    coalesced.phones.watch(ID, true)
    const passive = (coalesced.phones as unknown as { read(id: string, open: boolean): Promise<void> }).read(ID, false)
    dialogRead.release()
    await passive
    await vi.advanceTimersByTimeAsync(0)
    expect(readCalls).toBe(2)
  } finally {
    dialogRead.release()
    coalesced.phones.close()
  }
})

it('refuses a queued command after disconnect or reconnect with the right error without invoking the stale link', async () => {
  const disconnected = fixture()
  const disconnectRead = heldOperation()
  disconnected.answer(async () => {
    await disconnectRead.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: false, phase: 'off' }) } }
  })
  try {
    await disconnectRead.entered
    const queued = disconnected.phones.command(ID, { type: 'retry' })
    const queuedRejected = expect(queued).rejects.toThrow('This host is not connected')
    disconnected.disconnect()
    disconnectRead.release()
    await queuedRejected
    expect(disconnected.press).not.toHaveBeenCalled()
    expect(disconnected.phones.state()[0]?.busy).toBe(false)
    expect(disconnected.requests.map(r => r.route)).toEqual(['phones'])
  } finally {
    disconnectRead.release()
    disconnected.phones.close()
  }

  const reconnected = fixture()
  const reconnectRead = heldOperation()
  let reads = 0
  reconnected.answer(async () => {
    if (++reads === 1) await reconnectRead.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: reads > 1, phase: reads > 1 ? 'on' : 'off' }) } }
  })
  try {
    await reconnectRead.entered
    const queued = reconnected.phones.command(ID, { type: 'retry' })
    const queuedRejected = expect(queued).rejects.toThrow('forge reconnected before this could finish. Nothing was changed. Try again.')
    reconnected.reconnect()
    reconnectRead.release()
    await queuedRejected
    expect(reconnected.press).not.toHaveBeenCalled()
    expect(reconnected.phones.state()[0]?.busy).toBe(false)
  } finally {
    reconnectRead.release()
    reconnected.phones.close()
  }
})

it('ignores stale state and open-serve-setup pages after reconnect while returning an already-minted connect link so the dialog can withdraw it', async () => {
  const staleState = fixture()
  const inflightSet = heldOperation()
  const firstReadPublished = deferred<void>()
  const secondReadPublished = deferred<void>()
  const phases: (string | undefined)[] = []
  let readCount = 0
  const offState = staleState.phones.subscribe(() => {
    const phase = staleState.phones.state()[0]?.state?.phase
    phases.push(phase)
    if (phase === 'off') firstReadPublished.resolve()
    if (phase === 'on') secondReadPublished.resolve()
  })
  staleState.answer(async route => {
    if (route === 'phones') {
      readCount++
      return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: readCount > 1, phase: readCount > 1 ? 'on' : 'off' }) } }
    }
    await inflightSet.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: false, phase: 'failed' }) } }
  })
  try {
    await firstReadPublished.promise
    const running = staleState.phones.command(ID, { type: 'set-enabled', enabled: true })
    await inflightSet.entered
    staleState.reconnect()
    inflightSet.release()
    await running
    await secondReadPublished.promise
    expect(phases).not.toContain('failed')
    expect(staleState.phones.state()[0]?.state?.phase).toBe('on')
    expect(staleState.phones.state()[0]?.busy).toBe(false)
  } finally {
    inflightSet.release()
    offState()
    staleState.phones.close()
  }

  const staleServe = fixture()
  const inflightServe = heldOperation()
  const serveReady = deferred<void>()
  const offServe = staleServe.phones.subscribe(() => { if (staleServe.phones.state()[0]?.state) serveReady.resolve() })
  staleServe.answer(async route => {
    if (route === 'phones') return { body: { v: 1, hostId: HOST_ID, state: state() } }
    await inflightServe.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state(), url: 'https://login.tailscale.com/f/serve?node=forge1' } }
  })
  try {
    await serveReady.promise
    const opening = staleServe.phones.command(ID, { type: 'open-serve-setup' })
    const openingRejected = expect(opening).rejects.toThrow('forge reconnected before this could finish. Nothing was changed. Try again.')
    await inflightServe.entered
    staleServe.reconnect()
    inflightServe.release()
    await openingRejected
    expect(staleServe.opened).toEqual([])
  } finally {
    inflightServe.release()
    offServe()
    staleServe.phones.close()
  }

  const mintedLink = fixture({ connectAvailable: true })
  const inflightMint = heldOperation()
  const linkReady = deferred<void>()
  const offLink = mintedLink.phones.subscribe(() => { if (mintedLink.phones.state()[0]?.state?.connectStatus) linkReady.resolve() })
  mintedLink.answer(async route => {
    if (route === 'phones') return { body: { v: 1, hostId: HOST_ID, state: state({ connectStatus: { state: 'attached' }, connectEnabled: true, connectRelayAddress: '' }) } }
    await inflightMint.wait()
    return {
      body: {
        v: 1, hostId: HOST_ID,
        state: state({ connectStatus: { state: 'attached' }, connectEnabled: true, connectRelayAddress: '' }),
        connectLink: { link: 'sotto://connect#live', expiresAt: '2099-01-01T00:00:00.000Z' },
      },
    }
  })
  try {
    await linkReady.promise
    const minting = mintedLink.phones.connectLink(ID, 'mint')
    await inflightMint.entered
    mintedLink.reconnect()
    inflightMint.release()
    expect(await minting).toEqual({ link: 'sotto://connect#live', expiresAt: '2099-01-01T00:00:00.000Z' })
  } finally {
    inflightMint.release()
    offLink()
    mintedLink.phones.close()
  }
})

it('clears starting retry timers on watch, reconnect, disconnect, non-starting reads or commands, and close', async () => {
  vi.useFakeTimers()

  // Cleared on disconnect.
  const onDisconnect = fixture()
  onDisconnect.answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    onDisconnect.disconnect()
    expect(vi.getTimerCount()).toBe(0)
  } finally { onDisconnect.phones.close() }

  // Cleared on reconnect (before the new connection's read settles).
  const onReconnect = fixture()
  const reconnectReadHold = heldOperation()
  let reconnectCalls = 0
  onReconnect.answer(async () => {
    if (++reconnectCalls === 2) await reconnectReadHold.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    onReconnect.reconnect()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    reconnectReadHold.release()
    onReconnect.phones.close()
  }

  // Cleared when watch(true) starts the dialog poll interval (only the single dialog interval remains).
  const onWatch = fixture()
  onWatch.answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    onWatch.phones.watch(ID, true)
    expect(vi.getTimerCount()).toBe(1)
    onWatch.phones.watch(ID, false)
    expect(vi.getTimerCount()).toBe(0)
  } finally { onWatch.phones.close() }

  // Cleared when a direct non-starting read answers while a starting retry timer is still pending.
  const onNonStartingRead = fixture()
  let nonStartingReadCalls = 0
  onNonStartingRead.answer(() => ({
    body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: ++nonStartingReadCalls === 1 ? 'starting' : 'on' }) },
  }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    await (onNonStartingRead.phones as unknown as { read(id: string, open: boolean): Promise<void> }).read(ID, false)
    expect(vi.getTimerCount()).toBe(0)
  } finally { onNonStartingRead.phones.close() }

  // Cleared when a command answers with a non-starting phase.
  const onCommand = fixture()
  onCommand.answer(route => ({
    body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: route === 'phones' ? 'starting' : 'on' }) },
  }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    await onCommand.phones.command(ID, { type: 'retry' })
    expect(vi.getTimerCount()).toBe(0)
  } finally { onCommand.phones.close() }

  // Cleared when close runs.
  const onClose = fixture()
  onClose.answer(() => ({ body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    onClose.phones.close()
    expect(vi.getTimerCount()).toBe(0)
  } finally { onClose.phones.close() }
})

it('treats close as terminal for watch timers, queued commands, in-flight reads, and openExternal without false errors', async () => {
  vi.useFakeTimers()
  const queuedCase = fixture()
  const readHold = heldOperation()
  queuedCase.answer(async () => {
    await readHold.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'starting' }) } }
  })
  try {
    await readHold.entered
    const openServe = queuedCase.phones.command(ID, { type: 'open-serve-setup' })
    const openServeRejected = expect(openServe).rejects.toThrow('This host is not connected')
    let notifications = 0
    const off = queuedCase.phones.subscribe(() => { notifications++ })

    queuedCase.phones.close()
    readHold.release()
    await openServeRejected
    await vi.advanceTimersByTimeAsync(5000)

    expect(queuedCase.press).not.toHaveBeenCalled()
    expect(queuedCase.opened).toEqual([])
    expect(notifications).toBe(0)
    expect(queuedCase.logs).toEqual([])
    expect(queuedCase.requests.map(r => r.route)).toEqual(['phones'])

    queuedCase.phones.watch(ID, true)
    await expect(queuedCase.phones.command(ID, { type: 'retry' })).rejects.toThrow('This host is not connected')
    await vi.advanceTimersByTimeAsync(5000)
    expect(queuedCase.requests.map(r => r.route)).toEqual(['phones'])
    expect(vi.getTimerCount()).toBe(0)
    off()
  } finally {
    readHold.release()
    queuedCase.phones.close()
  }

  // An in-flight read that rejects after close logs nothing and notifies nobody.
  const failedReadCase = fixture()
  const failedReadHold = heldOperation()
  failedReadCase.answer(async () => { await failedReadHold.wait(); throw new Error('late failure') })
  try {
    await failedReadHold.entered
    let notifications = 0
    failedReadCase.phones.subscribe(() => { notifications++ })
    failedReadCase.phones.close()
    failedReadHold.release()
    await vi.advanceTimersByTimeAsync(0)
    expect(failedReadCase.logs).toEqual([])
    expect(notifications).toBe(0)
  } finally {
    failedReadHold.release()
    failedReadCase.phones.close()
  }

  // An in-flight open-serve-setup command that already succeeded on the host before close neither opens a page nor throws a false "Nothing was changed" error.
  const inflightCloseCase = fixture()
  const inflightCommandHold = heldOperation()
  inflightCloseCase.answer(async route => {
    if (route === 'phones') return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }) } }
    await inflightCommandHold.wait()
    return { body: { v: 1, hostId: HOST_ID, state: state({ enabled: true, phase: 'on' }), url: 'https://login.tailscale.com/f/serve?node=forge1' } }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    const cmd = inflightCloseCase.phones.command(ID, { type: 'open-serve-setup' })
    await inflightCommandHold.entered
    let notifications = 0
    inflightCloseCase.phones.subscribe(() => { notifications++ })
    inflightCloseCase.phones.close()
    inflightCommandHold.release()
    await cmd
    expect(inflightCloseCase.opened).toEqual([])
    expect(notifications).toBe(0)
  } finally {
    inflightCommandHold.release()
    inflightCloseCase.phones.close()
  }
})
