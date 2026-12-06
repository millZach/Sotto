import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

import { KEY_LENGTH, x25519KeyPair, x25519PublicKey } from './noise'

/**
 * A computer's Connect key (ADR-0224, decision 4). X25519 can agree keys but cannot sign, so it has two halves: an
 * Ed25519 signing half, which proves the computer's relay ID to the relay, and an X25519 handshake half, its static key
 * in every Noise handshake. Both are kept as their 32 raw private bytes; where they are stored is a later slice's.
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
/** Bound into every attach signature, so a signature made for anything else can never attach. */
const ATTACH_CONTEXT = Buffer.from('sotto-connect attach v1\n')

const ED25519_PRIVATE_DER = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_PUBLIC_DER = Buffer.from('302a300506032b6570032100', 'hex')

export class ConnectKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectKeyError'
  }
}

function signingKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_LENGTH) throw new ConnectKeyError('A Connect key\'s signing half must be 32 bytes.')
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

/** The public halves of a Connect key. */
export function connectPublicKey(key: ConnectKey): ConnectPublicKey {
  const pem = signingKeyObject(key.signingPrivateKey).export({ format: 'pem', type: 'pkcs8' })
  return {
    signingPublicKey: createPublicKey(pem).export({ format: 'der', type: 'spki' }).subarray(ED25519_PUBLIC_DER.length),
    handshakePublicKey: x25519PublicKey(key.handshakePrivateKey),
  }
}

/** The relay ID a signing half's public key takes. */
export function relayIdOf(signingPublicKey: Uint8Array): Buffer {
  if (signingPublicKey.length !== KEY_LENGTH) throw new ConnectKeyError('A Connect key\'s signing half must be 32 bytes.')
  return createHash('sha256').update(signingPublicKey).digest().subarray(0, RELAY_ID_LENGTH)
}

/** What the computer signs to attach: the context, its relay ID and the relay's challenge. */
export function attachMessage(relayId: Uint8Array, challenge: Uint8Array): Buffer {
  if (relayId.length !== RELAY_ID_LENGTH) throw new ConnectKeyError(`A relay ID is ${RELAY_ID_LENGTH} bytes.`)
  if (challenge.length !== ATTACH_CHALLENGE_LENGTH) throw new ConnectKeyError(`An attach challenge is ${ATTACH_CHALLENGE_LENGTH} bytes.`)
  return Buffer.concat([ATTACH_CONTEXT, relayId, challenge])
}

/** The computer's answer to the relay's challenge: an Ed25519 signature over `attachMessage`. */
export function signAttach(key: ConnectKey, challenge: Uint8Array): Buffer {
  const relayId = relayIdOf(connectPublicKey(key).signingPublicKey)
  return sign(null, attachMessage(relayId, challenge), signingKeyObject(key.signingPrivateKey))
}
