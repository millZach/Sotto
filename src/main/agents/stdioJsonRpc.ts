import { spawn } from 'node:child_process'
import { z } from 'zod'
import { withCliPath } from './cliLookup'
import type { InteractiveProcess } from './git/gitLauncher'
import { stderrRateExceeded } from './stderrRate'

/** Base process environment keys safe to pass to CLI providers without leaking credentials. */
const BASE_SAFE_ENVIRONMENT = [
  'path', 'pathext', 'systemroot', 'windir', 'home', 'userprofile', 'homedrive', 'homepath',
  'appdata', 'localappdata', 'programdata', 'allusersprofile', 'lang', 'lc_all', 'lc_ctype', 'tz',
  'https_proxy', 'http_proxy', 'no_proxy', 'ssl_cert_file', 'ssl_cert_dir',
] as const
export const TEMP_ENVIRONMENT_KEYS = ['temp', 'tmp'] as const
export const USER_ENVIRONMENT_KEYS = ['user', 'logname', 'username'] as const
export const XDG_ENVIRONMENT_KEYS = ['xdg_data_home', 'xdg_config_home', 'xdg_cache_home'] as const

/** Builds a module-scope allow-list of lowercased environment variable names for a CLI provider. */
export function safeEnvironmentSet(...extras: readonly (readonly string[])[]): ReadonlySet<string> {
  return new Set<string>([...BASE_SAFE_ENVIRONMENT, ...extras.flat()])
}

/** Keeps only variables whose lowercased name appears in `allow`. */
export function pickSafeEnvironment(allow: ReadonlySet<string>, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => allow.has(key.toLowerCase())))
}

/** Shared strict JSON-RPC 2.0 frame schema used by ACP stdio transports. */
export const acpFrameSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string().max(256), z.number().int().safe()]).optional(),
  method: z.string().min(1).max(256).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() }).optional(),
}).refine(frame => frame.method !== undefined
  ? frame.result === undefined && frame.error === undefined
  : frame.id !== undefined && (Object.hasOwn(frame, 'result') !== (frame.error !== undefined)))
export type AcpFrame = z.infer<typeof acpFrameSchema>

export interface JsonRpcFrameLike {
  readonly id?: string | number | undefined
  readonly method?: string | undefined
  readonly result?: unknown
  readonly error?: unknown
}

export type RpcWaiterApply = (value: unknown) => Promise<void> | void
type Waiter = {
  operation: string
  resolve(value: unknown): void
  reject(error: unknown): void
  apply: RpcWaiterApply | undefined
  timer: ReturnType<typeof setTimeout> | undefined
}

// Live tool output and session/load replay can carry whole pages of history on one line.
// These caps are a runaway guard; adapters separately bound transcripts and tool details.
export const MAX_RPC_FRAME_BYTES = 128 * 1024 * 1024
const MAX_RPC_QUEUED_BYTES = MAX_RPC_FRAME_BYTES * 2
export const ACP_MAX_WRITE_BYTES = 64 * 1024 * 1024

export interface StdioJsonRpcMessages {
  readonly disconnected: string
  readonly tooManyPending: string
  readonly timedOut: string
  readonly closedBeforeSend: string
  readonly closedBeforeAnswer: string
  readonly encodeFailed?: string
  readonly writeQueueFull?: string
  readonly closedBeforeReply?: string
  readonly replyUncertain?: string
}

/** Plain-English transport errors shared by Antigravity, Cursor, DeepSeek and Hermes. */
export function acpRpcMessages(name: string): StdioJsonRpcMessages {
  return {
    disconnected: `${name} stopped.`,
    tooManyPending: `${name} has too many unanswered requests. Reconnect before continuing.`,
    timedOut: `${name} did not answer in time.`,
    closedBeforeSend: `${name} stopped before it was sent anything.`,
    writeQueueFull: `${name} could not take that much at once.`,
    replyUncertain: `${name} may not have received the answer.`,
    closedBeforeAnswer: `${name} stopped before it answered.`,
  }
}

export interface StdioJsonRpcOptions<Frame extends JsonRpcFrameLike> {
  readonly child: InteractiveProcess
  readonly timeoutMs: number
  readonly parseFrame: (value: unknown) => Frame
  readonly receive: (frame: Frame) => Promise<void> | void
  readonly lost: () => void
  readonly messages: StdioJsonRpcMessages
  readonly uncertain: (message: string) => Error
  readonly rejected: (error: Frame['error'], operation: string) => Error
  readonly applyError?: (error: unknown) => Error
  readonly failOnApplyError?: boolean
  readonly failOnEncodeError?: boolean
  readonly ignoreNonJsonLines?: boolean
  readonly maxWriteBytes?: number
  readonly replyViaEncode?: boolean
  readonly closeKillMs?: number
  readonly dropPendingOnTimeout?: (method: string) => boolean
  readonly writeErrorMode?: 'cleanup' | 'fail' | 'reject-and-fail'
}

/** Spawns a stdio JSON-RPC child process with `withCliPath` applied unless `applyCliPath` is false. */
export function spawnStdioRpcProcess(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  applyCliPath = true,
): InteractiveProcess {
  return spawn(executable, [...args], {
    cwd,
    env: applyCliPath ? withCliPath(env, executable) : env,
    windowsHide: true,
    shell: false,
    stdio: 'pipe',
  }) as InteractiveProcess
}

/** Bounded newline-delimited JSON-RPC 2.0 transport over stdio. */
export class StdioJsonRpc<Frame extends JsonRpcFrameLike> {
  private readonly child: InteractiveProcess
  private readonly pending = new Map<string, Waiter>()
  private serial = 0
  private stopped = false
  private frames = Promise.resolve()
  /** Stored directly on the instance so test fixtures that adjust `timeoutMs` on a live transport still take effect. */
  protected readonly timeoutMs: number
  readonly closed: Promise<void>

  constructor(private readonly options: StdioJsonRpcOptions<Frame>) {
    this.child = options.child
    this.timeoutMs = options.timeoutMs
    this.closed = new Promise(resolve => this.child.once('close', () => { this.fail(); void this.frames.then(resolve, resolve) }))
    // A Windows leader can inherit a short-lived proxy's output handles; destroy on exit so shutdown never stalls.
    this.child.once('exit', () => { this.child.stdout.destroy(); this.child.stderr.destroy() })
    this.child.on('error', () => this.fail())
    this.child.stdin.on('error', () => this.fail())
    // Keep partial line fragments in an array and search only each arriving chunk for `\n` so multi-chunk
    // frames never trigger quadratic V8 ConsString flattening before the line finishes.
    let parts: string[] = []; let bufferedBytes = 0; let queued = 0
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (data: Buffer | string) => {
      if (this.stopped) return
      const chunk = data as string
      bufferedBytes += Buffer.byteLength(chunk)
      if (bufferedBytes > MAX_RPC_FRAME_BYTES) { this.fail(); return }
      let start = 0
      let end: number
      while ((end = chunk.indexOf('\n', start)) >= 0) {
        const piece = chunk.slice(start, end)
        let line: string
        if (parts.length === 0) {
          line = piece
        } else {
          if (piece.length > 0) parts.push(piece)
          line = parts.join('')
          parts = []
        }
        start = end + 1
        const size = Buffer.byteLength(line); bufferedBytes -= size + 1
        const trimmed = line.trim()
        if (options.ignoreNonJsonLines ? !trimmed.startsWith('{') : !trimmed) continue
        queued += size
        if (queued > MAX_RPC_QUEUED_BYTES) { this.fail(); return }
        this.frames = this.frames.then(async () => {
          try {
            if (this.stopped) return
            const frame = options.parseFrame(JSON.parse(line))
            if (!frame.method && frame.id !== undefined) {
              const key = JSON.stringify(frame.id)
              const waiter = this.pending.get(key)
              if (!waiter) return
              clearTimeout(waiter.timer); this.pending.delete(key)
              if (frame.error !== undefined) waiter.reject(options.rejected(frame.error, waiter.operation))
              else if (waiter.apply === undefined) waiter.resolve(frame.result)
              else {
                try { await waiter.apply(frame.result); waiter.resolve(undefined) }
                catch (error) {
                  waiter.reject(options.applyError ? options.applyError(error) : options.uncertain(options.messages.closedBeforeAnswer))
                  if (options.failOnApplyError) this.fail()
                }
              }
            } else await options.receive(frame)
          } finally { queued -= size }
        }).catch(() => this.fail())
      }
      if (start < chunk.length) parts.push(start === 0 ? chunk : chunk.slice(start))
    })
    // Consume without decoding, retaining or logging native stderr.
    const stderrExceeded = stderrRateExceeded()
    this.child.stderr.on('data', (chunk: Buffer | string) => { if (stderrExceeded(chunk.length)) this.fail() })
  }

  /** The client process's ID, for telling one thread's process from another's. */
  get pid(): number | undefined { return this.child.pid }
  protected get isAlive(): boolean { return !this.stopped }

  private sendRequest(method: string, params: unknown, apply: RpcWaiterApply | undefined, completionOnly: boolean, timeoutMs: number): Promise<unknown> {
    const { messages, uncertain, dropPendingOnTimeout, writeErrorMode = 'cleanup' } = this.options
    return new Promise((resolve, reject) => {
      if (this.stopped) { reject(uncertain(messages.disconnected)); return }
      if (this.pending.size >= 128) { reject(uncertain(messages.tooManyPending)); this.fail(); return }
      const id = ++this.serial
      const key = JSON.stringify(id)
      const timer = completionOnly ? undefined : setTimeout(() => {
        if (dropPendingOnTimeout?.(method)) this.pending.delete(key)
        reject(uncertain(messages.timedOut))
      }, timeoutMs)
      this.pending.set(key, { operation: method, resolve, reject, apply, timer })
      try { this.write({ jsonrpc: '2.0', id, method, params }) }
      catch (error) {
        if (writeErrorMode === 'fail') { this.fail(); return }
        clearTimeout(timer); this.pending.delete(key)
        if (writeErrorMode === 'reject-and-fail') { reject(error); this.fail(); return }
        reject(error instanceof Error ? error : uncertain(messages.disconnected))
      }
    })
  }

  protected requestApplied(method: string, params: unknown, apply: RpcWaiterApply = () => undefined, completionOnly = false, timeoutMs = this.timeoutMs): Promise<void> {
    return this.sendRequest(method, params, apply, completionOnly, timeoutMs) as Promise<void>
  }

  protected requestValue(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    return this.sendRequest(method, params, undefined, false, timeoutMs)
  }

  private encode(frame: unknown): string {
    const { messages, uncertain, maxWriteBytes, failOnEncodeError } = this.options
    if (this.stopped || this.child.stdin.destroyed) throw uncertain(messages.closedBeforeSend)
    let line: string
    if (failOnEncodeError) {
      try { line = JSON.stringify(frame) + '\n' }
      catch { this.fail(); throw uncertain(messages.encodeFailed ?? messages.closedBeforeSend) }
    } else {
      line = JSON.stringify(frame) + '\n'
    }
    if (maxWriteBytes !== undefined) {
      const queuedWrite = 'writableLength' in this.child.stdin && typeof this.child.stdin.writableLength === 'number'
        ? this.child.stdin.writableLength : 0
      if (Buffer.byteLength(line) + queuedWrite > maxWriteBytes) {
        this.fail()
        throw uncertain(messages.writeQueueFull ?? messages.closedBeforeSend)
      }
    }
    return line
  }

  write(frame: unknown): void { this.child.stdin.write(this.encode(frame)) }

  protected notifyFrame(method: string, params?: unknown): void {
    this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  protected replyFrame(id: string | number, result: unknown): Promise<void> {
    const { messages, uncertain, replyViaEncode = true } = this.options
    const uncertainMessage = messages.replyUncertain ?? messages.closedBeforeAnswer
    return new Promise((resolve, reject) => {
      let line: string
      if (!replyViaEncode) {
        if (this.stopped) { reject(uncertain(messages.closedBeforeReply ?? messages.closedBeforeSend)); return }
        line = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'
      } else {
        try { line = this.encode({ jsonrpc: '2.0', id, result }) } catch (error) { reject(error); return }
      }
      const timer = setTimeout(() => reject(uncertain(uncertainMessage)), this.timeoutMs)
      this.child.stdin.write(line, error => {
        clearTimeout(timer)
        if (error) reject(uncertain(uncertainMessage))
        else resolve()
      })
    })
  }

  protected refuseFrame(id: string | number, code = -32601): void {
    try { this.child.stdin.write(this.encode({ jsonrpc: '2.0', id, error: { code, message: 'Sotto does not handle this request.' } })) }
    catch { /* A closed pipe answers nothing. */ }
  }

  close(): void {
    if (this.stopped) return
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), this.options.closeKillMs ?? 500)
    timer.unref()
    this.child.once('close', () => clearTimeout(timer))
  }

  private fail(): void {
    if (this.stopped) return
    this.stopped = true
    const errorMessage = this.options.messages.closedBeforeAnswer
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(this.options.uncertain(errorMessage))
    }
    this.pending.clear()
    this.child.kill()
    this.options.lost()
  }
}

export interface AcpStdioJsonRpcOptions {
  readonly name: string
  readonly child: InteractiveProcess
  readonly timeoutMs: number
  readonly receive: (frame: AcpFrame) => Promise<void> | void
  readonly lost: () => void
  readonly uncertain: (message: string) => Error
  readonly rejected: (error: AcpFrame['error'], operation: string) => Error
  readonly applyError: (error: unknown) => Error
  readonly ignoreNonJsonLines?: boolean
}

/** Shared strict-ACP stdio transport owning `acpFrameSchema`, `ACP_MAX_WRITE_BYTES`, `alive`, `request`, `reply` and `refuse`. */
export class AcpStdioJsonRpc extends StdioJsonRpc<AcpFrame> {
  constructor(options: AcpStdioJsonRpcOptions) {
    super({
      child: options.child,
      timeoutMs: options.timeoutMs,
      parseFrame: value => acpFrameSchema.parse(value),
      receive: options.receive,
      lost: options.lost,
      messages: acpRpcMessages(options.name),
      uncertain: options.uncertain,
      rejected: options.rejected,
      applyError: options.applyError,
      ...(options.ignoreNonJsonLines ? { ignoreNonJsonLines: true } : {}),
      maxWriteBytes: ACP_MAX_WRITE_BYTES,
    })
  }
  get alive(): boolean { return this.isAlive }
  request(method: string, params: unknown, apply: RpcWaiterApply = () => undefined, completionOnly = false, timeoutMs = this.timeoutMs): Promise<void> {
    return this.requestApplied(method, params, apply, completionOnly, timeoutMs)
  }
  reply(id: string | number, result: unknown): Promise<void> { return this.replyFrame(id, result) }
  refuse(id: string | number, code = -32601): void { this.refuseFrame(id, code) }
}
