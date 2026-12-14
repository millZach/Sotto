import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { CONNECT_PATTERN } from '../../src/main/connect/connectSession'
import { attachMessage, relayIdOf } from '../../src/main/connect/keys'
import type { ConnectLink } from '../../src/main/connect/link'
import { Handshake, x25519KeyPair, type X25519KeyPair } from '../../src/main/connect/noise'
import { RecordReader, RecordWriter, type ControlCall } from '../../src/main/connect/records'
import { FROM_COMPUTER, PROOF_LENGTH, TO_COMPUTER } from '../../src/main/connect/relayClient'
import { hostPairingSchema } from '../../src/shared/hostProtocol'

export const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// src/host/socketFrames.ts accepts text only. The relay carries unfragmented binary RFC 6455 frames.
const FIN = 1 << 7
const MASKED = 1 << 7

function frame(opcode: number, body: Buffer): Buffer {
  const header = Buffer.alloc(body.length < 126 ? 2 : body.length <= 0xffff ? 4 : 10)
  header[0] = FIN | opcode
  header[1] = header.length === 2 ? body.length : header.length === 4 ? 126 : 127
  if (header.length === 4) header.writeUInt16BE(body.length, 2)
  if (header.length === 10) header.writeBigUInt64BE(BigInt(body.length), 2)
  return Buffer.concat([header, body])
}

function receive(socket: Duplex, message: (body: Buffer) => void): void {
  let pending = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 6) {
      if (!(pending[1]! & MASKED)) throw new Error('Expected a masked frame.')
      const size = pending[1]! & 0x7f
      const mask = size === 127 ? 10 : size === 126 ? 4 : 2
      if (pending.length < mask + 4) return
      const length = size === 127 ? Number(pending.readBigUInt64BE(2)) : size === 126 ? pending.readUInt16BE(2) : size
      const end = mask + 4 + length
      if (pending.length < end) return
      const opcode = pending[0]! & 0x0f
      const body = pending.subarray(mask + 4, end)
      for (let i = 0; i < length; i++) body[i] = body[i]! ^ pending[mask + i % 4]!
      pending = pending.subarray(end)
      if (opcode === 8) { socket.end(frame(8, body)); return }
      if (opcode !== 2) throw new Error('Expected a binary message.')
      message(body)
    }
  })
}

function provesAttach(origin: string, path: string | undefined, challenge: Buffer, proof: Buffer): boolean {
  if (proof[0] !== FROM_COMPUTER.proof || proof.length !== PROOF_LENGTH) return false
  const signing = proof.subarray(1, 33)
  const id = relayIdOf(signing)
  if (path !== '/v1/relay/' + id.toString('base64url') + '/computer') return false
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: signing.toString('base64url') } })
  return verify(null, attachMessage(origin, id, challenge), key, proof.subarray(33))
}

export async function fakeConnectRelay(relayAddress = 'https://relay.example') {
  const server = createServer()
  const sockets = new Set<Duplex>()
  const received: { kind: number; connection?: number }[] = []
  const phones = new Map<number, (record: Buffer) => void>()
  let refusal: Buffer | undefined
  let computer: Duplex | undefined
  server.on('upgrade', (request, socket) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => socket.destroy())
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + GUID).digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    if (refusal) {
      socket.end(refusal)
      refusal = undefined
      return
    }
    const challenge = randomBytes(32)
    socket.write(frame(2, Buffer.concat([Buffer.from([TO_COMPUTER.challenge]), challenge])))
    receive(socket, body => {
      if (socket !== computer) {
        if (!provesAttach(relayAddress, request.url, challenge, body)) throw new Error('The attach proof did not verify.')
        received.push({ kind: FROM_COMPUTER.proof })
        computer = socket
        socket.write(frame(2, Buffer.from([TO_COMPUTER.attached])))
      } else {
        const kind = body[0]!, connection = body.readUInt32BE(1)
        received.push({ kind, connection })
        if (kind === FROM_COMPUTER.record) phones.get(connection)?.(body.subarray(5))
        if (kind === FROM_COMPUTER.close) phones.delete(connection)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The fake relay did not start.')

  function phone(kind: number, connection: number, record?: Uint8Array): void {
    if (!computer) throw new Error('No computer attached.')
    const body = Buffer.alloc(5 + (record?.length ?? 0))
    body[0] = kind
    body.writeUInt32BE(connection, 1)
    if (record) body.set(record, 5)
    computer.write(frame(2, body))
  }

  return {
    relayAddress,
    webSocket(url: string) {
      const target = new URL(url)
      if (target.origin !== relayAddress.replace(/^https:/, 'wss:')) throw new Error('Unexpected relay origin.')
      return new WebSocket('ws://127.0.0.1:' + address.port + target.pathname)
    },
    received,
    get connections() { return sockets.size },
    get disconnected() { return sockets.size === 0 },
    refuseNext(code: number, reason: string) {
      const body = Buffer.alloc(2 + Buffer.byteLength(reason))
      body.writeUInt16BE(code)
      body.write(reason, 2)
      refusal = frame(8, body)
    },
    drop() { computer?.destroy() },
    openPhone(connection: number, receive?: (record: Buffer) => void) {
      if (receive) phones.set(connection, receive)
      phone(TO_COMPUTER.phoneOpened, connection)
    },
    phoneRecord(connection: number, record: Uint8Array) { phone(TO_COMPUTER.phoneRecord, connection, record) },
    phoneClosed(connection: number) { phones.delete(connection); phone(TO_COMPUTER.phoneClosed, connection) },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

type Relay = Awaited<ReturnType<typeof fakeConnectRelay>>

export function pushRegistration() {
  return {
    token: randomBytes(32).toString('hex'), grant: `${Math.floor(Date.now() / 1000) + 3600}.${randomBytes(32).toString('base64url')}`,
    alertKey: randomBytes(32).toString('base64url'), needsYou: true, finished: false, failed: false,
  }
}

export async function registerPushPhone(relay: Relay, link: ConnectLink) {
  const key = x25519KeyPair()
  const phone = await openPhone(relay, 1, key, link.handshakeKey, link)
  const paired = hostPairingSchema.parse(JSON.parse((await phone.call('pair', { code: link.code, name: 'Phone' })).toString()))
  await phone.call('session', { token: paired.token })
  const push = pushRegistration()
  await phone.call('push', { push })
  return { push, phone, paired, key }
}

/** The phone end of one relay connection. Only pairing gets the link ID and secret. */
export async function openPhone(relay: Relay, connection: number, key: X25519KeyPair, computer: Buffer, link?: ConnectLink) {
  const prologue = link ? Buffer.concat([Buffer.of(CONNECT_PATTERN.IKpsk2), link.linkId]) : Buffer.of(CONNECT_PATTERN.IK)
  const handshake = new Handshake({
    pattern: link ? 'IKpsk2' : 'IK', initiator: true, staticPrivateKey: key.privateKey, remoteStaticKey: computer,
    prologue, ...(link ? { psk: link.secret } : {}),
  })
  const incoming = new EventEmitter()
  relay.openPhone(connection, record => incoming.emit('record', record))
  const second = once(incoming, 'record')
  relay.phoneRecord(connection, Buffer.concat([prologue, handshake.writeMessage()]))
  handshake.readMessage((await second)[0])
  const transport = handshake.split()
  const reader = new RecordReader(transport.receive, 'computer')
  const writer = new RecordWriter(transport.send, 'phone')
  incoming.on('record', (record: Buffer) => {
    const message = reader.read(record)
    if (message) incoming.emit(String(message.stream), message.message)
  })
  function send(stream: number, text: string, call?: ControlCall) {
    for (const record of writer.write(stream, Buffer.from(text), call)) relay.phoneRecord(connection, record)
  }
  return {
    async call(call: ControlCall, fields: Record<string, unknown> = {}): Promise<Buffer> {
      const answer = once(incoming, '0')
      send(0, JSON.stringify({ call, ...fields }), call)
      return (await answer)[0]
    },
    socket(stream: number, receive: (message: Buffer) => void) {
      incoming.on(String(stream), receive)
      return (text: string) => send(stream, text)
    },
    close() { relay.phoneClosed(connection); reader.finish() },
  }
}
