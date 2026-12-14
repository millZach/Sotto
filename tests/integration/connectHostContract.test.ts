// @vitest-environment node
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { SocketFrames } from '../../src/host/socketFrames'
import { desktopWindowClient } from '../../src/main/agents/hostService'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { startConnectListener } from '../../src/main/connect/connectListener'
import { makeConnectKey } from '../../src/main/connect/keys'
import { readConnectLink } from '../../src/main/connect/link'
import { x25519KeyPair } from '../../src/main/connect/noise'
import { publicProviderEntityId } from '../../src/shared/agents'
import { hostPairingSchema } from '../../src/shared/hostProtocol'
import type { HostServiceFixture } from '../fixtures/adapterFixture'
import { codexFixture, codexFixtureSkips } from '../fixtures/codexFixture'
import { startFixtureHeadlessHost } from '../fixtures/desktopHostStack'
import { fakeConnectRelay, GUID, openPhone } from '../fixtures/fakeConnectRelay'
import { describeHostServiceContract } from './hostServiceContract'

/** Give the existing contract client its HTTP and WebSocket interface on the phone side of the relay. */
async function phoneEndpoint(phone: Awaited<ReturnType<typeof openPhone>>) {
  const server = createServer((request, response) => {
    const answer = request.url === '/v1/health' ? phone.call('health')
      : phone.call('session', { token: request.headers.authorization?.slice('Bearer '.length) ?? '' })
    void answer.then(body => response.end(body), () => response.destroy())
  })
  let frames: SocketFrames | undefined
  server.on('upgrade', (request, stream, head) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + GUID).digest('base64')
    stream.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    const send = phone.socket(1, message => frames?.sendText(message.toString('utf8')))
    frames = new SocketFrames(stream, false, send)
    frames.feed(head)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The test phone did not start.')
  return {
    url: 'http://127.0.0.1:' + address.port,
    async close() {
      frames?.close()
      phone.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

async function fixture(native: Awaited<ReturnType<typeof codexFixture>>): Promise<HostServiceFixture> {
  const { root, driver } = native
  const host = await startFixtureHeadlessHost({ dataDirectory: root, port: 0, providers: { codex: native.host } })
  await host.service.command({ type: 'configure', patch: { enabledProviders: ['codex'], provider: 'codex' } }, desktopWindowClient('host-contract'))
  const relay = await fakeConnectRelay()
  const changes = new EventEmitter()
  const allowed = new Set<string>()
  const listener = await startConnectListener({
    service: host.service, pairing: host.pairing, key: makeConnectKey(), relayAddress: relay.relayAddress,
    webSocket: relay.webSocket, onStatus: status => changes.emit(status.state),
    phonesAdmitted: () => true, onTailnet: () => false, mayAnswer: client => allowed.has(client.clientId),
  })
  await once(changes, 'attached')
  const link = readConnectLink(listener.mintLink().link)
  const key = x25519KeyPair()
  const first = await openPhone(relay, 1, key, link.handshakeKey, link)
  const paired = hostPairingSchema.parse(JSON.parse((await first.call('pair', { code: link.code, name: 'host-contract' })).toString('utf8')))
  first.close()

  // Only the host's separate administrative connection can grant the permission the answer cases need.
  const local = JSON.parse(await readFile(join(root, 'host-listener.json'), 'utf8')) as { port: number; adminToken: string }
  const grant = await fetch('http://127.0.0.1:' + local.port + '/v1/admin/allow-answers', {
    method: 'POST', headers: { Authorization: 'Bearer ' + local.adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: paired.clientId }),
  })
  if (!grant.ok) throw new Error('The test host could not grant answer permission.')
  allowed.add(paired.clientId)
  const endpoint = await phoneEndpoint(await openPhone(relay, 2, key, link.handshakeKey))
  const client = new SocketHostService({ url: endpoint.url, token: paired.token, expectedHostId: paired.hostId })
  await client.connect()

  async function binding(id: string) {
    const saved = JSON.parse(await readFile(join(root, 'threads.json'), 'utf8')) as { bindings: { threadId: string; sessionId: string }[] }
    return saved.bindings.find(item => item.threadId === id)?.sessionId
  }
  async function session(id: string) {
    const bound = await binding(id)
    if (!bound) throw new Error('The test thread has no provider session.')
    return bound
  }
  async function stop() {
    await client.close()
    await endpoint.close()
    await listener.close()
    await relay.close()
    await host.close()
  }
  return {
    service: client, client: { clientId: paired.clientId, user: 'host-contract', transport: 'socket' },
    provider: 'codex', root, modelId: publicProviderEntityId('codex', 'model', native.modelId),
    nativeStarted: async id => (await binding(id)) !== undefined,
    sessions: {
      starts: async id => native.sessions.starts(await session(id)),
      stopped: async id => native.sessions.stopped(await session(id)),
    },
    driver: {
      typeInProvider: async (id, text) => driver.typeInProvider(await session(id), text),
      completeTurn: async (id, text) => driver.completeTurn(await session(id), text),
      raiseQuestion: async (id, text) => driver.raiseQuestion(await session(id), text),
      raisePermission: async (id, text) => driver.raisePermission(await session(id), text),
      delayNextAck: driver.delayNextAck, requests: driver.requests,
      restart: async () => { await stop(); return fixture(await driver.restart()) },
    },
    cleanup: async () => { await stop(); await native.cleanup() },
  }
}

describeHostServiceContract('Codex over Sotto Connect', async session =>
  fixture(await codexFixture(undefined, false, undefined, session)), codexFixtureSkips, 'phone')
