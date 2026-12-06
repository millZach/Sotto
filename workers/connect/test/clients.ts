import { SELF } from 'cloudflare:test'
import { expect } from 'vitest'
import { attachMessage, base64url, decodeBase64url, FROM_COMPUTER, TO_COMPUTER } from '../src/wire'

export const ORIGIN = 'https://connect.example'

/** One end's WebSocket to the relay, with what it has received so far. */
export class Client {
  readonly received: (Uint8Array | string)[] = []
  closed: { code: number; reason: string } | null = null
  private waiting: (() => void)[] = []

  constructor(readonly socket: WebSocket) {
    // Binary messages arrive as Blobs by default under the WebSocket standard; the tests read bytes.
    socket.binaryType = "arraybuffer"
    socket.addEventListener('message', event => {
      this.received.push(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer))
      this.wake()
    })
    socket.addEventListener('close', event => {
      this.closed = { code: event.code, reason: event.reason }
      this.wake()
    })
    socket.accept()
  }

  send(bytes: Uint8Array | string): void {
    this.socket.send(bytes)
  }

  /** The next binary message. */
  async message(): Promise<Uint8Array> {
    return this.until(() => {
      const next = this.received.shift()
      if (next === undefined) {
        if (this.closed) throw new Error(`closed with ${this.closed.reason} while a message was expected`)
        return undefined
      }
      if (typeof next === 'string') throw new Error('received text')
      return next
    })
  }

  /** The close the relay sent, by its reason. */
  async closeReason(): Promise<string> {
    return (await this.until(() => this.closed ?? undefined)).reason
  }

  private async until<T>(read: () => T | undefined): Promise<T> {
    for (;;) {
      const value = read()
      if (value !== undefined) return value
      await new Promise<void>(resolve => this.waiting.push(resolve))
    }
  }

  private wake(): void {
    const waiting = this.waiting
    this.waiting = []
    for (const resolve of waiting) resolve()
  }
}

let nextAddress = 1
/** A fresh address for each use, so one test's attaches never meet another's address limits. */
export function freshAddress(): string {
  return `192.0.2.${nextAddress++}`
}

export async function open(relayId: string, role: 'computer' | 'phone', address = freshAddress()): Promise<Client> {
  const response = await SELF.fetch(`${ORIGIN}/v1/relay/${relayId}/${role}`, { headers: { Upgrade: 'websocket', 'CF-Connecting-IP': address } })
  expect(response.status).toBe(101)
  return new Client(response.webSocket!)
}

export interface ComputerKey {
  keys: CryptoKeyPair
  publicKey: Uint8Array
  relayId: string
}

/** A computer's signing half, made the way the desktop makes it, and the relay ID it gives. */
export async function makeComputerKey(): Promise<ComputerKey> {
  const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const publicKey = new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', publicKey))
  return { keys, publicKey, relayId: base64url(digest.subarray(0, 16)) }
}

/** The proof frame answering a challenge frame, signed for `origin`. */
export async function proofFor(key: ComputerKey, challengeFrame: Uint8Array, origin = ORIGIN, relayId = key.relayId): Promise<Uint8Array> {
  expect(challengeFrame[0]).toBe(TO_COMPUTER.challenge)
  const message = attachMessage(origin, decodeBase64url(relayId), challengeFrame.subarray(1))
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.keys.privateKey, message))
  return Uint8Array.from([FROM_COMPUTER.proof, ...key.publicKey, ...signature])
}

/** A computer that has proven it holds its relay ID. */
export async function attachComputer(key: ComputerKey, address = freshAddress()): Promise<Client> {
  const computer = await open(key.relayId, 'computer', address)
  computer.send(await proofFor(key, await computer.message()))
  expect(await computer.message()).toEqual(Uint8Array.of(TO_COMPUTER.attached))
  return computer
}

/** A phone on the computer's relay ID, and the connection number the computer was told. */
export async function attachPhone(computer: Client, relayId: string, address = freshAddress()): Promise<{ phone: Client; connection: number }> {
  const phone = await open(relayId, 'phone', address)
  const opened = await computer.message()
  expect(opened[0]).toBe(TO_COMPUTER.phoneOpened)
  expect(opened.length).toBe(5)
  return { phone, connection: new DataView(opened.buffer, opened.byteOffset).getUint32(1) }
}

/** A frame from the computer to one phone connection. */
export function toPhone(kind: number, connection: number, body: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(5 + body.length)
  out[0] = kind
  new DataView(out.buffer).setUint32(1, connection)
  out.set(body, 5)
  return out
}
