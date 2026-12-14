// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'

import { PairedClients } from '../../../../src/main/agents/pairing'
import { CONNECT_PATTERN, connectSessions, readConnectFirstMessage } from '../../../../src/main/connect/connectSession'
import { connectPublicKey, makeConnectKey } from '../../../../src/main/connect/keys'
import { LINK_ID_LENGTH, readConnectLink, type ConnectLink } from '../../../../src/main/connect/link'
import { Handshake, NoiseError, x25519KeyPair, x25519PublicKey } from '../../../../src/main/connect/noise'
import { RecordError, RecordReader, RecordWriter } from '../../../../src/main/connect/records'
import type { HostPairing, HostSession } from '../../../../src/shared/hostProtocol'
import { fixedEphemeral } from '../../../fixtures/connect/fixedEphemeral'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'sotto-connect-session-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const pairing = new PairedClients(directory)
  await pairing.load()
  const key = makeConnectKey(), phone = x25519KeyPair()
  const hostId = randomUUID()
  const computer = connectSessions({
    key, pairing, relayAddress: 'https://relay.example',
    health: () => ({ v: 1, hostId, pid: process.pid, port: 1234, sottoVersion: '0.1.43', features: [], status: 'ready' }),
  })
  const mint = () => readConnectLink(computer.mintLink().link)

  function start(link?: ConnectLink, identity = phone) {
    const sent: Buffer[] = []
    const admit = vi.fn()
    const connection = computer.open({ send: record => sent.push(record), admit, onFrame: vi.fn() })
    const prologue = link ? Buffer.concat([Buffer.of(CONNECT_PATTERN.IKpsk2), link.linkId]) : Buffer.of(CONNECT_PATTERN.IK)
    const initiator = new Handshake({
      pattern: link ? 'IKpsk2' : 'IK', initiator: true, prologue, staticPrivateKey: identity.privateKey,
      remoteStaticKey: link?.handshakeKey ?? connectPublicKey(key).handshakePublicKey,
      ...(link ? { psk: link.secret } : {}),
    })
    const first = Buffer.concat([prologue, initiator.writeMessage()])
    async function finish() {
      await connection.receive(first)
      initiator.readMessage(sent.shift()!)
      const transport = initiator.split()
      const writer = new RecordWriter(transport.send, 'phone')
      const reader = new RecordReader(transport.receive, 'computer')
      function reply<T>(): T {
        return JSON.parse(reader.read(sent.shift()!)!.message.toString('utf8')) as T
      }
      return { connection, admit, writer, reply }
    }
    return { first, connection, finish }
  }

  async function pair(link = mint()) {
    const { connection, writer, reply, admit } = await start(link).finish()
    expect(admit).not.toHaveBeenCalled()
    const request = Buffer.from(JSON.stringify({ call: 'pair', code: link.code, name: 'Phone' }))
    await connection.receive(writer.write(0, request, 'pair')[0]!)
    expect(admit).toHaveBeenCalledOnce()
    const result = reply<HostPairing>()
    connection.close()
    return result
  }

  return { directory, pairing, phone, mint, start, pair }
}

it('pairs by Connect link and keeps the phone key with the token hash', async () => {
  const { directory, phone, pair } = await fixture()
  const { clientId, token } = await pair()
  const saved = new PairedClients(directory)
  await saved.load()
  expect(saved.verifyToken(token)).toBe(clientId)
  expect(saved.hasConnectKey(phone.publicKey.toString('base64url'), clientId)).toBe(true)
})

it('never reaches pair with the wrong secret or a different computer key', async () => {
  const { pairing, mint, start } = await fixture()
  const redeem = vi.spyOn(pairing, 'redeem')
  const link = mint()
  const wrongSecret = start({ ...link, secret: randomBytes(32) })
  await expect(wrongSecret.finish()).rejects.toThrow(NoiseError)
  // The phone cannot open message 2. Send garbage in place of its first sealed record.
  await expect(wrongSecret.connection.receive(randomBytes(32))).rejects.toThrow(RecordError)
  await expect(start(link).finish()).rejects.toThrow('link is not available')
  const wrongComputer = start({ ...mint(), handshakeKey: x25519KeyPair().publicKey })
  await expect(wrongComputer.finish()).rejects.toThrow(NoiseError)
  expect(redeem.mock.calls.length).toBe(0)
})

it('spends the live link when the handshake naming it fails', async () => {
  const { mint, start } = await fixture()
  const link = mint()
  const { first, connection } = start(link)
  first[first.length - 1]! ^= 1
  await expect(connection.receive(first)).rejects.toThrow(NoiseError)
  await expect(start(link).finish()).rejects.toThrow('link is not available')
})

it('leaves the live link usable after an unknown link ID', async () => {
  const { mint, start, pair, pairing } = await fixture()
  const link = mint()
  await expect(start({ ...link, linkId: randomBytes(LINK_ID_LENGTH) }).finish()).rejects.toThrow('link is not available')
  const paired = await pair(link)
  expect(pairing.verifyToken(paired.token)).toBe(paired.clientId)
})

it('opens an IK session for a returning phone and refuses an unknown phone key', async () => {
  const { pair, start, pairing } = await fixture()
  const { clientId, token } = await pair()
  const { connection, writer, reply, admit } = await start().finish()
  expect(admit).not.toHaveBeenCalled()
  const request = Buffer.from(JSON.stringify({ call: 'session', token }))
  await connection.receive(writer.write(0, request, 'session')[0]!)
  expect(admit).toHaveBeenCalledOnce()
  expect(pairing.verifySession(reply<HostSession>().session)).toBe(clientId)
  connection.close()
  await expect(start(undefined, x25519KeyPair()).finish()).rejects.toThrow(NoiseError)
})

it('forgets both the phone key and its token on Remove', async () => {
  const { pair, pairing, phone } = await fixture()
  const { clientId, token } = await pair()
  await pairing.revoke(clientId)
  expect(pairing.verifyToken(token)).toBeUndefined()
  expect(pairing.hasConnectKey(phone.publicKey.toString('base64url'))).toBe(false)
})

it('only lets a live session set its own push registration and keeps its counter across a restart and renewal', async () => {
  const { directory, pair, start, pairing } = await fixture()
  const { clientId, token } = await pair()
  const push = {
    token: randomBytes(32).toString('hex'), grant: `${Math.floor(Date.now() / 1000) + 3600}.${randomBytes(32).toString('base64url')}`,
    alertKey: randomBytes(32).toString('base64url'), needsYou: true, finished: false, failed: false,
  }
  const request = Buffer.from(JSON.stringify({ call: 'push', push }))
  const early = await start().finish()
  await expect(early.connection.receive(early.writer.write(0, request, 'push')[0]!)).rejects.toThrow('session')
  const { writer, connection, reply } = await start().finish()
  await connection.receive(writer.write(0, Buffer.from(JSON.stringify({ call: 'session', token })), 'session')[0]!)
  reply()
  await connection.receive(writer.write(0, request, 'push')[0]!)
  expect(reply()).toMatchObject({ enabled: true })
  expect(pairing.list()[0]).not.toHaveProperty('push')
  expect(await pairing.nextPushCounter(clientId, pairing.pushClients()[0]!.push)).toBe(1)
  const saved = new PairedClients(directory)
  await saved.load()
  const stored = saved.pushClients()[0]!
  expect(stored.clientId).toBe(clientId)
  expect(stored.push.token === push.token && stored.push.grant === push.grant && stored.push.alertKey === push.alertKey).toBe(true)
  await saved.setPush(clientId, push)
  expect(await saved.nextPushCounter(clientId, push)).toBe(2)
  await saved.revoke(clientId)
  expect(saved.pushClients().length).toBe(0)
})

it('refuses a deflated pair call', async () => {
  const { mint, start } = await fixture()
  const link = mint()
  const { writer, connection } = await start(link).finish()
  const request = Buffer.from(JSON.stringify({ call: 'pair', code: link.code, name: 'a'.repeat(128) }))
  // Lie to the writer so it compresses a call it would otherwise keep plain.
  await expect(connection.receive(writer.write(0, request, 'health')[0]!)).rejects.toThrow('compressed')
})

it('refuses a stream 0 call over 8 KiB', async () => {
  const { mint, start } = await fixture()
  const link = mint()
  const { writer, connection } = await start(link).finish()
  const request = JSON.stringify({ call: 'pair', code: link.code, name: 'Phone' }).padEnd(8193)
  await expect(connection.receive(writer.write(0, Buffer.from(request), 'pair')[0]!)).rejects.toThrow('8 KiB')
})

it('writes and opens the shared prefixed first message byte for byte', () => {
  const vector = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/first-message.json'), 'utf8'))
  const hex = (value: string) => Buffer.from(value, 'hex')
  const prefix = Buffer.concat([Buffer.of(CONNECT_PATTERN.IKpsk2), hex(vector.link_id)])
  const phone = fixedEphemeral({
    pattern: 'IKpsk2', initiator: true, prologue: prefix, staticPrivateKey: hex(vector.phone_static),
    remoteStaticKey: hex(vector.computer_public), psk: hex(vector.secret),
  }, hex(vector.phone_ephemeral))
  const frame = Buffer.concat([prefix, phone.writeMessage()])
  expect(frame.equals(hex(vector.frame))).toBe(true)
  const { pattern, prologue, linkId, message } = readConnectFirstMessage(frame)
  expect(pattern).toBe('IKpsk2')
  expect(prologue.equals(hex(vector.prefix))).toBe(true)
  expect(linkId?.equals(hex(vector.link_id))).toBe(true)
  expect(message.equals(hex(vector.message_1))).toBe(true)
  const computer = new Handshake({
    pattern, initiator: false, prologue, staticPrivateKey: hex(vector.computer_static), psk: hex(vector.secret),
    authorize: remote => remote.equals(x25519PublicKey(hex(vector.phone_static))),
  })
  expect(computer.readMessage(message)).toHaveLength(0)
  phone.readMessage(computer.writeMessage())
  expect(phone.finished).toBe(true)
})
