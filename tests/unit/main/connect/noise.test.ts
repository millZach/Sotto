// @vitest-environment node
import { createCipheriv, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'

import { CipherState, Handshake, NOISE_MAX_MESSAGE, NoiseError, x25519KeyPair, x25519PublicKey, type HandshakeOptions, type NoisePattern } from '../../../../src/main/connect/noise'

interface Vector {
  protocol_name: string
  init_prologue: string
  init_static: string
  init_ephemeral: string
  init_remote_static: string
  init_psks?: string[]
  resp_prologue: string
  resp_static: string
  resp_ephemeral: string
  resp_psks?: string[]
  handshake_hash: string
  messages: { payload: string; ciphertext: string }[]
}

const fixture = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/noise-vectors.json'), 'utf8')) as { vectors: Vector[] }
const hex = (value: string) => Buffer.from(value, 'hex')
const patternOf = (name: string): NoisePattern => name.split('_')[1] as NoisePattern

/** Only the vector tests supply the ephemeral pair that a live handshake generates for itself. */
function fixedHandshake(options: HandshakeOptions, privateKey: Buffer): Handshake {
  const handshake = new Handshake(options)
  handshake['e'] = { privateKey, publicKey: x25519PublicKey(privateKey) }
  return handshake
}

describe('Noise against published vectors', () => {
  it('has a vector for each handshake Sotto Connect uses', () => {
    expect(fixture.vectors.map(vector => vector.protocol_name).sort()).toEqual(['Noise_IK_25519_ChaChaPoly_SHA256', 'Noise_IKpsk2_25519_ChaChaPoly_SHA256'])
  })

  for (const vector of fixture.vectors) {
    it(`${vector.protocol_name} gives the published bytes on both ends`, () => {
      const pattern = patternOf(vector.protocol_name)
      const initiator = fixedHandshake({
        pattern, initiator: true, prologue: hex(vector.init_prologue), staticPrivateKey: hex(vector.init_static),
        remoteStaticKey: hex(vector.init_remote_static),
        ...(vector.init_psks ? { psk: hex(vector.init_psks[0]!) } : {}),
      }, hex(vector.init_ephemeral))
      const responder = fixedHandshake({
        pattern, initiator: false, prologue: hex(vector.resp_prologue), staticPrivateKey: hex(vector.resp_static),
        authorize: remote => remote.equals(x25519PublicKey(hex(vector.init_static))),
      }, hex(vector.resp_ephemeral))
      const [first, second, ...transport] = vector.messages

      const one = initiator.writeMessage(hex(first!.payload))
      expect(one.toString('hex')).toBe(first!.ciphertext)
      expect(responder.readMessage(one).toString('hex')).toBe(first!.payload)
      expect(responder.remoteStaticKey).toEqual(x25519PublicKey(hex(vector.init_static)))

      // The computer names the pairing secret only after reading which link the phone is pairing with.
      if (vector.resp_psks) responder.setPsk(hex(vector.resp_psks[0]!))
      const two = responder.writeMessage(hex(second!.payload))
      expect(two.toString('hex')).toBe(second!.ciphertext)
      expect(initiator.readMessage(two).toString('hex')).toBe(second!.payload)

      const a = initiator.split(), b = responder.split()
      expect(a.handshakeHash.toString('hex')).toBe(vector.handshake_hash)
      expect(b.handshakeHash.toString('hex')).toBe(vector.handshake_hash)
      transport.forEach((message, index) => {
        const [sender, receiver] = index % 2 === 0 ? [a, b] : [b, a]
        const sealed = sender.send.encrypt(hex(message.payload))
        expect(sealed.toString('hex')).toBe(message.ciphertext)
        expect(receiver.receive.decrypt(sealed).toString('hex')).toBe(message.payload)
      })
    })
  }
})

function pair(pattern: NoisePattern, options: { psk?: Buffer; responderPsk?: Buffer; pinned?: Buffer } = {}) {
  const phone = x25519KeyPair(), computer = x25519KeyPair()
  const initiator = new Handshake({ pattern, initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: options.pinned ?? computer.publicKey, ...(options.psk ? { psk: options.psk } : {}) })
  const responder = new Handshake({ pattern, initiator: false, staticPrivateKey: computer.privateKey, authorize: remote => remote.equals(phone.publicKey), ...(options.responderPsk ? { psk: options.responderPsk } : {}) })
  return { phone, computer, initiator, responder }
}

describe('Noise between a phone and a computer', () => {
  it('keeps private key bytes out of inspected handshake and cipher state', () => {
    const secret = randomBytes(32)
    const { phone, initiator } = pair('IKpsk2', { psk: secret })
    initiator.writeMessage()
    const output = inspect([initiator, new CipherState(secret)], { depth: null }).replaceAll(' ', '')
    for (const key of [phone.privateKey, secret]) {
      expect(output.includes(key.toString('hex'))).toBe(false)
      expect(output.includes(key.toString('base64'))).toBe(false)
    }
  })

  it('refuses a low-order public key during key agreement', () => {
    const { initiator } = pair('IK', { pinned: Buffer.alloc(32) })
    expect(() => initiator.writeMessage()).toThrow(NoiseError)
  })

  it('refuses to write the second message when the responder denies the phone', () => {
    const { initiator, phone, computer } = pair('IK')
    const responder = new Handshake({
      pattern: 'IK', initiator: false, staticPrivateKey: computer.privateKey,
      authorize: remote => !remote.equals(phone.publicKey),
    })
    responder.readMessage(initiator.writeMessage())
    expect(() => responder.writeMessage()).toThrow(NoiseError)
  })

  it('finishes IK with fresh keys and carries records both ways', () => {
    const { phone, initiator, responder } = pair('IK')
    expect(responder.readMessage(initiator.writeMessage(Buffer.from('hello'))).toString()).toBe('hello')
    expect(responder.remoteStaticKey).toEqual(phone.publicKey)
    initiator.readMessage(responder.writeMessage())
    const a = initiator.split(), b = responder.split()
    expect(a.handshakeHash).toEqual(b.handshakeHash)
    expect(b.remoteStaticKey).toEqual(phone.publicKey)
    expect(b.receive.decrypt(a.send.encrypt(Buffer.from('request'))).toString()).toBe('request')
    expect(a.receive.decrypt(b.send.encrypt(Buffer.from('answer'))).toString()).toBe('answer')
  })

  it('refuses a computer that does not hold the pinned key', () => {
    const { initiator, responder } = pair('IK', { pinned: x25519KeyPair().publicKey })
    expect(() => responder.readMessage(initiator.writeMessage())).toThrow(NoiseError)
    expect(() => responder.writeMessage()).toThrow(/already failed/)
  })

  it('lets the phone refuse a computer that names another pairing secret', () => {
    const secret = randomBytes(32)
    const { initiator, responder } = pair('IKpsk2', { psk: secret, responderPsk: randomBytes(32) })
    responder.readMessage(initiator.writeMessage())
    expect(() => initiator.readMessage(responder.writeMessage(Buffer.from('pair')))).toThrow(NoiseError)
    expect(initiator.finished).toBe(false)
  })

  it('lets the computer refuse a phone with another pairing secret at its first record', () => {
    // The phone holds secret B. Something holding the computer's keys but secret B answers it, so the phone finishes;
    // the real computer, holding secret A, must refuse the first record that phone sends.
    const phone = x25519KeyPair(), computer = x25519KeyPair(), answer = x25519KeyPair()
    const secretA = randomBytes(32), secretB = randomBytes(32)
    const initiator = new Handshake({ pattern: 'IKpsk2', initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: computer.publicKey, psk: secretB })
    const responder = (psk: Buffer) => fixedHandshake({ pattern: 'IKpsk2', initiator: false, staticPrivateKey: computer.privateKey, authorize: remote => remote.equals(phone.publicKey), psk }, answer.privateKey)
    const real = responder(secretA), other = responder(secretB)
    const first = initiator.writeMessage()
    real.readMessage(first)
    other.readMessage(first)
    real.writeMessage()
    initiator.readMessage(other.writeMessage())
    expect(initiator.finished).toBe(true)
    expect(real.finished).toBe(true)
    const record = initiator.split().send.encrypt(Buffer.from('first request'))
    expect(() => real.split().receive.decrypt(record)).toThrow(NoiseError)
  })

  it('refuses a first message changed on the way and learns no key from it', () => {
    const { initiator, responder } = pair('IK')
    const one = initiator.writeMessage(Buffer.from('payload'))
    one[one.length - 1]! ^= 1
    expect(() => responder.readMessage(one)).toThrow(NoiseError)
    expect(responder.remoteStaticKey).toBeNull()
  })

  it('keeps its role and keys when the caller changes what it passed in', () => {
    const phone = x25519KeyPair(), computer = x25519KeyPair()
    const options = { pattern: 'IK' as NoisePattern, initiator: false, staticPrivateKey: computer.privateKey, authorize: (remote: Buffer) => remote.equals(phone.publicKey) }
    expect(() => new Handshake({ ...options, remoteStaticKey: phone.publicKey })).toThrow(/learns the initiator/)
    const initiator = new Handshake({ pattern: 'IK', initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: computer.publicKey })
    const responder = new Handshake(options)
    responder.readMessage(initiator.writeMessage())
    options.initiator = true
    responder.remoteStaticKey!.fill(0)
    initiator.readMessage(responder.writeMessage())
    const a = initiator.split(), b = responder.split()
    expect(b.remoteStaticKey).toEqual(phone.publicKey)
    expect(b.receive.decrypt(a.send.encrypt(Buffer.from('still right'))).toString()).toBe('still right')
    expect('encrypt' in b.receive).toBe(false)
    expect('decrypt' in b.send).toBe(false)
  })

  it('finishes IKpsk2 when both ends hold the same secret', () => {
    const secret = randomBytes(32)
    const { initiator, responder } = pair('IKpsk2', { psk: secret })
    responder.readMessage(initiator.writeMessage())
    responder.setPsk(secret)
    expect(initiator.readMessage(responder.writeMessage(Buffer.from('ok'))).toString()).toBe('ok')
    expect(initiator.split().handshakeHash).toEqual(responder.split().handshakeHash)
  })

  it('refuses IKpsk2 when the computer never names the secret', () => {
    const { initiator, responder } = pair('IKpsk2', { psk: randomBytes(32) })
    responder.readMessage(initiator.writeMessage())
    expect(() => responder.writeMessage()).toThrow(/pre-shared key/)
  })

  it('refuses messages out of turn', () => {
    const { initiator, responder } = pair('IK')
    expect(() => responder.writeMessage()).toThrow(/turn/)
    expect(() => initiator.readMessage(Buffer.alloc(48))).toThrow(/turn/)
  })

  function connected() {
    const { initiator, responder } = pair('IK')
    responder.readMessage(initiator.writeMessage())
    initiator.readMessage(responder.writeMessage())
    return { send: initiator.split().send, receive: responder.split().receive }
  }

  it('refuses a record out of order', () => {
    const { send, receive } = connected()
    send.encrypt(Buffer.from('one'))
    expect(() => receive.decrypt(send.encrypt(Buffer.from('two')))).toThrow(NoiseError)
  })

  it('refuses a record replayed or changed on the way', () => {
    const { send, receive } = connected()
    const sealed = send.encrypt(Buffer.from('one'))
    expect(receive.decrypt(sealed).toString()).toBe('one')
    expect(() => receive.decrypt(sealed)).toThrow(NoiseError)

    const again = connected()
    const changed = again.send.encrypt(Buffer.from('two'))
    changed[0]! ^= 1
    expect(() => again.receive.decrypt(changed)).toThrow(NoiseError)
  })

  it('refuses the genuine record and any further encryption after a tampered record', () => {
    const key = randomBytes(32)
    const genuine = new CipherState(key).encrypt(Buffer.from('one'))
    const tampered = Buffer.from(genuine)
    tampered[0]! ^= 1
    const cipher = new CipherState(key)
    expect(() => cipher.decrypt(tampered)).toThrow(NoiseError)
    expect(() => cipher.decrypt(genuine)).toThrow(NoiseError)
    expect(() => cipher.encrypt(Buffer.from('two'))).toThrow(NoiseError)
  })

  it('takes the transport from a handshake once', () => {
    const { initiator, responder } = pair('IK')
    responder.readMessage(initiator.writeMessage())
    initiator.readMessage(responder.writeMessage())
    initiator.split()
    expect(() => initiator.split()).toThrow(/already split/)
  })

  it('rekeys each direction at the same record on both ends', () => {
    const key = randomBytes(32)
    const sender = new CipherState(key, 4), receiver = new CipherState(key, 4)
    for (let index = 0; index < 13; index++) expect(receiver.decrypt(sender.encrypt(Buffer.from(`r${index}`))).toString()).toBe(`r${index}`)
    expect(sender.count).toBe(13n)

    // A receiver that rekeys at another record cannot open what follows.
    const early = new CipherState(key, 3), again = new CipherState(key, 4)
    for (let index = 0; index < 3; index++) early.decrypt(again.encrypt(Buffer.from('x')))
    expect(() => early.decrypt(again.encrypt(Buffer.from('x')))).toThrow(NoiseError)
  })

  it('changes the key on rekey the way Noise does', () => {
    const key = randomBytes(32)
    const cipher = new CipherState(key, 1)
    cipher.encrypt(Buffer.from('first'))
    // Noise's Rekey(): the next key is the first 32 bytes of the old key sealing 32 zero bytes at nonce 2^64 - 1.
    const next = chacha(key, Buffer.from('00000000ffffffffffffffff', 'hex'), Buffer.alloc(32)).subarray(0, 32)
    const nonceOne = Buffer.from('000000000100000000000000', 'hex')
    expect(cipher.encrypt(Buffer.from('second'))).toEqual(chacha(next, nonceOne, Buffer.from('second')))
  })

  it('holds a record to Noise\'s 65,535-byte limit', () => {
    const cipher = new CipherState(randomBytes(32))
    expect(cipher.encrypt(Buffer.alloc(NOISE_MAX_MESSAGE - 16)).length).toBe(NOISE_MAX_MESSAGE)
    expect(() => cipher.encrypt(Buffer.alloc(NOISE_MAX_MESSAGE - 15))).toThrow(/at most/)
  })

  it('refuses keys of the wrong length and a pre-shared key on IK', () => {
    const keys = x25519KeyPair()
    expect(() => new Handshake({ pattern: 'IK', initiator: true, staticPrivateKey: keys.privateKey, remoteStaticKey: Buffer.alloc(31) })).toThrow(NoiseError)
    expect(() => new Handshake({ pattern: 'IK', initiator: true, staticPrivateKey: keys.privateKey })).toThrow(/static key/)
    expect(() => new Handshake({ pattern: 'IK', initiator: false, staticPrivateKey: keys.privateKey, authorize: () => false, psk: randomBytes(32) })).toThrow(/no pre-shared key/)
    expect(() => new Handshake({ pattern: 'IKpsk2', initiator: false, staticPrivateKey: keys.privateKey, authorize: () => false, psk: randomBytes(16) })).toThrow(/32 bytes/)
  })
})

function chacha(key: Buffer, nonce: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}
