import { DurableObject } from 'cloudflare:workers'
import { ADDRESS_HEADER, BUDGET_NAME, ROLE_HEADER, type Env } from './env'
import {
  CHALLENGE_LENGTH, FROM_COMPUTER, LIMITS, MAX_RECORD, TO_COMPUTER, addToMinute, base64url, closeWith, decodeBase64url, frame,
  logEvent, provesRelayId, readComputerFrame, refuse, type CloseReason, type MinuteCount,
} from './wire'

/**
 * The bytes this relay has moved and not yet reported: this minute's, against the relay ID's own limit, and those owed
 * to each address and to the whole relay. They ride on the computer's socket, whose attachment outlasts hibernation.
 */
interface Counts {
  minute: MinuteCount
  addresses: Record<string, number>
  budget: number
}

/** Bytes owed to addresses and the whole relay, taken off the counts to report. */
type Owed = Pick<Counts, 'addresses' | 'budget'>

/** Which of the owed counts a report delivers. */
type Due = Record<keyof Owed, boolean>

/** What each socket carries across hibernation. A socket whose attachment is null has already been dealt with. */
interface ComputerSocket {
  role: 'computer'
  relayId: string
  address: string
  origin: string
  opened: number
  /** The challenge still to be signed, or null once this socket has proven it holds the relay ID. */
  challenge: string | null
  counts: Counts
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
type Open<State> = { socket: WebSocket; state: State }

/** Bytes owed to an address or the whole relay before this relay reports them, so a busy relay reports in batches. */
const ADDRESS_REPORT_BYTES = 1024 * 1024
const BUDGET_REPORT_BYTES = 16 * 1024 * 1024
/** Addresses owed before the relay reports, so the computer's attachment stays far inside its 16 KiB. */
const ADDRESSES_BEFORE_REPORT = 16
/** The most addresses a relay keeps owing after failed reports; an address takes about 40 bytes of the attachment. */
const ADDRESSES_KEPT_OWING = 4 * ADDRESSES_BEFORE_REPORT
/** While phones are connected the relay wakes this often to report its bytes and check the day's budget. */
const REPORT_EVERY_MS = 60_000
/**
 * While a computer holds the relay ID the relay wakes this often to keep its address's hold, which would lapse. It is
 * the only cost of a waiting computer: two short wake-ups an hour, with nothing sent on its socket.
 */
const HOLD_EVERY_MS = LIMITS.addressHoldMs / 2

/**
 * One relay ID's relay (ADR-0224, decision 3): the computer that proved it holds the relay ID, and up to eight phone
 * connections. It forwards records both ways as they are and reads none of them. Its sockets use the hibernation API,
 * so a computer with no phones costs only two short wake-ups an hour while it waits.
 */
export class Relay extends DurableObject<Env> {
  /** The minute of the computer that last left, so one that comes back while this object lives cannot reset it. */
  private leftMinute: MinuteCount | null = null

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
      server.serializeAttachment({
        role: 'computer', relayId, address, origin: url.origin, opened: now, challenge: base64url(challenge), counts: noCounts(),
      } satisfies ComputerSocket)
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
    if (state.role === 'phone') return this.fromPhone({ socket, state }, message)
    return this.fromComputer({ socket, state }, message)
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

  /** Closes what is past a deadline, reports, and wakes again while anything is waiting. */
  async alarm(): Promise<void> {
    const now = Date.now()
    for (const socket of this.ctx.getWebSockets()) {
      const state = stateOf(socket)
      if (!state) continue
      const late = state.role === 'computer' ? (pastProof(state, now) ? 'not-proven' : null) : pastDeadline(state, now)
      if (late) this.drop(socket, late)
    }
    await this.report({ addresses: true, budget: true })
    await this.schedule()
  }

  private async fromPhone(phone: Open<PhoneSocket>, record: ArrayBuffer): Promise<void> {
    if (record.byteLength === 0) return this.drop(phone.socket, 'malformed')
    if (record.byteLength > MAX_RECORD) return this.drop(phone.socket, 'record-too-large')
    const late = pastDeadline(phone.state)
    if (late) return this.drop(phone.socket, late)
    const computer = this.computer()
    if (!computer) return this.drop(phone.socket, 'computer-gone')
    if (!this.count(phone, computer, record.byteLength)) return
    computer.socket.send(frame(TO_COMPUTER.phoneRecord, phone.state.connection, new Uint8Array(record)))
    phone.socket.serializeAttachment({ ...phone.state, lastActive: Date.now() } satisfies PhoneSocket)
  }

  private async fromComputer(computer: Open<ComputerSocket>, message: ArrayBuffer): Promise<void> {
    const { socket, state } = computer
    const received = readComputerFrame(message)
    if (!received) return this.drop(socket, 'malformed')
    if (state.challenge !== null) {
      if (received.kind !== FROM_COMPUTER.proof) return this.drop(socket, 'not-proven')
      // A proof after the deadline comes too late, even when the alarm has not closed the socket yet.
      if (pastProof(state)) return this.drop(socket, 'not-proven')
      const proven = await provesRelayId(state.origin, decodeBase64url(state.relayId), decodeBase64url(state.challenge), received.body)
      if (!proven || !stateOf(socket)) return this.drop(socket, 'not-proven')
      // The key's holder came back, so whatever held the relay ID before is over, and so are its phones' sessions.
      // What it had counted passes to this socket, so attaching again neither resets the minute nor loses a debt; after
      // a computer that left, the minute it left with.
      const previous = this.computer()
      const counts = previous?.state.counts ?? { ...state.counts, minute: this.leftMinute ?? state.counts.minute }
      if (previous) {
        previous.socket.serializeAttachment({ ...previous.state, counts: noCounts() } satisfies ComputerSocket)
        this.drop(previous.socket, 'replaced')
      }
      socket.serializeAttachment({ ...state, challenge: null, counts } satisfies ComputerSocket)
      socket.send(frame(TO_COMPUTER.attached))
      logEvent('computer-attached')
      return this.schedule()
    }
    if (received.kind === FROM_COMPUTER.proof) return this.drop(socket, 'malformed')
    if (received.body.length > MAX_RECORD) return this.drop(socket, 'record-too-large')
    const target = this.phone(received.connection)
    // A phone that has just gone: its phoneClosed is already on the way to the computer.
    if (!target) return
    // A phone past its deadline is over, even when the alarm has not closed it yet: a record or an admit cannot revive it.
    const late = pastDeadline(target.state)
    if (late) return this.drop(target.socket, late)
    if (received.kind === FROM_COMPUTER.record) {
      if (!this.count(target, computer, received.body.length)) return
      target.socket.send(received.body)
      target.socket.serializeAttachment({ ...target.state, lastActive: Date.now() } satisfies PhoneSocket)
    } else if (received.kind === FROM_COMPUTER.admit) {
      target.socket.serializeAttachment({ ...target.state, admitted: true } satisfies PhoneSocket)
      logEvent('phone-admitted')
      await this.schedule()
    } else {
      this.drop(target.socket, 'closed-by-computer')
    }
  }

  /**
   * Counts one record against this relay ID's minute, both ends' addresses and the whole relay. A phone over this
   * relay ID's limit is closed and the record is not sent. The counts are written back onto the computer's socket.
   */
  private count(phone: Open<PhoneSocket>, computer: Open<ComputerSocket>, bytes: number): boolean {
    const counts = computer.state.counts
    const minute = addToMinute(counts.minute, bytes)
    if (minute.bytes > LIMITS.relayBytesPerMinute) {
      this.drop(phone.socket, 'too-much-data')
      return false
    }
    const addresses = { ...counts.addresses }
    for (const address of new Set([phone.state.address, computer.state.address])) addresses[address] = (addresses[address] ?? 0) + bytes
    const budget = counts.budget + bytes
    computer.socket.serializeAttachment({ ...computer.state, counts: { minute, addresses, budget } } satisfies ComputerSocket)
    const owedTo = Object.values(addresses)
    const addressesDue = owedTo.length > ADDRESSES_BEFORE_REPORT || owedTo.some(owed => owed >= ADDRESS_REPORT_BYTES)
    const budgetDue = budget >= BUDGET_REPORT_BYTES
    if (addressesDue || budgetDue) void this.report({ addresses: addressesDue, budget: budgetDue }).catch(() => logEvent('report-failed'))
    return true
  }

  /**
   * Keeps every open socket's address's hold on this relay ID, reports what is owed to the addresses or the whole
   * relay when asked, and closes what is over. Bytes a report could not deliver are owed again.
   */
  private async report(what: Due): Promise<void> {
    const sockets = this.open()
    const owed = this.takeOwed(what)
    for (const address of new Set(sockets.map(entry => entry.state.address))) {
      const held = sockets.filter(entry => entry.state.address === address).length
      await this.env.ADDRESSES.getByName(address).hold(sockets[0].state.relayId, held).catch(() => logEvent('hold-failed'))
    }
    const over = await this.spend(owed)
    const phones = sockets.filter(entry => entry.state.role === 'phone')
    // A relay with nothing to add still asks, so a quiet phone closes once other relays have spent the day's budget.
    const overBudget = over.budget || (what.budget && owed.budget === 0 && phones.length > 0 && (await this.isOverBudget()))
    for (const entry of sockets) if (over.addresses.has(entry.state.address)) this.drop(entry.socket, 'too-much-data')
    if (overBudget) for (const entry of phones) this.drop(entry.socket, 'over-budget')
  }

  /** Takes what is owed off the computer's socket, so a second report does not count it again. */
  private takeOwed(what: Due): Owed {
    const computer = this.computer()
    if (!computer) return { addresses: {}, budget: 0 }
    const counts = computer.state.counts
    const owed = { addresses: what.addresses ? counts.addresses : {}, budget: what.budget ? counts.budget : 0 }
    computer.socket.serializeAttachment({
      ...computer.state, counts: { ...counts, addresses: what.addresses ? {} : counts.addresses, budget: what.budget ? 0 : counts.budget },
    } satisfies ComputerSocket)
    return owed
  }

  /** Sends owed bytes to their addresses and the whole relay, and says which are over. What fails to send is owed again. */
  private async spend(owed: Owed): Promise<{ addresses: Set<string>; budget: boolean }> {
    const over = { addresses: new Set<string>(), budget: false }
    for (const [address, bytes] of Object.entries(owed.addresses)) {
      if (bytes === 0) continue
      try {
        if (await this.env.ADDRESSES.getByName(address).spend(bytes)) over.addresses.add(address)
      } catch {
        logEvent('report-failed')
        this.oweAgain({ addresses: { [address]: bytes }, budget: 0 })
      }
    }
    if (owed.budget > 0) {
      try {
        over.budget = await this.env.BUDGET.getByName(BUDGET_NAME).spend(owed.budget)
      } catch {
        logEvent('report-failed')
        this.oweAgain({ addresses: {}, budget: owed.budget })
      }
    }
    return over
  }

  private oweAgain(owed: Owed): void {
    const computer = this.computer()
    // With no computer left there is nothing to carry the debt, so the report below for its leaving is the last word.
    if (!computer) return
    const counts = computer.state.counts
    const addresses = { ...counts.addresses }
    for (const [address, bytes] of Object.entries(owed.addresses)) {
      // Past this many the debt is let go rather than grow the attachment toward its 16 KiB; the limits are counted, not ledgered.
      if (!(address in addresses) && Object.keys(addresses).length >= ADDRESSES_KEPT_OWING) {
        logEvent('report-dropped')
        continue
      }
      addresses[address] = (addresses[address] ?? 0) + bytes
    }
    computer.socket.serializeAttachment({ ...computer.state, counts: { ...counts, addresses, budget: counts.budget + owed.budget } } satisfies ComputerSocket)
  }

  private async isOverBudget(): Promise<boolean> {
    try {
      return await this.env.BUDGET.getByName(BUDGET_NAME).isOver()
    } catch {
      logEvent('report-failed')
      return false
    }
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
  private async ended(socket: WebSocket, state: SocketState): Promise<void> {
    socket.serializeAttachment(null)
    const released = this.release(state.address, state.relayId)
    if (state.role === 'phone') {
      this.computer()?.socket.send(frame(TO_COMPUTER.phoneClosed, state.connection))
    } else if (state.challenge === null) {
      // The computer that held the relay ID has gone, so its phones have no one to talk to, and what it carried is
      // reported now, since nothing else will carry it.
      for (const phone of this.phones()) this.drop(phone.socket, 'computer-gone')
      this.leftMinute = state.counts.minute
      await this.spend(state.counts)
    }
    await released
  }

  private release(address: string, relayId: string): Promise<void> {
    return this.env.ADDRESSES.getByName(address).release(relayId).catch(() => logEvent('release-failed'))
  }

  /**
   * The earliest deadline still waiting, or the next report or hold; no alarm when there is none. An alarm already set
   * sooner stays, so opens and closes cannot keep putting off a report; one that wakes early reports early and
   * schedules again. A spent wake-up reads as none, so the alarm schedules the next one the same way.
   */
  private async schedule(): Promise<void> {
    let next = Infinity
    for (const { state } of this.open()) {
      if (state.role === 'computer') {
        next = Math.min(next, state.challenge !== null ? state.opened + LIMITS.proveWithinMs : Date.now() + HOLD_EVERY_MS)
        continue
      }
      next = Math.min(next, Date.now() + REPORT_EVERY_MS, state.admitted ? state.lastActive + LIMITS.phoneIdleMs : state.opened + LIMITS.admitWithinMs)
    }
    if (next === Infinity) return this.ctx.storage.deleteAlarm()
    const current = await this.ctx.storage.getAlarm()
    if (current === null || next < current) await this.ctx.storage.setAlarm(next)
  }

  private open(): Open<SocketState>[] {
    return this.ctx.getWebSockets().flatMap(socket => {
      const state = stateOf(socket)
      return state ? [{ socket, state }] : []
    })
  }

  private computer(): Open<ComputerSocket> | null {
    for (const socket of this.ctx.getWebSockets('computer')) {
      const state = stateOf(socket)
      if (state?.role === 'computer' && state.challenge === null) return { socket, state }
    }
    return null
  }

  private phones(): Open<PhoneSocket>[] {
    return this.ctx.getWebSockets('phone').flatMap(socket => {
      const state = stateOf(socket)
      return state?.role === 'phone' ? [{ socket, state }] : []
    })
  }

  private phone(connection: number): Open<PhoneSocket> | null {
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

/** True once a computer that has not proven its relay ID is past the time it had to. */
function pastProof(state: ComputerSocket, now = Date.now()): boolean {
  return state.challenge !== null && now >= state.opened + LIMITS.proveWithinMs
}

/** The deadline a phone has passed, by the name it is closed with, or null while it may stay. */
function pastDeadline(state: PhoneSocket, now = Date.now()): CloseReason | null {
  if (!state.admitted) return now >= state.opened + LIMITS.admitWithinMs ? 'not-admitted' : null
  return now >= state.lastActive + LIMITS.phoneIdleMs ? 'idle' : null
}

function noCounts(): Counts {
  return { minute: { minute: -1, bytes: 0 }, addresses: {}, budget: 0 }
}

function stateOf(socket: WebSocket): SocketState | null {
  if (socket.readyState !== WebSocket.OPEN) return null
  return (socket.deserializeAttachment() as SocketState | null) ?? null
}
