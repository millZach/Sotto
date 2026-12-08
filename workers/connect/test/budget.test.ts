import { env, runDurableObjectAlarm } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { BUDGET_NAME } from '../src/env'
import { attachComputer, attachPhone, makeComputerKey, open } from './clients'

// vitest.config.ts sets the day's budget to 4 MiB for these tests.
it('refuses new attaches and closes open phones once the day is past its budget', async () => {
  const key = await makeComputerKey()
  const computer = await attachComputer(key)
  const { phone } = await attachPhone(computer, key.relayId)

  // Another relay spends the day's budget; this one has moved nothing to report.
  expect(await env.BUDGET.getByName(BUDGET_NAME).spend(5 * 1024 * 1024)).toBe(true)
  expect(await (await open(key.relayId, 'phone')).closeReason()).toBe('over-budget')
  // The quiet relay still asks at its next report.
  expect(await runDurableObjectAlarm(env.RELAY.getByName(key.relayId))).toBe(true)
  expect(await phone.closeReason()).toBe('over-budget')
  expect(computer.closed).toBeNull()
})
