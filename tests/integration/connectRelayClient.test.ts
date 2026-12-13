// @vitest-environment node
import { EventEmitter, once } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeConnectKey } from '../../src/main/connect/keys'
import { ConnectRelayClient, type ConnectRelayOptions, type ConnectRelayStatus } from '../../src/main/connect/relayClient'
import { fakeConnectRelay } from '../fixtures/fakeConnectRelay'

let relay: Awaited<ReturnType<typeof fakeConnectRelay>>
let client: ConnectRelayClient
beforeEach(async () => { relay = await fakeConnectRelay() })
afterEach(async () => {
  client.stop()
  vi.useRealTimers()
  await relay.close()
})

function start(phones?: Pick<ConnectRelayOptions, 'onPhoneOpened' | 'onPhoneRecord'>) {
  const changes = new EventEmitter()
  const statuses: ConnectRelayStatus[] = []
  client = new ConnectRelayClient({
    relayAddress: relay.relayAddress, webSocket: relay.webSocket, key: makeConnectKey(),
    onStatus(status) { statuses.push(status); changes.emit(status.state) },
    onPhoneOpened() {}, onPhoneRecord() {}, onPhoneClosed() {},
    ...phones,
  })
  return { statuses, changes }
}

it('proves the relay ID, reports attached and sends nothing while no phone is connected', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const { statuses, changes } = start()
  await once(changes, 'attached')
  expect(statuses).toEqual([{ state: 'connecting' }, { state: 'attached' }])
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  // The closing handshake puts every preceding frame in the relay's hands before we count them.
  client.stop()
  vi.useRealTimers()
  await expect.poll(() => relay.disconnected).toBe(true)
  expect(relay.received).toEqual([{ kind: 0x80 }])
})

it('reports the relay-off kill switch and waits for its backoff before trying again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  relay.refuseNext(4000, 'relay-off')
  const { statuses, changes } = start()
  await once(changes, 'retrying')
  expect(statuses[1]).toEqual({ state: 'refused', reason: 'relay-off' })
  const retry = statuses[2]
  if (retry?.state !== 'retrying') throw new Error('Expected a retry after the refusal.')
  expect(retry.delayMs).toBeGreaterThanOrEqual(1_000)
  vi.advanceTimersByTime(retry.delayMs - 1)
  expect(statuses).toHaveLength(3)
  vi.advanceTimersByTime(1)
  await once(changes, 'attached')
  expect(statuses.slice(3)).toEqual([{ state: 'connecting' }, { state: 'attached' }])
})

it('reconnects and proves the relay ID again after a dropped socket', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { changes } = start()
  await once(changes, 'attached')
  relay.drop()
  await once(changes, 'retrying')
  vi.advanceTimersByTime(2_000)
  await once(changes, 'attached')
  expect(relay.received).toEqual([{ kind: 0x80 }, { kind: 0x80 }])
})

it('admits one phone and closes the phone whose handshake fails on its first record', async () => {
  const admitted = 0x01020304, failed = 0x8090a0b0
  const opened: number[] = []
  const { changes } = start({
    onPhoneOpened(connection) { opened.push(connection) },
    onPhoneRecord(connection, record) {
      if (record[0] === 1) client.admit(connection)
      else client.close(connection)
    },
  })
  await once(changes, 'attached')
  relay.openPhone(admitted)
  relay.phoneRecord(admitted, Buffer.from([1]))
  relay.openPhone(failed)
  relay.phoneRecord(failed, Buffer.from([0]))
  await expect.poll(() => relay.received).toEqual([
    { kind: 0x80 }, { kind: 0x85, connection: admitted }, { kind: 0x86, connection: failed },
  ])
  expect(opened).toEqual([admitted, failed])
})
