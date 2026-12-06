import { env, runDurableObjectAlarm } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { attachComputer, attachPhone, makeComputerKey, open } from './clients'

// vitest.config.ts sets the day's budget to 4 MiB for these tests.
it('refuses new attaches and closes open phones once the day is past its budget', async () => {
  const key = await makeComputerKey()
  const computer = await attachComputer(key)
  const { phone } = await attachPhone(computer, key.relayId)
  phone.send(Uint8Array.of(1))
  await computer.message()

  expect(await env.BUDGET.getByName('relay').spend(5 * 1024 * 1024)).toBe(true)
  expect(await (await open(key.relayId, 'phone')).closeReason()).toBe('over-budget')
  // The relay hears of it at its next report, which the open phone's bytes are part of.
  expect(await runDurableObjectAlarm(env.RELAY.getByName(key.relayId))).toBe(true)
  expect(await phone.closeReason()).toBe('over-budget')
  expect(computer.closed).toBeNull()
})
