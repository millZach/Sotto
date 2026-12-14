import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { attachMessage, relayIdOf } from '../../src/main/connect/keys'
import { FROM_COMPUTER, PROOF_LENGTH, TO_COMPUTER } from '../../src/main/connect/relayClient'

const ORIGIN = 'https://relay.example'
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

function provesAttach(path: string | undefined, challenge: Buffer, proof: Buffer): boolean {
  if (proof[0] !== FROM_COMPUTER.proof || proof.length !== PROOF_LENGTH) return false
  const signing = proof.subarray(1, 33)
  const id = relayIdOf(signing)
  if (path !== '/v1/relay/' + id.toString('base64url') + '/computer') return false
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: signing.toString('base64url') } })
  return verify(null, attachMessage(ORIGIN, id, challenge), key, proof.subarray(33))
}

export async function fakeConnectRelay() {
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
        if (!provesAttach(request.url, challenge, body)) throw new Error('The attach proof did not verify.')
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
    relayAddress: ORIGIN,
    webSocket(url: string) {
      const target = new URL(url)
      if (target.origin !== 'wss://relay.example') throw new Error('Unexpected relay origin.')
      return new WebSocket('ws://127.0.0.1:' + address.port + target.pathname)
    },
    received,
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
