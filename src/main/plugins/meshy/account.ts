import { checkPluginKey, type PluginKeyCheckOptions, type PluginKeyFetch, type SecretCheck } from '../accounts'

/**
 * Meshy's API (ADR-0141, ADR-0205): every call goes to `api.meshy.ai` with the account's key as a bearer token, and to
 * no other host. Its balance is read from `GET /openapi/v1/balance`, which Meshy's docs say is free to call
 * (docs.meshy.ai/api/balance, read on November 15, 2026), so a key is checked there before it is kept without spending a credit.
 */
export const MESHY_API = 'https://api.meshy.ai'
/** How Meshy is reached: a narrow GET-only `fetch` with no redirect followed. */
export type MeshyFetch = PluginKeyFetch
const MESHY_CHECK = { base: MESHY_API, path: '/openapi/v1/balance', authHeader: (key: string) => ({ Authorization: `Bearer ${key}` }), refusedStatuses: [401, 402, 403] } as const

/** Refuses unknown keys (401), free plans without API access (402, ADR-0141), and 403; marks 429 busy; keeps nothing of the balance. */
export function checkMeshyKey(fetcher: MeshyFetch, key: string, options: PluginKeyCheckOptions = {}): Promise<SecretCheck> {
  return checkPluginKey(fetcher, key, MESHY_CHECK, options)
}
