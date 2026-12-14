import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { z } from 'zod'

import { KEY_LENGTH, x25519KeyPair, x25519PublicKey } from './noise'
import { relayOrigin } from './relayAddress'

/**
 * A computer's Connect key (ADR-0224, decision 4). X25519 can agree keys but cannot sign, so it has two halves: an
 * Ed25519 signing half, which proves the computer's relay ID to the relay, and an X25519 handshake half, its static key
 * in every Noise handshake. Both are kept as their 32 raw private bytes.
 */
export interface ConnectKey {
  signingPrivateKey: Buffer
  handshakePrivateKey: Buffer
}

/** What a computer may show of its Connect key. */
export interface ConnectPublicKey {
  signingPublicKey: Buffer
  handshakePublicKey: Buffer
}

/** A relay ID is the first 16 bytes of SHA-256 over the signing half's public key. */
export const RELAY_ID_LENGTH = 16
/** The relay's attach challenge: fresh random bytes the computer signs to take its relay ID. */
export const ATTACH_CHALLENGE_LENGTH = 32
/** Bound into every attach signature, so a signature made for anything else can never attach anywhere. */
const ATTACH_CONTEXT = Buffer.from('sotto-connect attach v1\n')

const WRONG_SIGNING_HALF_LENGTH = 'A Connect key\'s signing half must be 32 bytes.'
export const INVALID_RELAY_ADDRESS = 'A relay address must be an https origin, such as https://connect.saysotto.com.'

const ED25519_PRIVATE_DER = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_PUBLIC_DER = Buffer.from('302a300506032b6570032100', 'hex')

export class ConnectKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectKeyError'
  }
}

function signingKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_LENGTH) throw new ConnectKeyError(WRONG_SIGNING_HALF_LENGTH)
  return createPrivateKey({ key: Buffer.concat([ED25519_PRIVATE_DER, raw]), format: 'der', type: 'pkcs8' })
}

/** A new Connect key. */
export function makeConnectKey(): ConnectKey {
  const signing = generateKeyPairSync('ed25519')
  return {
    signingPrivateKey: signing.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(ED25519_PRIVATE_DER.length),
    handshakePrivateKey: x25519KeyPair().privateKey,
  }
}

const privateHalfSchema = z.string().transform((value, context) => {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== KEY_LENGTH || bytes.toString('base64') !== value) context.addIssue({ code: 'custom', message: 'Invalid Connect key half.' })
  return bytes
})
const storedKeySchema = z.object({
  version: z.literal(1),
  signingPrivateKey: privateHalfSchema,
  handshakePrivateKey: privateHalfSchema,
}).strict()

export function serializeConnectKey(key: ConnectKey): string {
  return JSON.stringify({
    version: 1,
    signingPrivateKey: key.signingPrivateKey.toString('base64'),
    handshakePrivateKey: key.handshakePrivateKey.toString('base64'),
  })
}

export function parseConnectKey(text: string): ConnectKey {
  try {
    const { signingPrivateKey, handshakePrivateKey } = storedKeySchema.parse(JSON.parse(text))
    return { signingPrivateKey, handshakePrivateKey }
  } catch {
    throw new ConnectKeyError("This computer's Connect key could not be read. Nothing was replaced; restore the saved key to keep its paired phones.")
  }
}

function signingPublicKeyOf(signing: KeyObject): Buffer {
  // @ts-expect-error @types/node omits the KeyObject overload. The typed JWK export would copy the private key into a string.
  const publicKey = createPublicKey(signing)
  return publicKey.export({ format: 'der', type: 'spki' }).subarray(ED25519_PUBLIC_DER.length)
}

/** The public halves of a Connect key. */
export function connectPublicKey(key: ConnectKey): ConnectPublicKey {
  return { signingPublicKey: signingPublicKeyOf(signingKeyObject(key.signingPrivateKey)), handshakePublicKey: x25519PublicKey(key.handshakePrivateKey) }
}

/** The relay ID a signing half's public key takes. */
export function relayIdOf(signingPublicKey: Uint8Array): Buffer {
  if (signingPublicKey.length !== KEY_LENGTH) throw new ConnectKeyError(WRONG_SIGNING_HALF_LENGTH)
  return createHash('sha256').update(signingPublicKey).digest().subarray(0, RELAY_ID_LENGTH)
}

/**
 * What the computer signs to attach: the context, the relay's https origin (its length as two big-endian bytes, then
 * its UTF-8), the relay ID and the relay's challenge. Naming the relay means a signature one relay collected cannot
 * attach the computer at another. Only the canonical origin returned by `relayOrigin` is accepted.
 */
export function attachMessage(relayAddress: string, relayId: Uint8Array, challenge: Uint8Array): Buffer {
  const origin = relayOrigin(relayAddress)
  if (origin === null || origin !== relayAddress) throw new ConnectKeyError(INVALID_RELAY_ADDRESS)
  if (relayId.length !== RELAY_ID_LENGTH) throw new ConnectKeyError(`A relay ID is ${RELAY_ID_LENGTH} bytes.`)
  if (challenge.length !== ATTACH_CHALLENGE_LENGTH) throw new ConnectKeyError(`An attach challenge is ${ATTACH_CHALLENGE_LENGTH} bytes.`)
  const relay = Buffer.from(origin)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(relay.length)
  return Buffer.concat([ATTACH_CONTEXT, length, relay, relayId, challenge])
}

function proofOver(key: ConnectKey, message: (relayId: Buffer) => Buffer) {
  const signing = signingKeyObject(key.signingPrivateKey)
  const publicKey = signingPublicKeyOf(signing)
  const relayId = relayIdOf(publicKey)
  return { publicKey, relayId, signature: sign(null, message(relayId), signing) }
}

/** The computer's answer to a relay's challenge: an Ed25519 signature over `attachMessage`. */
export function signAttach(key: ConnectKey, relayAddress: string, challenge: Uint8Array): Buffer {
  return proofOver(key, id => attachMessage(relayAddress, id, challenge)).signature
}

/** The relay's /v1/push proof is the same public key and signature layout as an attach, over a different message. */
export function signPush(key: ConnectKey, token: string, grant: string, sealed: string) {
  const { publicKey, relayId, signature } = proofOver(key, id =>
    Buffer.from(`sotto-connect push v1\n${token}\n${id.toString('base64url')}\n${grant}\n${sealed}`))
  const proof = Buffer.concat([publicKey, signature]).toString('base64url')
  return { token, relayId: relayId.toString('base64url'), grant, sealed, proof }
}
