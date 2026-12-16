// @vitest-environment node
import { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { MailWireSocket } from '../../../../src/main/plugins/mail/wireSocket'

class TestClosed extends Error {}
class TestProtocolError extends Error {}

function createWire(options: { sessionMax?: number; signal?: AbortSignal } = {}) {
  const written: Buffer[] = []
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk))
      callback()
    },
  })
  const controller = new AbortController()
  const signal = options.signal ?? controller.signal
  const received: Buffer[] = []
  let pending = false
  const wire = new MailWireSocket(socket, signal, {
    sessionMax: options.sessionMax ?? 64,
    closedError: () => new TestClosed('closed'),
    protocolError: words => new TestProtocolError(words),
    hasPending: () => pending,
    onData: chunk => { received.push(chunk); pending = true },
  })
  return { socket, controller, wire, received, written, sendFromServer: (data: string) => socket.push(data) }
}

describe('MailWireSocket', () => {
  it('delivers incoming chunks, wakes a waiter, and enforces sessionMax until widened', async () => {
    const { socket, wire, received, sendFromServer } = createWire({ sessionMax: 8 })
    const waiting = wire.wait()
    sendFromServer('12345')
    await waiting
    expect(Buffer.concat(received).toString()).toBe('12345')

    wire.raiseSessionMax(4)
    const waitingMore = wire.wait()
    sendFromServer('6789012')
    await waitingMore
    expect(Buffer.concat(received).toString()).toBe('123456789012')

    const failedWait = wire.wait()
    sendFromServer('x')
    await failedWait
    await expect(wire.wait()).rejects.toThrow(TestProtocolError)
    expect(socket.destroyed).toBe(true)
  })

  it('fails immediately on an already-aborted signal or when aborted mid-wait', async () => {
    const pre = new AbortController()
    pre.abort()
    const { socket: preSocket, wire: preWire } = createWire({ signal: pre.signal })
    expect(preSocket.destroyed).toBe(true)
    await expect(preWire.wait()).rejects.toThrow(TestClosed)
    expect(() => preWire.write('NOOP\r\n')).toThrow(TestClosed)

    const { socket, controller, wire } = createWire()
    const waiting = wire.wait()
    controller.abort()
    await waiting
    await expect(wire.wait()).rejects.toThrow(TestClosed)
    expect(socket.destroyed).toBe(true)
  })

  it('releases the socket cleanly for STARTTLS and detaches listeners, or rejects unrequested input', async () => {
    const { socket, controller, wire, received, sendFromServer } = createWire()
    const released = wire.release()
    expect(released).toBe(socket)
    expect(socket.destroyed).toBe(false)
    expect(() => wire.write('after-release')).toThrow(TestClosed)

    // Subsequent data and abort events on the released socket are no longer observed by MailWireSocket.
    sendFromServer('tls-bytes')
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.abort()
    expect(received).toEqual([])
    expect(socket.destroyed).toBe(false)
    socket.destroy()

    const dirty = createWire()
    const arrived = dirty.wire.wait()
    dirty.sendFromServer('unasked-clear-text')
    await arrived
    expect(() => dirty.wire.release()).toThrow(TestProtocolError)
    expect(dirty.socket.destroyed).toBe(true)
  })

  it('writes goodbye on healthy close and destroys without writing when already failed', () => {
    const { socket, wire, written } = createWire()
    wire.write('NOOP\r\n')
    wire.close('QUIT\r\n')
    expect(Buffer.concat(written).toString()).toBe('NOOP\r\nQUIT\r\n')
    expect(() => wire.write('MORE\r\n')).toThrow(TestClosed)
    socket.destroy()

    const alreadyBroken = createWire()
    const error = alreadyBroken.wire.broken('bad frame')
    expect(error).toBeInstanceOf(TestProtocolError)
    expect(alreadyBroken.socket.destroyed).toBe(true)
    alreadyBroken.wire.close('QUIT\r\n')
    expect(alreadyBroken.written).toEqual([])
  })
})
