// @vitest-environment node
/**
 * Deterministic property tests for `src/host/socketFrames.ts`.
 *
 * Targets historical bug classes in RFC 6455 framing, 32-bit `xorMask`
 * alignment, RFC 7692 `permessage-deflate` negotiation and sync/async FIFO
 * ordering, malformed-frame refusal (`1d73110cf`), Close frame
 * echo (`9540cc604`), heartbeat/liveness timeouts (`147bacaae`), and
 * unread-output + compression-queue cap accounting (`#2602`, `#2610`,
 * `22a1e195e`, `c0cb45caa`).
 *
 * All generated payloads, chunk splits, headers, and incoming frame masks are
 * seed-deterministic. Outgoing client masks and heartbeat ping payloads use
 * production `node:crypto` `randomBytes`, and every assertion is invariant to
 * those bytes.
 */
import { Duplex, Writable } from 'node:stream'
import { constants as zlibConstants, deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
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

const zlibHook = vi.hoisted(() => ({
  failNextDeflateRaw: false,
  holdNextDeflateRaw: false,
  releaseHeldDeflate: undefined as (() => void) | undefined,
  inFlightDeflateRaw: 0,
  stateWaiters: [] as Array<() => void>,
}))

function notifyZlibStateWaiters(): void {
  const waiters = zlibHook.stateWaiters.splice(0)
  for (const notify of waiters) notify()
}

vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:zlib')>()
  return {
    ...actual,
    deflateRaw: ((...args: unknown[]) => {
      const callback = args[args.length - 1] as (error: Error | null, result: Buffer) => void
      const holdThisCall = zlibHook.holdNextDeflateRaw
      if (holdThisCall) zlibHook.holdNextDeflateRaw = false
      zlibHook.inFlightDeflateRaw++
      const settle = (): void => {
        zlibHook.inFlightDeflateRaw--
        notifyZlibStateWaiters()
      }
      if (zlibHook.failNextDeflateRaw) {
        zlibHook.failNextDeflateRaw = false
        queueMicrotask(() => {
          try {
            callback(new Error('forced deflate failure'), Buffer.alloc(0))
          } finally {
            settle()
          }
        })
        return
      }
      const wrappedArgs = [...args]
      wrappedArgs[wrappedArgs.length - 1] = (error: Error | null, result: Buffer) => {
        const deliver = (): void => {
          try {
            callback(error, result)
          } finally {
            settle()
          }
        }
        if (holdThisCall) {
          zlibHook.releaseHeldDeflate = deliver
          notifyZlibStateWaiters()
          return
        }
        deliver()
      }
      try {
        return (actual.deflateRaw as (...callArgs: unknown[]) => unknown)(...wrappedArgs)
      } catch (error) {
        settle()
        throw error
      }
    }) as typeof actual.deflateRaw,
  }
})

/** Resolves once `predicate()` holds after async `deflateRaw` state transitions. */
function waitForZlibState(predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve()
  return new Promise<void>(resolve => {
    const check = (): void => {
      if (predicate()) resolve()
      else zlibHook.stateWaiters.push(check)
    }
    zlibHook.stateWaiters.push(check)
  })
}

/** Resolves once every in-flight async `deflateRaw` callback has finished running. */
function waitForDeflateIdle(): Promise<void> {
  return waitForZlibState(() => zlibHook.inFlightDeflateRaw === 0)
}

/** Releases any held async `deflateRaw` callback so cleanup never stalls. */
function releaseHeldDeflateIfAny(): void {
  const release = zlibHook.releaseHeldDeflate
  zlibHook.releaseHeldDeflate = undefined
  release?.()
}

const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff])

type MaskingKey = readonly [number, number, number, number]

interface FrameHarness {
  readonly frames: SocketFrames
  readonly stream: Duplex
  readonly writes: Buffer[]
  readonly messages: string[]
}

interface ParsedFrame {
  readonly opcode: number
  readonly final: boolean
  readonly rsv1: boolean
  readonly masked: boolean
  readonly payload: Buffer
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
  extraUnread: number,
): {
  readonly frames: SocketFrames
  readonly stream: Duplex
  readonly getWriteCount: () => number
} {
  const stream = new Duplex({ read() {}, write() { /* stalled peer */ } })
  if (extraUnread > 0) {
    Object.defineProperty(stream, 'writableLength', {
      configurable: true,
      get() { return (WRITABLE_LENGTH_GETTER.call(this) as number) + extraUnread },
    })
  }
  let writeCount = 0
  const originalWrite = stream.write.bind(stream)
  stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    const result = (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
    writeCount++
    return result
  }) as typeof stream.write
  const frames = new SocketFrames(stream, client, () => {}, { deflate: true })
  return { frames, stream, getWriteCount: () => writeCount }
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
    readonly mask?: MaskingKey | null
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

/** Four-byte RFC 6455 masking key drawn deterministically from `rng`. */
function maskingKey(rng: SeededRng): MaskingKey {
  return [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)]
}

/** Parses all complete frames out of a raw wire buffer for independent verification of outgoing frames. */
function parseWireFrames(wire: Buffer): ParsedFrame[] {
  const out: ParsedFrame[] = []
  let offset = 0
  while (offset < wire.length) {
    expect(offset + 2).toBeLessThanOrEqual(wire.length)
    const first = wire[offset]!
    const second = wire[offset + 1]!
    const final = (first & 0x80) !== 0
    const rsv1 = (first & 0x40) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    offset += 2
    if (length === 126) {
      expect(offset + 2).toBeLessThanOrEqual(wire.length)
      length = wire.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      expect(offset + 8).toBeLessThanOrEqual(wire.length)
      length = Number(wire.readBigUInt64BE(offset))
      offset += 8
    }
    let mask: Buffer | undefined
    if (masked) {
      expect(offset + 4).toBeLessThanOrEqual(wire.length)
      mask = wire.subarray(offset, offset + 4)
      offset += 4
    }
    expect(offset + length).toBeLessThanOrEqual(wire.length)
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

/** Builds a valid UTF-8 string of exact `targetBytes` length mixing multi-byte symbols and ASCII padding. */
function exactUtf8Payload(rng: SeededRng, targetBytes: number): string {
  if (targetBytes === 0) return ''
  const multiBytePrefix: string[] = []
  let prefixBytes = 0
  const maxPrefixBytes = Math.min(targetBytes, 24)
  while (prefixBytes < maxPrefixBytes) {
    const token = rng.pick(UNICODE_TOKENS)
    const size = Buffer.byteLength(token)
    if (prefixBytes + size > maxPrefixBytes) break
    multiBytePrefix.push(token)
    prefixBytes += size
  }
  const fillChar = rng.pick(['a', 'x', '0', 'Z'] as const)
  return multiBytePrefix.join('') + fillChar.repeat(targetBytes - prefixBytes)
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

/** High-entropy printable ASCII payload (maximal 1-byte UTF-8 entropy, minimal deflate savings). */
function highEntropyAscii(rng: SeededRng, length: number): string {
  const bytes = Buffer.allocUnsafe(length)
  for (let index = 0; index < length; index++) bytes[index] = rng.int(0x20, 0x7e)
  return bytes.toString('ascii')
}

const VIOLATION_KINDS = [
  'rsv2',
  'rsv3',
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
] as const
type ViolationKind = typeof VIOLATION_KINDS[number]

const VALID_CLOSE_CODES = [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011] as const

describe('SocketFrames property tests', () => {
  it('round-trips arbitrary masked and unmasked Unicode frames across exact byte boundaries, unaligned buffers, and TCP splits', () => {
    interface RoundTripCase {
      readonly senderIsClient: boolean
      readonly passKnownByteLength: boolean
      readonly payloads: readonly string[]
      readonly seededMask: MaskingKey
      readonly splitSeed: number
      readonly singleChunkLeadPad: number
    }

    const boundaryBytes = [0, 1, 3, 15, 16, 17, 19, 125, 126, 127, 65_535, 65_536] as const
    const seenBoundaries = new Set<number>()
    let boundaryCursor = 0

    assertProperty<RoundTripCase>({
      name: 'SocketFrames round-trip across exact byte boundaries, xorMask alignment, and TCP chunking',
      seed: 0x6455_0001,
      trials: 96,
      generate: (rng) => {
        const count = rng.int(1, 4)
        const payloads: string[] = []
        // Guarantee every RFC 6455 length/alignment boundary is hit deterministically in the corpus.
        if (boundaryCursor < boundaryBytes.length) {
          payloads.push(exactUtf8Payload(rng, boundaryBytes[boundaryCursor++]!))
        }
        while (payloads.length < count) {
          if (rng.bool(0.4)) {
            payloads.push(exactUtf8Payload(rng, rng.pick(boundaryBytes.slice(0, 10))))
          } else {
            payloads.push(rng.stringFrom(UNICODE_TOKENS, 0, 48))
          }
        }
        return {
          senderIsClient: rng.bool(),
          passKnownByteLength: rng.bool(),
          payloads,
          seededMask: maskingKey(rng),
          splitSeed: rng.int(1, 0x7fff_ffff),
          singleChunkLeadPad: rng.int(0, 3),
        }
      },
      shrink: (sample) => shrinkArray(sample.payloads)
        .filter(payloads => payloads.length > 0)
        .map(payloads => ({ ...sample, payloads })),
      check: ({ senderIsClient, passKnownByteLength, payloads, seededMask, splitSeed, singleChunkLeadPad }) => {
        for (const text of payloads) seenBoundaries.add(Buffer.byteLength(text))

        // 1. Seed-deterministic wire input: verifies `xorMask` across 6-, 8-, and 14-byte masked headers
        //    (even destination offsets 0 and 2 in Node's 8-byte-aligned buffers) and 0..3 input subarray offsets.
        const deterministicWire = Buffer.concat(payloads.map(text =>
          buildRawFrame(Buffer.from(text, 'utf8'), {
            opcode: 1,
            final: true,
            mask: senderIsClient ? seededMask : null,
          }),
        ))
        const singleChunkReceiver = createHarness(!senderIsClient)
        const splitChunkReceiver = createHarness(!senderIsClient)
        const sender = createHarness(senderIsClient)
        const peerReceiver = createHarness(!senderIsClient)
        try {
          // Single-chunk unaligned feed (`owned === false` unmask path) must not mutate caller buffer.
          const backing = Buffer.alloc(deterministicWire.length + singleChunkLeadPad + 3, 0x55)
          deterministicWire.copy(backing, singleChunkLeadPad)
          const singleChunk = backing.subarray(singleChunkLeadPad, singleChunkLeadPad + deterministicWire.length)
          const beforeSingle = Buffer.from(singleChunk)
          singleChunkReceiver.frames.feed(singleChunk)
          expect(singleChunkReceiver.messages).toEqual(payloads)
          expect(singleChunkReceiver.frames.isClosed).toBe(false)
          expect(singleChunk.equals(beforeSingle)).toBe(true)

          // Multi-chunk random TCP split (`owned === true` in-place unmask + header reassembly path).
          for (const chunk of splitIntoChunks(createRng(splitSeed), deterministicWire, 18)) {
            splitChunkReceiver.frames.feed(chunk)
          }
          expect(splitChunkReceiver.messages).toEqual(payloads)
          expect(splitChunkReceiver.frames.isClosed).toBe(false)

          // 2. Full SocketFrames -> SocketFrames sendText round-trip (exercises outbound masking & direct UTF-8 encode).
          for (const text of payloads) {
            const ok = passKnownByteLength
              ? sender.frames.sendText(text, Buffer.byteLength(text))
              : sender.frames.sendText(text)
            expect(ok).toBe(true)
          }
          for (const chunk of splitIntoChunks(createRng(splitSeed ^ 0x5a5a), Buffer.concat(sender.writes), 12)) {
            peerReceiver.frames.feed(chunk)
          }
          expect(peerReceiver.messages).toEqual(payloads)
          expect(peerReceiver.frames.isClosed).toBe(false)
        } finally {
          sender.frames.close()
          singleChunkReceiver.frames.close()
          splitChunkReceiver.frames.close()
          peerReceiver.frames.close()
        }
      },
    })

    for (const boundary of boundaryBytes) {
      expect(seenBoundaries.has(boundary), `expected boundary ${boundary} bytes to be exercised`).toBe(true)
    }
  })

  it('reassembles arbitrarily fragmented plain and deflated messages with interleaved ping and pong frames', () => {
    interface FragmentCase {
      readonly receiverIsClient: boolean
      readonly compressed: boolean
      readonly text: string
      readonly fragmentCount: number
      readonly pings: readonly Buffer[]
      readonly maskBytes: MaskingKey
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
          maskBytes: maskingKey(rng),
        }
      },
      check: ({ receiverIsClient, compressed, text, fragmentCount, pings, maskBytes }) => {
        const receiver = createHarness(receiverIsClient, compressed)
        try {
          const body = compressed ? rawDeflateNoTail(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8')
          const peerMask = receiverIsClient ? null : maskBytes
          const frames: Buffer[] = []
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
            if (index < pings.length) {
              frames.push(buildRawFrame(pings[index]!, { opcode: 9, final: true, mask: peerMask }))
              frames.push(buildRawFrame(Buffer.from('ignored-pong'), { opcode: 10, final: true, mask: peerMask }))
            }
          }
          for (let extra = fragmentCount; extra < pings.length; extra++) {
            frames.push(buildRawFrame(pings[extra]!, { opcode: 9, final: true, mask: peerMask }))
          }

          const wire = Buffer.concat(frames)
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
    interface ViolationCase {
      readonly receiverIsClient: boolean
      readonly deflate: boolean
      readonly kind: ViolationKind
      readonly wire: Buffer
      readonly expectedReason: SocketCloseReason
    }

    const invalidUtf8Samples = [
      Buffer.from([0x80]),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from([0xe2, 0x28, 0xa1]),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.from([0xf0, 0x90, 0x80]),
      Buffer.from([0xfe, 0xff]),
    ] as const
    const invalidOpcodes = [2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15] as const
    const oversize64Kinds = ['just-over-cap', 'precision-loss', 'high-bit'] as const
    const seenOversize64Kinds = new Set<string>()
    let oversize64Index = 0
    let precisionLossDraws = 0

    assertProperty<ViolationCase>({
      name: 'malformed WebSocket frames close with exact reason and zero delivered messages',
      seed: 0x0bad_f4a3,
      trials: 140,
      generate: (rng) => {
        const receiverIsClient = rng.bool()
        const validMask = receiverIsClient ? null : ([0x11, 0x22, 0x33, 0x44] as const)
        const kind = rng.pick(VIOLATION_KINDS)
        switch (kind) {
          case 'rsv2':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('hi'), { rsv2: true, rsv3: false, mask: validMask }),
              expectedReason: 'invalid-frame-header',
            }
          case 'rsv3':
            return {
              receiverIsClient,
              deflate: rng.bool(),
              kind,
              wire: buildRawFrame(Buffer.from('hi'), { rsv2: false, rsv3: true, mask: validMask }),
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
            const lengthKind = oversize64Index < oversize64Kinds.length
              ? oversize64Kinds[oversize64Index]!
              : rng.pick(oversize64Kinds)
            oversize64Index++
            seenOversize64Kinds.add(lengthKind)
            const declaredLength = lengthKind === 'just-over-cap'
              ? BigInt(HOST_MAX_FRAME_BYTES + rng.int(1, 10_000))
              : lengthKind === 'precision-loss'
                ? (1n << 53n) + (precisionLossDraws++ === 0 ? 1n : BigInt(rng.int(1, 10_000)))
                : (1n << 63n) + BigInt(rng.int(0, 10_000))
            header.writeBigUInt64BE(declaredLength, 2)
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
    expect(seenOversize64Kinds.size).toBe(3)
  })

  it('agrees with an independent RFC 7692 oracle for deflateOffered and deflateAccepted across arbitrary headers', () => {
    interface NegotiationCase {
      readonly headerParts: readonly string[]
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
      const validOffer = serverBits === undefined || serverBits === 15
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
          expectedOffered: built.some(item => item.validOffer),
          expectedAccepted: count === 0 ? false : count === 1 && built[0]!.validAnswer ? true : 'invalid',
        }
      },
      check: ({ headerParts, expectedOffered, expectedAccepted }) => {
        const joined = headerParts.join(', ')
        expect(deflateOffered(headerParts)).toBe(expectedOffered)
        expect(deflateOffered(joined)).toBe(expectedOffered)
        expect(deflateAccepted(headerParts)).toBe(expectedAccepted)
        expect(deflateAccepted(joined)).toBe(expectedAccepted)
      },
    })
  })

  it('preserves strict FIFO wire order and outbound compression across mixed plain, sync-deflate, and async-deflate bursts', async () => {
    const seed = 0xdef1_a7e0
    const rng = createRng(seed)
    let queuedBehindAsyncChecked = 0
    let syncCompressedChecked = 0
    let asyncCompressedChecked = 0

    type PayloadShape = 'small-plain' | 'sync-compressible' | 'async-compressible' | 'high-entropy'

    for (let trial = 0; trial < 14; trial++) {
      const senderIsClient = rng.bool()
      const count = rng.int(3, 7)
      // On trial 0, deterministically hold the head async deflate callback until the second async
      // job completes so the test proves out-of-order completion still waits in `flush()` for FIFO order.
      const entries: { readonly shape: PayloadShape; readonly text: string }[] = trial === 0
        ? [
          { shape: 'async-compressible', text: compressibleText(rng, DEFLATE_SYNC_MAX_BYTES + 4_096) },
          { shape: 'async-compressible', text: compressibleText(rng, DEFLATE_SYNC_MAX_BYTES + 256) },
          { shape: 'small-plain', text: rng.stringFrom(UNICODE_TOKENS, 1, 32) },
        ]
        : Array.from({ length: count }, () => {
          const shape = rng.pick(['small-plain', 'sync-compressible', 'async-compressible', 'high-entropy'] as const)
          if (shape === 'small-plain') return { shape, text: rng.stringFrom(UNICODE_TOKENS, 1, 64) }
          if (shape === 'sync-compressible') return { shape, text: compressibleText(rng, rng.int(DEFLATE_MIN_BYTES + 32, 3_000)) }
          if (shape === 'async-compressible') return { shape, text: compressibleText(rng, DEFLATE_SYNC_MAX_BYTES + rng.int(128, 4_096)) }
          return { shape, text: highEntropyAscii(rng, rng.int(DEFLATE_MIN_BYTES + 64, 2_048)) }
        })
      const chunkCount = rng.int(3, 14)

      const sender = createHarness(senderIsClient, true)
      const receiver = createHarness(!senderIsClient, true)
      try {
        if (trial === 0) zlibHook.holdNextDeflateRaw = true
        for (const { shape, text } of entries) {
          const wasBacklogged = sender.frames.backlogged
          const writesBefore = sender.writes.length
          if (wasBacklogged && shape === 'small-plain') queuedBehindAsyncChecked++
          expect(sender.frames.sendText(text), `seed=${seed} trial=${trial}`).toBe(true)
          if (shape === 'async-compressible') {
            // Async off-loop deflate must mark the sender backlogged immediately so later frames queue behind it.
            expect(sender.frames.backlogged, `seed=${seed} trial=${trial}`).toBe(true)
          } else if (shape === 'sync-compressible' && !wasBacklogged) {
            // Unqueued medium payloads compress synchronously on the loop and write immediately.
            expect(sender.writes.length, `seed=${seed} trial=${trial}`).toBe(writesBefore + 1)
            syncCompressedChecked++
          }
        }
        if (trial === 0) {
          // Wait until the second async job has settled AND the first is ready to release:
          // zero frames may have hit the wire while the head entry is still pending.
          await waitForZlibState(() => zlibHook.inFlightDeflateRaw === 1 && zlibHook.releaseHeldDeflate !== undefined)
          expect(sender.writes, `seed=${seed} trial=${trial}`).toEqual([])
          expect(sender.frames.backlogged, `seed=${seed} trial=${trial}`).toBe(true)
          releaseHeldDeflateIfAny()
        }
        await sender.frames.drained()
        await waitForDeflateIdle()
        expect(sender.frames.backlogged, `seed=${seed} trial=${trial}`).toBe(false)
        expect(sender.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)

        const wire = Buffer.concat(sender.writes)
        const parsedFrames = parseWireFrames(wire)
        expect(parsedFrames, `seed=${seed} trial=${trial}`).toHaveLength(entries.length)
        for (let index = 0; index < entries.length; index++) {
          const { shape, text } = entries[index]!
          const byteLen = Buffer.byteLength(text)
          const frame = parsedFrames[index]!
          if (shape === 'small-plain') {
            expect(frame.rsv1, `seed=${seed} trial=${trial} index=${index}`).toBe(false)
          } else if (shape === 'sync-compressible' || shape === 'async-compressible') {
            // Compressible payloads above DEFLATE_MIN_BYTES must go out compressed.
            expect(frame.rsv1, `seed=${seed} trial=${trial} index=${index}`).toBe(true)
            if (shape === 'async-compressible') asyncCompressedChecked++
          }
          if (frame.rsv1) {
            // Every compressed frame must shrink the payload and strip the RFC 7692 00 00 ff ff sync-flush tail.
            expect(frame.payload.length, `seed=${seed} trial=${trial} index=${index}`).toBeLessThan(byteLen)
            expect(frame.payload.subarray(-4).equals(DEFLATE_TAIL), `seed=${seed} trial=${trial} index=${index}`).toBe(false)
          }
        }

        const step = Math.max(1, Math.ceil(wire.length / chunkCount))
        for (let offset = 0; offset < wire.length; offset += step) {
          receiver.frames.feed(wire.subarray(offset, offset + step))
        }
        expect(receiver.messages, `seed=${seed} trial=${trial}`).toEqual(entries.map(item => item.text))
        expect(receiver.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)
      } finally {
        zlibHook.holdNextDeflateRaw = false
        releaseHeldDeflateIfAny()
        sender.frames.close()
        receiver.frames.close()
        await waitForDeflateIdle()
      }
    }
    expect(queuedBehindAsyncChecked).toBeGreaterThan(0)
    expect(syncCompressedChecked).toBeGreaterThan(0)
    expect(asyncCompressedChecked).toBeGreaterThan(0)
  })

  it('echoes valid RFC 6455 Close frames once, flushes the echo before finishing, and records close code (9540cc604)', async () => {
    const seed = 0x9540_cc60
    const rng = createRng(seed)

    for (let trial = 0; trial < 40; trial++) {
      const receiverIsClient = rng.bool()
      const hasCode = rng.bool(0.8)
      let payload: Buffer
      let expectedCode: string | undefined
      if (hasCode) {
        const code = rng.bool(0.5) ? rng.pick(VALID_CLOSE_CODES) : rng.int(3000, 4999)
        const reason = Buffer.from(rng.stringFrom(['a', 'b', ' ', 'é'], 0, 20), 'utf8')
        payload = Buffer.alloc(2 + reason.length)
        payload.writeUInt16BE(code, 0)
        reason.copy(payload, 2)
        expectedCode = String(code)
      } else {
        payload = Buffer.alloc(0)
      }
      const trailingText = rng.stringFrom(UNICODE_TOKENS, 1, 16)

      // Hold the write callback so we prove Close flushes via `stream.end()` rather than `stream.destroy()` (9540cc604).
      const writes: Buffer[] = []
      const messages: string[] = []
      let finishEchoWrite: (() => void) | undefined
      const stream = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          writes.push(Buffer.from(chunk))
          finishEchoWrite = callback
        },
      })
      const frames = new SocketFrames(stream, receiverIsClient, text => messages.push(text))
      let closeEvents = 0
      frames.onClose(() => { closeEvents++ })
      try {
        const peerMask = receiverIsClient ? null : ([0x21, 0x43, 0x65, 0x87] as const)
        const closeFrame = buildRawFrame(payload, { opcode: 8, final: true, mask: peerMask })
        const trailingFrame = buildRawFrame(Buffer.from(trailingText, 'utf8'), { opcode: 1, final: true, mask: peerMask })
        frames.feed(Buffer.concat([closeFrame, trailingFrame]))

        expect(frames.isClosed, `seed=${seed} trial=${trial}`).toBe(true)
        expect(closeEvents, `seed=${seed} trial=${trial}`).toBe(1)
        expect(frames.lastClose?.reason, `seed=${seed} trial=${trial}`).toBe('close-frame')
        expect(frames.lastClose?.detail, `seed=${seed} trial=${trial}`).toBe(expectedCode)
        expect(messages, `seed=${seed} trial=${trial}`).toEqual([])
        expect(frames.sendText('after-close'), `seed=${seed} trial=${trial}`).toBe(false)
        // Echo write is still pending: `stream.end()` must let it flush instead of destroying the stream.
        expect(stream.writableEnded, `seed=${seed} trial=${trial}`).toBe(true)
        expect(stream.writableFinished, `seed=${seed} trial=${trial}`).toBe(false)
        expect(stream.destroyed, `seed=${seed} trial=${trial}`).toBe(false)
        stream.emit('end')
        expect(stream.destroyed, `seed=${seed} trial=${trial}`).toBe(false)
        const finished = new Promise<void>(resolve => stream.once('finish', resolve))
        expect(finishEchoWrite, `seed=${seed} trial=${trial}`).toBeDefined()
        finishEchoWrite!()
        await finished
        expect(stream.writableFinished, `seed=${seed} trial=${trial}`).toBe(true)

        const echoed = parseWireFrames(Buffer.concat(writes))
        expect(echoed, `seed=${seed} trial=${trial}`).toHaveLength(1)
        expect(echoed[0]!.opcode, `seed=${seed} trial=${trial}`).toBe(8)
        expect(echoed[0]!.final, `seed=${seed} trial=${trial}`).toBe(true)
        expect(echoed[0]!.masked, `seed=${seed} trial=${trial}`).toBe(receiverIsClient)
        expect(echoed[0]!.payload.equals(payload), `seed=${seed} trial=${trial}`).toBe(true)
      } finally {
        stream.destroy()
        frames.close()
      }
    }
  })

  it('closes silent peers on heartbeat or client-liveness deadlines and keeps active peers open (147bacaae)', () => {
    interface LivenessCase {
      readonly clientLiveness: boolean
      readonly keepAliveRounds: number
      readonly keepAliveKind: 'text' | 'pong' | 'mismatched-pong'
    }

    vi.useFakeTimers()
    try {
      assertProperty<LivenessCase>({
        name: 'heartbeat and client-liveness timeout state machine (147bacaae)',
        seed: 0x147b_acaa,
        trials: 40,
        generate: (rng) => ({
          clientLiveness: rng.bool(),
          keepAliveRounds: rng.int(0, 3),
          keepAliveKind: rng.pick(['text', 'pong', 'mismatched-pong'] as const),
        }),
        check: ({ clientLiveness, keepAliveRounds, keepAliveKind }) => {
          const server = createHarness(false)
          try {
            server.frames.setClientLiveness(clientLiveness)
            server.frames.startHeartbeat()
            let expectedTextCount = 0

            for (let round = 0; round < keepAliveRounds; round++) {
              vi.advanceTimersByTime(clientLiveness ? 50_000 : 25_000)
              expect(server.frames.isClosed).toBe(false)
              if (clientLiveness) {
                expect(server.writes).toEqual([])
                if (keepAliveKind === 'text') {
                  server.frames.feed(buildRawFrame(Buffer.from('alive'), { opcode: 1, final: true }))
                  expectedTextCount++
                } else {
                  const pongPayload = keepAliveKind === 'pong' ? Buffer.from('ok') : Buffer.from('other')
                  server.frames.feed(buildRawFrame(pongPayload, { opcode: 10, final: true }))
                }
              } else {
                const pingFrame = parseWireFrames(server.writes.at(-1)!)[0]!
                expect(pingFrame.opcode).toBe(9)
                if (keepAliveKind === 'pong') {
                  server.frames.feed(buildRawFrame(pingFrame.payload, { opcode: 10, final: true }))
                } else if (keepAliveKind === 'mismatched-pong') {
                  const mismatched = Buffer.from(pingFrame.payload)
                  mismatched[0] = (mismatched[0] ?? 0) ^ 0xff
                  server.frames.feed(buildRawFrame(mismatched, { opcode: 10, final: true }))
                } else {
                  server.frames.feed(buildRawFrame(Buffer.from('alive'), { opcode: 1, final: true }))
                  expectedTextCount++
                }
              }
              expect(server.messages).toHaveLength(expectedTextCount)
            }

            // Now go completely silent until the ADR-0025 deadline expires:
            // exact 75 s for a completely silent peer, or within 75 s (legacy) / 100 s (client-liveness) after prior traffic.
            if (keepAliveRounds === 0) {
              vi.advanceTimersByTime(74_999)
              expect(server.frames.isClosed).toBe(false)
              vi.advanceTimersByTime(1)
            } else {
              vi.advanceTimersByTime(50_000)
              expect(server.frames.isClosed).toBe(false)
              vi.advanceTimersByTime(clientLiveness ? 50_000 : 25_000)
            }
            expect(server.frames.isClosed).toBe(true)
            expect(server.frames.lastClose?.reason).toBe(clientLiveness ? 'client-liveness-timeout' : 'heartbeat-timeout')
          } finally {
            server.frames.close()
          }
        },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces unread-output and compression-queue cap accounting for queued messages (#2610) and control frames (#2602)', async () => {
    const seed = 0x2610_2602
    const rng = createRng(seed)
    const cap = HOST_MAX_FRAME_BYTES * 2

    const assertClosedMidDeflateClean = async (
      harness: ReturnType<typeof createStalledHarness>,
      label: string,
    ): Promise<void> => {
      const state = harness.frames as unknown as { queuedBytes: number; queue: unknown[] }
      expect(state.queuedBytes, label).toBe(0)
      expect(state.queue, label).toHaveLength(0)
      const writesAtClose = harness.getWriteCount()
      await waitForDeflateIdle()
      expect(state.queuedBytes, label).toBe(0)
      expect(harness.getWriteCount(), label).toBe(writesAtClose)
    }

    for (let trial = 0; trial < 10; trial++) {
      const senderIsClient = rng.bool()
      const headBytes = DEFLATE_SYNC_MAX_BYTES + rng.int(1_024, 4_096)
      const queuedBodyBytes = rng.int(200, 900)
      const queuedCount = rng.int(80, 220)
      const pingPayloadBytes = rng.int(1, 125)
      const headText = highEntropyAscii(createRng(headBytes), headBytes)
      const smallText = 'z'.repeat(queuedBodyBytes)

      // 1. #2610 exact admission & flush boundary:
      //    With room = (headBytes + 14) + (queuedCount - 1) * (queuedBodyBytes + 14) + queuedBodyBytes,
      //    all `queuedCount` queued messages fit and must flush without closing (`frame-over-cap`).
      //    Forcing `deflateRaw` to fail on the head message makes it go out uncompressed (`headBytes` bytes),
      //    so `overCap(headBytes)` hits `cap` with zero bytes of slack during `flush()` — catching any
      //    regression that refunds header/message room *after* writing instead of *before* (#2610).
      const exactBudgetForN = (headBytes + 14) + (queuedCount - 1) * (queuedBodyBytes + 14) + queuedBodyBytes
      const flushStalled = createStalledHarness(senderIsClient, Math.max(0, cap - exactBudgetForN))
      try {
        zlibHook.failNextDeflateRaw = true
        expect(flushStalled.frames.sendText(headText), `seed=${seed} trial=${trial}`).toBe(true)
        for (let index = 0; index < queuedCount; index++) {
          expect(flushStalled.frames.sendText(smallText), `seed=${seed} trial=${trial} index=${index}`).toBe(true)
        }
        await waitForDeflateIdle()
        expect(flushStalled.getWriteCount(), `seed=${seed} trial=${trial}`).toBe(1 + queuedCount)
        expect(flushStalled.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(false)
        expect(flushStalled.stream.destroyed, `seed=${seed} trial=${trial}`).toBe(false)
        // Exact uncompressed wire total: head (10 B server / 14 B client header) + N small (4 B / 8 B header).
        const headHeaderBytes = senderIsClient ? 14 : 10
        const smallHeaderBytes = senderIsClient ? 8 : 4
        const expectedWritableLength = cap - exactBudgetForN + (headBytes + headHeaderBytes) + queuedCount * (queuedBodyBytes + smallHeaderBytes)
        expect(flushStalled.stream.writableLength, `seed=${seed} trial=${trial}`).toBe(expectedWritableLength)
        expect(flushStalled.stream.writableLength, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(cap + smallHeaderBytes)
        // Verify `flush()` refunded queued header reservations to exactly zero (catching both leaks and over-refunds).
        const flushState = flushStalled.frames as unknown as { queuedBytes: number; queue: unknown[] }
        expect(flushState.queuedBytes, `seed=${seed} trial=${trial}`).toBe(0)
        expect(flushState.queue, `seed=${seed} trial=${trial}`).toHaveLength(0)
        const remainingRoom = cap - flushStalled.stream.writableLength
        expect(remainingRoom, `seed=${seed} trial=${trial}`).toBeGreaterThan(0)
        expect(flushStalled.frames.sendText('p'.repeat(remainingRoom)), `seed=${seed} trial=${trial} remaining=${remainingRoom}`).toBe(true)
      } finally {
        zlibHook.failNextDeflateRaw = false
        flushStalled.frames.close()
        await waitForDeflateIdle()
      }

      // 2. #2610 header-reservation enforcement: with 1 byte less room than `exactBudgetForN`,
      //    the `queuedCount`-th message MUST be rejected as `send-over-cap` (removing `FRAME_HEADER_MAX_BYTES`
      //    would wrongly admit it despite `queuedCount * 14` bytes of queued headers).
      const tightStalled = createStalledHarness(senderIsClient, Math.max(0, cap - exactBudgetForN + 1))
      try {
        expect(tightStalled.frames.sendText(headText), `seed=${seed} trial=${trial}`).toBe(true)
        for (let index = 0; index < queuedCount - 1; index++) {
          expect(tightStalled.frames.sendText(smallText), `seed=${seed} trial=${trial} index=${index}`).toBe(true)
        }
        expect(tightStalled.frames.sendText(smallText), `seed=${seed} trial=${trial}`).toBe(false)
        expect(tightStalled.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(true)
        expect(tightStalled.frames.lastClose?.reason, `seed=${seed} trial=${trial}`).toBe('send-over-cap')
        expect(tightStalled.getWriteCount(), `seed=${seed} trial=${trial}`).toBe(0)
        await assertClosedMidDeflateClean(tightStalled, `seed=${seed} trial=${trial}`)
      } finally {
        tightStalled.frames.close()
        await waitForDeflateIdle()
      }

      // 3. #2602: Incoming pings while async messages sit in the compression queue must accept the exact
      //    number of pongs that fit within `cap` and close with `frame-over-cap` on the first ping that would pass it.
      const headQueuedBytes = headBytes + 14
      const serverPongWireBytes = pingPayloadBytes + 2
      const expectedPongs = rng.int(1, 3)
      // Give exact room for `expectedPongs` pongs (`(expectedPongs - 1) * wireBytes + pingPayloadBytes`) plus 1 spare byte,
      // which is strictly less than what `expectedPongs + 1` pongs need.
      const pongHeadroom = (expectedPongs - 1) * serverPongWireBytes + pingPayloadBytes + 1
      const pingStalled = createStalledHarness(false, Math.max(0, cap - headQueuedBytes - pongHeadroom))
      try {
        expect(pingStalled.frames.sendText(headText), `seed=${seed} trial=${trial}`).toBe(true)
        const pingFrame = buildRawFrame(Buffer.alloc(pingPayloadBytes, 0x50), { opcode: 9, final: true, mask: [1, 2, 3, 4] })
        let pongsAccepted = 0
        let peakHeld = 0
        for (let step = 0; step < expectedPongs + 4 && !pingStalled.frames.isClosed; step++) {
          pingStalled.frames.feed(pingFrame)
          if (!pingStalled.frames.isClosed) {
            pongsAccepted++
            peakHeld = Math.max(peakHeld, pingStalled.stream.writableLength + headQueuedBytes)
          }
        }
        expect(pongsAccepted, `seed=${seed} trial=${trial}`).toBe(expectedPongs)
        expect(pingStalled.getWriteCount(), `seed=${seed} trial=${trial}`).toBe(expectedPongs)
        expect(pingStalled.frames.isClosed, `seed=${seed} trial=${trial}`).toBe(true)
        expect(pingStalled.frames.lastClose?.reason, `seed=${seed} trial=${trial}`).toBe('frame-over-cap')
        expect(peakHeld, `seed=${seed} trial=${trial}`).toBeLessThanOrEqual(cap + 2)
        await assertClosedMidDeflateClean(pingStalled, `seed=${seed} trial=${trial}`)
      } finally {
        pingStalled.frames.close()
        await waitForDeflateIdle()
      }
    }
  })
})
