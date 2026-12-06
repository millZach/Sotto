// @vitest-environment node
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ATTACH_CHALLENGE_LENGTH, attachMessage, connectPublicKey, makeConnectKey, relayIdOf, signAttach, type ConnectKey } from '../../../../src/main/connect/keys'
import { ConnectLinkError, readConnectLink, writeConnectLink, type ConnectLink } from '../../../../src/main/connect/link'
import { relayOrigin } from '../../../../src/main/connect/relayAddress'

interface Vectors {
  key: { signing_private: string; handshake_private: string; signing_public: string; handshake_public: string; relay_id: string }
  attach: { relay: string; challenge: string; message: string; signature: string }
  links: { relay: string; link_id: string; secret: string; code: string; text: string }[]
  refused: { why: string; text: string; part: string }[]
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

function linkOf(vector: Vectors['links'][number]): ConnectLink {
  return { relayAddress: vector.relay, relayId: hex(vectors.key.relay_id), handshakeKey: hex(vectors.key.handshake_public), linkId: hex(vector.link_id), secret: hex(vector.secret), code: vector.code }
}

describe('the Connect link', () => {
  for (const vector of vectors.links) {
    it(`writes and reads the published link for ${vector.relay}`, () => {
      expect(writeConnectLink(linkOf(vector))).toBe(vector.text)
      expect(readConnectLink(vector.text)).toEqual(linkOf(vector))
    })
  }

  for (const refusal of vectors.refused) {
    it(`refuses a link with ${refusal.why}, naming the ${refusal.part}`, () => {
      expect(() => readConnectLink(refusal.text)).toThrow(ConnectLinkError)
      try { readConnectLink(refusal.text) } catch (error) { expect((error as ConnectLinkError).part).toBe(refusal.part) }
    })
  }

  it('says a missing relay address is missing, not damaged', () => {
    expect(() => readConnectLink(vectors.refused.find(refusal => refusal.why === 'no relay address')!.text)).toThrow(/has no relay address/)
  })

  it('keeps every part after the #, so opening it sends nothing to a server', () => {
    const text = vectors.links[0]!.text
    expect(new URL(text).hash.length).toBe(text.length - 'sotto://connect'.length)
  })

  it('reads a link with space around it, as a paste leaves it', () => {
    expect(readConnectLink(`  ${vectors.links[0]!.text}\n`)).toEqual(linkOf(vectors.links[0]!))
  })

  it('refuses to write a link it could not read back', () => {
    const good = linkOf(vectors.links[0]!)
    expect(() => writeConnectLink({ ...good, relayAddress: 'http://connect.saysotto.com' })).toThrow(ConnectLinkError)
    expect(() => writeConnectLink({ ...good, secret: randomBytes(16) })).toThrow(/secret/)
    expect(() => writeConnectLink({ ...good, code: 'ABC' })).toThrow(/pairing code/)
    expect(() => writeConnectLink({ ...good, handshakeKey: Buffer.alloc(32) })).toThrow(/computer key/)
  })

  it('takes a relay address only as an https origin', () => {
    expect(relayOrigin('https://Connect.SaySotto.com/')).toBe('https://connect.saysotto.com')
    expect(relayOrigin('https://connect.saysotto.com:8443')).toBe('https://connect.saysotto.com:8443')
    for (const refused of ['http://connect.saysotto.com', 'https://user@connect.saysotto.com', 'https://connect.saysotto.com/v1', 'https://connect.saysotto.com/?a=1', 'https://connect.saysotto.com/#a', 'https:connect.saysotto.com', 'https://connect.saysotto.com/a/..', 'connect.saysotto.com', '']) {
      expect(relayOrigin(refused)).toBeNull()
    }
  })
})
