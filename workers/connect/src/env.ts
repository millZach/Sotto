import type { AddressLimits, RelayBudget } from './limits'
import type { Relay } from './relay'
import { readBase64url } from './wire'

export interface Env {
  RELAY: DurableObjectNamespace<Relay>
  ADDRESSES: DurableObjectNamespace<AddressLimits>
  BUDGET: DurableObjectNamespace<RelayBudget>
  /** The kill switch: "true" refuses every attach with `relay-off`. */
  RELAY_OFF?: string
  /** The whole relay's bytes a UTC day, both ways. */
  DAILY_BYTE_BUDGET?: string
  /** Only Sotto's relay has the four push secrets. */
  APNS_AUTH_KEY?: string
  APNS_KEY_ID?: string
  APNS_TEAM_ID?: string
  PUSH_GRANT_KEY?: string
}

export interface PushConfig {
  authKey: string
  keyId: string
  teamId: string
  grantKey: Uint8Array
  provider?: { issued: number; jwt: string }
}

// Keep the provider token with the bindings that signed it, so a key change gets a fresh one.
const pushConfigs = new WeakMap<Env, PushConfig>()

export function pushConfig(env: Env): PushConfig | null {
  const cached = pushConfigs.get(env)
  if (cached) return cached
  const { APNS_AUTH_KEY: authKey, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId, PUSH_GRANT_KEY: secret } = env
  const grantKey = secret && readBase64url(secret, 32)
  if (!authKey || !keyId || !teamId || !grantKey) return null
  const config = { authKey, keyId, teamId, grantKey }
  pushConfigs.set(env, config)
  return config
}

/** The name of the one `RelayBudget` object, which counts the whole relay's day. */
export const BUDGET_NAME = 'relay'

/** Headers the Worker sets on what it passes to a relay object, overwriting any a client sent. */
export const ROLE_HEADER = 'x-sotto-relay-role'
export const ADDRESS_HEADER = 'x-sotto-relay-address'
