// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { CipherState, Handshake, NoiseError, x25519PublicKey, type Receiver } from '../../../../src/main/connect/noise'
import { MAX_RECORD_BODY, MAX_RECORD_MESSAGE, RecordError, RecordReader, RecordWriter, mayDeflate, type ConnectEnd, type ControlCall } from '../../../../src/main/connect/records'

interface Transcript {
  phone_static: string
  phone_ephemeral: string
  computer_static: string
  computer_ephemeral: string
  handshake: [string, string]
  handshake_hash: string
  exchange: { from: ConnectEnd; stream: number; call?: ControlCall; text: string; repeat?: number; records: string[] }[]
}

const transcript = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/records-transcript.json'), 'utf8')) as Transcript
const hex = (value: string) => Buffer.from(value, 'hex')

/** The transcript's handshake, run again from its fixed keys. */
function fixedHandshake() {
  const phone = new Handshake({ pattern: 'IK', initiator: true, staticPrivateKey: hex(transcript.phone_static), remoteStaticKey: x25519PublicKey(hex(transcript.computer_static)), testOnlyEphemeralPrivateKey: hex(transcript.phone_ephemeral) })
  const computer = new Handshake({ pattern: 'IK', initiator: false, staticPrivateKey: hex(transcript.computer_static), testOnlyEphemeralPrivateKey: hex(transcript.computer_ephemeral) })
  const one = phone.writeMessage()
  computer.readMessage(one)
  const two = computer.writeMessage()
  phone.readMessage(two)
  return { one, two, phone: phone.split(), computer: computer.split() }
}

/** Whether a sealed record's body is deflated, read with a cipher that has opened every record before it. */
function deflatedFlag(open: Receiver, record: Buffer): boolean {
  return (open.decrypt(record)[0]! & 0x02) !== 0
}

describe('the records transcript', () => {
  it('runs the same handshake', () => {
    const { one, two, phone } = fixedHandshake()
    expect([one.toString('hex'), two.toString('hex')]).toEqual(transcript.handshake)
    expect(phone.handshakeHash.toString('hex')).toBe(transcript.handshake_hash)
  })

  it('writes the same records, opening the deflated ones to the same message', () => {
    const { phone, computer } = fixedHandshake()
    const writers = { phone: new RecordWriter(phone.send, 'phone'), computer: new RecordWriter(computer.send, 'computer') }
    const readers = { phone: new RecordReader(computer.receive), computer: new RecordReader(phone.receive) }
    const peek = fixedHandshake()
    const flags = { phone: peek.computer.receive, computer: peek.phone.receive } as Record<ConnectEnd, Receiver>
    let deflatedCount = 0
    for (const item of transcript.exchange) {
      const message = Buffer.from(item.text.repeat(item.repeat ?? 1))
      const written = writers[item.from].write(item.stream, message, item.call)
      expect(written).toHaveLength(item.records.length)
      let read = null
      for (const [index, sealed] of item.records.map(hex).entries()) {
        if (deflatedFlag(flags[item.from], sealed)) deflatedCount++
        else expect(written[index]!.toString('hex')).toBe(item.records[index])
        read = readers[item.from].read(sealed) ?? read
      }
      expect(read).toEqual({ stream: item.stream, message })
    }
    expect(deflatedCount).toBeGreaterThan(0)
  })

  it('never deflates a record that carries a session, however well it would compress', () => {
    const peek = fixedHandshake()
    const opens = { phone: peek.computer.receive, computer: peek.phone.receive } as Record<ConnectEnd, Receiver>
    for (const item of transcript.exchange) {
      const deflated = item.records.map(record => deflatedFlag(opens[item.from], hex(record)))
      if (!mayDeflate(item.from, item.stream, item.call)) expect(deflated.every(flag => !flag)).toBe(true)
    }
    expect(transcript.exchange.some(item => item.call === 'session')).toBe(true)
  })
})

function connected() {
  const key = randomBytes(32)
  const send = new CipherState(key), receive = new CipherState(key)
  return { writer: (from: ConnectEnd) => new RecordWriter(send, from), reader: new RecordReader(receive), receive: new CipherState(key) }
}

describe('records between a phone and a computer', () => {
  it('cuts a message over 65,535 bytes across full records and joins it on arrival', () => {
    const { writer, reader } = connected()
    const message = randomBytes(MAX_RECORD_BODY * 2 + 10)
    const records = writer('phone').write(3, message)
    expect(records.map(record => record.length)).toEqual([65_535, 65_535, 10 + 21])
    expect(reader.read(records[0]!)).toBeNull()
    expect(reader.read(records[1]!)).toBeNull()
    expect(reader.read(records[2]!)).toEqual({ stream: 3, message })
  })

  it('joins messages of streams whose records interleave', () => {
    const key = randomBytes(32)
    const send = new CipherState(key), reader = new RecordReader(new CipherState(key))
    const record = (ends: boolean, stream: number, body: Buffer) => {
      const header = Buffer.from([ends ? 0x01 : 0x00, 0, 0, 0, stream])
      return send.encrypt(Buffer.concat([header, body]))
    }
    const a = randomBytes(MAX_RECORD_BODY + 1), b = randomBytes(MAX_RECORD_BODY + 2)
    const sealed = [record(false, 1, a.subarray(0, MAX_RECORD_BODY)), record(false, 2, b.subarray(0, MAX_RECORD_BODY)), record(true, 1, a.subarray(MAX_RECORD_BODY)), record(true, 2, b.subarray(MAX_RECORD_BODY))]
    expect(sealed.map(one => reader.read(one))).toEqual([null, null, { stream: 1, message: a }, { stream: 2, message: b }])
  })

  it('carries an empty message as one record', () => {
    const { writer, reader } = connected()
    const records = writer('phone').write(0, Buffer.alloc(0), 'health')
    expect(records).toHaveLength(1)
    expect(reader.read(records[0]!)).toEqual({ stream: 0, message: Buffer.alloc(0) })
  })

  it('deflates only where no pairing code, token or session can be', () => {
    expect(mayDeflate('phone', 0, 'health')).toBe(true)
    expect(mayDeflate('computer', 0, 'health')).toBe(true)
    for (const call of ['pair', 'session', 'revoke'] as const) {
      expect(mayDeflate('phone', 0, call)).toBe(false)
      expect(mayDeflate('computer', 0, call)).toBe(false)
    }
    expect(mayDeflate('phone', 1, undefined)).toBe(false)
    expect(mayDeflate('computer', 1, undefined)).toBe(true)
  })

  it('sends a record that may not be compressed whole, however well it would compress', () => {
    const { writer, receive } = connected()
    const message = Buffer.alloc(4000, 'a')
    const [record] = writer('phone').write(0, message, 'pair')
    const plain = receive.decrypt(record!)
    expect(plain[0]! & 0x02).toBe(0)
    expect(plain.subarray(5)).toEqual(message)

    const fresh = connected()
    const [answer] = fresh.writer('computer').write(7, message)
    const opened = fresh.receive.decrypt(answer!)
    expect(opened[0]! & 0x02).toBe(0x02)
    expect(opened.length).toBeLessThan(200)
  })

  it('refuses a stream without its call, a call off stream 0 and a bad stream number', () => {
    const { writer } = connected()
    const out = writer('phone')
    expect(() => out.write(0, Buffer.from('x'))).toThrow(/names its call/)
    expect(() => out.write(1, Buffer.from('x'), 'health')).toThrow(/names its call/)
    expect(() => out.write(-1, Buffer.from('x'))).toThrow(RecordError)
    expect(() => out.write(2 ** 32, Buffer.from('x'))).toThrow(RecordError)
    expect(() => out.write(1, Buffer.alloc(MAX_RECORD_MESSAGE + 1))).toThrow(/at most/)
  })

  it('refuses a record changed on the way, and everything after it', () => {
    const { writer, reader } = connected()
    const out = writer('phone')
    const [first] = out.write(1, Buffer.from('one'))
    const [second] = out.write(1, Buffer.from('two'))
    first![0]! ^= 1
    expect(() => reader.read(first!)).toThrow(NoiseError)
    expect(() => reader.read(second!)).toThrow(/already failed/)
  })

  it('refuses a short record that claims more of its message follows', () => {
    const key = randomBytes(32)
    const send = new CipherState(key), reader = new RecordReader(new CipherState(key))
    expect(() => reader.read(send.encrypt(Buffer.from([0x00, 0, 0, 0, 1, 0x61])))).toThrow(/must be full/)
  })

  it('refuses unknown flags and a deflated body that does not open', () => {
    const key = randomBytes(32)
    const send = new CipherState(key)
    expect(() => new RecordReader(new CipherState(key)).read(send.encrypt(Buffer.from([0x05, 0, 0, 0, 1])))).toThrow(/flags/)
    const again = randomBytes(32)
    expect(() => new RecordReader(new CipherState(again)).read(new CipherState(again).encrypt(Buffer.from([0x03, 0, 0, 0, 1, 0xff, 0xff])))).toThrow(/did not open/)
  })
})
