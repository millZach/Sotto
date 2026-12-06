// @vitest-environment node
/**
 * Deterministic property tests for `src/host/socketFrames.ts`.
 *
 * Targets historical bug classes in RFC 6455 framing, 32-bit `xorMask`
 * alignment, RFC 7692 `permessage-deflate` negotiation and sync/async FIFO
 * ordering, malformed-frame refusal (`1d73110cf`, `bed62812a`, `ea6806db0`),
 * and unread-output + compression-queue cap accounting (`#2602`, `#2610`,
 * `22a1e195e`, `c0cb45caa`).
 */
import { Duplex, Writable } from 'node:stream'
import { constants as zlibConstants, deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  DEFLATE_MIN_BYTES,
  DEFLATE_SYNC_MAX_BYTES,
  SocketFrames,
  deflateAccepted,
  deflateOffered,
} from '../../../src/host/socketFrames'
import type { SocketCloseReason } from '../../../src/host/socketDisconnects'
import { HOST_MAX_FRAME_BYTES } from '../../../src/shared/hostProtocol'
import { UNICODE_TOKENS } from '../shared/activityGenerators'
import { assertProperty, createRng, shrinkArray, type SeededRng } from '../shared/seededProperty'

interface FrameHarness {
  readonly frames: SocketFrames
  readonly stream: Duplex
  readonly writes: Buffer[]
  readonly messages: string[]
}

function createHarness(client: boolean, deflate = false): FrameHarness {
  const writes: Buffer[] = []
  const messages: string[] = []
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk))
      callback()
    },
  })
  const frames = new SocketFrames(stream, client, text => messages.push(text), { deflate })
  return { frames, stream, writes, messages }
}

const WRITABLE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(Writable.prototype, 'writableLength')!.get!

/**
 * A peer stream whose underlying write never drains so unread bytes accumulate
 * in `writableLength`, plus an optional simulated `extraUnread` offset so cap
 * boundary tests stay fast without allocating 32 MiB buffers.
 */
function createStalledHarness(
  client: boolean,
  deflate: boolean,
  extraUnread = 0,
): { readonly frames: SocketFrames; readonly stream: Duplex; readonly waitForWrites: (expected: number) => Promise<void> } {
  const stream = new Duplex({ read() {}, write() { /* stalled peer */ } })
  if (extraUnread > 0) {
    Object.defineProperty(stream, 'writableLength', {
      configurable: true,
      get() { return (WRITABLE_LENGTH_GETTER.call(this) as number) + extraUnread },
    })
  }
  let writeCount = 0
  let waiter: { expected: number; resolve: () => void } | undefined
  const originalWrite = stream.write.bind(stream)
  stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    const result = (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
    writeCount++
    if (waiter && writeCount >= waiter.expected) {
      const done = waiter.resolve
      waiter = undefined
      done()
    }
    return result
  }) as typeof stream.write
  const frames = new SocketFrames(stream, client, () => {}, { deflate })
  const waitForWrites = (expected: number): Promise<void> => {
    if (writeCount >= expected || frames.isClosed) return Promise.resolve()
    return new Promise<void>(resolve => {
      const finish = (): void => { waiter = undefined; unsubscribe(); resolve() }
      const unsubscribe = frames.onClose(finish)
      waiter = { expected, resolve: finish }
    })
  }
  return { frames, stream, waitForWrites }
}

/** Encodes one RFC 6455 frame with caller-chosen mask bytes, RSV bits, and opcode. */
function buildRawFrame(
  payload: Buffer,
  options: {
    readonly opcode?: number
    readonly final?: boolean
    readonly rsv1?: boolean
    readonly rsv2?: boolean
    readonly rsv3?: boolean
    readonly mask?: readonly [number, number, number, number] | null
  } = {},
): Buffer {
  const opcode = options.opcode ?? 1
  const final = options.final ?? true
  const mask = options.mask === undefined ? ([0x13, 0x37, 0x5a, 0xc9] as const) : options.mask
  const extended = payload.length < 126 ? 0 : payload.length <= 65_535 ? 2 : 8
  const header = Buffer.alloc(2 + extended)
  header[0] = (final ? 0x80 : 0) | (options.rsv1 ? 0x40 : 0) | (options.rsv2 ? 0x20 : 0) | (options.rsv3 ? 0x10 : 0) | (opcode & 0x0f)
  header[1] = (mask ? 0x80 : 0) | (extended === 0 ? payload.length : extended === 2 ? 126 : 127)
  if (extended === 2) header.writeUInt16BE(payload.length, 2)
  else if (extended === 8) header.writeBigUInt64BE(BigInt(payload.length), 2)
  if (!mask) return Buffer.concat([header, payload])
  const maskBuf = Buffer.from(mask)
  const encoded = Buffer.from(payload)
  for (let index = 0; index < encoded.length; index++) {
    encoded[index] = encoded[index]! ^ mask[index & 3]!
  }
  return Buffer.concat([header, maskBuf, encoded])
}

/** Parses all complete frames out of a raw wire buffer for independent verification of outgoing frames. */
function parseWireFrames(wire: Buffer): { opcode: number; final: boolean; rsv1: boolean; masked: boolean; payload: Buffer }[] {
  const out: { opcode: number; final: boolean; rsv1: boolean; masked: boolean; payload: Buffer }[] = []
  let offset = 0
  while (offset < wire.length) {
    const first = wire[offset]!
    const second = wire[offset + 1]!
    const final = (first & 0x80) !== 0
    const rsv1 = (first & 0x40) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    offset += 2
    if (length === 126) { length = wire.readUInt16BE(offset); offset += 2 }
    else if (length === 127) { length = Number(wire.readBigUInt64BE(offset)); offset += 8 }
    let mask: Buffer | undefined
    if (masked) { mask = wire.subarray(offset, offset + 4); offset += 4 }
    const payload = Buffer.from(wire.subarray(offset, offset + length))
    offset += length
    if (mask) {
      for (let index = 0; index < payload.length; index++) payload[index] = payload[index]! ^ mask[index & 3]!
    }
    out.push({ opcode, final, rsv1, masked, payload })
  }
  return out
}

/** Splits `wire` into deterministic TCP chunks with caller-chosen unaligned subarray offsets (0..3). */
function splitIntoChunks(rng: SeededRng, wire: Buffer, maxChunks: number): Buffer[] {
  if (wire.length === 0) return []
  const chunkCount = rng.int(1, Math.min(maxChunks, wire.length))
  const cuts = new Set<number>()
  while (cuts.size < chunkCount - 1) cuts.add(rng.int(1, wire.length - 1))
  const sortedCuts = [0, ...[...cuts].sort((a, b) => a - b), wire.length]
  const chunks: Buffer[] = []
  for (let index = 0; index < sortedCuts.length - 1; index++) {
    const slice = wire.subarray(sortedCuts[index]!, sortedCuts[index + 1]!)
    const leadPad = rng.int(0, 3)
    const backing = Buffer.alloc(slice.length + leadPad + 3, 0xaa)
    slice.copy(backing, leadPad)
    chunks.push(backing.subarray(leadPad, leadPad + slice.length))
    if (rng.bool(0.1)) chunks.push(Buffer.alloc(0))
  }
  return chunks
}

/** Raw sync-flushed deflate without the RFC 7692 4-byte empty tail. */
function rawDeflateNoTail(bytes: Buffer): Buffer {
  const deflated = deflateRawSync(bytes, { finishFlush: zlibConstants.Z_SYNC_FLUSH })
  return deflated.subarray(0, deflated.length - 4)
}

/** Deterministic compressible text of at least `targetBytes` UTF-8 bytes in O(N) time. */
function compressibleText(rng: SeededRng, targetBytes: number): string {
  const words = ['thread ', 'activity ', 'detail ', 'socket ', 'delta ', '"status":"completed" ', 'src/host/ ', 'é ', '\n '] as const
  const wordBytes = words.map(word => Buffer.byteLength(word))
  const parts: string[] = []
  let bytes = 0
  while (bytes < targetBytes) {
    const index = rng.int(0, words.length - 1)
    parts.push(words[index]!)
    bytes += wordBytes[index]!
  }
  return parts.join('')
}

/** Deterministic incompressible ASCII payload (pseudo-random base64-like alphabet). */
function incompressibleText(rng: SeededRng, length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let index = 0; index < length; index++) out += alphabet[rng.int(0, alphabet.length - 1)]!
  return out
}

describe('SocketFrames property tests', () => {
  it('round-trips arbitrary masked and unmasked Unicode frames across unaligned buffers, length boundaries, and TCP splits', () => {
    interface RoundTripCase {
      readonly senderIsClient: boolean
      readonly passKnownByteLength: boolean
      readonly payloads: readonly string[]
      readonly splitSeed: number
      readonly singleChunkLeadPad: number
    }

    const boundaryLengths = [0, 1, 3, 15, 16, 17, 19, 125, 126, 127, 300] as const

    assertProperty<RoundTripCase>({
      name: 'SocketFrames round-trip across xorMask alignment and TCP chunking',
      seed: 0x6455_0001,
      trials: 120,
      generate: (rng) => {
        const count = rng.int(1, 5)
        const payloads = Array.from({ length: count }, () => {
          if (rng.bool(0.35)) {
            const target = rng.pick(boundaryLengths)
            return rng.stringFrom(UNICODE_TOKENS, target, target)
          }
          // Occasionally cross the 65,536-byte 64-bit extended-length header boundary.
          if (rng.bool(0.06)) return `${'a'.repeat(65_536)}${rng.stringFrom(UNICODE_TOKENS, 1, 8)}`
          return rng.stringFrom(UNICODE_TOKENS, 0, 48)
        })
        return {
          senderIsClient: rng.bool(),
          passKnownByteLength: rng.bool(),
          payloads,
          splitSeed: rng.int(1, 0x7fff_ffff),
          singleChunkLeadPad: rng.int(0, 3),
        }
      },
      shrink: (sample) => shrinkArray(sample.payloads)
        .filter(payloads => payloads.length > 0)
        .map(payloads => ({ ...sample, payloads })),
      check: ({ senderIsClient, passKnownByteLength, payloads, splitSeed, singleChunkLeadPad }) => {
        const sender = createHarness(senderIsClient)
        const singleChunkReceiver = createHarness(!senderIsClient)
        const splitChunkReceiver = createHarness(!senderIsClient)
        try {
          for (const text of payloads) {
            const ok = passKnownByteLength
              ? sender.frames.sendText(text, Buffer.byteLength(text))
              : sender.frames.sendText(text)
            expect(ok).toBe(true)
          }
          const wire = Buffer.concat(sender.writes)

          // 1. Single-chunk unaligned feed (`owned === false` unmask path) must not mutate caller buffer.
          const backing = Buffer.alloc(wire.length + singleChunkLeadPad + 3, 0x55)
          wire.copy(backing, singleChunkLeadPad)
          const singleChunk = backing.subarray(singleChunkLeadPad, singleChunkLeadPad + wire.length)
          const beforeSingle = Buffer.from(singleChunk)
          singleChunkReceiver.frames.feed(singleChunk)
          expect(singleChunkReceiver.messages).toEqual(payloads)
          expect(singleChunkReceiver.frames.isClosed).toBe(false)
          expect(singleChunk.equals(beforeSingle)).toBe(true)

          // 2. Multi-chunk random TCP split (`owned === true` in-place unmask + header reassembly path).
          for (const chunk of splitIntoChunks(createRng(splitSeed), wire, 18)) {
            splitChunkReceiver.frames.feed(chunk)
          }
          expect(splitChunkReceiver.messages).toEqual(payloads)
          expect(splitChunkReceiver.frames.isClosed).toBe(false)
        } finally {
          sender.frames.close()
          singleChunkReceiver.frames.close()
          splitChunkReceiver.frames.close()
        }
      },
    })
  })

  it('reassembles arbitrarily fragmented plain and deflated messages with interleaved ping and pong frames', () => {
    interface FragmentCase {
      readonly receiverIsClient: boolean
      readonly compressed: boolean
      readonly text: string
      readonly fragmentCount: number
      readonly pings: readonly Buffer[]
      readonly maskBytes: readonly [number, number, number, number]
    }

    assertProperty<FragmentCase>({
      name: 'fragmented RFC 6455/7692 streams with interleaved control frames',
      seed: 0x7692_f4a9,
      trials: 90,
      generate: (rng) => {
        const compressed = rng.bool(0.5)
        const text = compressed
          ? compressibleText(rng, rng.int(128, 3_000))
          : rng.stringFrom(UNICODE_TOKENS, 0, 120)
        const pingCount = rng.int(0, 4)
        const pings = Array.from({ length: pingCount }, () => {
          const len = rng.int(0, 125)
          const buf = Buffer.alloc(len)
          for (let index = 0; index < len; index++) buf[index] = rng.int(0, 255)
          return buf
        })
        return {
          receiverIsClient: rng.bool(),
          compressed,
          text,
          fragmentCount: rng.int(2, 7),
          pings,
          maskBytes: [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)],
        }
      },
      check: ({ receiverIsClient, compressed, text, fragmentCount, pings, maskBytes }) => {
        const receiver = createHarness(receiverIsClient, compressed)
        try {
          const body = compressed ? rawDeflateNoTail(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8')
          const peerMask = receiverIsClient ? null : maskBytes
          const frames: Buffer[] = []
          // Partition `body` into `fragmentCount` pieces (allowing 0-byte fragments).
          const step = Math.floor(body.length / fragmentCount)
          for (let index = 0; index < fragmentCount; index++) {
            const start = index * step
            const end = index === fragmentCount - 1 ? body.length : (index + 1) * step
            frames.push(buildRawFrame(body.subarray(start, end), {
              opcode: index === 0 ? 1 : 0,
              final: index === fragmentCount - 1,
              rsv1: compressed && index === 0,
              mask: peerMask,
            }))
            // Interleave pings and unsolicited pongs between fragments.
            if (index < pings.length) {
              frames.push(buildRawFrame(pings[index]!, { opcode: 9, final: true, mask: peerMask }))
              frames.push(buildRawFrame(Buffer.from('ignored-pong'), { opcode: 10, final: true, mask: peerMask }))
            }
          }
          for (let extra = fragmentCount; extra < pings.length; extra++) {
            frames.push(buildRawFrame(pings[extra]!, { opcode: 9, final: true, mask: peerMask }))
          }

          const wire = Buffer.concat(frames)
          // Feed in small chunks crossing fragment and header boundaries.
          for (let offset = 0; offset < wire.length; offset += 17) {
            receiver.frames.feed(wire.subarray(offset, offset + 17))
          }

          expect(receiver.frames.isClosed).toBe(false)
          expect(receiver.messages).toEqual([text])
          const replies = parseWireFrames(Buffer.concat(receiver.writes))
          expect(replies).toHaveLength(pings.length)
          for (let index = 0; index < pings.length; index++) {
            expect(replies[index]!.opcode).toBe(10)
            expect(replies[index]!.final).toBe(true)
            expect(replies[index]!.rsv1).toBe(false)
            expect(replies[index]!.masked).toBe(receiverIsClient)
            expect(replies[index]!.payload.equals(pings[index]!)).toBe(true)
          }
        } finally {
          receiver.frames.close()
        }
      },
    })
  })

  it('closes cleanly with exact SocketCloseReason on malformed headers, fragments, UTF-8, and inflate errors', () => {
    type ViolationKind =
      | 'rsv2-or-rsv3'
      | 'rsv1-without-deflate'
      | 'rsv1-on-control-or-continuation'
      | 'wrong-mask-direction'
      | 'unknown-opcode'
      | 'oversize-64bit-header'
      | 'fragmented-control'
      | 'oversize-control'
      | 'unexpected-continuation'
      | 'nested-text-during-fragment'
      | 'invalid-utf8'
      | 'corrupt-deflate'

    interface ViolationCase {
      readonly receiverIsClient: boolean
      readonly deflate: boolean
      readonly kind: ViolationKind
      readonly wire: Buffer
      readonly expectedReason: SocketCloseReason
    }

    const violationKinds: readonly ViolationKind[] = [
      'rsv2-or-rsv3',
      'rsv1-without-deflate',
      'rsv1-on-control-or-continuation',
      'wrong-mask-direction',
      'unknown-opcode',
      'oversize-64bit-header',
      'fragmented-control',
      'oversize-control',
      'unexpected-continuation',
      'nested-text-during-fragment',
      'invalid-utf8',
      'corrupt-deflate',
    ]
    const invalidUtf8Samples = [
      Buffer.from([0x80]),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from([0xe2, 0x28, 0xa1]),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.from([0xf0, 0x90, 0x80]),
      Buffer.from([0xfe, 0xff]),
    ] as const
    const invalidOpcodes = [2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15] as const

    assertProperty<ViolationCase>({
      name: 'malformed WebSocket frames close with exact reason and zero delivered messages',
      seed: 0x0bad_f4a3,
      trials: 120,
      generate: (rng) => {
        const receiverIsClient = rng.bool()
        const validMask = receiverIsClient ? null : ([0x11, 0x22, 0x33, 0x44] as const)
        const kind = rng.pick(violationKinds)
        switch (kind) {
          case 'rsv2-or-rsv3':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('hi'), { rsv2: rng.bool(), rsv3: true, mask: validMask }),
              expectedReason: 'invalid-frame-header',
            }
          case 'rsv1-without-deflate':
            return {
              receiverIsClient,
              deflate: false,
              kind,
              wire: buildRawFrame(rawDeflateNoTail(Buffer.from('hi')), { rsv1: true, mask: validMask }),
              expectedReason: 'invalid-frame-header',
            }
          case 'rsv1-on-control-or-continuation':
            return {
              receiverIsClient,
              deflate: true,
              kind,
              wire: rng.bool()
                ? buildRawFrame(Buffer.from('p'), { opcode: 9, rsv1: true, mask: validMask })
                : Buffer.concat([
                  buildRawFrame(Buffer.from('a'), { opcode: 1, final: false, mask: validMask }),
                  buildRawFrame(Buffer.from('b'), { opcode: 0, final: true, rsv1: true, mask: validMask }),
                ]),
              expectedReason: 'invalid-frame-header',
            }
          case 'wrong-mask-direction':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('hi'), { mask: receiverIsClient ? ([1, 2, 3, 4] as const) : null }),
              expectedReason: 'invalid-frame-header',
            }
          case 'unknown-opcode':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('x'), { opcode: rng.pick(invalidOpcodes), mask: validMask }),
              expectedReason: 'invalid-frame-header',
            }
          case 'oversize-64bit-header': {
            const header = Buffer.alloc(receiverIsClient ? 10 : 14)
            header[0] = 0x81
            header[1] = (receiverIsClient ? 0 : 0x80) | 127
            header.writeBigUInt64BE(BigInt(HOST_MAX_FRAME_BYTES + rng.int(1, 10_000)), 2)
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: header,
              expectedReason: 'frame-size-over-cap',
            }
          }
          case 'fragmented-control':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('p'), { opcode: rng.pick([8, 9, 10] as const), final: false, mask: validMask }),
              expectedReason: 'frame-size-over-cap',
            }
          case 'oversize-control':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.alloc(rng.int(126, 200), 0x41), { opcode: rng.pick([8, 9, 10] as const), final: true, mask: validMask }),
              expectedReason: 'frame-size-over-cap',
            }
          case 'unexpected-continuation':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('orphan'), { opcode: 0, final: true, mask: validMask }),
              expectedReason: 'invalid-fragment',
            }
          case 'nested-text-during-fragment':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: Buffer.concat([
                buildRawFrame(Buffer.from('first'), { opcode: 1, final: false, mask: validMask }),
                buildRawFrame(Buffer.from('second'), { opcode: 1, final: true, mask: validMask }),
              ]),
              expectedReason: 'invalid-fragment',
            }
          case 'invalid-utf8':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from(rng.pick(invalidUtf8Samples)), { opcode: 1, final: true, mask: validMask }),
              expectedReason: 'utf8-decode-failed',
            }
          case 'corrupt-deflate':
            return {
              receiverIsClient,
              deflate: true,
              kind,
              wire: buildRawFrame(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]), { opcode: 1, final: true, rsv1: true, mask: validMask }),
              expectedReason: 'inflate-failed',
            }
        }
      },
      check: ({ receiverIsClient, deflate, wire, expectedReason }) => {
        const receiver = createHarness(receiverIsClient, deflate)
        try {
          receiver.frames.feed(wire)
          expect(receiver.frames.isClosed).toBe(true)
          expect(receiver.stream.destroyed).toBe(true)
          expect(receiver.frames.lastClose?.reason).toBe(expectedReason)
          expect(receiver.messages).toEqual([])
          expect(receiver.writes).toEqual([])
        } finally {
          receiver.frames.close()
        }
      },
    })
  })

  it('agrees with an independent RFC 7692 oracle for deflateOffered and deflateAccepted across arbitrary headers', () => {
    interface NegotiationCase {
      readonly headerParts: readonly string[]
      readonly asArray: boolean
      readonly expectedOffered: boolean
      readonly expectedAccepted: boolean | 'invalid'
    }

    const maybeQuote = (rng: SeededRng, value: string): string => (rng.bool(0.35) ? `"${value}"` : value)
    const maybeUpper = (rng: SeededRng, value: string): string => (rng.bool(0.25) ? value.toUpperCase() : value)

    interface BuiltOffer {
      readonly text: string
      readonly validOffer: boolean
      readonly validAnswer: boolean
    }

    function generateOffer(rng: SeededRng): BuiltOffer {
      const extKind = rng.pick(['deflate-valid', 'deflate-duplicate', 'deflate-bad-param', 'other-ext'] as const)
      if (extKind === 'other-ext') {
        const name = rng.pick(['x-webkit-deflate-frame', 'x-custom-ext', 'permessage-brotli'] as const)
        return { text: name, validOffer: false, validAnswer: false }
      }
      if (extKind === 'deflate-duplicate') {
        const dup = rng.pick(['server_no_context_takeover', 'client_no_context_takeover'] as const)
        return { text: `permessage-deflate; ${dup}; ${dup}`, validOffer: false, validAnswer: false }
      }
      if (extKind === 'deflate-bad-param') {
        const bad = rng.pick([
          'server_no_context_takeover=1',
          'client_no_context_takeover=true',
          'server_max_window_bits=7',
          'server_max_window_bits=16',
          'client_max_window_bits=7',
          'client_max_window_bits=abc',
          'unknown_param',
          'unknown_param=15',
        ] as const)
        return { text: `permessage-deflate; server_no_context_takeover; ${bad}`, validOffer: false, validAnswer: false }
      }

      // Valid RFC 7692 parameter combinations, tracking offer vs answer admissibility separately.
      const params: string[] = []
      const hasServerNoCtx = rng.bool(0.65)
      if (hasServerNoCtx) params.push(maybeUpper(rng, 'server_no_context_takeover'))
      if (rng.bool(0.5)) params.push(maybeUpper(rng, 'client_no_context_takeover'))
      const clientBitsMode = rng.pick(['none', 'flag', 'bits'] as const)
      if (clientBitsMode === 'flag') params.push(maybeUpper(rng, 'client_max_window_bits'))
      else if (clientBitsMode === 'bits') params.push(`${maybeUpper(rng, 'client_max_window_bits')}=${maybeQuote(rng, String(rng.int(8, 15)))}`)
      const serverBits = rng.bool(0.4) ? rng.int(8, 15) : undefined
      if (serverBits !== undefined) params.push(`${maybeUpper(rng, 'server_max_window_bits')}=${maybeQuote(rng, String(serverBits))}`)

      const ordered = rng.shuffle(params)
      const text = [maybeUpper(rng, 'permessage-deflate'), ...ordered].join('; ')
      // Offer: accepts `server_max_window_bits` only when absent or `15`; allows `client_max_window_bits`.
      const validOffer = serverBits === undefined || serverBits === 15
      // Answer: requires `server_no_context_takeover`, forbids `client_max_window_bits`, allows `server_max_window_bits` 8..15.
      const validAnswer = hasServerNoCtx && clientBitsMode === 'none'
      return { text, validOffer, validAnswer }
    }

    assertProperty<NegotiationCase>({
      name: 'deflateOffered and deflateAccepted RFC 7692 oracle',
      seed: 0x7692_0ffe,
      trials: 160,
      generate: (rng) => {
        const count = rng.int(0, 3)
        const built = Array.from({ length: count }, () => generateOffer(rng))
        return {
          headerParts: built.map(item => item.text),
          asArray: rng.bool(0.4),
          expectedOffered: built.some(item => item.validOffer),
          expectedAccepted: count === 0 ? false : count === 1 && built[0]!.validAnswer ? true : 'invalid',
        }
      },
      check: ({ headerParts, asArray, expectedOffered, expectedAccepted }) => {
        const joined = headerParts.join(', ')
        const header = asArray ? headerParts : joined
        expect(deflateOffered(header)).toBe(expectedOffered)
        expect(deflateOffered(joined)).toBe(expectedOffered)
        expect(deflateAccepted(header)).toBe(expectedAccepted)
        expect(deflateAccepted(joined)).toBe(expectedAccepted)
      },
    })
  })

  it('preserves strict FIFO wire order across mixed plain, sync-deflate, async-deflate, and incompressible bursts', async () => {
    const seed = 0xdef1_a7e0
    const rng = createRng(seed)
    let queuedBehindAsyncChecked = 0

    for (let trial = 0; trial < 14; trial++) {
      const senderIsClient = rng.bool()
      const count = rng.int(3, 7)
      const messages = Array.from({ length: count }, () => {
        const shape = rng.pick(['small-plain', 'sync-compressible', 'async-compressible', 'incompressible'] as const)
        if (shape === 'small-plain') return rng.stringFrom(UNICODE_TOKENS, 1, 64)
        if (shape === 'sync-compressible') return compressibleText(rng, rng.int(DEFLATE_MIN_BYTES + 32, 3_000))
        if (shape === 'async-compressible') return compressibleText(rng, DEFLATE_SYNC_MAX_BYTES + rng.int(128, 4_096))
        return incompressibleText(rng, rng.int(DEFLATE_MIN_BYTES + 64, 2_048))
      })
      const chunkCount = rng.int(3, 14)

      const sender = createHarness(senderIsClient, true)
      const receiver = createHarness(!senderIsClient, true)
      try {
        let sawAsyncHead = false
        for (const text of messages) {
          const byteLen = Buffer.byteLength(text)
          if (sawAsyncHead && byteLen < DEFLATE_MIN_BYTES) queuedBehindAsyncChecked++
          expect(sender.frames.sendText(text), `seed=${seed} trial=${trial}`).toBe(true)
          if (byteLen > DEFLATE_SYNC_MAX_BYTES) sawAsyncHead = true
        }
        await sender.frames.drained()
        expect(sender.frames.backlogged, `seed=${seed} trial=${trial}`).toBe(false)
        expect(sender.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)

        const wire = Buffer.concat(sender.writes)
        const parsedFrames = parseWireFrames(wire)
        expect(parsedFrames, `seed=${seed} trial=${trial}`).toHaveLength(messages.length)
        for (let index = 0; index < messages.length; index++) {
          const byteLen = Buffer.byteLength(messages[index]!)
          // Short messages are never compressed; compressed frames are strictly smaller than raw payload.
          if (byteLen < DEFLATE_MIN_BYTES) {
            expect(parsedFrames[index]!.rsv1, `seed=${seed} trial=${trial} index=${index}`).toBe(false)
          } else if (parsedFrames[index]!.rsv1) {
            expect(parsedFrames[index]!.payload.length, `seed=${seed} trial=${trial} index=${index}`).toBeLessThan(byteLen)
          }
        }

        // Feed in `chunkCount` pieces to the receiving peer and assert exact FIFO delivery.
        const step = Math.max(1, Math.ceil(wire.length / chunkCount))
        for (let offset = 0; offset < wire.length; offset += step) {
          receiver.frames.feed(wire.subarray(offset, offset + step))
        }
        expect(receiver.messages, `seed=${seed} trial=${trial}`).toEqual(messages)
        expect(receiver.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)
      } finally {
        sender.frames.close()
        receiver.frames.close()
      }
    }
    expect(queuedBehindAsyncChecked).toBeGreaterThan(0)
  })

  it('echoes Close frames once, ends the stream without delivering trailing frames, and records close code (9540cc604)', () => {
    interface CloseCase {
      readonly receiverIsClient: boolean
      readonly payload: Buffer
      readonly expectedCode: string | undefined
      readonly trailingText: string
    }

    assertProperty<CloseCase>({
      name: 'Close frame echo, close code capture, and trailing-frame suppression',
      seed: 0x9540_cc60,
      trials: 80,
      generate: (rng) => {
        const hasCode = rng.bool(0.8)
        let payload: Buffer
        let expectedCode: string | undefined
        if (hasCode) {
          const code = rng.int(1000, 4999)
          const reason = Buffer.from(rng.stringFrom(['a', 'b', ' ', 'é'], 0, 20), 'utf8')
          payload = Buffer.alloc(2 + reason.length)
          payload.writeUInt16BE(code, 0)
          reason.copy(payload, 2)
          expectedCode = String(code)
        } else {
          payload = Buffer.alloc(0)
        }
        return {
          receiverIsClient: rng.bool(),
          payload,
          expectedCode,
          trailingText: rng.stringFrom(UNICODE_TOKENS, 1, 16),
        }
      },
      check: ({ receiverIsClient, payload, expectedCode, trailingText }) => {
        const receiver = createHarness(receiverIsClient)
        let closeEvents = 0
        receiver.frames.onClose(() => { closeEvents++ })
        try {
          const peerMask = receiverIsClient ? null : ([0x21, 0x43, 0x65, 0x87] as const)
          const closeFrame = buildRawFrame(payload, { opcode: 8, final: true, mask: peerMask })
          const trailingFrame = buildRawFrame(Buffer.from(trailingText, 'utf8'), { opcode: 1, final: true, mask: peerMask })
          receiver.frames.feed(Buffer.concat([closeFrame, trailingFrame]))

          expect(receiver.frames.isClosed).toBe(true)
          expect(closeEvents).toBe(1)
          expect(receiver.frames.lastClose?.reason).toBe('close-frame')
          expect(receiver.frames.lastClose?.detail).toBe(expectedCode)
          expect(receiver.messages).toEqual([])
          expect(receiver.frames.sendText('after-close')).toBe(false)

          const echoed = parseWireFrames(Buffer.concat(receiver.writes))
          expect(echoed).toHaveLength(1)
          expect(echoed[0]!.opcode).toBe(8)
          expect(echoed[0]!.final).toBe(true)
          expect(echoed[0]!.masked).toBe(receiverIsClient)
          expect(echoed[0]!.payload.equals(payload)).toBe(true)
        } finally {
          receiver.frames.close()
        }
      },
    })
  })

  it('enforces unread-output and compression-queue cap accounting for queued messages (#2610) and control frames (#2602)', async () => {
    const seed = 0x2610_2602
    const rng = createRng(seed)
    const cap = HOST_MAX_FRAME_BYTES * 2

    for (let trial = 0; trial < 10; trial++) {
      const senderIsClient = rng.bool()
      const headBytes = DEFLATE_SYNC_MAX_BYTES + rng.int(1_024, 4_096)
      const queuedBodyBytes = rng.int(200, 900)
      const queuedCount = rng.int(60, 200)
      const pingPayloadBytes = rng.int(1, 125)

      // 1. Oversize single message (> HOST_MAX_FRAME_BYTES) is always rejected immediately as `send-over-cap`.
      const oversize = createHarness(senderIsClient, true)
      try {
        expect(oversize.frames.sendText('x', HOST_MAX_FRAME_BYTES + 1), `seed=${seed} trial=${trial}`).toBe(false)
        expect(oversize.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(true)
        expect(oversize.frames.lastClose?.reason, `seed=${seed} trial=${trial}`).toBe('send-over-cap')
        expect(oversize.writes, `seed=${seed} trial=${trial}`).toEqual([])
      } finally {
        oversize.frames.close()
      }

      // 2. #2610: Every message accepted behind an async incompressible head on a stalled stream
      //    must flush without tripping `frame-over-cap`, even right at the `HOST_MAX_FRAME_BYTES * 2` boundary.
      const reserved = (headBytes + 14) + queuedCount * (queuedBodyBytes + 14)
      const flushStalled = createStalledHarness(senderIsClient, true, Math.max(0, cap - reserved))
      try {
        // Incompressible head compresses off the loop and falls back to raw `headBytes`, exercising the worst-case wire size.
        expect(flushStalled.frames.sendText(incompressibleText(createRng(headBytes), headBytes)), `seed=${seed} trial=${trial}`).toBe(true)

        const small = 'z'.repeat(queuedBodyBytes)
        for (let index = 0; index < queuedCount; index++) {
          expect(flushStalled.frames.sendText(small), `seed=${seed} trial=${trial} index=${index}`).toBe(true)
        }
        await flushStalled.waitForWrites(1 + queuedCount)
        expect(flushStalled.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)
        expect(flushStalled.stream.destroyed, `seed=${seed} trial=${trial}`).toBe(false)
        expect(flushStalled.stream.writableLength, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(cap)
      } finally {
        flushStalled.frames.close()
      }

      // 3. #2602: Incoming pings while async messages sit in the compression queue must count `queuedBytes`
      //    and close with `frame-over-cap` before held bytes exceed `HOST_MAX_FRAME_BYTES * 2`.
      const headroom = pingPayloadBytes * 2 + 10
      const headQueuedBytes = headBytes + 14
      const pingStalled = createStalledHarness(false, true, Math.max(0, cap - headQueuedBytes - headroom))
      try {
        expect(pingStalled.frames.sendText(incompressibleText(createRng(headBytes + 1), headBytes)), `seed=${seed} trial=${trial}`).toBe(true)
        const pingFrame = buildRawFrame(Buffer.alloc(pingPayloadBytes, 0x50), { opcode: 9, final: true, mask: [1, 2, 3, 4] })
        let peakHeld = 0
        for (let step = 0; step < 20 && !pingStalled.frames.isClosed; step++) {
          pingStalled.frames.feed(pingFrame)
          if (!pingStalled.frames.isClosed) {
            peakHeld = Math.max(peakHeld, pingStalled.stream.writableLength + headQueuedBytes)
          }
        }
        expect(pingStalled.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(true)
        expect(pingStalled.frames.lastClose?.reason, `seed=${seed} trial=${trial}`).toBe('frame-over-cap')
        // Pong payload is checked against the cap before adding its 2-byte server header.
        expect(peakHeld, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(cap + 2)
      } finally {
        pingStalled.frames.close()
      }
    }
  })
})
