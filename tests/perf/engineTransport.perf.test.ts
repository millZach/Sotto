// @vitest-environment node
/**
 * Owl out-of-process engine IPC codec & framing work-count guard and paired benchmark (ADR-0210).
 *
 * Every streaming agent-state push (`shell:sendToMain`), thread-detail read, git-changes read, and
 * browser tool call crosses `src/main/engine/transport.ts` over the local named pipe / UDS. The
 * structural work-count assertions always run in CI with no wall-clock budgets; the timed benchmark
 * runs only when `SOTTO_PERF_BENCH=1` is set (`docs/ci.md`).
 */
import { describe, expect, it, vi } from 'vitest'
import {
  connectEngineClient,
  createEngineEndpoint,
  decodeRpcValue,
  encodeEngineFrame,
  encodeRpcValue,
  EngineFrameDecoder,
  generateEngineToken,
  listenEngineServer,
  type EngineWireMessage,
} from '../../src/main/engine/transport'
import { AGENT_COMMAND, AGENT_GET, AGENT_THREAD_DETAIL_GET } from '../../src/shared/agents'
import { PERF_BENCH, median, round } from '../fixtures/perfBench'

function makeOwnerScalePush(threadCount: number): EngineWireMessage {
  const threads = Array.from({ length: threadCount }, (_, i) => ({
    id: `thread-${i}`,
    title: `Thread ${i} — investigating performance and streaming state`,
    projectId: `project-${i % 12}`,
    modelId: 'claude:sonnet',
    status: i < 3 ? 'running' : 'idle',
    updatedAt: '2026-12-08T15:00:00.000Z',
    messages: [],
    requests: [],
    summary: {
      messageCount: 18,
      activityCount: 6,
      lastAssistant: {
        id: `msg-${i}`,
        text: `Completed step ${i} across src/main/engine/transport.ts and verified the frame codec cleanly with zero regressions.`,
        createdAt: '2026-12-08T15:00:00.000Z',
      },
    },
  }))
  return {
    kind: 'push',
    event: 'shell:sendToMain',
    payload: {
      channel: 'agent:state',
      payload: {
        connection: 'connected',
        activeThreadId: 'thread-0',
        host: { hostId: 'host-local', connected: true, threads },
      },
    },
  }
}

function makeLargeGitDiffPayload(fileCount: number, linesPerFile: number) {
  return {
    branch: 'perf/owl-engine-ipc-codec',
    files: Array.from({ length: fileCount }, (_, f) => ({
      path: `src/main/module-${f}/handler.ts`,
      status: 'modified',
      additions: linesPerFile,
      deletions: 4,
      hunks: [{
        header: `@@ -1,4 +1,${linesPerFile} @@`,
        lines: Array.from({ length: linesPerFile }, (_, l) => ({
          kind: 'add',
          oldLine: null,
          newLine: l + 1,
          text: f === 0 && l === 0
            ? 'const BINARY_BOX_MARKER = Buffer.from(\'"__sottoBin"\', \'utf8\')'
            : `  const value_${f}_${l} = computeMetric(${f}, ${l})`,
        })),
      }],
    })),
  }
}

describe('Owl engine transport work-count guards (ADR-0210)', () => {
  it('encodes frames without Buffer.copy and decodes chunked pushes without binary-box scanning', () => {
    const pushMessage = makeOwnerScalePush(200)
    const copySpy = vi.spyOn(Buffer.prototype, 'copy')
    const includesSpy = vi.spyOn(Buffer.prototype, 'includes')

    try {
      const frame = encodeEngineFrame(pushMessage)
      expect(copySpy).toHaveBeenCalledTimes(0)

      // Feed the frame in 4 KiB pipe-like chunks to exercise multi-chunk reassembly and cursor compaction.
      const decoder = new EngineFrameDecoder()
      const decoded: EngineWireMessage[] = []
      const flags: boolean[] = []
      const CHUNK = 4_096
      for (let offset = 0; offset < frame.byteLength; offset += CHUNK) {
        decoder.push(frame.subarray(offset, Math.min(frame.byteLength, offset + CHUNK)), (msg, hasBox) => {
          decoded.push(msg)
          flags.push(hasBox)
        })
      }

      expect(decoded).toEqual([pushMessage])
      expect(flags).toEqual([false])
      expect(includesSpy).toHaveBeenCalledTimes(0)

      // Also verify res-chunk, hello, and error res frames skip binary-box scanning completely.
      const nonBinaryFrames = Buffer.concat([
        encodeEngineFrame({ kind: 'hello', token: 'abc' }),
        encodeEngineFrame({ kind: 'res-chunk', id: 1, index: 0, total: 1, b64: Buffer.from('hello').toString('base64') }),
        encodeEngineFrame({ kind: 'res', id: 2, ok: false, error: { name: 'Error', message: 'mentions "__sottoBin"' } }),
      ])
      const nonBinaryMsgs: EngineWireMessage[] = []
      decoder.push(nonBinaryFrames, (msg, hasBox) => {
        nonBinaryMsgs.push(msg)
        expect(hasBox).toBe(false)
      })
      expect(nonBinaryMsgs).toHaveLength(3)
      expect(includesSpy).toHaveBeenCalledTimes(0)
    } finally {
      copySpy.mockRestore()
      includesSpy.mockRestore()
    }
  })

  it('skips encodeRpcValue pre-walks and binary-box scans on JSON-only engine RPC methods even when text mentions "__sottoBin"', async () => {
    const endpoint = createEngineEndpoint('sotto-eng-perf-guard')
    const token = generateEngineToken()
    const server = await listenEngineServer(endpoint, token)

    try {
      const [serverConn, clientConn] = await Promise.all([
        server.waitForClient(5_000),
        connectEngineClient(endpoint, token),
      ])

      const diff = makeLargeGitDiffPayload(4, 15)
      let responseReads = 0
      const countReads = <T extends object>(obj: T): T => new Proxy(obj, {
        get(target, prop, receiver) {
          if (prop !== 'toJSON') responseReads += 1
          return Reflect.get(target, prop, receiver)
        },
      })

      const literalBox = { __sottoBin: 1, b64: Buffer.from([1, 2, 3]).toString('base64') }
      clientConn.onRequest((method, args) => {
        if (method === 'engine:gitChangesCall') return { ...diff, sentinel: countReads({ text: 'diff "__sottoBin"' }) }
        if (method === 'engine:hostedGitChangesCall') return { ok: true, data: countReads({ text: '"__sottoBin"' }) }
        if (method === 'engine:hostedBrowserCall') return { ok: true, data: countReads({ title: '"__sottoBin"' }) }
        if (method === 'engine:invokeIpc') {
          const [channel] = args as [string, string, unknown[]]
          if (channel === AGENT_GET || channel === AGENT_COMMAND || channel === AGENT_THREAD_DETAIL_GET) {
            return { channel, sentinel: countReads({ text: 'chat mentions "__sottoBin"' }), literalBox }
          }
        }
        throw new Error(`unexpected ${method}`)
      })

      const includesSpy = vi.spyOn(Buffer.prototype, 'includes')
      try {
        // Each proxied leaf is read exactly once (by JSON.stringify) — never twice (encodeRpcValue + JSON.stringify).
        responseReads = 0
        const gitRes = await serverConn.request<{ sentinel: { text: string } }>('engine:gitChangesCall', ['review', { path: 'a.ts' }])
        expect(gitRes.sentinel.text).toBe('diff "__sottoBin"')
        expect(responseReads).toBe(1)

        responseReads = 0
        const hostedGit = await serverConn.request<{ ok: boolean; data: { text: string } }>('engine:hostedGitChangesCall', ['list', {}])
        expect(hostedGit.data.text).toBe('"__sottoBin"')
        expect(responseReads).toBe(1)

        responseReads = 0
        const hostedBrowser = await serverConn.request<{ ok: boolean; data: { title: string } }>('engine:hostedBrowserCall', [{ op: 'status' }])
        expect(hostedBrowser.data.title).toBe('"__sottoBin"')
        expect(responseReads).toBe(1)

        responseReads = 0
        const agentGet = await serverConn.request<{ sentinel: { text: string }; literalBox: unknown }>('engine:invokeIpc', [AGENT_GET, 'main', []])
        expect(agentGet.sentinel.text).toBe('chat mentions "__sottoBin"')
        // A literal boxed object shape inside a JSON-only response stays undecoded (proving decodeRpcValue was skipped).
        expect(agentGet.literalBox).toEqual(literalBox)
        expect(agentGet.literalBox).not.toBeInstanceOf(Uint8Array)
        expect(responseReads).toBe(1)

        // None of the JSON-only requests or responses triggered Buffer.includes binary-box scanning.
        expect(includesSpy).toHaveBeenCalledTimes(0)
      } finally {
        includesSpy.mockRestore()
        clientConn.close()
        serverConn.close()
      }
    } finally {
      await server.close()
    }
  })

  it.skipIf(!PERF_BENCH)('benchmarks owner-scale Owl engine frame encode, chunked decode, RPC round-trips, and mixed codec', async () => {
    const RUNS = 7
    const pushMessage = makeOwnerScalePush(1_070)
    const encodedPush = encodeEngineFrame(pushMessage)
    const pipeChunkBytes = 64 * 1024
    const pushChunks: Buffer[] = []
    for (let offset = 0; offset < encodedPush.byteLength; offset += pipeChunkBytes) {
      pushChunks.push(encodedPush.subarray(offset, Math.min(encodedPush.byteLength, offset + pipeChunkBytes)))
    }
    const gitDiffPayload = makeLargeGitDiffPayload(40, 120)
    const mixedPayload = {
      items: Array.from({ length: 12_000 }, (_, i) => ({ id: `i-${i}`, count: i, active: i % 2 === 0, label: `item ${i}` })),
      attachment: new Uint8Array(256 * 1024).fill(0x5a),
    }

    const encodeMs: number[] = []
    const decodeMs: number[] = []
    const rpcMs: number[] = []
    const codecMs: number[] = []

    const endpoint = createEngineEndpoint('sotto-eng-bench')
    const token = generateEngineToken()
    const server = await listenEngineServer(endpoint, token)

    try {
      const [serverConn, clientConn] = await Promise.all([
        server.waitForClient(5_000),
        connectEngineClient(endpoint, token),
      ])
      clientConn.onRequest(method => {
        if (method === 'engine:gitChangesCall') return gitDiffPayload
        throw new Error(`unexpected ${method}`)
      })

      for (let run = 0; run <= RUNS; run++) {
        // 1. Encode 40 owner-scale streaming pushes (~330 KB each)
        const tEnc0 = performance.now()
        let totalBytes = 0
        for (let i = 0; i < 40; i++) totalBytes += encodeEngineFrame(pushMessage).byteLength
        const encElapsed = performance.now() - tEnc0
        expect(totalBytes).toBeGreaterThan(0)

        // 2. Decode 40 owner-scale streaming pushes arriving in 64 KiB pipe chunks
        const decoder = new EngineFrameDecoder()
        const tDec0 = performance.now()
        let decodedCount = 0
        for (let i = 0; i < 40; i++) {
          for (const chunk of pushChunks) {
            decoder.push(chunk, () => { decodedCount += 1 })
          }
        }
        const decElapsed = performance.now() - tDec0
        expect(decodedCount).toBe(40)

        // 3. 20 real named-pipe / UDS RPC round-trips for engine:gitChangesCall (~450 KB diff with "__sottoBin")
        const tRpc0 = performance.now()
        for (let i = 0; i < 20; i++) {
          const res = await serverConn.request<{ files: unknown[] }>('engine:gitChangesCall', ['review', { i }])
          expect(res.files).toHaveLength(40)
        }
        const rpcElapsed = performance.now() - tRpc0

        // 4. 10 encodeRpcValue + decodeRpcValue passes on a 12,000-row mixed payload + 256 KiB binary
        const tCodec0 = performance.now()
        for (let i = 0; i < 10; i++) {
          const enc = encodeRpcValue(mixedPayload)
          const dec = decodeRpcValue(enc) as { attachment: Uint8Array }
          expect(dec.attachment.byteLength).toBe(256 * 1024)
        }
        const codecElapsed = performance.now() - tCodec0

        if (run > 0) {
          encodeMs.push(encElapsed)
          decodeMs.push(decElapsed)
          rpcMs.push(rpcElapsed)
          codecMs.push(codecElapsed)
        }
      }

      clientConn.close()
      serverConn.close()
    } finally {
      await server.close()
    }

    console.info(`ENGINE-TRANSPORT-BENCH ${JSON.stringify({
      runs: RUNS,
      pushFrameBytes: encodedPush.byteLength,
      encodePushX40Ms: { median: round(median(encodeMs), 2), min: round(Math.min(...encodeMs), 2), max: round(Math.max(...encodeMs), 2) },
      decodePushChunkedX40Ms: { median: round(median(decodeMs), 2), min: round(Math.min(...decodeMs), 2), max: round(Math.max(...decodeMs), 2) },
      rpcGitDiffX20Ms: { median: round(median(rpcMs), 2), min: round(Math.min(...rpcMs), 2), max: round(Math.max(...rpcMs), 2) },
      mixedCodecX10Ms: { median: round(median(codecMs), 2), min: round(Math.min(...codecMs), 2), max: round(Math.max(...codecMs), 2) },
    })}`)
  }, 120_000)
})
