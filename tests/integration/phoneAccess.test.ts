// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startHeadlessHost } from '../../src/host'
import { desktopWindowClient } from '../../src/main/agents/hostService'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { desktopConnectKeyStore } from '../../src/main/connect/keyStore'
import { readConnectLink } from '../../src/main/connect/link'
import { x25519KeyPair } from '../../src/main/connect/noise'
import { E2EAgentHost, e2eAgentReasoner } from '../../src/main/e2e/agentEffects'
import { PolicyStore } from '../../src/main/memory/policies'
import { MemoryStore } from '../../src/main/memory/store'
import { PhoneAccess, type PhoneAccessTailscale } from '../../src/main/phones/phoneAccess'
import { serveTarget } from '../../src/main/phones/tailscale'
import { DEFLATE_RESPONSE } from '../../src/host/socketFrames'
import { hostPairingSchema } from '../../src/shared/hostProtocol'
import { deferred } from '../fixtures/deferred'
import { fakeConnectRelay, openPhone, registerPushPhone } from '../fixtures/fakeConnectRelay'
import { rawPeer } from '../fixtures/rawHostPeer'
import { testCredentials } from '../fixtures/testCredentials'

/**
 * The desktop's phone listener over a real host service and the real socket server: what a phone sees
 * at health, pairing through a code the Phones page showed, which lets the phone answer, and Remove. Tailscale is a
 * stand-in; the listener is reached on its loopback port, which is what Serve proxies to.
 */
let root: string
let host: Awaited<ReturnType<typeof startHeadlessHost>>
let codex: E2EAgentHost
let memory: MemoryStore
let access: PhoneAccess
const clients: SocketHostService[] = []
const settings = { phoneAccess: true, phoneAccessName: 'Studio' }
const tailscale: PhoneAccessTailscale = {
  status: async () => ({ state: 'running', dnsName: 'studio.tail5728ca.ts.net', hostName: 'studio' }),
  serveStatus: async () => ({}),
  serve: async () => ({ ok: true }),
  unserve: async () => true,
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sotto-phone-listener-'))
  codex = new E2EAgentHost()
  host = await startHeadlessHost({ dataDirectory: join(root, 'host'), reasoner: e2eAgentReasoner,
    providers: { codex, claude: new E2EAgentHost(), grok: new E2EAgentHost(), devin: new E2EAgentHost() } })
  memory = new MemoryStore(join(root, 'memory.sqlite')); memory.open()
  settings.phoneAccess = true
  access = new PhoneAccess({ directory: join(root, 'desktop'), service: host.service, tailscale, settings: () => settings, policy: new PolicyStore(memory), openExternal: async () => undefined })
  await access.start()
  expect(access.get().phase).toBe('on')
})
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()))
  await access.close(); await host.close(); memory.close()
  if (dirname(root) === tmpdir() && root.includes('sotto-phone-listener-')) await rm(root, { recursive: true, force: true })
})
const url = async () => serveTarget((JSON.parse(await readFile(join(root, 'desktop', 'phone-access.json'), 'utf8')) as { port: number }).port)
async function pairPhone(name = 'Zach’s iPhone', onConnectionChange?: (connected: boolean) => void) {
  const code = (await access.command({ type: 'show-code' })).code!.code
  const paired = await SocketHostService.pair(await url(), code, name)
  const client = new SocketHostService({ url: await url(), token: paired.token, expectedHostId: paired.hostId, ...(onConnectionChange ? { onConnectionChange } : {}) }); clients.push(client)
  return { client, paired }
}

it('answers health with the name phones show, and has no administrative routes', async () => {
  const base = await url()
  expect(await (await fetch(base + '/v1/health')).json()).toMatchObject({ v: 1, status: 'ready', hostId: host.service.shell().hostId, name: 'Studio' })
  expect((await fetch(base + '/v1/admin/pairing-code', { method: 'POST' })).status).toBe(400)
  settings.phoneAccessName = ''
  expect(await (await fetch(base + '/v1/health')).json()).toMatchObject({ name: 'studio' })
  settings.phoneAccessName = 'Studio'
})

it('pairs a phone with the code shown, closes the code, and lists the phone as connected', async () => {
  const { client, paired } = await pairPhone()
  expect(access.get().code).toBeNull()
  expect((await client.connect()).capabilities.mayAnswer).toBe(true)
  expect(access.get().phones).toEqual([expect.objectContaining({ clientId: paired.clientId, name: 'Zach’s iPhone', connected: true, canAnswer: true })])
  // A code works once.
  const spent = await fetch(await url() + '/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code: 'AAAAAAAA', name: 'Other' }) })
  expect(spent.status).toBe(401)
})

it('refuses a code the owner cancelled or replaced', async () => {
  const cancelled = (await access.command({ type: 'show-code' })).code!.code
  await access.command({ type: 'cancel-code' })
  await expect(SocketHostService.pair(await url(), cancelled, 'Phone')).rejects.toBeDefined()
  const replaced = (await access.command({ type: 'show-code' })).code!.code
  await access.command({ type: 'show-code' })
  await expect(SocketHostService.pair(await url(), replaced, 'Phone')).rejects.toBeDefined()
  expect(access.get().phones).toEqual([])
})

it('lets a phone answer from its pairing, which writes the policy record', async () => {
  const { client, paired } = await pairPhone()
  expect(new PolicyStore(memory).list({ scope: `client:${paired.clientId}` })).toEqual([expect.objectContaining({ action: 'remote-answer', resource: paired.clientId, source: 'user', effect: 'allow' })])
  expect((await client.connect()).capabilities.mayAnswer).toBe(true)
})

it('pairs and grants answers over Connect, then keeps the phone working over the tailnet with Connect off', async () => {
  await access.close()
  const directory = join(root, 'desktop')
  const credentials = await testCredentials(directory, { mode: 'xor' })
  const relay = await fakeConnectRelay()
  const policy = new PolicyStore(memory)
  const current = { ...settings, phoneAccess: false, connectEnabled: false, connectRelayAddress: '' }
  const read = () => current
  access = new PhoneAccess({
    directory, service: host.service, tailscale, settings: read, policy, openExternal: async () => undefined,
    connect: { keys: desktopConnectKeyStore(credentials), settings: read, webSocket: relay.webSocket },
  })
  try {
    await access.start()
    expect(credentials.has('connect-key')).toBe(false)
    current.connectEnabled = true
    access.settingsChanged()
    await access.settled()
    expect(credentials.has('connect-key')).toBe(true)
    expect(access.connect?.status.state).toBe('failed')
    expect(relay.disconnected).toBe(true)

    current.connectRelayAddress = relay.relayAddress
    access.settingsChanged()
    await expect.poll(() => access.connect?.status.state).toBe('attached')
    expect(access.get().phase).toBe('off')
    const link = readConnectLink(access.connect!.listener!.mintLink().link)
    const phone = await openPhone(relay, 1, x25519KeyPair(), link.handshakeKey, link)
    const { clientId, token, hostId } = hostPairingSchema.parse(JSON.parse((await phone.call('pair', { code: link.code, name: 'Phone' })).toString('utf8')))
    const health = async () => JSON.parse((await phone.call('health')).toString('utf8'))
    expect(await health()).not.toHaveProperty('tailnetAddress')
    current.phoneAccess = true
    access.settingsChanged()
    await access.settled()
    expect(await health()).toMatchObject({ tailnetAddress: 'https://studio.tail5728ca.ts.net:8443' })
    phone.close()
    const answers = () => policy.list({ scope: `client:${clientId}` }).filter(record => record.action === 'remote-answer')
    expect(answers()).toEqual([expect.objectContaining({ effect: 'allow', source: 'user' })])

    current.connectEnabled = false
    access.settingsChanged()
    await access.settled()
    await expect.poll(() => relay.disconnected).toBe(true)
    expect(credentials.has('connect-key')).toBe(true)
    const client = new SocketHostService({ url: await url(), token, expectedHostId: hostId })
    clients.push(client)
    expect((await client.connect()).capabilities.mayAnswer).toBe(true)
    await access.command({ type: 'remove', clientId })
    expect(answers()).toEqual([])
  } finally {
    await access.close()
    await relay.close()
  }
})

it('pushes a desktop question to a registered phone after it disconnects from Connect', async ({ onTestFinished }) => {
  await access.close()
  const directory = join(root, 'desktop')
  const relay = await fakeConnectRelay()
  onTestFinished(() => relay.close())
  const keys = desktopConnectKeyStore(await testCredentials(directory, { mode: 'xor' }))
  const read = () => ({ ...settings, phoneAccess: false, connectEnabled: true, connectRelayAddress: relay.relayAddress })
  access = new PhoneAccess({
    directory, service: host.service, tailscale, settings: read, openExternal: async () => undefined,
    connect: { keys, settings: read, webSocket: relay.webSocket },
  })
  await host.service.command({ type: 'connect', provider: 'codex' }, desktopWindowClient('push-test'))
  await access.start()
  await expect.poll(() => access.connect?.status.state).toBe('attached')
  const link = readConnectLink(access.connect!.listener!.mintLink().link)
  const { phone, key, push } = await registerPushPhone(relay, link)
  phone.close()
  // This handshake crosses the same relay socket after the close, without opening another session.
  const next = await openPhone(relay, 2, key, link.handshakeKey)
  next.close()
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  onTestFinished(() => post.mockRestore())
  codex.event({ type: 'question', threadId: 'workshop', text: 'Private question' })
  await expect.poll(() => post.mock.calls.length).toBe(1)
  const [url, init] = post.mock.calls[0]!
  expect([url, init?.method]).toEqual(['https://connect.saysotto.com/v1/push', 'POST'])
  expect(JSON.parse(String(init?.body)).token === push.token).toBe(true)
})

it('moves Connect to a new relay and keeps one attachment after switching off and on', async () => {
  await access.close()
  const directory = join(root, 'desktop')
  const keys = desktopConnectKeyStore(await testCredentials(directory, { mode: 'xor' }))
  const first = await fakeConnectRelay()
  const second = await fakeConnectRelay('https://second.example')
  const current = { ...settings, phoneAccess: false, connectEnabled: true, connectRelayAddress: first.relayAddress }
  const read = () => current
  const webSocket = (url: string) => (new URL(url).hostname === 'second.example' ? second : first).webSocket(url)
  access = new PhoneAccess({
    directory, service: host.service, tailscale, settings: read, openExternal: async () => undefined,
    connect: { keys, settings: read, webSocket },
  })
  const attachments = () => [access.connect?.status.state, first.connections, second.connections]
  try {
    await access.start()
    await expect.poll(attachments).toEqual(['attached', 1, 0])
    current.connectRelayAddress = second.relayAddress
    access.settingsChanged()
    await expect.poll(attachments).toEqual(['attached', 0, 1])
    current.connectEnabled = false
    access.settingsChanged()
    await expect.poll(attachments).toEqual(['off', 0, 0])
    current.connectEnabled = true
    access.settingsChanged()
    await expect.poll(attachments).toEqual(['attached', 0, 1])
  } finally {
    await access.close()
    await first.close()
    await second.close()
  }
})

it('does not attach twice when toggling Connect off and back on during key setup or resurrect Connect after close', async () => {
  await access.close()
  const directory = join(root, 'desktop-aba')
  const baseKeys = desktopConnectKeyStore(await testCredentials(directory, { mode: 'xor' }))
  const firstKeyEntered = deferred<void>()
  const firstKeyRelease = deferred<void>()
  let ensureCount = 0
  const keys = {
    read: () => baseKeys.read(),
    ensure: async () => {
      ensureCount++
      const key = await baseKeys.ensure()
      if (ensureCount === 1) {
        firstKeyEntered.resolve()
        await firstKeyRelease.promise
      }
      return key
    },
  }
  const relay = await fakeConnectRelay()
  const current = { ...settings, phoneAccess: false, connectEnabled: true, connectRelayAddress: relay.relayAddress }
  const read = () => current
  let socketsOpened = 0
  const originalWebSocket = relay.webSocket
  const counted = {
    keys,
    settings: read,
    webSocket: (url: string) => { socketsOpened++; return originalWebSocket(url) },
  }
  access = new PhoneAccess({
    directory, service: host.service, tailscale, settings: read, openExternal: async () => undefined,
    connect: counted,
  })
  try {
    const starting = access.start()
    await firstKeyEntered.promise
    // Toggle Connect OFF and immediately back ON to the same relay while the first key read is in flight.
    current.connectEnabled = false
    access.settingsChanged()
    current.connectEnabled = true
    access.settingsChanged()
    firstKeyRelease.resolve()
    await starting
    await expect.poll(() => [access.connect?.status.state, relay.connections]).toEqual(['attached', 1])
    expect(socketsOpened).toBe(1)

    await access.close()
    expect(access.connect?.status).toEqual({ state: 'off' })
    expect(access.connect?.listener).toBeUndefined()
    await expect.poll(() => relay.connections).toBe(0)

    // A late settingsChanged after close (e.g. an overlapping admin settings update) must never reopen Connect.
    current.connectEnabled = true
    access.connect?.settingsChanged()
    await access.connect?.settled()
    expect(socketsOpened).toBe(1)
    expect(relay.connections).toBe(0)
    expect(access.connect?.listener).toBeUndefined()
    expect(access.connect?.status).toEqual({ state: 'off' })
  } finally {
    firstKeyRelease.resolve()
    await access.close()
    await relay.close()
  }
})

it('gives a phone paired with Can answer off its answers at the next start, and writes nothing for one already answering', async () => {
  const policy = new PolicyStore(memory)
  const off = await pairPhone('Off phone'), on = await pairPhone('On phone')
  // How a phone was left when Can answer was a switch and the owner turned it off.
  policy.setRemoteAnswers(off.paired.clientId, false, 'The user turned off Can answer.')
  expect((await off.client.connect()).capabilities.mayAnswer).toBe(false)
  await access.close()
  access = new PhoneAccess({ directory: join(root, 'desktop'), service: host.service, tailscale, settings: () => settings, policy, openExternal: async () => undefined })
  await access.start()
  expect(access.get().phones).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Off phone', canAnswer: true }), expect.objectContaining({ name: 'On phone', canAnswer: true })]))
  const reconnected = new SocketHostService({ url: await url(), token: off.paired.token, expectedHostId: off.paired.hostId }); clients.push(reconnected)
  expect((await reconnected.connect()).capabilities.mayAnswer).toBe(true)
  expect(policy.list({ scope: `client:${on.paired.clientId}` }).filter(record => record.action === 'remote-answer')).toHaveLength(1)
})

it('removes a phone: its pairing ends and its connection closes at once', async () => {
  const changes: boolean[] = []
  const { client, paired } = await pairPhone('Zach’s iPhone', connected => changes.push(connected))
  await client.connect()
  await access.command({ type: 'remove', clientId: paired.clientId })
  expect(access.get().phones).toEqual([])
  await expect(client.connect()).rejects.toMatchObject({ code: 'unauthenticated' })
  expect(new PolicyStore(memory).list({ scope: `client:${paired.clientId}` }).filter(record => record.action === 'remote-answer')).toEqual([])
  expect(changes).toContain(false)
})

it('closes every phone’s socket when phone access turns off', async () => {
  const { client } = await pairPhone()
  await client.connect()
  expect(access.get().phones[0]!.connected).toBe(true)
  settings.phoneAccess = false
  access.settingsChanged()
  await expect.poll(() => access.get().phase).toBe('off')
  await expect.poll(() => access.get().phones[0]?.connected).toBe(false)
  await expect(fetch(await url() + '/v1/health')).rejects.toBeDefined()
})

it('compresses what it sends a phone that offers permessage-deflate, unless Sotto was started with phone compression off (#2394)', async () => {
  const { paired } = await pairPhone()
  /** The phone's socket, offering the extension bare, as the iPhone's URLSession does, or nothing. */
  const phone = async (offer?: string) => {
    const port = Number(new URL(await url()).port)
    const { session } = await (await fetch(`http://127.0.0.1:${port}/v1/session`, { method: 'POST', headers: { Authorization: `Bearer ${paired.token}` } })).json() as { session: string }
    const peer = await rawPeer(port, session, offer ? { offer } : {})
    expect(await peer.call('hello', { op: 'hello' })).toMatchObject({ ok: true })
    peer.frames.close()
    return peer
  }
  // As Sotto starts it: the iPhone's offer is answered as a desktop's is, and a phone that offers nothing gets nothing.
  const compressed = await phone('permessage-deflate')
  expect(compressed.extensions).toBe(DEFLATE_RESPONSE)
  expect(compressed.frames.deflate).toBe(true)
  const offeredNothing = await phone()
  expect(offeredNothing.extensions).toBeUndefined()
  expect(offeredNothing.frames.deflate).toBe(false)

  // As Sotto starts it with SOTTO_HOST_COMPRESS_PHONES=0: the offer goes unanswered.
  await access.close()
  access = new PhoneAccess({ directory: join(root, 'desktop'), service: host.service, tailscale, settings: () => settings, policy: new PolicyStore(memory), openExternal: async () => undefined,
    listener: { compressPhones: false } })
  await access.start()
  const plain = await phone('permessage-deflate')
  expect(plain.extensions).toBeUndefined()
  expect(plain.frames.deflate).toBe(false)
})


it.each(['turn-off', 'quit'])('disconnects phones and reserves the port while %s cleanup retries', async action => {
  const changes: boolean[] = []
  const { client } = await pairPhone('Phone', connected => changes.push(connected))
  await client.connect()
  const base = await url()
  const port = Number(new URL(base).port)
  const status = vi.spyOn(tailscale, 'serveStatus').mockResolvedValue({ TCP: { 8443: { HTTPS: true } }, Web: { 'studio.tail5728ca.ts.net:8443': { Handlers: { '/': { Proxy: base } } } } })
  const remove = vi.spyOn(tailscale, 'unserve').mockResolvedValue(false)
  try {
    if (action === 'quit') await access.close()
    else { settings.phoneAccess = false; access.settingsChanged() }
    await expect.poll(() => access.get().phase).toBe('cleanup-failed')
    await expect.poll(() => changes.includes(false)).toBe(true)
    expect(access.get().phones[0]!.connected).toBe(false)
    await expect(fetch(base + '/v1/health')).rejects.toBeDefined()
    const competitor = createServer()
    await expect(new Promise<void>((resolve, reject) => {
      competitor.once('error', reject)
      competitor.listen(port, '127.0.0.1', resolve)
    })).rejects.toMatchObject({ code: 'EADDRINUSE' })
    remove.mockResolvedValue(true)
    await access.command({ type: 'retry' })
    expect(access.get().phase).toBe('off')
    const rebound = createServer()
    await new Promise<void>(resolve => rebound.listen(port, '127.0.0.1', resolve))
    await new Promise<void>(resolve => rebound.close(() => resolve()))
  } finally { status.mockRestore(); remove.mockRestore() }
})
