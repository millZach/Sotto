/**
 * What the Connect relay and a computer say to each other, and the limits the relay holds (ADR-0224, decision 3).
 * `README.md` describes the same wire for the computer's side.
 */

export const RELAY_ID_LENGTH = 16
export const CHALLENGE_LENGTH = 32
const SIGNING_KEY_LENGTH = 32
const SIGNATURE_LENGTH = 64
export const PROOF_LENGTH = SIGNING_KEY_LENGTH + SIGNATURE_LENGTH
export type PushKind = 'grant' | 'alert'

/** One Noise message, the largest record either end may send. */
export const MAX_RECORD = 65_535

const MiB = 1024 * 1024
/** ADR-0224's numbers, to be tuned on the personal stage. */
export const LIMITS = {
  phonesPerRelay: 8,
  relayBytesPerMinute: 64 * MiB,
  addressAttachesPerMinute: 30,
  addressRelaysAtOnce: 4,
  addressBytesPerMinute: 128 * MiB,
  relayPushesPerMinute: 30,
  addressPushesPerMinute: 60,
  relayGrantsPerMinute: 3,
  addressGrantsPerMinute: 12,
  grantSeconds: 30 * 24 * 60 * 60,
  maxPushRequestBytes: 8 * 1024,
  maxPushTokenBytes: 256,
  maxApnsBytes: 4096,
  /** A phone the computer has not admitted by then is closed, so nobody can sit on a relay ID. */
  admitWithinMs: 10_000,
  /** A computer that has not signed the challenge by then is closed. */
  proveWithinMs: 10_000,
  phoneIdleMs: 5 * 60_000,
  /**
   * How long an address's hold on a relay ID lasts without a word from that relay. Long, so a waiting computer wakes
   * its relay rarely; short enough that a release lost to a failed call frees its place within the hour.
   */
  addressHoldMs: 60 * 60_000,
} as const

/** Bytes moved in one clock minute; a count from an earlier minute starts again from nothing. */
export interface MinuteCount {
  minute: number
  bytes: number
}

/** The count with these bytes added, starting a new minute when the clock has moved on. */
export function addToMinute(count: MinuteCount, bytes: number, now = Date.now()): MinuteCount {
  const minute = Math.floor(now / 60_000)
  return { minute, bytes: (minute === count.minute ? count.bytes : 0) + bytes }
}

/**
 * Frames on the computer's socket, each one binary message: a kind byte, then for every kind but the first two a
 * connection number (4 bytes, big-endian) naming one phone connection, then the body.
 */
export const TO_COMPUTER = {
  /** Body: the 32-byte challenge to sign. Sent once, as soon as the computer's socket opens. */
  challenge: 0x00,
  /** No body: the proof was good and this socket now holds the relay ID. */
  attached: 0x01,
  /** A phone connected. No body. */
  phoneOpened: 0x02,
  /** Body: one record from that phone, as it sent it. */
  phoneRecord: 0x03,
  /** That phone's connection ended. No body. May arrive for a connection already closed by the computer. */
  phoneClosed: 0x04,
} as const

export const FROM_COMPUTER = {
  /** Body: the signing half's 32-byte public key, then its 64-byte Ed25519 signature over the attach message. */
  proof: 0x80,
  /** Body: one record for that phone, sent to it as is. */
  record: 0x83,
  /** No body: that phone opened its first sealed record after the handshake, so it may stay. */
  admit: 0x85,
  /** No body: close that phone's connection. */
  close: 0x86,
} as const

/**
 * Every refusal, as a WebSocket close code and its reason, which is the name. The apps word each one themselves.
 */
export const CLOSE = {
  'relay-off': 4000,
  'too-many-attaches': 4001,
  'too-many-relays': 4002,
  'over-budget': 4003,
  'relay-full': 4004,
  'no-computer': 4005,
  'not-admitted': 4006,
  'closed-by-computer': 4007,
  idle: 4008,
  'too-much-data': 4009,
  'not-proven': 4010,
  replaced: 4011,
  malformed: 4012,
  'record-too-large': 4013,
  'computer-gone': 4014,
} as const

export type CloseReason = keyof typeof CLOSE

/** Closes a socket with a refusal by name. A socket already closing is left as it is. */
export function closeWith(socket: WebSocket, reason: CloseReason): void {
  try {
    socket.close(CLOSE[reason], reason)
  } catch {
    // Already closed.
  }
}

/** A computer frame: its kind, then a connection number and a body when the kind has them. */
export function frame(kind: number, connection?: number, body?: Uint8Array): Uint8Array {
  const head = connection === undefined ? 1 : 5
  const out = new Uint8Array(head + (body?.length ?? 0))
  out[0] = kind
  if (connection !== undefined) new DataView(out.buffer).setUint32(1, connection)
  if (body) out.set(body, head)
  return out
}

export interface ComputerFrame {
  kind: number
  connection: number
  body: Uint8Array
}

/** Reads a frame from the computer, or null when it is not one the relay takes. */
export function readComputerFrame(data: ArrayBuffer): ComputerFrame | null {
  const bytes = new Uint8Array(data)
  if (bytes.length === 0) return null
  const kind = bytes[0]
  if (kind === FROM_COMPUTER.proof) return bytes.length === 1 + PROOF_LENGTH ? { kind, connection: 0, body: bytes.subarray(1) } : null
  if (kind !== FROM_COMPUTER.record && kind !== FROM_COMPUTER.admit && kind !== FROM_COMPUTER.close) return null
  if (bytes.length < 5) return null
  const body = bytes.subarray(5)
  if (kind !== FROM_COMPUTER.record && body.length > 0) return null
  // A record over MAX_RECORD is still read as one, so the relay can refuse it by its own name.
  if (kind === FROM_COMPUTER.record && body.length === 0) return null
  return { kind, connection: new DataView(data).getUint32(1), body }
}

/** A relay ID as a path names it: base64url without padding, in its one spelling, as the Connect link writes it. */
export function readRelayId(text: string): Uint8Array | null {
  return readBase64url(text, RELAY_ID_LENGTH)
}

/** Only the unpadded, canonical spelling may enter a signed message. */
export function readBase64url(text: string, length?: number): Uint8Array | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null
  if (length !== undefined && text.length !== Math.ceil(length * 4 / 3)) return null
  const bytes = decodeBase64url(text)
  return base64url(bytes) === text ? bytes : null
}

/** Base64url without padding, read leniently: only for text this relay wrote or has already checked. */
export function decodeBase64url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)), character => character.charCodeAt(0))
}

/** Answers an attach with a socket closed at once by name, so the apps read every refusal the same way. */
export function refuse(reason: CloseReason): Response {
  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  closeWith(server, reason)
  logEvent(`refused.${reason}`)
  return new Response(null, { status: 101, webSocket: client })
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const ATTACH_CONTEXT = new TextEncoder().encode('sotto-connect attach v1\n')

/**
 * What the computer signs to take its relay ID, the same bytes as the desktop's `attachMessage`: a context string, the
 * relay's origin with its length, the relay ID and the challenge. Naming the origin keeps a signature for one relay
 * from attaching at another.
 */
export function attachMessage(origin: string, relayId: Uint8Array, challenge: Uint8Array): Uint8Array {
  const relay = new TextEncoder().encode(origin)
  const out = new Uint8Array(ATTACH_CONTEXT.length + 2 + relay.length + relayId.length + challenge.length)
  let at = 0
  for (const part of [ATTACH_CONTEXT, new Uint8Array([relay.length >> 8, relay.length & 0xff]), relay, relayId, challenge]) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/**
 * Whether a proof takes this relay ID: the signing key must be the one the relay ID is made from (the first 16 bytes
 * of its SHA-256), and the signature must be over this relay's attach message for this challenge.
 */
export async function provesRelayId(origin: string, relayId: Uint8Array, challenge: Uint8Array, proof: Uint8Array): Promise<boolean> {
  return verifiesRelaySignature(relayId, attachMessage(origin, relayId, challenge), proof)
}

/** Both attach and push proofs carry the public signing key followed by its signature. */
export async function verifiesRelaySignature(relayId: Uint8Array, message: Uint8Array, proof: Uint8Array): Promise<boolean> {
  if (proof.length !== PROOF_LENGTH) return false
  const signingKey = proof.slice(0, SIGNING_KEY_LENGTH)
  const signature = proof.slice(SIGNING_KEY_LENGTH)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', signingKey))
  if (!equalBytes(digest.subarray(0, RELAY_ID_LENGTH), relayId)) return false
  try {
    const key = await crypto.subtle.importKey('raw', signingKey, { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, message)
  } catch {
    // A key Web Crypto will not take proves nothing.
    return false
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let difference = 0
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index]
  return difference === 0
}

/** Logs carry stable event names and counts only: never a relay ID, an address or a byte of a record. */
export function logEvent(name: string, count?: number): void {
  console.log(JSON.stringify(count === undefined ? { event: name } : { event: name, count }))
}
