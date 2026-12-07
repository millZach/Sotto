import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import type { Duplex } from 'node:stream'
import { deflateAccepted, SocketFrames } from '../../src/host/socketFrames'

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const CALL_TIMEOUT_MS = 5_000

interface PendingCall {
  readonly resolve: (message: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * A peer speaking the wire directly, the way a client of another codebase (the iPhone app) would. `offer` is sent as its
 * `Sec-WebSocket-Extensions`, and `extensions` is what the listener answered there; the peer reads compressed messages
 * only when the listener accepted.
 */
export async function rawPeer(port: number, session: string, { offer }: { offer?: string } = {}) {
  const key = randomBytes(16).toString('base64')
  const messages: Record<string, unknown>[] = []
  const waiters = new Map<string, PendingCall>()
  const retiredIds = new Set<string>()
  let stream!: Duplex
  let extensions: string | undefined
  let closed = false

  const rejectAll = (reason: string): void => {
    closed = true
    for (const pending of waiters.values()) {
      realClearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    waiters.clear()
  }

  const frames = await new Promise<SocketFrames>((resolve, reject) => {
    const request = httpRequest('http://127.0.0.1:' + port + '/v1/socket', { headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, ...(offer ? { 'Sec-WebSocket-Extensions': offer } : {}), Authorization: 'Bearer ' + session } })
    request.on('error', reject)
    request.on('upgrade', (response, upgraded, head) => {
      stream = upgraded
      stream.once('close', () => rejectAll('Socket closed while waiting for a reply'))
      stream.once('error', error => rejectAll(`Socket error while waiting for a reply: ${error.message}`))
      const answered = response.headers['sec-websocket-extensions']
      extensions = typeof answered === 'string' ? answered : undefined
      const socket = new SocketFrames(stream, true, text => {
        const parsed = JSON.parse(text) as Record<string, unknown>
        messages.push(parsed)
        if (typeof parsed.id === 'string') {
          const pending = waiters.get(parsed.id)
          if (pending) {
            waiters.delete(parsed.id)
            realClearTimeout(pending.timer)
            pending.resolve(parsed)
          }
        }
      }, { deflate: offer !== undefined && deflateAccepted(answered) === true })
      socket.feed(head); resolve(socket)
    }); request.end()
  })

  const call = async (id: string, operation: Record<string, unknown>) => {
    if (closed || stream.destroyed) throw new Error(`Socket is closed before sending "${id}"`)
    if (waiters.has(id)) throw new Error(`Duplicate in-flight host socket request id "${id}"`)
    if (retiredIds.has(id)) throw new Error(`Cannot reuse timed-out host socket request id "${id}" on the same connection`)
    // Register the waiter before sending so a synchronous or same-tick reply is never missed and a reused ID always matches its fresh reply.
    let pending!: PendingCall
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending = {
        resolve,
        reject,
        timer: realSetTimeout(() => {
          waiters.delete(id)
          retiredIds.add(id)
          reject(new Error(`Timed out waiting for socket reply to "${id}" after ${CALL_TIMEOUT_MS}ms`))
        }, CALL_TIMEOUT_MS),
      }
      pending.timer.unref?.()
      waiters.set(id, pending)
    })
    try {
      frames.send({ v: 1, id, session, ...operation })
    } catch (error) {
      waiters.delete(id)
      realClearTimeout(pending.timer)
      throw error
    }
    return reply
  }
  /** `stream` is the socket under the frames, so a test can stop reading it the way a slow link does. */
  return { frames, stream, messages, call, extensions }
}
