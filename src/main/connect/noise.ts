import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { inspect } from 'node:util'

/**
 * Noise for Sotto Connect (ADR-0224 decision 4): `Noise_IK_25519_ChaChaPoly_SHA256` for every connection after
 * pairing, and `Noise_IKpsk2_25519_ChaChaPoly_SHA256` for pairing, where the Connect link's one-time secret is the
 * pre-shared key. Built on `node:crypto` alone, so Sotto Connect adds no runtime dependency. It is held to published
 * vectors from an implementation that is not ours (`tests/fixtures/connect/noise-vectors.json`).
 *
 * The phone is always the initiator: it knows the computer's static key from the Connect link. The computer is the
 * responder, learns the phone's static key from the first message, and may name the pre-shared key only then, once it
 * has read which link the phone is pairing with.
 *
 * Electron-free, so the headless host imports it as it imports `../agents/pairing`.
 */

export type NoisePattern = 'IK' | 'IKpsk2'

/** Noise's limit on one message, handshake or transport, tag included. */
export const NOISE_MAX_MESSAGE = 65_535
/** Each direction rekeys after this many records it sends, counted the same on both ends and never by the clock. */
export const REKEY_EVERY = 2 ** 20
export const KEY_LENGTH = 32
const TAG_LENGTH = 16
const HASH_LENGTH = 32
/** The most one transport message can carry once its tag is added. */
export const NOISE_MAX_PLAINTEXT = NOISE_MAX_MESSAGE - TAG_LENGTH

const PROTOCOL_NAMES: Record<NoisePattern, string> = {
  IK: 'Noise_IK_25519_ChaChaPoly_SHA256',
  IKpsk2: 'Noise_IKpsk2_25519_ChaChaPoly_SHA256',
}

/* X25519 keys arrive as 32 raw bytes; node:crypto takes them wrapped in their fixed DER headers. */
const X25519_PRIVATE_DER = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_PUBLIC_DER = Buffer.from('302a300506032b656e032100', 'hex')

function privateKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_LENGTH) throw new NoiseError('A private key must be 32 bytes.')
  return createPrivateKey({ key: Buffer.concat([X25519_PRIVATE_DER, raw]), format: 'der', type: 'pkcs8' })
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_LENGTH) throw new NoiseError('A public key must be 32 bytes.')
  return createPublicKey({ key: Buffer.concat([X25519_PUBLIC_DER, raw]), format: 'der', type: 'spki' })
}

/** The 32-byte public key of a 32-byte X25519 private key. */
export function x25519PublicKey(privateKey: Uint8Array): Buffer {
  const pem = privateKeyObject(privateKey).export({ format: 'pem', type: 'pkcs8' })
  return createPublicKey(pem).export({ format: 'der', type: 'spki' }).subarray(X25519_PUBLIC_DER.length)
}

/** An X25519 key pair as raw 32-byte keys. */
export interface X25519KeyPair {
  privateKey: Buffer
  publicKey: Buffer
}

/** A new X25519 key pair as raw bytes. */
export function x25519KeyPair(): X25519KeyPair {
  const pair = generateKeyPairSync('x25519')
  return {
    privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(X25519_PRIVATE_DER.length),
    publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(X25519_PUBLIC_DER.length),
  }
}

const ZERO_SECRET = Buffer.alloc(KEY_LENGTH)

function dh(privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  const secret = diffieHellman({ privateKey: privateKeyObject(privateKey), publicKey: publicKeyObject(publicKey) })
  // A backstop in case the derivation ever returns all zeros instead of throwing.
  if (secret.equals(ZERO_SECRET)) throw new NoiseError('The public key produced an all-zero shared secret.')
  return secret
}

/** Any private key will do to try a public one: a low-order key gives an all-zero secret with every one. */
const PROBE_PRIVATE_KEY = Buffer.alloc(KEY_LENGTH, 1)

/** The field X25519 works in, 2^255 - 19. A canonical public key is a number below it. */
const X25519_FIELD = 2n ** 255n - 19n

/**
 * Whether a public key can take part in a handshake as written. A low-order X25519 key, such as 32 zero bytes, makes
 * every shared secret zero, which dh refuses. A key that is not canonical (its top bit set, or a number at or
 * past the field) agrees the same secret as another spelling of it, but Noise hashes the bytes as given, so a handshake
 * pinned to it fails against the computer's real key.
 */
export function isUsableX25519PublicKey(publicKey: Uint8Array): boolean {
  if (publicKey.length !== KEY_LENGTH) return false
  if (BigInt('0x' + Buffer.from(publicKey).reverse().toString('hex')) >= X25519_FIELD) return false
  try {
    dh(PROBE_PRIVATE_KEY, publicKey)
    return true
  } catch {
    return false
  }
}

/** A handshake or transport failure. The connection it belongs to is finished and must be closed. */
export class NoiseError extends Error {
  override name = 'NoiseError'
}

/* ---------- symmetric state (Noise section 5.1 and 5.2) ---------- */

function sha256(...parts: Uint8Array[]): Buffer {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

function hmac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const mac = createHmac('sha256', key)
  for (const part of parts) mac.update(part)
  return mac.digest()
}

/** Noise's HKDF: two or three outputs of HASHLEN bytes from the chaining key and input key material. */
function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Buffer, Buffer, Buffer] {
  const temp = hmac(chainingKey, input)
  const one = hmac(temp, Uint8Array.of(1))
  const two = hmac(temp, one, Uint8Array.of(2))
  const three = hmac(temp, two, Uint8Array.of(3))
  return [one, two, three]
}

function nonceBytes(n: bigint): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64LE(n, 4)
  return nonce
}

function seal(key: Uint8Array, n: bigint, ad: Uint8Array, plaintext: Uint8Array): Buffer {
  const cipher = createCipheriv('chacha20-poly1305', key, nonceBytes(n), { authTagLength: TAG_LENGTH })
  cipher.setAAD(ad, { plaintextLength: plaintext.length })
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

function open(key: Uint8Array, n: bigint, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
  if (ciphertext.length < TAG_LENGTH) throw new NoiseError('A sealed message is shorter than its tag.')
  const body = ciphertext.subarray(0, ciphertext.length - TAG_LENGTH)
  const decipher = createDecipheriv('chacha20-poly1305', key, nonceBytes(n), { authTagLength: TAG_LENGTH })
  decipher.setAAD(ad, { plaintextLength: body.length })
  decipher.setAuthTag(ciphertext.subarray(body.length))
  try {
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch {
    throw new NoiseError('A sealed message did not open, so it was refused and nothing in it was read. Connect again.')
  }
}

const MAX_NONCE = 2n ** 64n - 1n

/**
 * One direction of a finished handshake. Each record uses the next nonce and zero-length associated data, as Noise's
 * transport does, so a record replayed, dropped or reordered fails to open. Every `REKEY_EVERY` records the key is
 * replaced by Noise's `Rekey()`, on the sender after sealing and on the receiver after opening, so both ends turn at
 * the same record. Nothing else can rekey it, so the two ends cannot fall out of step.
 */
export class CipherState {
  [inspect.custom](): string { return 'CipherState { [redacted] }' }

  private key: Buffer
  private n = 0n
  private readonly rekeyEvery: bigint

  /** `rekeyEvery` is for tests alone; everything else uses `REKEY_EVERY`, which both ends must share. */
  constructor(key: Uint8Array, rekeyEvery: number = REKEY_EVERY, private readonly transport = { failed: false }) {
    if (key.length !== KEY_LENGTH) throw new NoiseError('A cipher key must be 32 bytes.')
    this.key = Buffer.from(key)
    this.rekeyEvery = BigInt(rekeyEvery)
  }

  /** How many records this direction has carried. */
  get count(): bigint { return this.n }

  encrypt(plaintext: Uint8Array): Buffer {
    return this.record(() => {
      if (plaintext.length > NOISE_MAX_PLAINTEXT) throw new NoiseError(`A record holds at most ${NOISE_MAX_PLAINTEXT} bytes.`)
      return seal(this.key, this.n, EMPTY, plaintext)
    })
  }

  decrypt(ciphertext: Uint8Array): Buffer {
    return this.record(() => {
      if (ciphertext.length > NOISE_MAX_MESSAGE) throw new NoiseError(`A record is at most ${NOISE_MAX_MESSAGE} bytes.`)
      return open(this.key, this.n, EMPTY, ciphertext)
    })
  }

  private record(run: () => Buffer): Buffer {
    if (this.transport.failed) throw new NoiseError('This transport already failed. Connect again.')
    try {
      // The last nonce is reserved for Noise's `Rekey()`.
      if (this.n >= MAX_NONCE) throw new NoiseError('This connection has used every nonce. Connect again.')
      const result = run()
      this.afterRecord()
      return result
    } catch (error) {
      this.transport.failed = true
      throw error
    }
  }

  private afterRecord(): void {
    this.n++
    if (this.n % this.rekeyEvery === 0n) this.key = rekeyed(this.key)
  }
}

/** Noise's `Rekey()`: the new key is the old one sealing 32 zero bytes at the reserved last nonce. */
function rekeyed(key: Buffer): Buffer {
  return seal(key, MAX_NONCE, EMPTY, Buffer.alloc(KEY_LENGTH)).subarray(0, KEY_LENGTH)
}

const EMPTY = new Uint8Array(0)

class SymmetricState {
  [inspect.custom](): string { return 'SymmetricState { [redacted] }' }

  h: Buffer
  ck: Buffer
  private k: Buffer | null = null
  private n = 0n

  constructor(protocolName: string) {
    const name = Buffer.from(protocolName, 'ascii')
    this.h = name.length <= HASH_LENGTH ? Buffer.concat([name, Buffer.alloc(HASH_LENGTH - name.length)]) : sha256(name)
    this.ck = Buffer.from(this.h)
  }

  mixHash(data: Uint8Array): void { this.h = sha256(this.h, data) }

  mixKey(input: Uint8Array): void {
    const [ck, k] = hkdf(this.ck, input)
    this.ck = ck
    this.k = k
    this.n = 0n
  }

  mixKeyAndHash(input: Uint8Array): void {
    const [ck, h, k] = hkdf(this.ck, input)
    this.ck = ck
    this.mixHash(h)
    this.k = k
    this.n = 0n
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    const out = this.k ? seal(this.k, this.n++, this.h, plaintext) : Buffer.from(plaintext)
    this.mixHash(out)
    return out
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const out = this.k ? open(this.k, this.n, this.h, ciphertext) : Buffer.from(ciphertext)
    if (this.k) this.n++
    this.mixHash(ciphertext)
    return out
  }

  split(): [Buffer, Buffer] {
    const [one, two] = hkdf(this.ck, EMPTY)
    return [one, two]
  }
}

/* ---------- the handshake ---------- */

export type HandshakeOptions = {
  pattern: NoisePattern
  /** Bound into the handshake hash; both ends must use the same bytes. */
  prologue?: Uint8Array
  /** This end's static X25519 private key. */
  staticPrivateKey: Uint8Array
  /** The initiator's copy of the responder's static public key, pinned from the Connect link. */
  remoteStaticKey?: Uint8Array
  /** IKpsk2's pre-shared key. The responder may name it later with `setPsk`, once it has read the first message. */
  psk?: Uint8Array
} & (
  | {
      /** The phone starts; the computer answers. */
      initiator: true
    }
  | {
      initiator: false
      /** Called with the initiator's static key once message 1's payload opens. Returning false refuses message 2. */
      authorize(remoteStatic: Buffer): boolean
    }
)

/** The sending direction of a transport: it can only seal. */
export interface Sender {
  encrypt(plaintext: Uint8Array): Buffer
  readonly count: bigint
}

/** The receiving direction of a transport: it can only open. */
export interface Receiver {
  decrypt(ciphertext: Uint8Array): Buffer
  readonly count: bigint
}

export interface Transport {
  /** Seals what this end sends. */
  send: Sender
  /** Opens what this end receives. */
  receive: Receiver
  /** The handshake hash, the same on both ends: proof both saw the same handshake. */
  handshakeHash: Buffer
  /**
   * The other end's static public key. Each end has proven it holds the matching private key. In IKpsk2 the computer
   * does not yet know the phone holds the pairing secret: that is proven only when the phone's first record opens.
   */
  remoteStaticKey: Buffer
}

function sender(cipher: CipherState): Sender {
  return { encrypt: plaintext => cipher.encrypt(plaintext), get count() { return cipher.count } }
}

function receiver(cipher: CipherState): Receiver {
  return { decrypt: ciphertext => cipher.decrypt(ciphertext), get count() { return cipher.count } }
}

/**
 * One Noise handshake, IK or IKpsk2:
 *
 *   <- s
 *   ...
 *   -> e, es, s, ss
 *   <- e, ee, se        (IKpsk2 adds psk at the end)
 *
 * Two messages, the initiator's then the responder's. Any failure ends the handshake for good.
 * The first message is replayable in both IK and IKpsk2, since IKpsk2 mixes in the pre-shared key only in message 2.
 * The responder must allow for a replay when spending a live Connect link.
 */
export class Handshake {
  [inspect.custom](): string { return 'Handshake { [redacted] }' }

  private readonly pattern: NoisePattern
  private readonly initiator: boolean
  private readonly authorize: ((remoteStatic: Buffer) => boolean) | undefined
  private authorized = false
  private readonly state: SymmetricState
  private readonly s: X25519KeyPair
  private e: X25519KeyPair | null = null
  private rs: Buffer | null
  private re: Buffer | null = null
  private psk: Buffer | null
  private step = 0
  private failed = false
  private wasSplit = false

  constructor(options: HandshakeOptions) {
    // Everything is copied now, so a caller changing its options or buffers later cannot change this handshake.
    const { pattern, initiator, staticPrivateKey, remoteStaticKey, psk } = options
    if (!Object.hasOwn(PROTOCOL_NAMES, pattern)) throw new NoiseError(`Unknown pattern ${String(pattern)}.`)
    if (initiator && !remoteStaticKey) throw new NoiseError('The initiator needs the responder\'s static key.')
    if (!initiator && remoteStaticKey) throw new NoiseError('The responder learns the initiator\'s static key from its first message.')
    if (pattern === 'IK' && psk) throw new NoiseError('IK takes no pre-shared key.')
    if (psk && psk.length !== KEY_LENGTH) throw new NoiseError('A pre-shared key must be 32 bytes.')
    this.s = { privateKey: Buffer.from(staticPrivateKey), publicKey: x25519PublicKey(staticPrivateKey) }
    if (remoteStaticKey) publicKeyObject(remoteStaticKey)
    this.rs = remoteStaticKey ? Buffer.from(remoteStaticKey) : null
    this.psk = psk ? Buffer.from(psk) : null
    this.pattern = pattern
    this.initiator = initiator
    this.authorize = initiator ? undefined : options.authorize
    this.state = new SymmetricState(PROTOCOL_NAMES[pattern])
    this.state.mixHash(options.prologue ?? EMPTY)
    this.state.mixHash(initiator ? this.rs! : this.s.publicKey)
  }

  /** True once both messages have passed. */
  get finished(): boolean { return this.step === 2 && !this.failed }

  /** The initiator's static key, known to the responder once it has read the first message. */
  get remoteStaticKey(): Buffer | null { return this.rs ? Buffer.from(this.rs) : null }

  /** The responder's way to name IKpsk2's key after reading which link the first message is for. */
  setPsk(psk: Uint8Array): void {
    if (this.pattern !== 'IKpsk2') throw new NoiseError('IK takes no pre-shared key.')
    if (psk.length !== KEY_LENGTH) throw new NoiseError('A pre-shared key must be 32 bytes.')
    if (this.step > 1) throw new NoiseError('The pre-shared key is already used.')
    this.psk = Buffer.from(psk)
  }

  writeMessage(payload: Uint8Array = EMPTY): Buffer {
    return this.guard(() => {
      const mine = this.initiator ? 0 : 1
      if (this.step !== mine) throw new NoiseError('It is not this end\'s turn to write.')
      const out = this.step === 0 ? this.writeFirst(payload) : this.writeSecond(payload)
      if (out.length > NOISE_MAX_MESSAGE) throw new NoiseError(`A handshake message is at most ${NOISE_MAX_MESSAGE} bytes.`)
      this.step++
      return out
    })
  }

  readMessage(message: Uint8Array): Buffer {
    return this.guard(() => {
      const theirs = this.initiator ? 1 : 0
      if (this.step !== theirs) throw new NoiseError('It is not the other end\'s turn to write.')
      if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError(`A handshake message is at most ${NOISE_MAX_MESSAGE} bytes.`)
      const payload = this.step === 0 ? this.readFirst(message) : this.readSecond(message)
      this.step++
      return payload
    })
  }

  /**
   * The two directions of the finished handshake. It can be taken once: a second pair of cipher states would seal
   * with the same keys and nonces as the first.
   */
  split(): Transport {
    if (!this.finished) throw new NoiseError('The handshake has not finished.')
    if (this.wasSplit) throw new NoiseError('This handshake was already split. Start a new one.')
    this.wasSplit = true
    const [one, two] = this.state.split()
    const [send, receive] = this.initiator ? [one, two] : [two, one]
    const transport = { failed: false }
    return {
      send: sender(new CipherState(send, REKEY_EVERY, transport)),
      receive: receiver(new CipherState(receive, REKEY_EVERY, transport)),
      handshakeHash: Buffer.from(this.state.h),
      remoteStaticKey: Buffer.from(this.rs!),
    }
  }

  /* -> e, es, s, ss */
  private writeFirst(payload: Uint8Array): Buffer {
    const e = this.makeEphemeral()
    const parts = [this.writeE(e.publicKey)]
    this.state.mixKey(dh(e.privateKey, this.rs!))
    parts.push(this.state.encryptAndHash(this.s.publicKey))
    this.state.mixKey(dh(this.s.privateKey, this.rs!))
    parts.push(this.state.encryptAndHash(payload))
    return Buffer.concat(parts)
  }

  private readFirst(message: Uint8Array): Buffer {
    const sealedStatic = KEY_LENGTH + TAG_LENGTH
    if (message.length < KEY_LENGTH + sealedStatic + TAG_LENGTH) throw new NoiseError('The first handshake message is too short.')
    this.re = this.readE(message.subarray(0, KEY_LENGTH))
    this.state.mixKey(dh(this.s.privateKey, this.re))
    const theirStatic = this.state.decryptAndHash(message.subarray(KEY_LENGTH, KEY_LENGTH + sealedStatic))
    publicKeyObject(theirStatic)
    this.state.mixKey(dh(this.s.privateKey, theirStatic))
    const payload = this.state.decryptAndHash(message.subarray(KEY_LENGTH + sealedStatic))
    // Only a message whose payload opened proves the sender holds this key, so only then is it the remote static key.
    this.rs = theirStatic
    this.authorized = this.authorize?.(Buffer.from(theirStatic)) === true
    return payload
  }

  /* <- e, ee, se (, psk) */
  private writeSecond(payload: Uint8Array): Buffer {
    if (!this.authorized) throw new NoiseError('This phone is not authorized to connect.')
    const e = this.makeEphemeral()
    const parts = [this.writeE(e.publicKey)]
    this.state.mixKey(dh(e.privateKey, this.re!))
    this.state.mixKey(dh(e.privateKey, this.rs!))
    this.mixPsk()
    parts.push(this.state.encryptAndHash(payload))
    return Buffer.concat(parts)
  }

  private readSecond(message: Uint8Array): Buffer {
    if (message.length < KEY_LENGTH + TAG_LENGTH) throw new NoiseError('The second handshake message is too short.')
    this.re = this.readE(message.subarray(0, KEY_LENGTH))
    this.state.mixKey(dh(this.e!.privateKey, this.re))
    this.state.mixKey(dh(this.s.privateKey, this.re))
    this.mixPsk()
    return this.state.decryptAndHash(message.subarray(KEY_LENGTH))
  }

  private makeEphemeral(): X25519KeyPair {
    // The vector tests preset e to pin the published ephemeral key.
    return this.e ??= x25519KeyPair()
  }

  private writeE(publicKey: Buffer): Buffer {
    this.mixE(publicKey)
    return publicKey
  }

  private readE(publicKey: Uint8Array): Buffer {
    const key = Buffer.from(publicKey)
    publicKeyObject(key)
    this.mixE(key)
    return key
  }

  /** The `e` token. In a psk handshake it also feeds the chaining key (Noise section 9.2). */
  private mixE(publicKey: Buffer): void {
    this.state.mixHash(publicKey)
    if (this.pattern === 'IKpsk2') this.state.mixKey(publicKey)
  }

  private mixPsk(): void {
    if (this.pattern !== 'IKpsk2') return
    if (!this.psk) throw new NoiseError('IKpsk2 needs its pre-shared key before the second message.')
    this.state.mixKeyAndHash(this.psk)
  }

  private guard<T>(run: () => T): T {
    if (this.failed) throw new NoiseError('This handshake already failed. Start a new one.')
    try {
      return run()
    } catch (error) {
      this.failed = true
      throw error instanceof NoiseError ? error : new NoiseError('The handshake failed, so nothing was sent or read. Connect again.')
    }
  }
}
