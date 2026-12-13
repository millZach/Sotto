import { ATTACH_CHALLENGE_LENGTH, ConnectKeyError, INVALID_RELAY_ADDRESS, connectPublicKey, relayIdOf, signAttach, type ConnectKey } from './keys'
import { NOISE_MAX_MESSAGE as MAX_RECORD } from './noise'
import { relayOrigin } from './relayAddress'

// Twin of workers/connect/src/wire.ts. The relay is a separate package.
export const TO_COMPUTER = { challenge: 0x00, attached: 0x01, phoneOpened: 0x02, phoneRecord: 0x03, phoneClosed: 0x04 } as const
export const FROM_COMPUTER = { proof: 0x80, record: 0x83, admit: 0x85, close: 0x86 } as const
/** The whole proof frame, including its kind byte. */
export const PROOF_LENGTH = 1 + 32 + 64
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
type CloseReason = keyof typeof CLOSE
const closeReasons = Object.keys(CLOSE) as CloseReason[]

export type ConnectRelayStatus =
  | { state: 'connecting' | 'attached' }
  | { state: 'refused'; reason: CloseReason }
  | { state: 'retrying'; delayMs: number }

export interface ConnectRelayOptions {
  relayAddress: string
  key: ConnectKey
  onStatus(status: ConnectRelayStatus): void
  onPhoneOpened(connection: number): void
  onPhoneRecord(connection: number, record: Buffer): void
  onPhoneClosed(connection: number): void
  /** Tests route the secure URL to a loopback relay without changing the origin the computer signs. */
  webSocket?: (url: string) => WebSocket
}

const FIRST_WINDOW_MS = 2_000
const MAX_WINDOW_MS = 60_000

/** One computer's attachment (ADR-0224). Only a lost attachment starts a timer. An idle relay can hibernate. */
export class ConnectRelayClient {
  private readonly origin: string
  private readonly url: string
  private readonly signingPublicKey: Buffer
  private readonly phones = new Set<number>()
  private socket: WebSocket | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private windowMs = FIRST_WINDOW_MS
  private stopped = false

  constructor(private readonly options: ConnectRelayOptions) {
    const origin = relayOrigin(options.relayAddress)
    if (!origin) throw new ConnectKeyError(INVALID_RELAY_ADDRESS)
    this.origin = origin
    this.signingPublicKey = connectPublicKey(options.key).signingPublicKey
    const id = relayIdOf(this.signingPublicKey).toString('base64url')
    this.url = origin.replace(/^https:/, 'wss:') + '/v1/relay/' + id + '/computer'
    this.connect()
  }

  send(connection: number, record: Uint8Array): void {
    if (!record.length || record.length > MAX_RECORD) throw new RangeError('A Connect record must be between 1 and 65,535 bytes.')
    this.write(FROM_COMPUTER.record, connection, record)
  }

  admit(connection: number): void { this.write(FROM_COMPUTER.admit, connection) }

  close(connection: number): void {
    this.write(FROM_COMPUTER.close, connection)
    this.phoneClosed(connection)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retry)
    this.socket?.close()
    this.socket = undefined
    for (const connection of this.phones) this.phoneClosed(connection)
  }

  private write(kind: number, connection: number, record?: Uint8Array): void {
    if (!this.phones.has(connection) || this.socket?.readyState !== WebSocket.OPEN) return
    const frame = Buffer.alloc(5 + (record?.length ?? 0))
    frame[0] = kind
    frame.writeUInt32BE(connection, 1)
    if (record) frame.set(record, 5)
    this.socket.send(frame)
  }

  private phoneClosed(connection: number): void {
    if (this.phones.delete(connection)) this.options.onPhoneClosed(connection)
  }

  private connect(): void {
    if (this.stopped) return
    this.options.onStatus({ state: 'connecting' })
    if (this.stopped) return
    const socket = this.options.webSocket?.(this.url) ?? new WebSocket(this.url)
    this.socket = socket
    // Only a peer's close code names a refusal. An error may precede the close that carries it.
    let localClose = false
    socket.onclose = event => this.disconnected(socket, localClose ? undefined : event.code)
    const target = URL.parse(socket.url)
    const loopback = target?.protocol === 'ws:' && ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)
    if (target?.protocol !== 'wss:' && !loopback) {
      localClose = true
      socket.close()
      return
    }
    socket.binaryType = 'arraybuffer'
    const malformed = () => {
      localClose = true
      socket.close(CLOSE.malformed, 'malformed')
    }
    let waitingFor: 'challenge' | 'attached' | 'phone' = 'challenge'
    socket.onmessage = event => {
      if (socket !== this.socket || localClose) return
      if (!(event.data instanceof ArrayBuffer)) return malformed()
      const frame = Buffer.from(event.data)
      const kind = frame[0]
      if (waitingFor === 'challenge') {
        if (kind !== TO_COMPUTER.challenge || frame.length !== 1 + ATTACH_CHALLENGE_LENGTH) return malformed()
        const signature = signAttach(this.options.key, this.origin, frame.subarray(1))
        socket.send(Buffer.concat([Buffer.from([FROM_COMPUTER.proof]), this.signingPublicKey, signature]))
        waitingFor = 'attached'
      } else if (waitingFor === 'attached') {
        if (kind !== TO_COMPUTER.attached || frame.length !== 1) return malformed()
        waitingFor = 'phone'
        this.windowMs = FIRST_WINDOW_MS
        this.options.onStatus({ state: 'attached' })
      } else {
        if (frame.length < 5) return malformed()
        const connection = frame.readUInt32BE(1)
        if (kind === TO_COMPUTER.phoneOpened && frame.length === 5) {
          this.phones.add(connection)
          this.options.onPhoneOpened(connection)
        } else if (kind === TO_COMPUTER.phoneRecord && frame.length > 5 && frame.length <= 5 + MAX_RECORD) {
          if (this.phones.has(connection)) this.options.onPhoneRecord(connection, frame.subarray(5))
        } else if (kind === TO_COMPUTER.phoneClosed && frame.length === 5) {
          this.phoneClosed(connection)
        } else malformed()
      }
    }
  }

  private disconnected(socket: WebSocket, code?: number): void {
    if (socket !== this.socket) return
    this.socket = undefined
    for (const connection of this.phones) this.phoneClosed(connection)
    const reason = closeReasons.find(name => CLOSE[name] === code)
    if (reason) this.options.onStatus({ state: 'refused', reason })
    if (this.stopped || reason === 'replaced') return
    // Equal jitter: wait between half the current window and the whole window.
    const delayMs = Math.round(this.windowMs * (1 + Math.random()) / 2)
    this.windowMs = Math.min(this.windowMs * 2, MAX_WINDOW_MS)
    this.retry = setTimeout(() => this.connect(), delayMs)
    this.options.onStatus({ state: 'retrying', delayMs })
  }
}
