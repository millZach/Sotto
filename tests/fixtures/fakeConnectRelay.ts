import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { attachMessage, relayIdOf } from '../../src/main/connect/keys'

const ORIGIN = 'https://relay.example'
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// SocketFrames accepts text only. These exchanges need only short, unfragmented RFC 6455 frames.
function frame(opcode: number, body: Buffer): Buffer {
  if (body.length > 125) throw new Error('The fake relay only sends short frames.')
  return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body])
}

function receive(socket: Duplex, message: (body: Buffer) => void): void {
  let pending = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 6) {
      const length = pending[1]! & 0x7f
      if (length > 125 || !(pending[1]! & 0x80)) throw new Error('Expected a short masked frame.')
      if (pending.length < 6 + length) return
      const opcode = pending[0]! & 0x0f
      const body = pending.subarray(6, 6 + length)
      for (let i = 0; i < length; i++) body[i] = body[i]! ^ pending[2 + i % 4]!
      pending = pending.subarray(6 + length)
      if (opcode === 8) { socket.end(frame(8, body)); return }
      if (opcode !== 2) throw new Error('Expected a binary message.')
      message(body)
    }
  })
}

function provesAttach(path: string | undefined, challenge: Buffer, proof: Buffer): boolean {
  if (proof[0] !== 0x80 || proof.length !== 97) return false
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
    socket.write(frame(2, Buffer.concat([Buffer.from([0x00]), challenge])))
    receive(socket, body => {
      if (socket !== computer) {
        if (!provesAttach(request.url, challenge, body)) throw new Error('The attach proof did not verify.')
        received.push({ kind: 0x80 })
        computer = socket
        socket.write(frame(2, Buffer.from([0x01])))
      } else {
        received.push({ kind: body[0]!, connection: body.readUInt32BE(1) })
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
    openPhone(connection: number) { phone(0x02, connection) },
    phoneRecord(connection: number, record: Uint8Array) { phone(0x03, connection, record) },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
