import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Stable, privacy-safe reasons a host WebSocket connection closed. Never holds prompt text, transcripts, protocol
 * bodies, keys, hostnames, paths, or thread IDs.
 */
export type SocketCloseReason =
  | 'stream-error'
  | 'stream-end'
  | 'stream-close'
  | 'close-frame'
  | 'heartbeat-timeout'
  | 'client-liveness-timeout'
  | 'send-over-cap'
  | 'frame-over-cap'
  | 'invalid-frame-header'
  | 'frame-size-over-cap'
  | 'invalid-fragment'
  | 'fragment-over-cap'
  | 'inflate-failed'
  | 'utf8-decode-failed'
  | 'json-parse-failed'
  | 'rate-limit'
  | 'in-flight-limit'
  | 'invalid-envelope'
  | 'session-mismatch'
  | 'unauthenticated'
  | 'refused'
  | 'server-stop'
  | 'catalog-missing'
  | 'shell-resync-failed'
  | 'unreadable-message'
  | 'receive-error'
  | 'update-cancel-failed'
  | 'update-fetch-timeout'
  | 'generation-replaced'
  | 'connect-failed'
  | 'client-close'
  | 'unknown'

/** Framing-layer facts captured at the moment a socket closes, before buffers clear. */
export interface SocketCloseInfo {
  readonly reason: SocketCloseReason
  readonly ageMs: number
  readonly lastProgressMs: number
  readonly queuedBytes: number
  readonly writableLength: number
  readonly streamErrorCode?: string | undefined
  readonly detail?: string | undefined
}

/** One closed WebSocket's diagnostic record, written to `socket-disconnect-diagnostics.jsonl`. */
export interface SocketDisconnectEvent extends SocketCloseInfo {
  readonly side: 'client' | 'host'
  readonly route?: 'tailnet' | 'ssh' | 'loopback' | undefined
  readonly peerKind?: 'desktop' | 'phone' | undefined
  readonly inFlight?: number | undefined
  readonly count?: number | undefined
  readonly pending?: number | undefined
  readonly listenerErrors?: number | undefined
}

/**
 * Where host and desktop WebSocket disconnects are noted, one JSON line each: when, which side, the stable close
 * reason, socket age, silence duration, queue/buffer sizes, and stable request/error codes. Never carries anything a
 * person wrote, a path, a host name, a key, or a thread ID.
 */
export const SOCKET_DISCONNECTS_FILE = 'socket-disconnect-diagnostics.jsonl'
/** How many lines one run writes at most, so a flapping connection cannot grow the file without end. */
export const SOCKET_DISCONNECTS_PER_RUN = 200

export type AppendLine = (path: string, line: string) => Promise<void>

const appendLine: AppendLine = (path, line) => appendFile(path, line, { encoding: 'utf8', mode: 0o600 })

/**
 * The listener a host listener or desktop host manager hands to its sockets: each disconnect is appended in the order
 * heard, off the event loop's hot path, and a write failure is dropped.
 */
export function socketDisconnects(
  directory: string,
  append: AppendLine = appendLine,
  now: () => Date = () => new Date(),
): (event: SocketDisconnectEvent) => void {
  const path = join(directory, SOCKET_DISCONNECTS_FILE)
  let written = 0
  let chain: Promise<void> = Promise.resolve()
  return event => {
    if (written >= SOCKET_DISCONNECTS_PER_RUN) return
    written += 1
    const record: Record<string, unknown> = {
      at: now().toISOString(),
      side: event.side,
      reason: event.reason,
      ageMs: Math.max(0, Math.round(event.ageMs)),
      lastProgressMs: Math.max(0, Math.round(event.lastProgressMs)),
      queuedBytes: event.queuedBytes,
      writableLength: event.writableLength,
    }
    if (event.route !== undefined) record['route'] = event.route
    if (event.peerKind !== undefined) record['peerKind'] = event.peerKind
    if (event.inFlight !== undefined) record['inFlight'] = event.inFlight
    if (event.count !== undefined) record['count'] = event.count
    if (event.pending !== undefined) record['pending'] = event.pending
    if (event.listenerErrors !== undefined) record['listenerErrors'] = event.listenerErrors
    if (event.streamErrorCode !== undefined) record['streamErrorCode'] = event.streamErrorCode
    if (event.detail !== undefined) record['detail'] = event.detail
    const line = `${JSON.stringify(record)}\n`
    chain = chain.then(() => append(path, line)).catch(() => undefined)
  }
}
