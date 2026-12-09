// @vitest-environment node
/**
 * Phase 2 out-of-process desktop engine transport, authentication, crash recovery and
 * separate engine performance recording (ADR-0210, ADR-0098).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  bufferToOwnedUint8Array,
  connectEngineClient,
  createEngineEndpoint,
  decodeRpcValue,
  encodeRpcValue,
  encodeEngineFrame,
  EngineFrameDecoder,
  generateEngineToken,
  listenEngineServer,
  verifyEngineToken,
  type EngineWireMessage,
} from '../../../../src/main/engine/transport'
import { AGENT_COMMAND, AGENT_GET, AGENT_THREAD_DETAIL_GET } from '../../../../src/shared/agents'
import { MainActivityService } from '../../../../src/main/performance/mainActivityService'
import type { ProfilerTarget, RawCpuProfile } from '../../../../src/main/performance/activityRecorder'

describe('EngineFrameDecoder and auth tokens (ADR-0210)', () => {
  it('reconstructs frames split across arbitrary byte boundaries and coalesced chunks', () => {
    const decoder = new EngineFrameDecoder()
    const first: EngineWireMessage = { kind: 'push', event: 'a', payload: { n: 1 } }
    const second: EngineWireMessage = { kind: 'req', id: 7, method: 'ping', args: ['hi'] }
    const wire = Buffer.concat([encodeEngineFrame(first), encodeEngineFrame(second)])
    const received: EngineWireMessage[] = []

    // Feed 1 byte at a time across the 4-byte length headers and bodies.
    for (let i = 0; i < wire.length; i++) {
      decoder.push(wire.subarray(i, i + 1), msg => received.push(msg))
    }
    expect(received).toEqual([first, second])
  })

  it('encodes multi-byte UTF-8 frames identically to Buffer.from, rejects split high-bit headers, and compacts across many chunks', () => {
    const utf8Msg: EngineWireMessage = {
      kind: 'push',
      event: 'shell:sendToMain',
      payload: { text: 'Hello café 日本語 🚀 \ud800 end' },
    }
    const frame = encodeEngineFrame(utf8Msg)
    const expectedBody = Buffer.from(JSON.stringify(utf8Msg), 'utf8')
    expect(frame.readUInt32BE(0)).toBe(expectedBody.byteLength)
    expect(frame.subarray(4).equals(expectedBody)).toBe(true)

    // Feed 80 overlapping chunks where each chunk ends 1 byte into the next frame so `headIndex` crosses
    // DECODER_COMPACT_THRESHOLD (64) while unread bytes remain, exercising the partial-list compaction branch.
    const decoder = new EngineFrameDecoder()
    const frames = Array.from({ length: 80 }, (_, i) => encodeEngineFrame({ kind: 'push', event: 'e', payload: i }))
    const stream = Buffer.concat(frames)
    const many: EngineWireMessage[] = []
    let cursor = 0
    for (let i = 0; i < frames.length; i++) {
      const nextBoundary = cursor + frames[i]!.byteLength + (i < frames.length - 1 ? 1 : 0)
      const end = Math.min(stream.byteLength, nextBoundary)
      decoder.push(stream.subarray(cursor, end), msg => many.push(msg))
      cursor = end
    }
    expect(many).toHaveLength(80)
    expect((many[0] as Extract<EngineWireMessage, { kind: 'push' }>).payload).toBe(0)
    expect((many[79] as Extract<EngineWireMessage, { kind: 'push' }>).payload).toBe(79)

    // Split 4-byte header with high bit set (0x80000001) must read unsigned and reject as oversized.
    const badHeader = Buffer.from([0x80, 0x00, 0x00, 0x01])
    decoder.push(badHeader.subarray(0, 2), () => undefined)
    expect(() => decoder.push(badHeader.subarray(2, 4), () => undefined)).toThrow('ENGINE_FRAME_TOO_LARGE')
  })

  it('verifies tokens in constant time and rejects mismatches', () => {
    const token = generateEngineToken()
    expect(token).toHaveLength(64)
    expect(verifyEngineToken(token, token)).toBe(true)
    expect(verifyEngineToken(token, `${token.slice(0, 63)}0` === token ? `${token.slice(0, 63)}1` : `${token.slice(0, 63)}0`)).toBe(false)
    expect(verifyEngineToken(token, 'short')).toBe(false)
    expect(verifyEngineToken(token, 12345)).toBe(false)
    expect(verifyEngineToken('', '')).toBe(false)
  })
})

describe('encodeRpcValue and decodeRpcValue (ADR-0210)', () => {
  it('round-trips Uint8Array and Buffer values nested inside the args array through JSON', () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const stage = { threadId: 't', name: 'a.png', mimeType: 'image/png', bytes: png }
    const args = ['agent:attachmentStage', 'window', [stage, { list: [Buffer.from([4, 5])] }]]
    const wire = JSON.parse(JSON.stringify(encodeRpcValue(args))) as unknown
    const decoded = decodeRpcValue(wire) as [string, string, [{ bytes: Uint8Array; name: string }, { list: Uint8Array[] }]]
    expect(decoded[2][0].name).toBe('a.png')
    expect(decoded[2][0].bytes).toBeInstanceOf(Uint8Array)
    expect([...decoded[2][0].bytes]).toEqual([137, 80, 78, 71])
    expect(decoded[2][1].list[0]).toBeInstanceOf(Uint8Array)
    expect([...decoded[2][1].list[0]!]).toEqual([4, 5])
    // Encoding never changes the caller's own arguments.
    expect(stage.bytes).toBe(png)
  })

  it('decodes small pooled and large unpooled binaries into exact-sized plain Uint8Arrays and preserves subarray slices', () => {
    const backed = new Uint8Array([10, 20, 30, 40, 50, 60])
    const sub = backed.subarray(2, 5)
    const smallDecoded = decodeRpcValue(encodeRpcValue(sub)) as Uint8Array
    expect(smallDecoded).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(smallDecoded)).toBe(false)
    expect(smallDecoded.byteOffset).toBe(0)
    expect(smallDecoded.buffer.byteLength).toBe(3)
    expect([...smallDecoded]).toEqual([30, 40, 50])

    const large = new Uint8Array(32 * 1024)
    for (let i = 0; i < large.length; i++) large[i] = i % 251
    const largeDecoded = decodeRpcValue(encodeRpcValue(large)) as Uint8Array
    expect(largeDecoded).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(largeDecoded)).toBe(false)
    expect(largeDecoded.byteOffset).toBe(0)
    expect(largeDecoded.buffer.byteLength).toBe(large.byteLength)
    expect(largeDecoded[0]).toBe(0)
    expect(largeDecoded[large.length - 1]).toBe((large.length - 1) % 251)

    // Unpooled Buffer wraps zero-copy with exact backing ArrayBuffer; a subarray slice copies to exact size.
    const unpooled = Buffer.allocUnsafeSlow(16 * 1024)
    const wrapped = bufferToOwnedUint8Array(unpooled)
    expect(wrapped.buffer).toBe(unpooled.buffer)
    expect(wrapped.byteLength).toBe(16 * 1024)
    const subarraySlice = unpooled.subarray(10, 20)
    const copied = bufferToOwnedUint8Array(subarraySlice)
    expect(copied.buffer).not.toBe(unpooled.buffer)
    expect(copied.buffer.byteLength).toBe(10)
  })

  it('returns values with no binary inside unchanged and by reference', () => {
    const state = { threads: [{ id: 'a', title: 'x', when: new Date(0) }], count: 1, none: null }
    expect(encodeRpcValue(state)).toBe(state)
    expect(decodeRpcValue(state)).toBe(state)
  })

  it('flags binary boxes at the frame decoder and round-trips JSON-only IPC channels cleanly', async () => {
    const decoder = new EngineFrameDecoder()
    const flags: boolean[] = []
    const plainFrame = encodeEngineFrame({ kind: 'res', id: 1, ok: true, value: { threads: [{ id: 't1', text: 'hello' }] } })
    const boxedFrame = encodeEngineFrame({ kind: 'res', id: 2, ok: true, value: { bytes: { __sottoBin: 1, b64: Buffer.from([1, 2]).toString('base64') } } })
    decoder.push(Buffer.concat([plainFrame, boxedFrame]), (_msg, hasBinaryBox) => { flags.push(hasBinaryBox) })
    expect(flags).toEqual([false, true])

    const endpoint = createEngineEndpoint('sotto-eng-json-fast')
    const token = generateEngineToken()
    const server = await listenEngineServer(endpoint, token)
    try {
      const [serverConn, clientConn] = await Promise.all([
        server.waitForClient(5_000),
        connectEngineClient(endpoint, token),
      ])
      clientConn.onRequest((method, args) => {
        if (method === 'engine:invokeIpc') {
          const [channel, , ipcArgs] = args as [string, string, unknown[]]
          if (channel === AGENT_GET) return { host: { threads: [{ id: 't1', text: 'literal "__sottoBin" in chat text' }] } }
          if (channel === AGENT_COMMAND) return { ok: true, input: ipcArgs[0] }
          if (channel === AGENT_THREAD_DETAIL_GET) return { threadId: ipcArgs[0], messages: [{ id: 'm1', text: 'ok' }], activities: [] }
        }
        throw new Error(`unexpected ${method}`)
      })

      const got = await serverConn.request<{ host: { threads: Array<{ id: string; text: string }> } }>('engine:invokeIpc', [AGENT_GET, 'main', []])
      expect(got.host.threads[0]!.text).toBe('literal "__sottoBin" in chat text')

      const cmd = await serverConn.request<{ ok: boolean; input: { type: string } }>('engine:invokeIpc', [AGENT_COMMAND, 'main', [{ type: 'select-thread' }]])
      expect(cmd).toEqual({ ok: true, input: { type: 'select-thread' } })

      const detail = await serverConn.request<{ threadId: string; messages: unknown[] }>('engine:invokeIpc', [AGENT_THREAD_DETAIL_GET, 'main', ['t1']])
      expect(detail.threadId).toBe('t1')
      expect(detail.messages).toHaveLength(1)

      clientConn.close()
      serverConn.close()
    } finally {
      await server.close()
    }
  })
})

describe('EngineTransport server/client over OS named pipe or UDS (ADR-0210)', () => {
  it('rejects unauthenticated peers and supports bidirectional RPC, binary values and pushes', async () => {
    const endpoint = createEngineEndpoint('sotto-eng-test')
    const token = generateEngineToken()
    const server = await listenEngineServer(endpoint, token)

    try {
      // Unauthorized client with wrong token must be disconnected immediately.
      const rogueClosed = new Promise<void>(resolve => {
        const rogue = createConnection(endpoint, () => {
          rogue.write(encodeEngineFrame({ kind: 'hello', token: 'wrong-token' }))
        })
        rogue.once('close', () => resolve())
        rogue.once('error', () => resolve())
      })
      await rogueClosed

      const [serverConn, clientConn] = await Promise.all([
        server.waitForClient(5_000),
        connectEngineClient(endpoint, token),
      ])

      const pushes: Array<{ event: string; payload: unknown }> = []
      serverConn.onPush((event, payload) => {
        if (event === 'shell:throw') throw new Error('bad push listener')
        pushes.push({ event, payload })
      })
      clientConn.onRequest(async (method, args) => {
        if (method === 'echoBin') return new Uint8Array([1, 2, 3, 4])
        if (method === 'engine:invokeIpc') {
          const [channel, role, ipcArgs] = args as [string, string, unknown[]]
          const payload = ipcArgs[0] as { threadId: string; name: string; mimeType: string; bytes: Uint8Array }
          if (!(payload.bytes instanceof Uint8Array)) throw new Error('NESTED_BYTES_NOT_UINT8ARRAY')
          return { channel, role, mimeType: payload.mimeType, bytes: new Uint8Array([...payload.bytes, 99]) }
        }
        if (method === 'fail') throw Object.assign(new Error('boom'), { code: 'E_BOOM' })
        if (method === 'reverse') return await clientConn.request('shell:greet', [args[0]])
        throw new Error(`unexpected ${method}`)
      })
      serverConn.onRequest((method, args) => {
        if (method === 'shell:greet') return `hello ${String(args[0])}`
        if (method === 'shell:redrawPhoto') {
          const raw = args[0]
          if (!(raw instanceof Uint8Array)) throw new Error('REDRAW_INPUT_NOT_UINT8ARRAY')
          return { bytes: Buffer.from([...raw, 0xaa]), kind: args[1] }
        }
        throw new Error(`unexpected ${method}`)
      })

      // Bidirectional reverse-RPC (shell -> engine -> shell -> engine -> shell).
      await expect(serverConn.request('reverse', ['sotto'])).resolves.toBe('hello sotto')

      // Binary-carrying shell:redrawPhoto stays off JSON_ONLY_RPC_METHODS and round-trips Uint8Array bytes cleanly.
      const redrawn = await clientConn.request<{ bytes: Uint8Array; kind: string }>('shell:redrawPhoto', [Buffer.from([137, 80, 78, 71]), 'image/png'])
      expect(redrawn.kind).toBe('image/png')
      expect(redrawn.bytes).toBeInstanceOf(Uint8Array)
      expect([...redrawn.bytes]).toEqual([137, 80, 78, 71, 0xaa])

      // Top-level Uint8Array binary preservation.
      const bin = await serverConn.request<Uint8Array>('echoBin')
      expect(bin).toBeInstanceOf(Uint8Array)
      expect([...bin]).toEqual([1, 2, 3, 4])

      // Chunked binary response transfer for assets larger than a single chunk (e.g. >48 MiB 3D models).
      clientConn.setBinaryChunkBytes(1_024)
      clientConn.onRequest(async (method, args) => {
        if (method === 'largeModel') {
          const buf = new Uint8Array(3_500)
          for (let i = 0; i < buf.length; i++) buf[i] = i % 251
          return buf
        }
        if (method === 'echoBin') return new Uint8Array([1, 2, 3, 4])
        if (method === 'engine:invokeIpc') {
          const [channel, role, ipcArgs] = args as [string, string, unknown[]]
          const payload = ipcArgs[0] as { threadId: string; name: string; mimeType: string; bytes: Uint8Array }
          if (!(payload.bytes instanceof Uint8Array)) throw new Error('NESTED_BYTES_NOT_UINT8ARRAY')
          return { channel, role, mimeType: payload.mimeType, bytes: new Uint8Array([...payload.bytes, 99]) }
        }
        if (method === 'fail') throw Object.assign(new Error('boom'), { code: 'E_BOOM' })
        if (method === 'reverse') return await clientConn.request('shell:greet', [args[0]])
        throw new Error(`unexpected ${method}`)
      })
      const large = await serverConn.request<Uint8Array>('largeModel')
      expect(large).toBeInstanceOf(Uint8Array)
      expect(large.byteLength).toBe(3_500)
      expect(large[0]).toBe(0)
      expect(large[1_024]).toBe(1_024 % 251)
      expect(large[3_499]).toBe(3_499 % 251)

      // Nested Uint8Array preservation inside engine:invokeIpc args and return object (ADR-0031 attachment staging).
      const nestedInput = { threadId: 't1', name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }
      const nestedResult = await serverConn.request<{ channel: string; role: string; mimeType: string; bytes: Uint8Array }>(
        'engine:invokeIpc',
        ['agent:attachment-stage', 'main', [nestedInput]],
      )
      expect(nestedResult.channel).toBe('agent:attachment-stage')
      expect(nestedResult.mimeType).toBe('image/png')
      expect(nestedResult.bytes).toBeInstanceOf(Uint8Array)
      expect([...nestedResult.bytes]).toEqual([137, 80, 78, 71, 99])

      // Error serialization preserves message and code.
      await expect(serverConn.request('fail')).rejects.toMatchObject({ message: 'boom', code: 'E_BOOM' })

      // Push delivery, including verifying a throwing push handler does not tear down the link (L2).
      clientConn.sendPush('shell:throw', { bad: true })
      clientConn.sendPush('shell:sendToMain', { channel: 'agent:state', payload: { rev: 9 } })
      await vi.waitFor(() => {
        expect(pushes).toEqual([{ event: 'shell:sendToMain', payload: { channel: 'agent:state', payload: { rev: 9 } } }])
      })
      await expect(serverConn.request('reverse', ['still-alive'])).resolves.toBe('hello still-alive')

      // Closing the client rejects in-flight requests cleanly.
      const hanging = serverConn.request('hang-never-answered')
      clientConn.close()
      await expect(hanging).rejects.toThrow(/stopped|unavailable/i)
    } finally {
      await server.close()
    }
  })
})

describe('MainActivityService separate engine recording (ADR-0098, ADR-0210)', () => {
  it('saves engine.cpuprofile alongside main.cpuprofile and records engine loop stats in summary.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sotto-engine-perf-'))
    const rawProfile = (name: string): RawCpuProfile => ({
      nodes: [{ id: 1, callFrame: { functionName: name, scriptId: '1', url: 'node:internal', lineNumber: 1, columnNumber: 1 }, hitCount: 3, children: [] }],
      startTime: 1000, endTime: 2000, samples: [1], timeDeltas: [1000],
    })
    const makeProfiler = (name: string): ProfilerTarget => ({
      start: async () => undefined,
      stop: async () => rawProfile(name),
      cancel: async () => undefined,
    })

    let timerCb: (() => void) | undefined
    let readingCount = 0
    const service = new MainActivityService({
      directory: dir,
      clock: { now: () => 1000, setInterval: () => ({}), clearInterval: () => undefined },
      wallClock: () => Date.UTC(2026, 10, 20, 12, 0, 0),
      durationMs: 1000,
      mainProfiler: () => makeProfiler('mainLoop'),
      engineProfiler: () => makeProfiler('engineCoordinator'),
      engineLoopReading: async () => {
        readingCount += 1
        return { blockedShare: readingCount === 1 ? 0.02 : 0.14, longestFreezeMs: 12, freezesOver100ms: 0, bars: [1, 2] }
      },
      appRoots: [process.cwd()],
      sottoVersion: '0.1.43-owl.20261120.1',
      platform: process.platform,
      revealFile: () => undefined,
      log: () => undefined,
      setTimeout: cb => { timerCb = cb; return 1 },
      clearTimeout: () => undefined,
    })

    try {
      service.start()
      await service.command({ type: 'record' }, () => makeProfiler('windowPaint'))
      expect(timerCb).toBeDefined()
      timerCb!()
      await service.settled()

      const state = service.state()
      expect(state.recording.phase).toBe('saved')
      if (state.recording.phase !== 'saved') throw new Error('expected saved')
      expect(state.recording.files).toEqual(['main.cpuprofile', 'window.cpuprofile', 'engine.cpuprofile', 'summary.json'])

      const summary = JSON.parse(await readFile(join(state.recording.folder, 'summary.json'), 'utf8')) as Record<string, unknown>
      expect(summary['engineRecorded']).toBe(true)
      expect(summary['engineBefore']).toMatchObject({ blockedShare: 0.02 })
      expect(summary['engineDuring']).toMatchObject({ blockedShare: 0.14 })
    } finally {
      service.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
