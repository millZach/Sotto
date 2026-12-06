import { DurableObject } from 'cloudflare:workers'
import { ADDRESS_HEADER, ROLE_HEADER, type Env } from './env'
import {
  CHALLENGE_LENGTH, FROM_COMPUTER, LIMITS, MAX_RECORD, TO_COMPUTER, base64url, closeWith, decodeBase64url, frame, logEvent,
  provesRelayId, readComputerFrame, refuse, type CloseReason,
} from './wire'

/** What each socket carries across hibernation. A socket whose attachment is null has already been dealt with. */
interface ComputerSocket {
  role: 'computer'
  relayId: string
  address: string
  origin: string
  opened: number
  /** The challenge still to be signed, or null once this socket has proven it holds the relay ID. */
  challenge: string | null
}

interface PhoneSocket {
  role: 'phone'
  relayId: string
  address: string
  connection: number
  opened: number
  admitted: boolean
  lastActive: number
}

type SocketState = ComputerSocket | PhoneSocket

/** Bytes an address or the whole relay may move before this relay reports them, so a busy relay reports in batches. */
const ADDRESS_REPORT_BYTES = 1024 * 1024
const BUDGET_REPORT_BYTES = 16 * 1024 * 1024
/** While phones are connected the relay wakes this often to report its bytes and keep its addresses' holds. */
const REPORT_EVERY_MS = 60_000
/** While a computer holds the relay ID the relay wakes this often to keep its address's hold, which would lapse. */
const HOLD_EVERY_MS = LIMITS.addressHoldMs / 2

/**
 * One relay ID's relay (ADR-0224, decision 3): the computer that proved it holds the relay ID, and up to eight phone
 * connections. It forwards records both ways as they are and reads none of them. Its sockets use the hibernation API,
 * so a computer with no phones costs nothing while it waits.
 *
 * The byte counts below live in memory. The relay hibernates only once nothing has moved for a while, so what that
 * loses is at most a report's worth of bytes.
 */
export class Relay extends DurableObject<Env> {
  private window = { minute: -1, bytes: 0 }
  private addressBytes = new Map<string, number>()
  private budgetBytes = 0

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const relayId = url.pathname.split('/')[3]
    const role = request.headers.get(ROLE_HEADER)
    const address = request.headers.get(ADDRESS_HEADER) ?? 'unknown'
    const now = Date.now()
    const [client, server] = Object.values(new WebSocketPair())

    if (role === 'computer') {
      const challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_LENGTH))
      this.ctx.acceptWebSocket(server, ['computer'])
      server.serializeAttachment({ role: 'computer', relayId, address, origin: url.origin, opened: now, challenge: base64url(challenge) } satisfies ComputerSocket)
      server.send(frame(TO_COMPUTER.challenge, undefined, challenge))
    } else {
      const computer = this.computer()
      if (!computer || this.phones().length >= LIMITS.phonesPerRelay) {
        await this.release(address, relayId)
        return refuse(computer ? 'relay-full' : 'no-computer')
      }
      const connection = this.newConnection()
      this.ctx.acceptWebSocket(server, ['phone', `phone:${connection}`])
      server.serializeAttachment({ role: 'phone', relayId, address, connection, opened: now, admitted: false, lastActive: now } satisfies PhoneSocket)
      computer.socket.send(frame(TO_COMPUTER.phoneOpened, connection))
    }
    logEvent(`${role === 'computer' ? 'computer' : 'phone'}-opened`)
    await this.schedule()
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): Promise<void> {
    const state = stateOf(socket)
    if (!state) return
    // Both ends speak only in binary; the relay never reads text from either.
    if (typeof message === 'string') return this.drop(socket, 'malformed')
    if (state.role === 'phone') return this.fromPhone(socket, state, message)
    return this.fromComputer(socket, state, message)
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    // The socket is no longer open here, so its state is read as it was left.
    const state = socket.deserializeAttachment() as SocketState | null
    // Its address's hold goes before the close is answered, so an end that reconnects at once finds it gone.
    if (state) await this.ended(socket, state)
    try {
      // Answer the other end's close, as the hibernation API asks.
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) socket.close(code, reason)
      else socket.close()
    } catch {
      // Already closed.
    }
    await this.schedule()
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    const state = socket.deserializeAttachment() as SocketState | null
    if (state) await this.ended(socket, state)
    await this.schedule()
  }

  /** Closes what is past a deadline, reports bytes, and wakes again while anything is waiting. */
  async alarm(): Promise<void> {
    const now = Date.now()
    for (const socket of this.ctx.getWebSockets()) {
      const state = stateOf(socket)
      if (!state) continue
      if (state.role === 'computer') {
        if (state.challenge !== null && now >= state.opened + LIMITS.proveWithinMs) this.drop(socket, 'not-proven')
      } else if (!state.admitted && now >= state.opened + LIMITS.admitWithinMs) {
        this.drop(socket, 'not-admitted')
      } else if (now >= state.lastActive + LIMITS.phoneIdleMs) {
        this.drop(socket, 'idle')
      }
    }
    await this.report()
    await this.schedule()
  }

  private async fromPhone(socket: WebSocket, phone: PhoneSocket, record: ArrayBuffer): Promise<void> {
    if (record.byteLength === 0) return this.drop(socket, 'malformed')
    if (record.byteLength > MAX_RECORD) return this.drop(socket, 'record-too-large')
    const computer = this.computer()
    if (!computer) return this.drop(socket, 'computer-gone')
    if (!this.count(socket, phone, computer.state, record.byteLength)) return
    computer.socket.send(frame(TO_COMPUTER.phoneRecord, phone.connection, new Uint8Array(record)))
    socket.serializeAttachment({ ...phone, lastActive: Date.now() } satisfies PhoneSocket)
  }

  private async fromComputer(socket: WebSocket, computer: ComputerSocket, message: ArrayBuffer): Promise<void> {
    const received = readComputerFrame(message)
    if (!received) return this.drop(socket, 'malformed')
    if (computer.challenge !== null) {
      if (received.kind !== FROM_COMPUTER.proof) return this.drop(socket, 'not-proven')
      const proven = await provesRelayId(computer.origin, decodeBase64url(computer.relayId), decodeBase64url(computer.challenge), received.body)
      if (!proven || !stateOf(socket)) return this.drop(socket, 'not-proven')
      // The key's holder came back, so whatever held the relay ID before is over, and so are its phones' sessions.
      const previous = this.computer()
      if (previous) this.drop(previous.socket, 'replaced')
      socket.serializeAttachment({ ...computer, challenge: null } satisfies ComputerSocket)
      socket.send(frame(TO_COMPUTER.attached))
      logEvent('computer-attached')
      return this.schedule()
    }
    if (received.kind === FROM_COMPUTER.proof) return this.drop(socket, 'malformed')
    if (received.body.length > MAX_RECORD) return this.drop(socket, 'record-too-large')
    const target = this.phone(received.connection)
    // A phone that has just gone: its phoneClosed is already on the way to the computer.
    if (!target) return
    if (received.kind === FROM_COMPUTER.record) {
      if (!this.count(target.socket, target.state, computer, received.body.length)) return
      target.socket.send(received.body)
      target.socket.serializeAttachment({ ...target.state, lastActive: Date.now() } satisfies PhoneSocket)
    } else if (received.kind === FROM_COMPUTER.admit) {
      // An admit after the deadline comes too late, even when the alarm has not closed the phone yet.
      if (Date.now() >= target.state.opened + LIMITS.admitWithinMs) return this.drop(target.socket, 'not-admitted')
      target.socket.serializeAttachment({ ...target.state, admitted: true } satisfies PhoneSocket)
      logEvent('phone-admitted')
      await this.schedule()
    } else {
      this.drop(target.socket, 'closed-by-computer')
    }
  }

  /**
   * Counts one record against this relay ID's minute, both ends' addresses and the whole relay. A phone over this
   * relay ID's limit is closed and the record is not sent.
   */
  private count(phoneSocket: WebSocket, phone: PhoneSocket, computer: ComputerSocket, bytes: number): boolean {
    const minute = Math.floor(Date.now() / 60_000)
    if (minute !== this.window.minute) this.window = { minute, bytes: 0 }
    this.window.bytes += bytes
    if (this.window.bytes > LIMITS.relayBytesPerMinute) {
      this.drop(phoneSocket, 'too-much-data')
      return false
    }
    let due = false
    for (const address of new Set([phone.address, computer.address])) {
      const pending = (this.addressBytes.get(address) ?? 0) + bytes
      this.addressBytes.set(address, pending)
      due ||= pending >= ADDRESS_REPORT_BYTES
    }
    this.budgetBytes += bytes
    if (due || this.budgetBytes >= BUDGET_REPORT_BYTES) void this.report().catch(() => logEvent('report-failed'))
    return true
  }

  /**
   * Reports the bytes moved since the last report to each address and to the whole relay, keeps the addresses' holds
   * on this relay ID, and closes what is over.
   */
  private async report(): Promise<void> {
    const addressBytes = this.addressBytes
    const budgetBytes = this.budgetBytes
    this.addressBytes = new Map()
    this.budgetBytes = 0
    const sockets = this.ctx.getWebSockets().flatMap(socket => {
      const state = stateOf(socket)
      return state ? [{ socket, state }] : []
    })
    const addresses = new Set([...addressBytes.keys(), ...sockets.map(open => open.state.address)])
    for (const address of addresses) {
      const limits = this.env.ADDRESSES.getByName(address)
      const relayIds = new Set(sockets.filter(open => open.state.address === address).map(open => open.state.relayId))
      for (const relayId of relayIds) await limits.hold(relayId)
      const bytes = addressBytes.get(address) ?? 0
      if (bytes > 0 && (await limits.spend(bytes))) {
        for (const open of sockets) if (open.state.address === address) this.drop(open.socket, 'too-much-data')
      }
    }
    // A relay with nothing to add still asks, so a quiet phone closes once other relays have spent the day's budget.
    const phones = sockets.filter(open => open.state.role === 'phone')
    const budget = this.env.BUDGET.getByName('relay')
    const overBudget = budgetBytes > 0 ? await budget.spend(budgetBytes) : phones.length > 0 && (await budget.isOver())
    if (overBudget) for (const open of phones) this.drop(open.socket, 'over-budget')
  }

  /** Closes a socket by name and lets the rest of the relay know it has gone. */
  private drop(socket: WebSocket, reason: CloseReason): void {
    const state = stateOf(socket)
    // Cleared first, so the close that follows is not dealt with a second time.
    socket.serializeAttachment(null)
    closeWith(socket, reason)
    logEvent(`closed.${reason}`)
    if (state) void this.ended(socket, state)
  }

  /** Lets the rest of the relay know a socket has gone; settles once its address's hold is released. */
  private ended(socket: WebSocket, state: SocketState): Promise<void> {
    socket.serializeAttachment(null)
    const released = this.release(state.address, state.relayId)
    if (state.role === 'phone') {
      this.computer()?.socket.send(frame(TO_COMPUTER.phoneClosed, state.connection))
    } else if (state.challenge === null) {
      // The computer that held the relay ID has gone, so its phones have no one to talk to.
      for (const phone of this.phones()) this.drop(phone.socket, 'computer-gone')
    }
    return released
  }

  private release(address: string, relayId: string): Promise<void> {
    return this.env.ADDRESSES.getByName(address).release(relayId).catch(() => logEvent('release-failed'))
  }

  /** The earliest deadline still waiting, or a report while phones are connected; no alarm when there is neither. */
  private async schedule(): Promise<void> {
    let next = Infinity
    for (const socket of this.ctx.getWebSockets()) {
      const state = stateOf(socket)
      if (!state) continue
      if (state.role === 'computer') {
        next = Math.min(next, state.challenge !== null ? state.opened + LIMITS.proveWithinMs : Date.now() + HOLD_EVERY_MS)
        continue
      }
      next = Math.min(next, Date.now() + REPORT_EVERY_MS, state.admitted ? state.lastActive + LIMITS.phoneIdleMs : state.opened + LIMITS.admitWithinMs)
    }
    if (next === Infinity) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(next)
  }

  private computer(): { socket: WebSocket; state: ComputerSocket } | null {
    for (const socket of this.ctx.getWebSockets('computer')) {
      const state = stateOf(socket)
      if (state?.role === 'computer' && state.challenge === null) return { socket, state }
    }
    return null
  }

  private phones(): { socket: WebSocket; state: PhoneSocket }[] {
    return this.ctx.getWebSockets('phone').flatMap(socket => {
      const state = stateOf(socket)
      return state?.role === 'phone' ? [{ socket, state }] : []
    })
  }

  private phone(connection: number): { socket: WebSocket; state: PhoneSocket } | null {
    for (const socket of this.ctx.getWebSockets(`phone:${connection}`)) {
      const state = stateOf(socket)
      if (state?.role === 'phone') return { socket, state }
    }
    return null
  }

  /** A connection number no open phone has, chosen at random so nothing about it needs storing. */
  private newConnection(): number {
    for (;;) {
      const connection = crypto.getRandomValues(new Uint32Array(1))[0]
      if (!this.phone(connection)) return connection
    }
  }
}

function stateOf(socket: WebSocket): SocketState | null {
  if (socket.readyState !== WebSocket.OPEN) return null
  return (socket.deserializeAttachment() as SocketState | null) ?? null
}
