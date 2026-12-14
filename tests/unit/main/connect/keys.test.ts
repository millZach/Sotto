// @vitest-environment node
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ATTACH_CHALLENGE_LENGTH, attachMessage, connectPublicKey, makeConnectKey, relayIdOf, signAttach, type ConnectKey } from '../../../../src/main/connect/keys'

interface Vectors {
  key: { signing_private: string; handshake_private: string; signing_public: string; handshake_public: string; relay_id: string }
  attach: { relay: string; challenge: string; message: string; signature: string }
}

const vectors = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/link-vectors.json'), 'utf8')) as Vectors
const hex = (value: string) => Buffer.from(value, 'hex')
const key: ConnectKey = { signingPrivateKey: hex(vectors.key.signing_private), handshakePrivateKey: hex(vectors.key.handshake_private) }

/** Whether an Ed25519 signature checks out, as the relay will check it. */
function verifies(signingPublicKey: Buffer, message: Buffer, signature: Buffer): boolean {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), signingPublicKey])
  return verify(null, message, createPublicKey({ key: spki, format: 'der', type: 'spki' }), signature)
}

describe('Connect keys against the vectors', () => {
  it('gives the published public halves and relay ID', () => {
    const published = connectPublicKey(key)
    expect(published.signingPublicKey.toString('hex')).toBe(vectors.key.signing_public)
    expect(published.handshakePublicKey.toString('hex')).toBe(vectors.key.handshake_public)
    expect(relayIdOf(published.signingPublicKey).toString('hex')).toBe(vectors.key.relay_id)
  })

  it('signs the relay\'s challenge with the published bytes', () => {
    const challenge = hex(vectors.attach.challenge)
    expect(attachMessage(vectors.attach.relay, hex(vectors.key.relay_id), challenge).toString('hex')).toBe(vectors.attach.message)
    expect(signAttach(key, vectors.attach.relay, challenge).toString('hex')).toBe(vectors.attach.signature)
    expect(verifies(hex(vectors.key.signing_public), hex(vectors.attach.message), hex(vectors.attach.signature))).toBe(true)
  })
})

describe('Connect keys', () => {
  it('makes a new key whose attach signature only its own relay ID, at the relay it was made for, accepts', () => {
    const mine = makeConnectKey(), other = makeConnectKey()
    const relay = 'https://connect.saysotto.com', ownRelay = 'https://relay.example.workers.dev'
    const challenge = randomBytes(ATTACH_CHALLENGE_LENGTH)
    const signature = signAttach(mine, relay, challenge)
    const { signingPublicKey } = connectPublicKey(mine)
    const relayId = relayIdOf(signingPublicKey)
    expect(verifies(signingPublicKey, attachMessage(relay, relayId, challenge), signature)).toBe(true)
    expect(verifies(signingPublicKey, attachMessage(relay, relayId, randomBytes(ATTACH_CHALLENGE_LENGTH)), signature)).toBe(false)
    // A relay that collected this signature cannot use it to attach the computer at another relay.
    expect(verifies(signingPublicKey, attachMessage(ownRelay, relayId, challenge), signature)).toBe(false)
    const theirs = connectPublicKey(other).signingPublicKey
    expect(verifies(theirs, attachMessage(relay, relayIdOf(theirs), challenge), signature)).toBe(false)
  })

  it('refuses halves, relay IDs and challenges of the wrong length', () => {
    expect(() => connectPublicKey({ ...key, signingPrivateKey: randomBytes(31) })).toThrow(/32 bytes/)
    expect(() => connectPublicKey({ ...key, handshakePrivateKey: randomBytes(33) })).toThrow(/32 bytes/)
    expect(() => relayIdOf(randomBytes(16))).toThrow(/32 bytes/)
    expect(() => attachMessage('https://connect.saysotto.com', randomBytes(15), randomBytes(32))).toThrow(/relay ID/)
    expect(() => signAttach(key, 'https://connect.saysotto.com', randomBytes(16))).toThrow(/challenge/)
    expect(() => signAttach(key, 'https://connect.saysotto.com/', randomBytes(32))).toThrow(/https origin/)
  })
})
