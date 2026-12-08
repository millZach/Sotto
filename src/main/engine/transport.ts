import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_ACTIVITY_BODY, AGENT_COMMAND, AGENT_GET, AGENT_THREAD_DETAIL_GET } from '../../shared/agents'
import { AGENT_THREAD_PROMPTS } from '../../shared/threadPrompts'
import { AGENT_THREAD_WORDS } from '../../shared/threadWords'

/** UTF-8 marker for boxed Uint8Array objects (`{ "__sottoBin": 1, "b64": "..." }`). */
const BINARY_BOX_MARKER = Buffer.from('"__sottoBin"', 'utf8')

/**
 * Hot `engine:invokeIpc` channels whose request args and responses are strictly JSON (no Uint8Array/Buffer values).
 * Skipping the recursive `encodeRpcValue` pre-walk avoids walking every object in multi-megabyte snapshots before
 * `JSON.stringify` walks them again.
 */
const JSON_ONLY_IPC_CHANNELS: ReadonlySet<string> = new Set([
  AGENT_GET,
  AGENT_COMMAND,
  AGENT_THREAD_DETAIL_GET,
  AGENT_ACTIVITY_BODY,
  AGENT_THREAD_PROMPTS,
  AGENT_THREAD_WORDS,
])

/** Engine RPC methods whose request args and responses are strictly JSON (no raw Uint8Array/Buffer values). */
const JSON_ONLY_RPC_METHODS: ReadonlySet<string> = new Set([
  'engine:perfReading',
  'engine:perfStart',
  'engine:perfStop',
  'engine:perfCancel',
  'engine:watcherCall',
  'engine:popupCommand',
  'engine:readVisual',
  'engine:threadMediaPart',
  'engine:onSettingsChanged',
  'engine:cleanSettingsHistory',
  'engine:onInterfaceLanguageChanged',
  'engine:restartHold',
  'engine:openNotificationThread',
  'engine:questionPageOpening',
  'engine:phoneAccessPagePort',
  'engine:acquireTerminalStart',
  'engine:resolveOwnCleanupServer',
  'engine:gitChangesCall',
  'engine:hostedGitChangesCall',
  'engine:hostedBrowserCall',
  'engine:hostedBrowserAddress',
  'engine:takeSecret',
  'engine:secretSite',
  'engine:turnRecordsInfo',
  'engine:e2eCertifiedDetailObservation',
  'engine:e2eRemoteHostCall',
  'engine:e2eBabysitPass',
  'engine:close',
  'shell:openExternal',
  'shell:openPath',
  'shell:trashItem',
  'shell:clipboardWrite',
  'shell:endHostTerminals',
  'shell:readWritingSettings',
  'shell:browserCall',
  'shell:browserMcpServer',
  'shell:credentialsSet',
  'shell:credentialsRestoreSealed',
  'shell:afterCleanSettingsHistory',
  'shell:mediaThumbnail',
])

function isJsonOnlyRpc(method: string, args: readonly unknown[]): boolean {
  if (method === 'engine:invokeIpc') {
    return typeof args[0] === 'string' && JSON_ONLY_IPC_CHANNELS.has(args[0])
  }
  return JSON_ONLY_RPC_METHODS.has(method)
}

/** Maximum single transport frame size (64 MiB — accommodates video parts and large attachments). */
export const MAX_ENGINE_FRAME_BYTES = 64 * 1024 * 1024
/** Raw byte chunk size for streaming large Uint8Array RPC responses (16 MiB raw ≈ 21.3 MiB base64). */
export const DEFAULT_BINARY_CHUNK_BYTES = 16 * 1024 * 1024
/** Maximum reassembled binary response size (256 MiB, matching Meshy's local download limit). */
const MAX_CHUNKED_RESPONSE_BYTES = 256 * 1024 * 1024
/** Maximum size of the initial unauthenticated hello frame (4 KiB). */
const MAX_HELLO_FRAME_BYTES = 4 * 1024
/** Maximum time an unauthenticated peer may stay open before presenting a valid hello frame. */
const UNAUTHENTICATED_SOCKET_TIMEOUT_MS = 5_000
/** Default handshake timeout for the local engine child to connect and authenticate. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000

export interface SerializedEngineError {
  readonly name: string
  readonly message: string
  readonly code?: string | undefined
  readonly stack?: string | undefined
}

export type EngineWireMessage =
  | { readonly kind: 'hello'; readonly token: string }
  | { readonly kind: 'req'; readonly id: number; readonly method: string; readonly args: readonly unknown[] }
  | { readonly kind: 'res'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: 'res'; readonly id: number; readonly ok: false; readonly error: SerializedEngineError }
  | { readonly kind: 'res-chunk'; readonly id: number; readonly index: number; readonly total: number; readonly b64: string }
  | { readonly kind: 'push'; readonly event: string; readonly payload: unknown }

interface EncodedBinaryBox {
  readonly __sottoBin: 1
  readonly b64: string
}

function isEncodedBinaryBox(value: unknown): value is EncodedBinaryBox {
  return typeof value === 'object' && value !== null && (value as { __sottoBin?: unknown }).__sottoBin === 1 && typeof (value as { b64?: unknown }).b64 === 'string'
}

/** Shared empty buffer returned for 0-byte frames without allocating. */
const EMPTY_BUFFER = Buffer.alloc(0)
/** Compact consumed chunk slots once at least this many slots are behind the read cursor. */
const DECODER_COMPACT_THRESHOLD = 64

/**
 * Returns a plain `Uint8Array` backed by an exact-sized `ArrayBuffer`.
 * Unpooled Node `Buffer`s (> 4 KiB) are wrapped zero-copy; small slab-pooled `Buffer`s copy into their own backing buffer.
 */
export function bufferToOwnedUint8Array(buffer: Buffer): Uint8Array {
  if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) {
    return new Uint8Array(buffer.buffer)
  }
  return new Uint8Array(buffer)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Recursively boxes Uint8Array/Buffer values at any depth for JSON RPC transport (ADR-0210).
 * Uses copy-on-write so payloads without binary data incur zero allocations.
 */
export function encodeRpcValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (value instanceof Uint8Array) {
    const b64 = Buffer.isBuffer(value)
      ? value.toString('base64')
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
    return { __sottoBin: 1, b64 } satisfies EncodedBinaryBox
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (typeof item !== 'object' || item === null) continue
      const encoded = encodeRpcValue(item)
      if (encoded !== item) {
        copy ??= value.slice()
        copy[i] = encoded
      }
    }
    return copy ?? value
  }
  if (isPlainObject(value)) {
    let copy: Record<string, unknown> | undefined
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      const entry = value[key]
      if (typeof entry !== 'object' || entry === null) continue
      const encoded = encodeRpcValue(entry)
      if (encoded !== entry) {
        copy ??= { ...value }
        copy[key] = encoded
      }
    }
    return copy ?? value
  }
  return value
}

/** Recursively restores boxed Uint8Array values at any depth (copy-on-write when none are present). */
export function decodeRpcValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (isEncodedBinaryBox(value)) return bufferToOwnedUint8Array(Buffer.from(value.b64, 'base64'))
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (typeof item !== 'object' || item === null) continue
      const decoded = decodeRpcValue(item)
      if (decoded !== item) {
        copy ??= value.slice()
        copy[i] = decoded
      }
    }
    return copy ?? value
  }
  if (isPlainObject(value)) {
    let copy: Record<string, unknown> | undefined
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      const entry = value[key]
      if (typeof entry !== 'object' || entry === null) continue
      const decoded = decodeRpcValue(entry)
      if (decoded !== entry) {
        copy ??= { ...value }
        copy[key] = decoded
      }
    }
    return copy ?? value
  }
  return value
}

function encodeRpcArgs(args: readonly unknown[]): readonly unknown[] {
  let copy: unknown[] | undefined
  for (let i = 0; i < args.length; i++) {
    const item = args[i]
    if (typeof item !== 'object' || item === null) continue
    const encoded = encodeRpcValue(item)
    if (encoded !== item) {
      copy ??= args.slice()
      copy[i] = encoded
    }
  }
  return copy ?? args
}

function decodeRpcArgs(args: readonly unknown[]): readonly unknown[] {
  let copy: unknown[] | undefined
  for (let i = 0; i < args.length; i++) {
    const item = args[i]
    if (typeof item !== 'object' || item === null) continue
    const decoded = decodeRpcValue(item)
    if (decoded !== item) {
      copy ??= args.slice()
      copy[i] = decoded
    }
  }
  return copy ?? args
}

export function serializeEngineError(error: unknown): SerializedEngineError {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      name: error.name || 'Error',
      message: error.message,
      ...(typeof code === 'string' ? { code } : {}),
      ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

export function deserializeEngineError(serialized: SerializedEngineError): Error {
  const error = new Error(serialized.message)
  error.name = serialized.name || 'Error'
  if (serialized.code !== undefined) (error as { code?: string }).code = serialized.code
  if (serialized.stack !== undefined) error.stack = serialized.stack
  return error
}

/** Generates a per-launch random endpoint: named pipe on Windows, short Unix domain socket path on POSIX. */
export function createEngineEndpoint(prefix = 'sotto-engine', platform: NodeJS.Platform = process.platform): string {
  const suffix = `${process.pid}-${randomBytes(8).toString('hex')}`
  if (platform === 'win32') return `\\\\.\\pipe\\${prefix}-${suffix}`
  return join(tmpdir(), `${prefix}-${suffix}.sock`)
}

/** Generates a 256-bit random hex authentication token passed via environment to the engine process. */
export function generateEngineToken(): string {
  return randomBytes(32).toString('hex')
}

/** Constant-time token verification; never leaks token length or contents. */
export function verifyEngineToken(expected: string, received: unknown): boolean {
  if (typeof received !== 'string' || expected.length === 0) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(received, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Length-prefixed binary frame encoder: 4-byte unsigned big-endian length + UTF-8 JSON payload in a single allocation. */
export function encodeEngineFrame(message: EngineWireMessage): Buffer {
  const json = JSON.stringify(message)
  const byteLength = Buffer.byteLength(json, 'utf8')
  if (byteLength > MAX_ENGINE_FRAME_BYTES) throw new Error('ENGINE_FRAME_TOO_LARGE')
  const frame = Buffer.allocUnsafe(4 + byteLength)
  frame.writeUInt32BE(byteLength, 0)
  frame.write(json, 4, byteLength, 'utf8')
  return frame
}

function defaultShouldScanBinary(message: EngineWireMessage): boolean {
  return message.kind === 'req' || (message.kind === 'res' && message.ok)
}

/** Incremental parser for length-prefixed JSON frames over any stream. */
export class EngineFrameDecoder {
  private chunks: Buffer[] = []
  private headIndex = 0
  private headOffset = 0
  private buffered = 0
  private maxFrameBytes: number

  constructor(maxFrameBytes = MAX_ENGINE_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  setMaxFrameBytes(limit: number): void {
    this.maxFrameBytes = limit
  }

  push(
    chunk: Buffer,
    onMessage: (message: EngineWireMessage, hasBinaryBox: boolean) => void,
    shouldScanBinary: (message: EngineWireMessage) => boolean = defaultShouldScanBinary,
  ): void {
    if (chunk.byteLength === 0) return
    this.chunks.push(chunk)
    this.buffered += chunk.byteLength

    while (this.buffered >= 4) {
      const length = this.peekLength()
      if (length > this.maxFrameBytes) {
        this.chunks = []
        this.headIndex = 0
        this.headOffset = 0
        this.buffered = 0
        throw new Error('ENGINE_FRAME_TOO_LARGE')
      }
      if (this.buffered < 4 + length) return
      this.advance(4)
      const payload = this.consumePayload(length)
      const parsed = JSON.parse(payload.toString('utf8')) as EngineWireMessage
      const hasBinaryBox = shouldScanBinary(parsed) && payload.includes(BINARY_BOX_MARKER)
      onMessage(parsed, hasBinaryBox)
    }
  }

  private peekLength(): number {
    const first = this.chunks[this.headIndex]!
    if (first.byteLength - this.headOffset >= 4) return first.readUInt32BE(this.headOffset)
    let value = 0
    let remaining = 4
    let idx = this.headIndex
    let off = this.headOffset
    while (remaining > 0) {
      const chunk = this.chunks[idx]!
      const avail = chunk.byteLength - off
      const take = avail < remaining ? avail : remaining
      for (let i = 0; i < take; i++) {
        value = (value * 256) + chunk[off + i]!
      }
      remaining -= take
      idx += 1
      off = 0
    }
    return value
  }

  private advance(count: number): void {
    let remaining = count
    while (remaining > 0) {
      const head = this.chunks[this.headIndex]!
      const avail = head.byteLength - this.headOffset
      if (avail > remaining) {
        this.headOffset += remaining
        break
      }
      remaining -= avail
      this.headIndex += 1
      this.headOffset = 0
    }
    this.buffered -= count
    this.compactIfNeeded()
  }

  private consumePayload(count: number): Buffer {
    if (count === 0) return EMPTY_BUFFER
    const first = this.chunks[this.headIndex]!
    const firstAvail = first.byteLength - this.headOffset
    if (firstAvail >= count) {
      const slice = this.headOffset === 0 && first.byteLength === count
        ? first
        : first.subarray(this.headOffset, this.headOffset + count)
      if (firstAvail === count) {
        this.headIndex += 1
        this.headOffset = 0
      } else {
        this.headOffset += count
      }
      this.buffered -= count
      this.compactIfNeeded()
      return slice
    }
    const out = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const head = this.chunks[this.headIndex]!
      const avail = head.byteLength - this.headOffset
      const take = count - offset < avail ? count - offset : avail
      head.copy(out, offset, this.headOffset, this.headOffset + take)
      offset += take
      if (take === avail) {
        this.headIndex += 1
        this.headOffset = 0
      } else {
        this.headOffset += take
      }
    }
    this.buffered -= count
    this.compactIfNeeded()
    return out
  }

  private compactIfNeeded(): void {
    if (this.headIndex === this.chunks.length) {
      this.chunks.length = 0
      this.headIndex = 0
      this.headOffset = 0
    } else if (this.headIndex >= DECODER_COMPACT_THRESHOLD && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex)
      this.headIndex = 0
    }
  }
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer?: ReturnType<typeof setTimeout> | undefined
  readonly jsonOnly?: boolean | undefined
}

export type EngineRequestHandler = (method: string, args: readonly unknown[]) => unknown | Promise<unknown>
export type EnginePushHandler = (event: string, payload: unknown) => void

/**
 * Full-duplex, language-neutral RPC & push connection over a local OS stream (ADR-0210).
 * Neither payloads nor error details are ever logged here.
 */
export class EngineRpcConnection {
  private readonly decoder: EngineFrameDecoder
  private readonly pending = new Map<number, PendingRequest>()
  private readonly incomingChunks = new Map<number, { readonly total: number; readonly parts: Buffer[]; received: number; totalBytes: number }>()
  private readonly closeListeners = new Set<(error?: Error) => void>()
  private requestHandler: EngineRequestHandler = method => { throw new Error(`ENGINE_METHOD_UNHANDLED: ${method}`) }
  private pushHandler: EnginePushHandler = () => undefined
  private nextId = 1
  private closed = false
  private binaryChunkBytes = DEFAULT_BINARY_CHUNK_BYTES

  constructor(private readonly socket: Socket, initialDecoder?: EngineFrameDecoder, initialMessages: readonly EngineWireMessage[] = []) {
    this.decoder = initialDecoder ?? new EngineFrameDecoder()
    socket.setNoDelay(true)
    socket.on('data', chunk => {
      try {
        this.decoder.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
          (message, hasBinaryBox) => { this.dispatch(message, hasBinaryBox) },
          message => this.shouldScanBinary(message),
        )
      } catch (error) {
        this.failAndClose(error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.on('error', error => { this.failAndClose(error) })
    socket.on('close', () => { this.failAndClose() })
    if (initialMessages.length > 0) {
      queueMicrotask(() => {
        for (const message of initialMessages) {
          if (this.closed) break
          this.dispatch(message)
        }
      })
    }
  }

  get isClosed(): boolean { return this.closed }

  /** Overrides the raw byte chunk threshold for large Uint8Array responses (used by unit tests). */
  setBinaryChunkBytes(bytes: number): void { this.binaryChunkBytes = bytes }

  onRequest(handler: EngineRequestHandler): void { this.requestHandler = handler }
  onPush(handler: EnginePushHandler): void { this.pushHandler = handler }
  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  /** One-way push; skips binary scanning so hot streaming frames serialize directly. */
  sendPush(event: string, payload: unknown): void {
    if (this.closed || this.socket.destroyed) return
    try {
      this.socket.write(encodeEngineFrame({ kind: 'push', event, payload }))
    } catch {
      // Closed or oversized push is dropped; socket error/close handles lifecycle.
    }
  }

  request<T = unknown>(method: string, args: readonly unknown[] = [], timeoutMs?: number): Promise<T> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error('Sotto\'s background engine is unavailable. Restart Sotto to continue.'))
    }
    const id = this.nextId++
    const jsonOnly = isJsonOnlyRpc(method, args)
    const encodedArgs = args.length === 0 || jsonOnly ? args : encodeRpcArgs(args)
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs !== undefined ? setTimeout(() => {
        if (!this.pending.delete(id)) return
        this.incomingChunks.delete(id)
        reject(new Error(`ENGINE_REQUEST_TIMEOUT: ${method}`))
      }, timeoutMs) : undefined
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, jsonOnly })
      try {
        this.socket.write(encodeEngineFrame({ kind: 'req', id, method, args: encodedArgs }))
      } catch (error) {
        if (timer) clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.failAndClose()
  }

  private shouldScanBinary(message: EngineWireMessage): boolean {
    if (message.kind === 'req') return !isJsonOnlyRpc(message.method, message.args)
    if (message.kind === 'res' && message.ok) return this.pending.get(message.id)?.jsonOnly !== true
    return false
  }

  private dispatch(message: EngineWireMessage, hasBinaryBox = true): void {
    if (message.kind === 'push') {
      // Isolate push handler exceptions so a bad push never tears down the transport link.
      try { this.pushHandler(message.event, message.payload) } catch { /* drop throwing push */ }
      return
    }
    if (message.kind === 'res-chunk') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      if (!Number.isInteger(message.total) || message.total < 1 || !Number.isInteger(message.index) || message.index < 0 || message.index >= message.total) {
        this.incomingChunks.delete(message.id)
        this.pending.delete(message.id)
        if (entry.timer) clearTimeout(entry.timer)
        entry.reject(new Error('ENGINE_INVALID_BINARY_CHUNK'))
        return
      }
      const chunk = Buffer.from(message.b64, 'base64')
      let state = this.incomingChunks.get(message.id)
      if (!state) {
        state = { total: message.total, parts: new Array<Buffer>(message.total), received: 0, totalBytes: 0 }
        this.incomingChunks.set(message.id, state)
      }
      if (state.parts[message.index] === undefined) {
        state.parts[message.index] = chunk
        state.received += 1
        state.totalBytes += chunk.byteLength
      }
      if (state.totalBytes > MAX_CHUNKED_RESPONSE_BYTES) {
        this.incomingChunks.delete(message.id)
        this.pending.delete(message.id)
        if (entry.timer) clearTimeout(entry.timer)
        entry.reject(new Error('ENGINE_FRAME_TOO_LARGE'))
        return
      }
      if (state.received === state.total) {
        this.incomingChunks.delete(message.id)
        this.pending.delete(message.id)
        if (entry.timer) clearTimeout(entry.timer)
        const combined = Buffer.concat(state.parts, state.totalBytes)
        entry.resolve(new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength))
      }
      return
    }
    if (message.kind === 'res') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      this.incomingChunks.delete(message.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (message.ok) entry.resolve(!entry.jsonOnly && hasBinaryBox ? decodeRpcValue(message.value) : message.value)
      else entry.reject(deserializeEngineError(message.error))
      return
    }
    if (message.kind === 'req') {
      const jsonOnly = isJsonOnlyRpc(message.method, message.args)
      const decodedArgs = jsonOnly || !hasBinaryBox || message.args.length === 0 ? message.args : decodeRpcArgs(message.args)
      Promise.resolve()
        .then(() => this.requestHandler(message.method, decodedArgs))
        .then(value => {
          if (this.closed || this.socket.destroyed) return
          if (value instanceof Uint8Array && value.byteLength > this.binaryChunkBytes) {
            const total = Math.ceil(value.byteLength / this.binaryChunkBytes)
            for (let index = 0; index < total; index++) {
              if (this.closed || this.socket.destroyed) return
              const start = index * this.binaryChunkBytes
              const end = Math.min(value.byteLength, start + this.binaryChunkBytes)
              const slice = Buffer.from(value.buffer, value.byteOffset + start, end - start)
              this.socket.write(encodeEngineFrame({ kind: 'res-chunk', id: message.id, index, total, b64: slice.toString('base64') }))
            }
            return
          }
          const encodedValue = jsonOnly ? value : encodeRpcValue(value)
          this.socket.write(encodeEngineFrame({ kind: 'res', id: message.id, ok: true, value: encodedValue }))
        })
        .catch(error => {
          if (this.closed || this.socket.destroyed) return
          this.socket.write(encodeEngineFrame({ kind: 'res', id: message.id, ok: false, error: serializeEngineError(error) }))
        })
    }
  }

  private failAndClose(error?: Error): void {
    if (this.closed) return
    this.closed = true
    if (!this.socket.destroyed) this.socket.destroy()
    const rejection = new Error('Sotto\'s background engine stopped. Restart Sotto to continue.', error ? { cause: error } : undefined)
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(rejection)
    }
    this.pending.clear()
    this.incomingChunks.clear()
    for (const listener of this.closeListeners) listener(error)
    this.closeListeners.clear()
  }
}

export interface EngineServerHandle {
  readonly endpoint: string
  waitForClient(timeoutMs?: number): Promise<EngineRpcConnection>
  close(): Promise<void>
}

/**
 * Opens a single-client authenticated OS IPC server for the local engine child (ADR-0210).
 * Rejects any peer that does not present the exact per-launch token in its very first frame.
 */
export async function listenEngineServer(endpoint: string, token: string): Promise<EngineServerHandle> {
  const isPosix = process.platform !== 'win32'
  let accepted = false
  let waitResolve: ((connection: EngineRpcConnection) => void) | undefined
  let waitReject: ((error: Error) => void) | undefined
  let waitingTimer: ReturnType<typeof setTimeout> | undefined
  let acceptedConnection: EngineRpcConnection | undefined
  let serverClosed = false

  const server: Server = createServer(socket => {
    if (accepted || serverClosed) {
      socket.destroy()
      return
    }
    const decoder = new EngineFrameDecoder(MAX_HELLO_FRAME_BYTES)
    let authenticated = false
    const trailing: EngineWireMessage[] = []
    const authTimer = setTimeout(() => { if (!authenticated) socket.destroy() }, UNAUTHENTICATED_SOCKET_TIMEOUT_MS)
    authTimer.unref()
    const onData = (chunk: Buffer): void => {
      try {
        decoder.push(chunk, message => {
          if (authenticated) {
            trailing.push(message)
            return
          }
          if (message.kind !== 'hello' || !verifyEngineToken(token, message.token)) {
            clearTimeout(authTimer)
            socket.destroy()
            return
          }
          clearTimeout(authTimer)
          authenticated = true
          accepted = true
          decoder.setMaxFrameBytes(MAX_ENGINE_FRAME_BYTES)
        })
        if (authenticated && !acceptedConnection) {
          socket.removeListener('data', onData)
          if (waitingTimer) { clearTimeout(waitingTimer); waitingTimer = undefined }
          const connection = new EngineRpcConnection(socket, decoder, trailing)
          acceptedConnection = connection
          server.close()
          if (waitResolve) {
            const resolve = waitResolve
            waitResolve = undefined
            waitReject = undefined
            resolve(connection)
          }
        }
      } catch {
        clearTimeout(authTimer)
        socket.destroy()
      }
    }
    socket.on('data', onData)
    socket.on('error', () => { clearTimeout(authTimer); socket.destroy() })
    socket.on('close', () => { clearTimeout(authTimer) })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  if (isPosix) await chmod(endpoint, 0o600).catch(() => undefined)

  const cleanupEndpoint = async (): Promise<void> => {
    if (isPosix) await unlink(endpoint).catch(() => undefined)
  }

  return {
    endpoint,
    waitForClient(timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS): Promise<EngineRpcConnection> {
      if (acceptedConnection) return Promise.resolve(acceptedConnection)
      if (serverClosed) return Promise.reject(new Error('ENGINE_SERVER_CLOSED'))
      return new Promise((resolve, reject) => {
        waitResolve = resolve
        waitReject = reject
        waitingTimer = setTimeout(() => {
          waitResolve = undefined
          waitReject = undefined
          reject(new Error('ENGINE_HANDSHAKE_TIMEOUT'))
        }, timeoutMs)
      })
    },
    async close(): Promise<void> {
      if (serverClosed) return
      serverClosed = true
      if (waitingTimer) { clearTimeout(waitingTimer); waitingTimer = undefined }
      if (waitReject) {
        const reject = waitReject
        waitResolve = undefined
        waitReject = undefined
        reject(new Error('ENGINE_SERVER_CLOSED'))
      }
      acceptedConnection?.close()
      await new Promise<void>(resolve => { server.close(() => resolve()) })
      await cleanupEndpoint()
    },
  }
}

/** Connects the engine child to the shell's IPC server and sends the authentication hello frame. */
export async function connectEngineClient(endpoint: string, token: string): Promise<EngineRpcConnection> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const client = createConnection(endpoint)
    client.once('error', reject)
    client.once('connect', () => {
      client.removeListener('error', reject)
      resolve(client)
    })
  })
  socket.write(encodeEngineFrame({ kind: 'hello', token }))
  return new EngineRpcConnection(socket)
}
