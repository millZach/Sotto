import type { AddressLimits, RelayBudget } from './limits'
import type { Relay } from './relay'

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

/** The name of the one `RelayBudget` object, which counts the whole relay's day. */
export const BUDGET_NAME = 'relay'

/** Headers the Worker sets on what it passes to a relay object, overwriting any a client sent. */
export const ROLE_HEADER = 'x-sotto-relay-role'
export const ADDRESS_HEADER = 'x-sotto-relay-address'
