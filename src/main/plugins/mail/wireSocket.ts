import type { Duplex } from 'node:stream'

const CLOSE_EVENTS = ['error', 'end', 'close'] as const

export interface MailWireSocketOptions<ProtocolError extends Error> {
  readonly sessionMax: number
  readonly closedError: () => Error
  readonly protocolError: (words: string) => ProtocolError
  readonly hasPending: () => boolean
  readonly onData: (chunk: Buffer) => void
}

/**
 * Shared socket lifecycle for mail connections (`ImapConnection` and `SmtpConnection`). Counts every byte the
 * server sends against a session limit, watches the socket and signal for closure, hands the socket back for
 * STARTTLS once no unrequested bytes arrived, and says goodbye on a healthy close.
 */
export class MailWireSocket<ProtocolError extends Error = Error> {
  private received = 0
  /** The most read from this connection, which `raiseSessionMax` raises (as IMAP's `allowLiteral` does). */
  private sessionMax: number
  private failure: Error | null = null
  private wake: (() => void) | null = null
  private readonly ended = (): void => this.fail(this.options.closedError())
  private readonly heard = (chunk: Buffer): void => {
    this.received += chunk.length
    if (this.received > this.sessionMax) return this.fail(this.options.protocolError('The server sent too much.'))
    this.options.onData(chunk)
    this.wake?.()
  }
  constructor(private readonly socket: Duplex, private readonly signal: AbortSignal, private readonly options: MailWireSocketOptions<ProtocolError>) {
    this.sessionMax = options.sessionMax
    socket.on('data', this.heard)
    for (const event of CLOSE_EVENTS) socket.on(event, this.ended)
    if (signal.aborted) this.ended()
    else signal.addEventListener('abort', this.ended, { once: true })
  }
  /** Fails the connection if the server already sent bytes that were not asked for. */
  assertNothingPending(): void {
    if (this.options.hasPending()) throw this.broken('The server answered before it was asked.')
  }
  /** Detaches listeners and hands the socket back for STARTTLS; fails if unrequested bytes already arrived. */
  release(): Duplex {
    if (this.failure) throw this.failure
    this.assertNothingPending()
    this.socket.off('data', this.heard)
    for (const event of CLOSE_EVENTS) this.socket.off(event, this.ended)
    this.signal.removeEventListener('abort', this.ended)
    this.failure = this.options.closedError()
    return this.socket
  }
  /** Widens the connection's total byte limit by `bytes`, for a caller reading one larger piece. */
  raiseSessionMax(bytes: number): void {
    this.sessionMax += bytes
  }
  /** Ends the connection. One that is still good says goodbye first; nothing waits for the server's answer. */
  close(goodbye: string): void {
    this.signal.removeEventListener('abort', this.ended)
    if (this.failure) return void this.socket.destroy()
    this.failure = this.options.closedError()
    this.socket.end(goodbye)
    setTimeout(() => this.socket.destroy(), 2_000).unref()
  }
  write(bytes: string | Buffer): void {
    if (this.failure) throw this.failure
    this.socket.write(bytes)
  }
  broken(words: string): ProtocolError {
    const error = this.options.protocolError(words)
    this.fail(error)
    return error
  }
  fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    this.socket.destroy()
    this.wake?.()
  }
  async wait(): Promise<void> {
    if (this.failure) throw this.failure
    await new Promise<void>(resolve => { this.wake = resolve })
    this.wake = null
  }
}
