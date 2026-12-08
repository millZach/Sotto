import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import vectors from '../../../tests/fixtures/connect/link-vectors.json'
import { BUDGET_NAME } from '../src/env'
import worker from '../src/worker'
import { attachMessage, CLOSE, FROM_COMPUTER, LIMITS, MAX_RECORD, provesRelayId, TO_COMPUTER } from '../src/wire'
import { attachComputer, attachPhone, Client, freshAddress, makeComputerKey, open, ORIGIN, proofFor, toPhone } from './clients'

const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], pair => parseInt(pair, 16))
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

/** Fills the relay ID's minute, as the computer's socket carries it. */
async function fillMinute(relayId: string): Promise<void> {
  await runInDurableObject(env.RELAY.getByName(relayId), (_instance, state) => {
    for (const socket of state.getWebSockets('computer')) {
      const attachment = socket.deserializeAttachment() as { challenge: string | null; counts: object } | null
      if (attachment?.challenge !== null) continue
      socket.serializeAttachment({ ...attachment, counts: { ...attachment.counts, minute: { minute: Math.floor(Date.now() / 60_000), bytes: LIMITS.relayBytesPerMinute } } })
    }
  })
}

/** The bytes an address has been told of this minute. */
async function addressBytes(address: string): Promise<number> {
  return runInDurableObject(env.ADDRESSES.getByName(address), instance => (instance as unknown as { window: { bytes: number } }).window.bytes)
}

/** The whole relay's bytes today. */
async function budgetSpent(): Promise<number> {
  return runInDurableObject(env.BUDGET.getByName(BUDGET_NAME), (_instance, state) => state.storage.kv.get<number>('spent') ?? 0)
}

/** Waits for a report the relay sends without waiting for it. The deadline is generous on purpose: a report that comes ends the wait. */
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 3000; tries++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('the report never came')
}

/** Moves every socket's clock back by `ms`, as if that much time had passed. */
async function moveClock(relayId: string, ms: number): Promise<void> {
  await runInDurableObject(env.RELAY.getByName(relayId), (_instance, state) => {
    for (const socket of state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as { opened: number; lastActive?: number } | null
      if (!attachment) continue
      socket.serializeAttachment({ ...attachment, opened: attachment.opened - ms, ...(attachment.lastActive === undefined ? {} : { lastActive: attachment.lastActive - ms }) })
    }
  })
}

/** As if `ms` had passed, then the relay's alarm. */
async function afterMs(relayId: string, ms: number): Promise<void> {
  await moveClock(relayId, ms)
  expect(await runDurableObjectAlarm(env.RELAY.getByName(relayId))).toBe(true)
}

describe('the attach proof', () => {
  it('signs the same message as the desktop and proves the relay ID with its signature', async () => {
    const { attach, key } = vectors
    const relayId = hex(key.relay_id)
    expect(attachMessage(attach.relay, relayId, hex(attach.challenge))).toEqual(hex(attach.message))
    const proof = Uint8Array.from([...hex(key.signing_public), ...hex(attach.signature)])
    expect(await provesRelayId(attach.relay, relayId, hex(attach.challenge), proof)).toBe(true)
    // The same signature proves nothing at another relay, for another challenge or for another relay ID.
    expect(await provesRelayId('https://other.example', relayId, hex(attach.challenge), proof)).toBe(false)
    expect(await provesRelayId(attach.relay, relayId, new Uint8Array(32), proof)).toBe(false)
    expect(await provesRelayId(attach.relay, new Uint8Array(16), hex(attach.challenge), proof)).toBe(false)
  })

  it('refuses a computer that signs for another relay or does not hold the relay ID', async () => {
    const key = await makeComputerKey()
    const elsewhere = await open(key.relayId, 'computer')
    elsewhere.send(await proofFor(key, await elsewhere.message(), 'https://other.example'))
    expect(await elsewhere.closeReason()).toBe('not-proven')

    const stranger = await makeComputerKey()
    const squatter = await open(key.relayId, 'computer')
    squatter.send(await proofFor(stranger, await squatter.message(), ORIGIN, key.relayId))
    expect(await squatter.closeReason()).toBe('not-proven')
  })

  it('closes a computer that has not proven itself within ten seconds', async () => {
    const key = await makeComputerKey()
    const computer = await open(key.relayId, 'computer')
    await computer.message()
    await afterMs(key.relayId, LIMITS.proveWithinMs)
    expect(await computer.closeReason()).toBe('not-proven')
  })
})

describe('forwarding', () => {
  it('passes records both ways as they are, reading none of them', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)

    // A record that happens to look like JSON is still only bytes to the relay.
    const fromPhone = json({ op: 'hello', token: 'not read' })
    phone.send(fromPhone)
    expect(await computer.message()).toEqual(toPhone(TO_COMPUTER.phoneRecord, connection, fromPhone))

    const fromComputer = crypto.getRandomValues(new Uint8Array(MAX_RECORD))
    computer.send(toPhone(FROM_COMPUTER.record, connection, fromComputer))
    expect(await phone.message()).toEqual(fromComputer)
  })

  it('never takes JSON or any other text from a phone, only bytes it passes on unread', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    phone.send(JSON.stringify({ op: 'hello' }))
    expect(await phone.closeReason()).toBe('malformed')
    expect(await computer.message()).toEqual(toPhone(TO_COMPUTER.phoneClosed, connection))
  })

  it('refuses a record longer than one Noise message', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone } = await attachPhone(computer, key.relayId)
    phone.send(new Uint8Array(MAX_RECORD + 1))
    expect(await phone.closeReason()).toBe('record-too-large')
  })

  it('refuses a phone when no computer holds the relay ID', async () => {
    const key = await makeComputerKey()
    expect(await (await open(key.relayId, 'phone')).closeReason()).toBe('no-computer')
    // A computer that has not proven itself yet holds nothing.
    await open(key.relayId, 'computer')
    expect(await (await open(key.relayId, 'phone')).closeReason()).toBe('no-computer')
  })

  it('takes eight phones on a relay ID and refuses the ninth', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    for (let index = 0; index < LIMITS.phonesPerRelay; index++) await attachPhone(computer, key.relayId)
    expect(await (await open(key.relayId, 'phone')).closeReason()).toBe('relay-full')
  })
})

describe('admission and the computer', () => {
  it('closes a phone the computer has not admitted within ten seconds, and keeps one it has', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const waiting = await attachPhone(computer, key.relayId)
    const admitted = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.admit, admitted.connection))
    // Let the admit land before the clock moves.
    computer.send(toPhone(FROM_COMPUTER.record, admitted.connection, Uint8Array.of(1)))
    await admitted.phone.message()

    await afterMs(key.relayId, LIMITS.admitWithinMs)
    expect(await waiting.phone.closeReason()).toBe('not-admitted')
    expect(await computer.message()).toEqual(toPhone(TO_COMPUTER.phoneClosed, waiting.connection))
    expect(admitted.phone.closed).toBeNull()
  })

  it('refuses an admit that comes after the ten seconds, before the alarm has run', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    await moveClock(key.relayId, LIMITS.admitWithinMs)
    computer.send(toPhone(FROM_COMPUTER.admit, connection))
    expect(await phone.closeReason()).toBe('not-admitted')
  })

  it('closes a phone that has carried nothing for five minutes', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.admit, connection))
    computer.send(toPhone(FROM_COMPUTER.record, connection, Uint8Array.of(1)))
    await phone.message()
    await afterMs(key.relayId, LIMITS.phoneIdleMs)
    expect(await phone.closeReason()).toBe('idle')
  })

  it('closes an idle phone that sends again before the alarm has run, rather than reviving it', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.admit, connection))
    computer.send(toPhone(FROM_COMPUTER.record, connection, Uint8Array.of(1)))
    await phone.message()
    await moveClock(key.relayId, LIMITS.phoneIdleMs)
    phone.send(Uint8Array.of(2))
    expect(await phone.closeReason()).toBe('idle')
    // Its record went nowhere: the computer hears only that the phone has gone.
    expect((await computer.message())[0]).toBe(TO_COMPUTER.phoneClosed)
  })

  it('closes an idle phone the computer writes to before the alarm has run', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.admit, connection))
    computer.send(toPhone(FROM_COMPUTER.record, connection, Uint8Array.of(1)))
    await phone.message()
    await moveClock(key.relayId, LIMITS.phoneIdleMs)
    computer.send(toPhone(FROM_COMPUTER.record, connection, Uint8Array.of(2)))
    expect(await phone.closeReason()).toBe('idle')
    expect(phone.received).toEqual([])
  })

  it('closes the phone the computer names', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone, connection } = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.close, connection))
    expect(await phone.closeReason()).toBe('closed-by-computer')
  })

  it('closes the phones when their computer goes', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone } = await attachPhone(computer, key.relayId)
    computer.socket.close(1000, 'done')
    expect(await phone.closeReason()).toBe('computer-gone')
  })

  it('hands the relay ID to a computer that proves it again, ending the old one and its phones', async () => {
    const key = await makeComputerKey()
    const first = await attachComputer(key)
    const { phone } = await attachPhone(first, key.relayId)
    const second = await attachComputer(key)
    expect(await first.closeReason()).toBe('replaced')
    expect(await phone.closeReason()).toBe('computer-gone')
    await attachPhone(second, key.relayId)
  })

  it('refuses a record from the computer longer than one Noise message, by name', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { connection } = await attachPhone(computer, key.relayId)
    computer.send(toPhone(FROM_COMPUTER.record, connection, new Uint8Array(MAX_RECORD + 1)))
    expect(await computer.closeReason()).toBe('record-too-large')
  })

  it('closes a computer that sends what is not a frame', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    computer.send(Uint8Array.of(0x42))
    expect(await computer.closeReason()).toBe('malformed')
  })
})

describe('limits', () => {
  it('refuses an address its thirty-first attach in a minute', async () => {
    const address = freshAddress()
    const key = await makeComputerKey()
    for (let index = 0; index < LIMITS.addressAttachesPerMinute; index++) expect(await (await open(key.relayId, 'phone', address)).closeReason()).toBe('no-computer')
    expect(await (await open(key.relayId, 'phone', address)).closeReason()).toBe('too-many-attaches')
  })

  it('refuses an address a fifth relay ID while it holds four', async () => {
    const address = freshAddress()
    const held: Client[] = []
    for (let index = 0; index < LIMITS.addressRelaysAtOnce; index++) held.push(await attachComputer(await makeComputerKey(), address))
    const fifth = await makeComputerKey()
    expect(await (await open(fifth.relayId, 'computer', address)).closeReason()).toBe('too-many-relays')
    // Letting one go frees its place.
    held[0].socket.close(1000, 'done')
    await held[0].closeReason()
    await attachComputer(fifth, address)
  })

  it('keeps counting a computer that waits with no phones toward the four relay IDs of its address', async () => {
    const address = freshAddress()
    const keys = [] as Awaited<ReturnType<typeof makeComputerKey>>[]
    for (let index = 0; index < LIMITS.addressRelaysAtOnce; index++) {
      keys.push(await makeComputerKey())
      await attachComputer(keys[index], address)
    }
    // Every hold has just lapsed, as after an hour with no renewal; each relay's alarm takes its computer's back.
    await runInDurableObject(env.ADDRESSES.getByName(address), instance => {
      for (const held of (instance as unknown as { relays: Map<string, { until: number }> }).relays.values()) held.until = Date.now() - 1
    })
    for (const key of keys) expect(await runDurableObjectAlarm(env.RELAY.getByName(key.relayId))).toBe(true)
    expect(await (await open((await makeComputerKey()).relayId, 'computer', address)).closeReason()).toBe('too-many-relays')
  })

  it('closes a phone once its relay ID has moved its bytes for the minute', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const { phone } = await attachPhone(computer, key.relayId)
    await fillMinute(key.relayId)
    phone.send(Uint8Array.of(1))
    expect(await phone.closeReason()).toBe('too-much-data')
  })

  it('keeps the minute when the computer attaches again', async () => {
    const key = await makeComputerKey()
    const first = await attachComputer(key)
    await fillMinute(key.relayId)
    const second = await attachComputer(key)
    expect(await first.closeReason()).toBe('replaced')
    const { phone } = await attachPhone(second, key.relayId)
    phone.send(Uint8Array.of(1))
    expect(await phone.closeReason()).toBe('too-much-data')
  })

  it('puts back the holds of an address object that forgot them', async () => {
    const address = freshAddress()
    const keys = [] as Awaited<ReturnType<typeof makeComputerKey>>[]
    for (let index = 0; index < LIMITS.addressRelaysAtOnce; index++) {
      keys.push(await makeComputerKey())
      await attachComputer(keys[index], address)
    }
    // As after an eviction: the address object has lost every hold.
    await runInDurableObject(env.ADDRESSES.getByName(address), instance => {
      ;(instance as unknown as { relays: Map<string, unknown> }).relays.clear()
    })
    for (const key of keys) expect(await runDurableObjectAlarm(env.RELAY.getByName(key.relayId))).toBe(true)
    expect(await (await open((await makeComputerKey()).relayId, 'computer', address)).closeReason()).toBe('too-many-relays')
  })

  it('reports to an address every MiB without asking the whole relay', async () => {
    const address = freshAddress()
    const key = await makeComputerKey()
    const computer = await attachComputer(key, address)
    const { phone } = await attachPhone(computer, key.relayId, address)
    const before = await budgetSpent()
    for (let sent = 0; sent < 1024 * 1024; sent += MAX_RECORD) {
      phone.send(new Uint8Array(MAX_RECORD))
      await computer.message()
    }
    await until(async () => (await addressBytes(address)) >= 1024 * 1024)
    expect(await budgetSpent()).toBe(before)
  })

  it('keeps the minute when the computer leaves and comes back', async () => {
    const key = await makeComputerKey()
    const first = await attachComputer(key)
    await fillMinute(key.relayId)
    first.socket.close(1000, 'done')
    await first.closeReason()
    const second = await attachComputer(key)
    const { phone } = await attachPhone(second, key.relayId)
    phone.send(Uint8Array.of(1))
    expect(await phone.closeReason()).toBe('too-much-data')
  })

  it('reports once it owes more than sixteen addresses, before any is owed a MiB', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    const addresses: string[] = []
    for (let index = 0; index < 17; index++) {
      addresses.push(freshAddress())
      const { phone } = await attachPhone(computer, key.relayId, addresses[index])
      phone.send(Uint8Array.of(1))
      expect((await computer.message())[0]).toBe(TO_COMPUTER.phoneRecord)
      phone.socket.close(1000, 'done')
      await phone.closeReason()
      expect((await computer.message())[0]).toBe(TO_COMPUTER.phoneClosed)
    }
    await until(async () => (await addressBytes(addresses[0])) === 1)
  })

  it('does not put off a wake-up already set when a phone comes and goes', async () => {
    const key = await makeComputerKey()
    const computer = await attachComputer(key)
    // Each handler schedules straight after the message or close the test waits for, in storage calls that hold the
    // object's input gate, so the read below cannot come between them.
    const alarm = () => runInDurableObject(env.RELAY.getByName(key.relayId), (_instance, state) => state.storage.getAlarm())
    const due = await alarm()
    expect(due).not.toBeNull()
    const { phone } = await attachPhone(computer, key.relayId)
    phone.socket.close(1000, 'done')
    await phone.closeReason()
    expect((await computer.message())[0]).toBe(TO_COMPUTER.phoneClosed)
    expect(await alarm()).toBeLessThanOrEqual(due!)
  })

  it('wakes again after its alarm while a computer is attached', async () => {
    const key = await makeComputerKey()
    await attachComputer(key)
    expect(await runDurableObjectAlarm(env.RELAY.getByName(key.relayId))).toBe(true)
    const next = await runInDurableObject(env.RELAY.getByName(key.relayId), (_instance, state) => state.storage.getAlarm())
    expect(next).toBeGreaterThan(Date.now())
  })

  it('refuses a proof that comes after the ten seconds, before the alarm has run', async () => {
    const key = await makeComputerKey()
    const computer = await open(key.relayId, 'computer')
    const challenge = await computer.message()
    await moveClock(key.relayId, LIMITS.proveWithinMs)
    computer.send(await proofFor(key, challenge))
    expect(await computer.closeReason()).toBe('not-proven')
  })

  it('reports what a leaving computer owed', async () => {
    const address = freshAddress()
    const key = await makeComputerKey()
    const computer = await attachComputer(key, address)
    const { phone } = await attachPhone(computer, key.relayId, address)
    phone.send(new Uint8Array(1000))
    await computer.message()
    const before = await budgetSpent()
    computer.socket.close(1000, 'done')
    await computer.closeReason()
    expect(await phone.closeReason()).toBe('computer-gone')
    await until(async () => (await addressBytes(address)) === 1000)
    // Other tests' relays report to the same budget, so only this one's share is certain.
    await until(async () => (await budgetSpent()) >= before + 1000)
  })

  it('refuses every attach while the kill switch is on', async () => {
    const key = await makeComputerKey()
    const request = new Request(`${ORIGIN}/v1/relay/${key.relayId}/computer`, { headers: { Upgrade: 'websocket' } })
    const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], { ...env, RELAY_OFF: "true" })
    const refused = new Client(response.webSocket!)
    expect(await refused.closeReason()).toBe('relay-off')
    expect(refused.closed?.code).toBe(CLOSE['relay-off'])
  })
})

describe('addresses', () => {
  it('answers only its two WebSocket paths, for a relay ID in its one spelling', async () => {
    const key = await makeComputerKey()
    expect((await SELF.fetch(`${ORIGIN}/v1/relay/${key.relayId}/admin`)).status).toBe(404)
    // The same 16 bytes would end in A; a B sets bits base64url leaves at zero.
    expect((await SELF.fetch(`${ORIGIN}/v1/relay/AAAAAAAAAAAAAAAAAAAAAB/phone`, { headers: { Upgrade: 'websocket' } })).status).toBe(404)
    expect((await SELF.fetch(`${ORIGIN}/v1/relay/${key.relayId}/phone`)).status).toBe(426)
  })
})
