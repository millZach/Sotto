// @vitest-environment node
import { createDecipheriv, createPublicKey, verify } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runHeadlessCommandLine, startHeadlessHost, type HeadlessHostOptions } from '../../src/host'
import { CONNECT_NOT_OFFERED } from '../../src/host/phones'
import { desktopWindowClient, type HostService } from '../../src/main/agents/hostService'
import { relayIdOf } from '../../src/main/connect/keys'
import { readConnectLink } from '../../src/main/connect/link'
import { x25519KeyPair } from '../../src/main/connect/noise'
import type { AgentState } from '../../src/shared/agents'
import { hostPairingSchema } from '../../src/shared/hostProtocol'
import { fakeConnectRelay, openPhone, pushRegistration, registerPushPhone } from '../fixtures/fakeConnectRelay'
import { E2EAgentHost, e2eAgentReasoner } from '../../src/main/e2e/agentEffects'
import type { PhoneAccessTailscale } from '../../src/main/phones/phoneAccess'
import { standInTailscale } from '../fixtures/standInTailscale'
import type { HostAdminPhonesCommand } from '../../src/shared/phones'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { phonesOff, type HostPhonesAnswer } from '../../src/host/socketServer'
import { ensureFixtureDesktopAnswers } from '../fixtures/sshDesktopAnswers'
import { rawPeer } from '../fixtures/rawHostPeer'

// A headless host's own phone access (ADR-0050), driven the way the desktop drives it: on the host's administrative
// routes with its token. Tailscale is a stand-in that holds one Serve setting, so a restart can be seen to put it back.

const DNS = 'forge.tail5728ca.ts.net'

let root: string
let hosts: { close(): Promise<void> }[] = []
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sotto-host-phones-')); hosts = [] })
afterEach(async () => {
  for (const host of hosts.reverse()) await host.close().catch(() => undefined)
  if (dirname(root) === tmpdir() && root.includes('sotto-host-phones-')) await rm(root, { recursive: true, force: true })
})

async function start(tailscale: PhoneAccessTailscale, options: Pick<HeadlessHostOptions, 'startedBy' | 'log' | 'compressPhones' | 'sottoVersion' | 'owlFeatures' | 'connectWebSocket'> = {}) {
  const providers = { codex: new E2EAgentHost(), claude: new E2EAgentHost(), grok: new E2EAgentHost(), devin: new E2EAgentHost() }
  const host = await startHeadlessHost({ dataDirectory: root, port: 0, providers, reasoner: e2eAgentReasoner, tailscale, ...options })
  hosts.push(host)
  const { adminToken } = JSON.parse(await readFile(join(root, 'host-listener.json'), 'utf8')) as { adminToken: string }
  const url = `http://127.0.0.1:${host.descriptor!.port}`
  const admin = async (route: 'phones' | 'phones-command' | 'tailnet' | 'pairing-code' | 'revoke-client' | 'deny-answers', body: unknown, token = adminToken) => {
    const response = await fetch(`${url}/v1/admin/${route}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() as HostPhonesAnswer & { hostId: string; enabled?: boolean; code?: string; revoked?: boolean } }
  }
  const command = async (input: HostAdminPhonesCommand) => (await admin('phones-command', { command: input })).body
  const read = async () => (await admin('phones', {})).body.state
  /** Turns the host's tailnet connections on or off the way a desktop does over SSH, and answers once Serve has followed. */
  const tailnet = async (enabled?: boolean) => (await admin('tailnet', enabled === undefined ? {} : { enabled })).body
  /** Pairs a client the way the host's own `--pairing-code` does, on the listener with the administrative routes. */
  const pair = async (name: string) => {
    const { code } = (await fetch(`${url}/v1/admin/pairing-code`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } }).then(response => response.json())) as { code: string }
    return await SocketHostService.pair(url, code, name)
  }
  /** What the launch script does over SSH once a desktop's paired client ID is confirmed: its grant, and its record as a desktop. */
  const recordDesktop = (clientId: string) => ensureFixtureDesktopAnswers(root, host.descriptor!.hostId, clientId)
  return { host, admin, command, read, tailnet, pair, recordDesktop, codex: providers.codex }
}
const opened: SocketHostService[] = []
afterEach(async () => { for (const service of opened.splice(0)) await service.close().catch(() => undefined) })
/** A client's connection to a listener, closed after the test. */
function client(port: number, token: string): SocketHostService {
  const service = new SocketHostService({ url: `http://127.0.0.1:${port}`, token, catchUpEvents: false })
  opened.push(service)
  return service
}
const session = (port: number, token: string) => fetch(`http://127.0.0.1:${port}/v1/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
/**
 * A loopback port free now that no system hands out by itself: under Linux's ephemeral range, which starts at 32768, and
 * Windows' and macOS's, which start at 49152. A listener on port 0 or an outgoing connection, here or in another worker,
 * never lands on it, so it stays free until something asks for it by number.
 */
async function unassignedPort(): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000)
    const probe = createServer()
    const free = await new Promise<boolean>(resolve => { probe.once('error', () => resolve(false)); probe.listen(port, '127.0.0.1', () => resolve(true)) })
    if (free) { await new Promise<void>(resolve => probe.close(() => resolve())); return port }
  }
  throw new Error('No loopback port under the ephemeral ranges was free.')
}

async function pairedPushPhone() {
  const relay = await fakeConnectRelay()
  hosts.push(relay)
  const { host, command, read, codex } = await start(standInTailscale().tailscale, { owlFeatures: { 'sotto-connect': true }, connectWebSocket: relay.webSocket })
  await host.service.command({ type: 'connect', provider: 'codex' }, desktopWindowClient('push-test'))
  await command({ type: 'set-relay-address', address: relay.relayAddress })
  const { connectLink } = await command({ type: 'connect-link', action: 'print' })
  await vi.waitFor(async () => expect((await read()).connectStatus?.state).toBe('attached'))
  const link = readConnectLink(connectLink!.link)
  return { host, codex, link, relay, ...await registerPushPhone(relay, link) }
}

/**
 * Runs a provider update and waits for the host service to broadcast a state carrying it.
 * Both `AgentWorkspace` and `AgentControl` coalesce non-opening updates behind 16 ms timers,
 * and `AgentControl.broadcast()` invokes every `host.service` subscriber in one synchronous
 * pass (where `computerPushes` queues `pairing.nextPushCounter()` before its first `await`).
 * Waiting here ensures `computerPushes` has seen the update when subscribed, keeps an
 * unpublished question from leaking past a later `push` re-subscription, and prevents a
 * zero-push check from passing before the event was broadcast.
 */
async function publishEvent(
  service: Pick<HostService, 'subscribe'>,
  emit: () => void,
  match: (state: AgentState) => boolean,
  description: string,
): Promise<void> {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  const off = service.subscribe(state => { if (match(state)) resolve() })
  const timer = setTimeout(() => reject(new Error(`Expected host broadcast for ${description}.`)), 5_000)
  try {
    emit()
    await done
  } finally {
    clearTimeout(timer)
    off()
  }
}

const workshopThread = (state: AgentState) => state.host.threads.find(thread => thread.title === 'Workshop')

it('folds identical questions for one minute, signs and seals each push and forgets a retired token', async ({ onTestFinished }) => {
  const { host, codex, push, phone, link, relay, key } = await pairedPushPhone()
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValue(new Response('token-gone', { status: 410 }))
  onTestFinished(() => post.mockRestore())
  const question = (requestId?: string) => codex.event({ type: 'question', threadId: 'workshop', text: 'Private question', ...(requestId ? { requestId } : {}) })
  await publishEvent(
    host.service,
    () => question('connected-question'),
    state => workshopThread(state)?.requests.some(request => request.id === 'connected-question') === true,
    'connected-phone question',
  )
  phone.close()
  // The next handshake goes through the same relay socket after the close. It has no session.
  const next = await openPhone(relay, 2, key, link.handshakeKey)
  next.close()
  await publishEvent(
    host.service,
    () => codex.event({ type: 'failure', threadId: 'workshop', text: 'Errors are off for this phone' }),
    state => workshopThread(state)?.status === 'error',
    'Workshop failure',
  )
  await host.pairing.settled()
  expect(post.mock.calls.length).toBe(0)
  question()
  await vi.waitFor(() => expect(post.mock.calls.length).toBe(1))
  const [url, init] = post.mock.calls[0]!
  expect([url, init?.method]).toEqual(['https://connect.saysotto.com/v1/push', 'POST'])
  const { token, grant, relayId, sealed, proof } = JSON.parse(String(init?.body))
  expect(token === push.token && grant === push.grant && relayId === link.relayId.toString('base64url')).toBe(true)
  const signed = Buffer.from(proof, 'base64url')
  expect(relayIdOf(signed.subarray(0, 32))).toEqual(link.relayId)
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: signed.subarray(0, 32).toString('base64url') } })
  expect(verify(null, Buffer.from(`sotto-connect push v1\n${token}\n${relayId}\n${grant}\n${sealed}`), publicKey, signed.subarray(32))).toBe(true)
  const bytes = Buffer.from(sealed, 'base64url')
  const cipher = createDecipheriv('chacha20-poly1305', Buffer.from(push.alertKey, 'base64url'), bytes.subarray(0, 12), { authTagLength: 16 })
  cipher.setAAD(Buffer.concat([link.handshakeKey, Buffer.from(push.token, 'hex')]))
  cipher.setAuthTag(bytes.subarray(-16))
  const alert = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString())
  expect(alert).toEqual({ computer: expect.any(String), threadId: expect.any(String), title: 'Workshop',
    body: `Codex is asking a question on ${alert.computer}.`, counter: 1, sentAt: expect.any(Number) })

  await publishEvent(
    host.service,
    () => question('folded-question'),
    state => workshopThread(state)?.requests.some(request => request.id === 'folded-question') === true,
    'folded question',
  )
  await host.pairing.settled()
  expect(post.mock.calls.length).toBe(1)
  const now = Date.now
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000)
  onTestFinished(() => clock.mockRestore())
  question()
  await vi.waitFor(() => expect(host.pairing.pushClients().length).toBe(0))
  expect(post.mock.calls.length).toBe(2)
})

it('sends nothing with the phone switch off or with a saved registration outside the Connect gate', async ({ onTestFinished }) => {
  const { host, codex, push, phone, paired, link, relay, key } = await pairedPushPhone()
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  onTestFinished(() => post.mockRestore())
  await phone.call('push', { push: null })
  phone.close()
  const next = await openPhone(relay, 2, key, link.handshakeKey)
  expect(host.pairing.pushClients().length).toBe(0)
  await publishEvent(
    host.service,
    () => codex.event({ type: 'question', threadId: 'workshop', text: 'Phone switch off' }),
    state => workshopThread(state)?.requests.some(request => request.text === 'Phone switch off') === true,
    'phone-switch-off question',
  )
  await next.call('session', { token: paired.token })
  await next.call('push', { push })
  next.close()
  await host.close()
  const stable = await start(standInTailscale().tailscale, { owlFeatures: { 'sotto-connect': false }, connectWebSocket: relay.webSocket })
  expect(stable.host.pairing.pushClients().length).toBe(1)
  await stable.host.service.command({ type: 'connect', provider: 'codex' }, desktopWindowClient('push-test'))
  await publishEvent(
    stable.host.service,
    () => stable.codex.event({ type: 'question', threadId: 'workshop', text: 'Owl gate off' }),
    state => workshopThread(state)?.requests.some(request => request.text === 'Owl gate off') === true,
    'Connect-gate-off question',
  )
  await stable.host.pairing.settled()
  expect(post.mock.calls.length).toBe(0)
})

it('prints a Connect link and QR from the host CLI, grants answers only on request, and turns Connect off', async () => {
  const relay = await fakeConnectRelay()
  hosts.push(relay)
  const { host, command, read } = await start(standInTailscale().tailscale, { sottoVersion: '0.1.43-owl.20261213.1', connectWebSocket: relay.webSocket })
  const cli = async (...args: string[]) => {
    let output = ''
    await runHeadlessCommandLine([...args, '--data', root], text => { output += text }, false)
    return output
  }
  const pair = async (text: string, connection: number) => {
    const link = readConnectLink(text)
    const phone = await openPhone(relay, connection, x25519KeyPair(), link.handshakeKey, link)
    const paired = hostPairingSchema.parse(JSON.parse((await phone.call('pair', { code: link.code, name: 'iPhone' })).toString()))
    await phone.call('session', { token: paired.token })
    await phone.call('push', { push: pushRegistration() })
    phone.close()
    return paired
  }
  await command({ type: 'set-relay-address', address: relay.relayAddress })
  const output = await cli('connect')
  expect(/[▀▄]/u.test(output)).toBe(true)
  await vi.waitFor(async () => expect((await read()).connectStatus?.state).toBe('attached'))
  const printed = await pair(output.split('\n').find(line => line.startsWith('sotto://connect#'))!, 1)
  const mayAnswer = async () => (await client(host.descriptor!.port, printed.token).connect()).capabilities.mayAnswer
  expect(await mayAnswer()).toBe(false)
  await cli('--allow-answers', printed.clientId)
  expect(await mayAnswer()).toBe(true)
  const dialog = await command({ type: 'connect-link', action: 'mint' })
  const listed = await pair(dialog.connectLink!.link, 2)
  expect(host.pairing.pushClients().length).toBe(2)
  expect((await read()).phones).toMatchObject([{ clientId: listed.clientId, canAnswer: true }])
  await cli('connect', '--off')
  expect(host.pairing.pushClients().length).toBe(0)
  expect(await read()).toMatchObject({ connectEnabled: false, connectStatus: { state: 'off' } })
})

it('turns phone access on from the administrative routes, serves the host on a loopback port of its own, and pairs a phone there', async () => {
  const stand = standInTailscale()
  const { host, admin, command, read } = await start(stand.tailscale, { owlFeatures: { 'sotto-connect': false } })
  const path = join(root, 'settings.json')
  const settings = () => existsSync(path) ? readFile(path, 'utf8') : null
  const before = await settings()
  const exitCode = process.exitCode
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    process.exitCode = undefined
    await runHeadlessCommandLine(['connect', '--data', root], () => undefined, false)
    expect(quiet).toHaveBeenCalledWith(CONNECT_NOT_OFFERED)
    expect(process.exitCode).toBe(1)
  } finally { process.exitCode = exitCode; quiet.mockRestore() }
  expect({ settings: await settings(), key: existsSync(join(root, 'connect-key.json')) }).toEqual({ settings: before, key: false })

  expect((await admin('phones', {}, 'not-the-token-0000000000000000000000000')).status).toBe(401)
  // Never used, it never runs Tailscale.
  expect(await read()).toMatchObject({ enabled: false, phase: 'off', phones: [] })
  expect(stand.calls).toEqual([])

  const turned = await command({ type: 'set-enabled', enabled: true })
  expect(turned.hostId).toBe(host.descriptor!.hostId)
  await vi.waitFor(async () => expect(await read()).toMatchObject({ enabled: true, phase: 'on', address: `https://${DNS}:8443`, computerName: 'forge' }))
  const phonePort = stand.proxied()!
  expect(phonePort).not.toBe(host.descriptor!.port)

  // The phone listener answers health with the host's name, and has no administrative routes for the tailnet to reach.
  const health = await (await fetch(`http://127.0.0.1:${phonePort}/v1/health`)).json() as { hostId: string; name?: string }
  expect(health).toMatchObject({ hostId: host.descriptor!.hostId, name: 'forge' })
  expect((await fetch(`http://127.0.0.1:${phonePort}/v1/admin/phones`, { method: 'POST', body: '{}' })).status).toBe(400)

  const { state: shown } = await command({ type: 'show-code' })
  const paired = await (await fetch(`http://127.0.0.1:${phonePort}/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code: shown.code!.code, name: 'Zach’s iPhone' }) })).json() as { clientId: string }
  // Pairing by the code the owner showed is what lets the phone answer (ADR-0033).
  await vi.waitFor(async () => expect(await read()).toMatchObject({ code: null, phones: [{ clientId: paired.clientId, name: 'Zach’s iPhone', canAnswer: true }] }))
  // A client paired from the host's own pairing command, as a desktop is, is no phone and is not listed.
  const { code: desktopCode } = await (await fetch(`http://127.0.0.1:${host.descriptor!.port}/v1/admin/pairing-code`, { method: 'POST', headers: { Authorization: `Bearer ${JSON.parse(await readFile(join(root, 'host-listener.json'), 'utf8')).adminToken as string}` } })).json() as { code: string }
  const desktop = await (await fetch(`http://127.0.0.1:${host.descriptor!.port}/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code: desktopCode, name: 'Sotto desktop' }) })).json() as { clientId: string }
  expect((await read()).phones.map(phone => phone.name)).toEqual(['Zach’s iPhone'])
  // One pairing store: the host's own listing knows the phone too.
  expect(host.pairing.list().map(client => client.clientId)).toContain(paired.clientId)
  // A desktop from when Can answer was a switch may still press it: on asks for what the phone has, off is refused.
  expect(await command({ type: 'set-can-answer', clientId: paired.clientId, allowed: true })).toMatchObject({ state: { phones: [{ canAnswer: true }] } })
  expect(await command({ type: 'set-can-answer', clientId: paired.clientId, allowed: false })).toMatchObject({ error: 'A paired phone can always answer now. To stop a phone answering, remove it. Nothing was changed.', state: { phones: [{ canAnswer: true }] } })
  // Remove is the only revocation for a phone, so `--deny-answers` refuses one, and still takes a desktop's answers away.
  expect((await admin('deny-answers', { clientId: paired.clientId })).status).toBe(400)
  expect((await read()).phones[0]).toMatchObject({ canAnswer: true })
  expect((await admin('deny-answers', { clientId: desktop.clientId })).status).toBe(200)
})

it('takes its Serve setting away when it stops, and puts it back on the loopback port it remembers when it starts again', async () => {
  // A host that ran before remembers its port (ADR-0033). It is one no system hands out by itself, so another test's
  // listener or connection cannot take it while the host is stopped, and the host finds it free again (#1777).
  const remembered = await unassignedPort()
  await writeFile(join(root, 'phone-access.json'), JSON.stringify({ port: remembered, mapped: false }))
  const stand = standInTailscale()
  const first = await start(stand.tailscale)
  await first.command({ type: 'set-enabled', enabled: true })
  await vi.waitFor(async () => expect((await first.read()).phase).toBe('on'))
  expect(stand.proxied()).toBe(remembered)
  await first.host.close()
  expect(stand.calls.at(-1)).toBe('unserve')
  expect(stand.proxied()).toBeUndefined()

  const second = await start(stand.tailscale)
  await vi.waitFor(async () => expect((await second.read()).phase).toBe('on'))
  expect(stand.proxied()).toBe(remembered)

  // Off is the host's own setting too, so the next start leaves Tailscale alone.
  await second.command({ type: 'set-enabled', enabled: false })
  await vi.waitFor(async () => expect(await second.read()).toMatchObject({ enabled: false, phase: 'off' }))
  expect(stand.proxied()).toBeUndefined()
  await second.host.close()
  const calls = stand.calls.length
  const third = await start(stand.tailscale)
  expect(await third.read()).toMatchObject({ enabled: false, phase: 'off' })
  expect(stand.calls.length).toBe(calls)
})

it('puts Serve back on the same Serve port, from a loopback port of its own, when something else holds the one it remembers', async () => {
  // The port the host remembers is the test's own now, as when another app took it while the host was stopped (ADR-0033).
  const holder = createServer(socket => socket.destroy())
  await new Promise<void>(resolve => holder.listen(0, '127.0.0.1', resolve))
  try {
    const held = (holder.address() as AddressInfo).port
    await writeFile(join(root, 'phone-access.json'), JSON.stringify({ port: held, mapped: false }))
    const stand = standInTailscale()
    const { host, command, read } = await start(stand.tailscale)
    await command({ type: 'set-enabled', enabled: true })
    // Phones keep the host's address, which names the Serve port, never the loopback one.
    await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'on', address: `https://${DNS}:8443` }))
    const moved = stand.proxied()!
    expect(moved).not.toBe(held)
    expect(stand.served()).toBe(8443)
    expect(await (await fetch(`http://127.0.0.1:${moved}/v1/health`)).json()).toMatchObject({ hostId: host.descriptor!.hostId })
    // The next start tries the port it listens on now.
    expect(JSON.parse(await readFile(join(root, 'phone-access.json'), 'utf8'))).toEqual({ port: moved, mapped: true })
  } finally { await new Promise<void>(resolve => holder.close(() => resolve())) }
})

it('compresses for a phone on its tailnet listener unless started with phone compression off (#2394)', async () => {
  const stand = standInTailscale()
  const first = await start(stand.tailscale)
  await first.command({ type: 'set-enabled', enabled: true })
  await vi.waitFor(async () => expect((await first.read()).phase).toBe('on'))
  const { state: shown } = await first.command({ type: 'show-code' })
  const paired = await (await fetch(`http://127.0.0.1:${stand.proxied()!}/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code: shown.code!.code, name: 'Zach’s iPhone' }) })).json() as { token: string }
  /** The phone's socket on the tailnet listener, offering the extension bare, as the iPhone's URLSession does, or nothing. */
  const phone = async (offer?: string) => {
    const { session: token } = await (await session(stand.proxied()!, paired.token)).json() as { session: string }
    const peer = await rawPeer(stand.proxied()!, token, offer ? { offer } : {})
    expect(await peer.call('hello', { op: 'hello' })).toMatchObject({ ok: true })
    peer.frames.close()
    return peer
  }
  // As every host Sotto starts: the iPhone's offer is answered as a desktop's is.
  const compressed = await phone('permessage-deflate')
  expect(compressed.extensions).toBe('permessage-deflate; server_no_context_takeover; client_no_context_takeover')
  expect(compressed.frames.deflate).toBe(true)
  // A phone that offers nothing is answered with nothing.
  const offeredNothing = await phone()
  expect(offeredNothing.extensions).toBeUndefined()
  expect(offeredNothing.frames.deflate).toBe(false)
  await first.host.close()

  // Started with SOTTO_HOST_COMPRESS_PHONES=0: the offer goes unanswered.
  const second = await start(stand.tailscale, { compressPhones: false })
  await vi.waitFor(async () => expect((await second.read()).phase).toBe('on'))
  const plain = await phone('permessage-deflate')
  expect(plain.extensions).toBeUndefined()
  expect(plain.frames.deflate).toBe(false)
})

it('hands back Tailscale’s page for turning Serve on, for the desktop to open, rather than opening anything itself', async () => {
  const stand = standInTailscale({ ok: false, reason: 'not-enabled', enableUrl: 'https://login.tailscale.com/f/serve?node=forge1' })
  const { command, read } = await start(stand.tailscale)
  await command({ type: 'set-enabled', enabled: true })
  await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'failed', serve: { status: 'failed', reason: 'not-enabled', canOpenSetup: true } }))
  expect(await command({ type: 'open-serve-setup' })).toMatchObject({ url: 'https://login.tailscale.com/f/serve?node=forge1' })
  expect((await command({ type: 'show-code' })).error).toMatch(/^Turn on Let phones connect first/u)
})

it('carries a recorded desktop on the tailnet listener with phone access off, and refuses phones there, pairing included (ADR-0053)', async () => {
  const stand = standInTailscale()
  const { host, tailnet, pair, recordDesktop, admin } = await start(stand.tailscale, { startedBy: 'launch-script' })
  const desktop = await pair('Sotto desktop')
  await recordDesktop(desktop.clientId)
  const phone = await pair('Zach’s iPhone')

  // Off until a desktop turns it on, and then Serve carries the listener with phone access still off.
  expect(await tailnet()).toMatchObject({ enabled: false, state: { enabled: false, phase: 'off' } })
  expect(stand.calls).toEqual([])
  expect(await tailnet(true)).toMatchObject({ enabled: true, state: { enabled: false, phase: 'on', address: `https://${DNS}:8443` } })
  const port = stand.proxied()!
  expect(port).not.toBe(host.descriptor!.port)

  // Health lists every feature the listener offers, and where the tailnet reaches it; the host records the address too.
  const health = await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json() as { features: string[]; tailnetAddress?: string; startedBy?: string; name?: string }
  expect(health.features).toEqual(expect.arrayContaining(['provider-sign-in', 'client-updates']))
  expect(health).toMatchObject({ tailnetAddress: `https://${DNS}:8443`, startedBy: 'launch-script' })
  await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'host-listener.json'), 'utf8'))).toMatchObject({ tailnetAddress: `https://${DNS}:8443`, startedBy: 'launch-script' }))

  // The recorded desktop gets the full features, the host's address and its phone access in the row's words.
  const hello = await client(port, desktop.token).connect()
  expect(hello.features).toEqual(expect.arrayContaining(['provider-sign-in', 'client-updates']))
  expect(hello).toMatchObject({ clientId: desktop.clientId, tailnetAddress: `https://${DNS}:8443`, startedBy: 'launch-script', phoneAccess: { status: 'off', phones: 0 } })

  // A phone is refused a session, and nobody pairs here while phone access is off.
  const refused = await session(port, phone.token)
  expect(refused.status).toBe(403)
  // Named for the host as phones show it, saying the pairing is kept, since 403 is not 401's "pair again".
  expect(health.name).toBeTruthy()
  expect(await refused.json()).toMatchObject({ error: { code: 'forbidden', message: phonesOff(health.name) } })
  expect(phonesOff(health.name)).toContain(`Phone access is off on ${health.name}. Your pairing is kept.`)
  const { code } = (await admin('pairing-code', {})).body as { code: string }
  const pairing = await fetch(`http://127.0.0.1:${port}/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, code, name: 'Another phone' }) })
  expect(pairing.status).toBe(403)
  // The code was not spent: it still pairs where pairing is allowed.
  await expect(SocketHostService.pair(`http://127.0.0.1:${host.descriptor!.port}`, code, 'Another desktop')).resolves.toMatchObject({ hostId: host.descriptor!.hostId })
})

it('writes the descriptor again after a write failed, so the launch script learns the tailnet address without a restart', async () => {
  const stand = standInTailscale()
  const events: string[] = []
  const { tailnet, command } = await start(stand.tailscale, { log: event => events.push(event) })
  const path = join(root, 'host-listener.json')
  const saved = await readFile(path, 'utf8')
  // A descriptor that cannot be replaced, standing in for a full disk or a denied write, as Serve comes up.
  await rm(path); await mkdir(path)
  await tailnet(true)
  await vi.waitFor(() => expect(events).toContain('host-descriptor-write-failed'))
  await rm(path, { recursive: true }); await writeFile(path, saved)
  // The next change to phone access writes it, with the address: the failed write did not stop the ones after it.
  await command({ type: 'set-enabled', enabled: true })
  await vi.waitFor(async () => expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ tailnetAddress: `https://${DNS}:8443` }))
})

it('treats a client paired from the host’s own pairing code and recorded nowhere as a phone, until the launch script records it', async () => {
  const stand = standInTailscale()
  const { command, read, pair, recordDesktop } = await start(stand.tailscale)
  await command({ type: 'set-enabled', enabled: true })
  await vi.waitFor(async () => expect((await read()).phase).toBe('on'))
  const port = stand.proxied()!
  const unknown = await pair('Sotto desktop')

  // In neither file: a phone, offered today's list and told nothing a desktop is told.
  const asPhone = await client(port, unknown.token).connect()
  expect(asPhone.features).not.toContain('provider-sign-in')
  expect(asPhone.features).not.toContain('client-updates')
  expect(asPhone.features).toContain('detail-delta')
  expect(asPhone.phoneAccess).toBeUndefined()
  // And it is no phone the Phones dialog lists either.
  expect((await read()).phones).toEqual([])

  // Its next SSH connect records it, and its next session on the tailnet is a desktop's.
  await recordDesktop(unknown.clientId)
  const asDesktop = await client(port, unknown.token).connect()
  expect(asDesktop.features).toEqual(expect.arrayContaining(['provider-sign-in', 'client-updates']))
  expect(asDesktop.phoneAccess).toEqual({ status: 'on', phones: 0 })
})

it('counts nobody as a desktop when the record of desktops cannot be read', async () => {
  const stand = standInTailscale()
  const { tailnet, pair, recordDesktop } = await start(stand.tailscale)
  const desktop = await pair('Sotto desktop')
  await recordDesktop(desktop.clientId)
  await tailnet(true)
  const port = stand.proxied()!
  expect((await session(port, desktop.token)).status).toBe(200)
  await writeFile(join(root, 'desktop-clients.json'), '{ not json')
  expect((await session(port, desktop.token)).status).toBe(403)
})

it('drops a connected phone when phone access turns off and keeps the desktop beside it connected', async () => {
  const stand = standInTailscale()
  const { command, read, tailnet, pair, recordDesktop } = await start(stand.tailscale)
  const desktop = await pair('Sotto desktop')
  await recordDesktop(desktop.clientId)
  await tailnet(true)
  await command({ type: 'set-enabled', enabled: true })
  const { state: shown } = await command({ type: 'show-code' })
  const port = stand.proxied()!
  const phone = await SocketHostService.pair(`http://127.0.0.1:${port}`, shown.code!.code, 'Zach’s iPhone')
  const changes: boolean[] = []
  const phoneService = new SocketHostService({ url: `http://127.0.0.1:${port}`, token: phone.token, catchUpEvents: false, onConnectionChange: connected => changes.push(connected) })
  opened.push(phoneService)
  await phoneService.connect()
  const desktopChanges: boolean[] = []
  const desktopService = new SocketHostService({ url: `http://127.0.0.1:${port}`, token: desktop.token, catchUpEvents: false, onConnectionChange: connected => desktopChanges.push(connected) })
  opened.push(desktopService)
  await desktopService.connect()
  await vi.waitFor(async () => expect((await read()).phones).toMatchObject([{ clientId: phone.clientId, connected: true }]))

  await command({ type: 'set-enabled', enabled: false })
  await vi.waitFor(() => expect(changes).toEqual([true, false]))
  // Serve stays for the desktop, whose socket is untouched, and phones are shown no code.
  expect(stand.proxied()).toBe(port)
  expect(desktopChanges).toEqual([true])
  expect((await command({ type: 'show-code' })).error).toMatch(/^Turn on Let phones connect first/u)
})

it('turns tailnet connections off itself when the last desktop is revoked, so Forget leaves no Serve setting behind', async () => {
  const stand = standInTailscale()
  const { tailnet, pair, recordDesktop, admin } = await start(stand.tailscale)
  const first = await pair('Sotto desktop')
  const second = await pair('Studio desktop')
  await recordDesktop(first.clientId)
  await recordDesktop(second.clientId)
  await tailnet(true)
  expect(stand.proxied()).toBeDefined()

  // Another desktop is still paired, so the host keeps carrying it.
  expect((await admin('revoke-client', { clientId: first.clientId })).body).toMatchObject({ revoked: true })
  await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, 'desktop-clients.json'), 'utf8'))).toEqual([second.clientId]))
  expect(await tailnet()).toMatchObject({ enabled: true })
  expect(stand.proxied()).toBeDefined()

  // The last one forgets itself on the tailnet listener; with phone access off, Serve goes with the setting.
  const port = stand.proxied()!
  expect((await fetch(`http://127.0.0.1:${port}/v1/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${second.token}` } })).status).toBe(200)
  await vi.waitFor(async () => expect(await tailnet()).toMatchObject({ enabled: false, state: { phase: 'off' } }))
  expect(stand.proxied()).toBeUndefined()
})

it('keeps the tailnet listener up for phones when the last desktop is revoked with phone access on', async () => {
  const stand = standInTailscale()
  const { command, read, tailnet, pair, recordDesktop, admin } = await start(stand.tailscale)
  const desktop = await pair('Sotto desktop')
  await recordDesktop(desktop.clientId)
  await tailnet(true)
  await command({ type: 'set-enabled', enabled: true })
  await admin('revoke-client', { clientId: desktop.clientId })
  await vi.waitFor(async () => expect(await tailnet()).toMatchObject({ enabled: false }))
  expect(await read()).toMatchObject({ enabled: true, phase: 'on' })
  expect(stand.proxied()).toBeDefined()
})

it('keeps a desktop’s observed threads apart on the host’s two listeners, and answers its retried command from one receipt across them', async () => {
  const stand = standInTailscale()
  const { host, tailnet, pair, recordDesktop } = await start(stand.tailscale)
  const desktop = await pair('Sotto desktop')
  await recordDesktop(desktop.clientId)
  await tailnet(true)
  const command = vi.spyOn(host.service, 'command')
  const session = host.pairing.signSession(desktop.clientId)
  const overSsh = await rawPeer(host.descriptor!.port, session)
  const overTailnet = await rawPeer(stand.proxied()!, session)
  try {
    await overSsh.call('observe-ssh', { op: 'observe', threadIds: ['thread-over-ssh'] })
    await overTailnet.call('observe-tailnet', { op: 'observe', threadIds: ['thread-over-tailnet'] })
    const keys = command.mock.calls.filter(([input]) => input.type === 'observe-threads').map(([, client]) => client.clientId)
    expect(new Set(keys).size).toBe(2)

    const interrupt = { op: 'command', command: { type: 'interrupt', threadId: 'missing' } }
    await overSsh.call('moved-command', interrupt)
    await overTailnet.call('moved-command', interrupt)
    expect(command.mock.calls.filter(([input]) => input.type === 'interrupt')).toHaveLength(1)
  } finally { overSsh.frames.close(); overTailnet.frames.close(); command.mockRestore() }
})

it('puts Serve back for desktops when it starts again with tailnet connections on and phone access off', async () => {
  const stand = standInTailscale()
  const first = await start(stand.tailscale)
  await first.tailnet(true)
  const port = stand.proxied()
  await first.host.close()
  expect(stand.proxied()).toBeUndefined()
  const second = await start(stand.tailscale)
  await vi.waitFor(async () => expect(await second.tailnet()).toMatchObject({ enabled: true, state: { enabled: false, phase: 'on' } }))
  expect(stand.proxied()).toBe(port)
})

it('leaves tailnet connections on when a client that is no desktop is revoked, with no desktop recorded yet', async () => {
  const stand = standInTailscale()
  const { command, tailnet, admin } = await start(stand.tailscale)
  await tailnet(true)
  await command({ type: 'set-enabled', enabled: true })
  const { state: shown } = await command({ type: 'show-code' })
  const phone = await SocketHostService.pair(`http://127.0.0.1:${stand.proxied()!}`, shown.code!.code, 'Zach’s iPhone')
  expect((await fetch(`http://127.0.0.1:${stand.proxied()!}/v1/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${phone.token}` } })).status).toBe(200)
  await admin('revoke-client', { clientId: 'never-paired' })
  expect(await tailnet()).toMatchObject({ enabled: true })
})
