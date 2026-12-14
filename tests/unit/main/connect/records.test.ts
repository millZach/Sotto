// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { CipherState, x25519PublicKey, type Receiver } from '../../../../src/main/connect/noise'
import { fixedEphemeral } from '../../../fixtures/connect/fixedEphemeral'
import { hostRequestSchema, hostResponseSchema, hostStartHandoverSchema } from '../../../../src/shared/hostProtocol'
import { MAX_RECORD_BODY, MAX_RECORD_MESSAGE, RecordError, RecordReader, RecordWriter, mayDeflate, type ConnectEnd, type ControlCall } from '../../../../src/main/connect/records'

interface Transcript {
  phone_static: string
  phone_ephemeral: string
  computer_static: string
  computer_ephemeral: string
  handshake: [string, string]
  handshake_hash: string
  exchange: { from: ConnectEnd; stream: number; call?: ControlCall; parts: { text: string; repeat?: number }[]; records: string[] }[]
}

const transcript = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/records-transcript.json'), 'utf8')) as Transcript
const hex = (value: string) => Buffer.from(value, 'hex')
const messageOf = (item: Transcript['exchange'][number]) => Buffer.from(item.parts.map(part => part.text.repeat(part.repeat ?? 1)).join(''))

/** The transcript's handshake, run again from its fixed keys. */
function fixedHandshake() {
  const phone = fixedEphemeral({
    pattern: 'IK', initiator: true, staticPrivateKey: hex(transcript.phone_static), remoteStaticKey: x25519PublicKey(hex(transcript.computer_static)),
  }, hex(transcript.phone_ephemeral))
  const computer = fixedEphemeral({
    pattern: 'IK', initiator: false, staticPrivateKey: hex(transcript.computer_static), authorize: remote => remote.equals(x25519PublicKey(hex(transcript.phone_static))),
  }, hex(transcript.computer_ephemeral))
  const one = phone.writeMessage()
  computer.readMessage(one)
  const two = computer.writeMessage()
  phone.readMessage(two)
  return { one, two, phone: phone.split(), computer: computer.split() }
}

/** What opens records each end wrote: the other end's receiving side. */
function openers(ends: ReturnType<typeof fixedHandshake>): Record<ConnectEnd, Receiver> {
  return { phone: ends.computer.receive, computer: ends.phone.receive }
}

const isDeflated = (plain: Buffer) => (plain[0]! & 0x02) !== 0

describe('the records transcript', () => {
  it('runs the same handshake', () => {
    const { one, two, phone } = fixedHandshake()
    expect([one.toString('hex'), two.toString('hex')]).toEqual(transcript.handshake)
    expect(phone.handshakeHash.toString('hex')).toBe(transcript.handshake_hash)
  })

  it('carries host protocol version 1 messages on its socket stream', () => {
    const socket = transcript.exchange.filter(item => item.stream !== 0).map(item => ({ from: item.from, value: JSON.parse(messageOf(item).toString()) as unknown }))
    expect(socket.map(item => item.from)).toEqual(['phone', 'phone', 'computer', 'phone'])
    for (const item of socket.filter(one => one.from === 'phone')) expect(hostRequestSchema.safeParse(item.value).success).toBe(true)
    const answer = hostResponseSchema.parse(socket.find(one => one.from === 'computer')!.value)
    expect(answer.ok && hostStartHandoverSchema.safeParse(answer.result).success).toBe(true)
  })

  /** Reads one message's records, which only the last may finish. */
  function readAll(reader: RecordReader, records: Buffer[]) {
    const read = records.map(record => reader.read(record))
    expect(read.slice(0, -1)).toEqual(read.slice(0, -1).map(() => null))
    return read.at(-1)
  }

  it('opens the stored records to each message', () => {
    const ends = fixedHandshake()
    const readers = { phone: new RecordReader(ends.computer.receive, 'phone'), computer: new RecordReader(ends.phone.receive, 'computer') }
    for (const item of transcript.exchange) {
      expect(readAll(readers[item.from], item.records.map(hex))).toMatchObject({ stream: item.stream, message: messageOf(item) })
    }
  })

  it('writes the same records, the deflated ones opening to the same message', () => {
    const ends = fixedHandshake(), ours = fixedHandshake(), stored = openers(fixedHandshake())
    const writers = { phone: new RecordWriter(ends.phone.send, 'phone'), computer: new RecordWriter(ends.computer.send, 'computer') }
    const readers = { phone: new RecordReader(ours.computer.receive, 'phone'), computer: new RecordReader(ours.phone.receive, 'computer') }
    let deflatedRecords = 0
    for (const item of transcript.exchange) {
      const message = messageOf(item)
      const written = writers[item.from].write(item.stream, message, item.call)
      expect(written).toHaveLength(item.records.length)
      const storedDeflated = item.records.map(record => isDeflated(stored[item.from].decrypt(hex(record))))
      written.forEach((record, index) => {
        if (storedDeflated[index]) deflatedRecords++
        else expect(record.toString('hex')).toBe(item.records[index])
      })
      // The writer's own records, deflated ones included, read back to the stream and message, deflated where the stored ones are.
      expect(readAll(readers[item.from], written)).toEqual({ stream: item.stream, message, deflated: storedDeflated.includes(true) })
    }
    expect(deflatedRecords).toBeGreaterThan(0)
  })

  it('never deflates a record that carries a session, however well it would compress', () => {
    const opens = openers(fixedHandshake())
    for (const item of transcript.exchange) {
      const deflated = item.records.map(record => isDeflated(opens[item.from].decrypt(hex(record))))
      if (!mayDeflate(item.from, item.stream, item.call)) expect(deflated).not.toContain(true)
    }
    expect(transcript.exchange.some(item => item.call === 'session')).toBe(true)
  })

  it('holds raw records for replay byte for byte: a computer\'s session answer and a message cut across records', () => {
    const raw = transcript.exchange.filter(item => !mayDeflate(item.from, item.stream, item.call))
    expect(raw.some(item => item.from === 'computer' && item.call === 'session')).toBe(true)
    expect(raw.some(item => item.records.length > 1 && messageOf(item).length > MAX_RECORD_BODY)).toBe(true)
  })
})

/** One end's writer and the other end's reader over a fresh key, and a second cipher to look inside what was sealed. */
function connected(from: ConnectEnd) {
  const key = randomBytes(32)
  return { writer: new RecordWriter(new CipherState(key), from), reader: new RecordReader(new CipherState(key), from), inside: new CipherState(key) }
}

/** A reader, and a way to seal records by hand for it, for records no writer would make. */
function byHand(from: ConnectEnd) {
  const key = randomBytes(32)
  const send = new CipherState(key)
  return { reader: new RecordReader(new CipherState(key), from), seal: (flags: number, stream: number, body: Buffer = Buffer.alloc(0)) => {
    const header = Buffer.alloc(5)
    header[0] = flags
    header.writeUInt32BE(stream, 1)
    return send.encrypt(Buffer.concat([header, body]))
  } }
}

describe('records between a phone and a computer', () => {
  it('cuts a message over 65,535 bytes across full records and joins it on arrival', () => {
    const { writer, reader } = connected('phone')
    const message = randomBytes(MAX_RECORD_BODY * 2 + 10)
    const records = writer.write(3, message)
    expect(records.map(record => record.length)).toEqual([65_535, 65_535, 10 + 21])
    expect(reader.read(records[0]!)).toBeNull()
    expect(reader.read(records[1]!)).toBeNull()
    expect(reader.read(records[2]!)).toEqual({ stream: 3, message, deflated: false })
    expect(() => reader.finish()).not.toThrow()
    expect(() => reader.read(writer.write(3, Buffer.alloc(0))[0]!)).toThrow(/already failed/)
  })

  it('reports a truncated message even if another stream finished before the connection ended', () => {
    const { reader, seal } = byHand('computer')
    reader.read(seal(0x00, 1, Buffer.alloc(MAX_RECORD_BODY)))
    reader.read(seal(0x01, 2))
    expect(() => reader.finish()).toThrow(/truncated/)
  })

  it('joins a message whose records cross a rekey', () => {
    const key = randomBytes(32)
    const writer = new RecordWriter(new CipherState(key, 2), 'phone')
    const reader = new RecordReader(new CipherState(key, 2), 'phone')
    const message = randomBytes(MAX_RECORD_BODY * 2 + 1)
    const records = writer.write(1, message)
    expect(reader.read(records[0]!)).toBeNull()
    expect(reader.read(records[1]!)).toBeNull()
    expect(reader.read(records[2]!)?.message.equals(message)).toBe(true)
  })

  it('joins messages of streams whose records interleave', () => {
    const { reader, seal } = byHand('computer')
    const a = randomBytes(MAX_RECORD_BODY + 1), b = randomBytes(MAX_RECORD_BODY + 2)
    const sealed = [seal(0x00, 1, a.subarray(0, MAX_RECORD_BODY)), seal(0x00, 2, b.subarray(0, MAX_RECORD_BODY)), seal(0x01, 1, a.subarray(MAX_RECORD_BODY)), seal(0x01, 2, b.subarray(MAX_RECORD_BODY))]
    expect(sealed.map(one => reader.read(one))).toEqual([null, null, { stream: 1, message: a, deflated: false }, { stream: 2, message: b, deflated: false }])
  })

  it('carries an empty message as one record', () => {
    const { writer, reader } = connected('phone')
    const records = writer.write(0, Buffer.alloc(0), 'health')
    expect(records).toHaveLength(1)
    expect(reader.read(records[0]!)).toEqual({ stream: 0, message: Buffer.alloc(0), deflated: false })
  })

  it('deflates only where no pairing code, token or session can be', () => {
    expect(mayDeflate('phone', 0, 'health')).toBe(true)
    expect(mayDeflate('computer', 0, 'health')).toBe(true)
    for (const call of ['pair', 'session', 'revoke'] as const) {
      expect(mayDeflate('phone', 0, call)).toBe(false)
      expect(mayDeflate('computer', 0, call)).toBe(false)
    }
    expect(mayDeflate('phone', 1)).toBe(false)
    expect(mayDeflate('computer', 1)).toBe(true)
  })

  it('sends a record that may not be compressed whole, however well it would compress', () => {
    const message = Buffer.alloc(4000, 'a')
    const pairing = connected('phone')
    const plain = pairing.inside.decrypt(pairing.writer.write(0, message, 'pair')[0]!)
    expect(isDeflated(plain)).toBe(false)
    expect(plain.subarray(5)).toEqual(message)

    const answer = connected('computer')
    const opened = answer.inside.decrypt(answer.writer.write(7, message)[0]!)
    expect(isDeflated(opened)).toBe(true)
    expect(opened.length).toBeLessThan(200)
  })

  it('can skip deflate for just one computer message', () => {
    const { writer, reader } = connected('computer')
    const message = Buffer.alloc(4000, 'a')
    expect(reader.read(writer.write(7, message, undefined, { deflate: false })[0]!)?.deflated).toBe(false)
    expect(reader.read(writer.write(7, message)[0]!)?.deflated).toBe(true)
  })

  it('refuses a compressed record on a phone\'s socket stream', () => {
    const { reader, seal } = byHand('phone')
    expect(() => reader.read(seal(0x03, 1, deflateRawSync(Buffer.from('{"op":"hello"}'))))).toThrow(/may carry a session/)
  })

  it('says when a stream 0 message came deflated, so whatever reads its call can refuse a deflated session', () => {
    const { reader, seal } = byHand('phone')
    const session = Buffer.from('{"call":"session","token":"made-up"}')
    expect(reader.read(seal(0x03, 0, deflateRawSync(session)))).toEqual({ stream: 0, message: session, deflated: true })
  })

  it('reads a stream number past one byte', () => {
    const { reader, seal } = byHand('computer')
    expect(reader.read(seal(0x01, 70_000, Buffer.from('x')))).toEqual({ stream: 70_000, message: Buffer.from('x'), deflated: false })
  })

  it('refuses a stream without its call, a call off stream 0 and a bad stream number', () => {
    const { writer } = connected('phone')
    expect(() => writer.write(0, Buffer.from('x'))).toThrow(/names its call/)
    expect(() => writer.write(1, Buffer.from('x'), 'health')).toThrow(/names its call/)
    expect(() => writer.write(-1, Buffer.from('x'))).toThrow(RecordError)
    expect(() => writer.write(2 ** 32, Buffer.from('x'))).toThrow(RecordError)
    expect(() => writer.write(1, Buffer.alloc(MAX_RECORD_MESSAGE + 1))).toThrow(/at most/)
  })

  it('refuses a record changed on the way, and everything after it', () => {
    const { writer, reader } = connected('phone')
    const [first] = writer.write(1, Buffer.from('one'))
    const [second] = writer.write(1, Buffer.from('two'))
    first![0]! ^= 1
    expect(() => reader.read(first!)).toThrow(/did not open.*Connect again/)
    expect(() => reader.read(second!)).toThrow(/already failed/)
  })

  it('refuses a short record that claims more of its message follows, and says to connect again', () => {
    const { reader, seal } = byHand('computer')
    expect(() => reader.read(seal(0x00, 1, Buffer.from('a')))).toThrow(/must be full.*Connect again/)
  })

  const fullBodiesPerMessage = Math.floor(MAX_RECORD_MESSAGE / MAX_RECORD_BODY)

  it('refuses a message that grows past the limit on one stream', () => {
    const { reader, seal } = byHand('computer')
    const full = Buffer.alloc(MAX_RECORD_BODY)
    for (let i = 0; i < fullBodiesPerMessage; i++) reader.read(seal(0x00, 1, full))
    const last = Buffer.alloc(MAX_RECORD_MESSAGE % MAX_RECORD_BODY + 1)
    expect(() => reader.read(seal(0x01, 1, last))).toThrow(/at most/)
  })

  it('refuses half-read bodies across streams beyond twice the message limit', () => {
    const { reader, seal } = byHand('computer')
    const full = Buffer.alloc(MAX_RECORD_BODY)
    for (let i = 0; i < fullBodiesPerMessage; i++) {
      reader.read(seal(0x00, 1, full))
      reader.read(seal(0x00, 2, full))
    }
    expect(() => reader.read(seal(0x00, 3, full))).toThrow(/half read/)
  })

  it('refuses a body that inflates past one record', () => {
    const { reader, seal } = byHand('computer')
    const bomb = deflateRawSync(Buffer.alloc(MAX_RECORD_BODY + 1))
    expect(() => reader.read(seal(0x03, 1, bomb))).toThrow(/compressed body did not open/)
  })

  it('refuses bytes after the deflate stream', () => {
    const { reader, seal } = byHand('computer')
    const body = Buffer.concat([deflateRawSync(Buffer.alloc(200, 'x')), Buffer.from('tail')])
    expect(() => reader.read(seal(0x03, 1, body))).toThrow(/bytes after its deflate stream/)
  })

  it('refuses unknown flags and a deflated body that does not open', () => {
    const flags = byHand('computer')
    expect(() => flags.reader.read(flags.seal(0x05, 1))).toThrow(/flags/)
    const broken = byHand('computer')
    expect(() => broken.reader.read(broken.seal(0x03, 1, Buffer.from([0xff, 0xff])))).toThrow(/did not open/)
  })
})
