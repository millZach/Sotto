import { deflateRawSync, inflateRawSync } from 'node:zlib'

import { HOST_MAX_FRAME_BYTES } from '../../shared/hostProtocol'
import { NOISE_MAX_PLAINTEXT, type Receiver, type Sender } from './noise'

/**
 * Sotto Connect's records (ADR-0224, decision 4). Each record is one Noise transport message. Inside the seal it is
 *
 *   flags (1 byte) | stream (4 bytes, big-endian) | body
 *
 * where flag 0x01 says the record ends its message and 0x02 says its body is raw deflate. A message longer than one
 * record is cut across several records of its stream, in order, and joined on arrival; every record but a message's
 * last carries a full body. Records of different streams may interleave, with at most two whole messages' worth of
 * bodies half read at once. Stream 0 carries the HTTP-shaped calls; each socket is its own stream. A message is
 * capped at a host protocol frame, and stream 0's calls at the host listener's 8192 bytes. Any error ends the connection.
 *
 * Each record's body is deflated on its own, with nothing shared between records, and only when that makes it
 * smaller. A record carrying a pairing token or a session is never deflated, so how well a secret compresses never
 * shows in its length; the relay still sees every record's length, as ADR-0224 says. Never deflated: `pair`,
 * `session`, `revoke` and `push` on stream 0, which carry a code, token, session or alert key, and every phone's record
 * on a socket stream, since each request there names its session.
 * Send any message carrying a secret beside text a peer chose with `{ deflate: false }`.
 */

export const CONTROL_STREAM = 0
const MAX_CONTROL_CALL = 8 * 1024
export const MAX_STREAM = 0xffff_ffff
/** The largest message a stream carries, the same as a host protocol frame. */
export const MAX_RECORD_MESSAGE = HOST_MAX_FRAME_BYTES

const ENDS_MESSAGE = 0x01
const DEFLATED = 0x02
const HEADER_LENGTH = 5
const TOO_LONG = `A message is at most ${MAX_RECORD_MESSAGE} bytes.`
const CONNECT_AGAIN = 'Connect again.'
/** The most a record's body holds, raw or deflated, so a sealed record is at most one Noise message. */
export const MAX_RECORD_BODY = NOISE_MAX_PLAINTEXT - HEADER_LENGTH

/** Which end wrote a record: the phone starts each connection, the computer answers. */
export type ConnectEnd = 'phone' | 'computer'
/** The calls stream 0 carries. */
export type ControlCall = 'health' | 'pair' | 'session' | 'revoke' | 'push'

export class RecordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecordError'
  }
}

/** Whether a message may be deflated: never when it may carry a pairing code, a token or a session. */
export function mayDeflate(from: ConnectEnd, stream: number, call?: ControlCall): boolean {
  if (stream === CONTROL_STREAM) return call === 'health'
  return from === 'computer'
}

function checkStream(stream: number): void {
  if (!Number.isInteger(stream) || stream < 0 || stream > MAX_STREAM) throw new RecordError(`A stream number is a whole number from 0 to ${MAX_STREAM}.`)
}

/** Cuts this end's messages into records and seals them. */
export class RecordWriter {
  constructor(private readonly send: Sender, private readonly from: ConnectEnd) {}

  /**
   * The sealed records for one message. Each is sealed with the next nonce, so they must be sent in this order and
   * before anything else this writer seals. Stream 0 names its call, which decides whether the message may be
   * deflated. A socket stream names none. Send any message carrying a secret beside text a peer chose with
   * `{ deflate: false }` so its compressed length cannot give the secret away.
   */
  write(stream: number, message: Uint8Array, call?: ControlCall, options?: { deflate?: boolean }): Buffer[] {
    checkStream(stream)
    if ((stream === CONTROL_STREAM) !== (call !== undefined)) throw new RecordError('Stream 0 names its call, and only stream 0 does.')
    if (message.length > MAX_RECORD_MESSAGE) throw new RecordError(TOO_LONG)
    const deflate = mayDeflate(this.from, stream, call) && options?.deflate !== false
    const records: Buffer[] = []
    let start = 0
    do {
      const chunk = message.subarray(start, start + MAX_RECORD_BODY)
      start += chunk.length
      const packed = deflate && chunk.length > 0 ? deflateRawSync(chunk) : null
      const small = packed !== null && packed.length < chunk.length
      const header = Buffer.alloc(HEADER_LENGTH)
      header[0] = (start >= message.length ? ENDS_MESSAGE : 0) | (small ? DEFLATED : 0)
      header.writeUInt32BE(stream, 1)
      records.push(this.send.encrypt(Buffer.concat([header, small ? packed : chunk])))
    } while (start < message.length)
    return records
  }
}

/** A whole message read from one stream. */
export interface StreamMessage {
  stream: number
  message: Buffer
  /**
   * Whether any of its records came deflated. On stream 0 only the call says whether that was allowed, so whatever
   * reads the call refuses a deflated `pair`, `session`, `revoke` or `push` (see `mayDeflate`).
   */
  deflated: boolean
}

/**
 * Opens the other end's records and joins each stream's messages. `from` is the end that wrote them, so the computer
 * refuses a deflated record on a phone's socket stream, which only a writer breaking the rule could send.
 */
export class RecordReader {
  /** Each stream's message still arriving: its records' bodies so far and their total length. */
  private readonly partial = new Map<number, { parts: Buffer[]; length: number; deflated: boolean }>()
  private buffered = 0
  private failed = false

  constructor(private readonly receive: Receiver, private readonly from: ConnectEnd) {}

  /**
   * Opens one record. Returns the message it finishes, or null while its stream's message is still arriving. After
   * any error the reader refuses everything, since the records that follow can no longer be trusted to line up.
   */
  read(record: Uint8Array): StreamMessage | null {
    if (this.failed) throw new RecordError(`This connection already failed. ${CONNECT_AGAIN}`)
    try {
      return this.open(record)
    } catch (error) {
      this.failed = true
      // A record that did not open fails in Noise, whose message may already end by saying to connect again; the
      // caller hears what happened once, then that the connection is over and what to do.
      const message = error instanceof Error ? error.message : 'A record did not open.'
      const reason = message.endsWith(CONNECT_AGAIN) ? message.slice(0, -CONNECT_AGAIN.length).trimEnd() : message
      throw new RecordError(`${reason} The message it belonged to is lost, and nothing more can be read on this connection. ${CONNECT_AGAIN}`)
    }
  }

  /**
   * Call when the connection ends to check for a truncated message on any stream. By design a cut between whole
   * messages is indistinguishable from a clean close. Each call expects a reply, so a lost reply leaves it unanswered.
   */
  finish(): void {
    this.failed = true
    if (this.partial.size === 0) return
    throw new RecordError(`A message was truncated when the connection ended. The message is lost, and nothing more can be read on this connection. ${CONNECT_AGAIN}`)
  }

  private open(record: Uint8Array): StreamMessage | null {
    const plain = this.receive.decrypt(record)
    if (plain.length < HEADER_LENGTH) throw new RecordError('A record is shorter than its header.')
    const flags = plain[0]!
    if (flags & ~(ENDS_MESSAGE | DEFLATED)) throw new RecordError('A record has flags this version does not know.')
    const stream = plain.readUInt32BE(1)
    if (flags & DEFLATED && stream !== CONTROL_STREAM && !mayDeflate(this.from, stream)) throw new RecordError('A record that may carry a session was compressed.')
    const body = flags & DEFLATED ? inflated(plain.subarray(HEADER_LENGTH)) : plain.subarray(HEADER_LENGTH)

    const arriving = this.partial.get(stream) ?? { parts: [], length: 0, deflated: false }
    const length = arriving.length + body.length
    if (stream === CONTROL_STREAM && this.from === 'phone' && length > MAX_CONTROL_CALL) throw new RecordError('A stream 0 call is at most 8 KiB.')
    if (length > MAX_RECORD_MESSAGE) throw new RecordError(TOO_LONG)
    if (this.buffered + body.length > MAX_RECORD_MESSAGE * 2) throw new RecordError('Too many messages are half read at once.')
    arriving.parts.push(body)
    arriving.length = length
    arriving.deflated ||= (flags & DEFLATED) !== 0

    if (!(flags & ENDS_MESSAGE)) {
      // A writer fills every record but a message's last, so a short one is not ours and could pile up streams.
      if (body.length !== MAX_RECORD_BODY) throw new RecordError('A record that does not end its message must be full.')
      this.partial.set(stream, arriving)
      this.buffered += body.length
      return null
    }
    this.buffered -= length - body.length
    this.partial.delete(stream)
    return { stream, message: arriving.parts.length === 1 ? arriving.parts[0]! : Buffer.concat(arriving.parts, length), deflated: arriving.deflated }
  }
}

function inflated(body: Buffer): Buffer {
  try {
    // Node's types only describe the Buffer returned without info.
    const { buffer, engine } = inflateRawSync(body, { maxOutputLength: MAX_RECORD_BODY, info: true }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    // bytesWritten counts compressed input read, so less than body.length means bytes followed the deflate stream.
    if (engine.bytesWritten === body.length) return buffer
  } catch {
    throw new RecordError('A record\'s compressed body did not open.')
  }
  throw new RecordError('A record has bytes after its deflate stream.')
}
