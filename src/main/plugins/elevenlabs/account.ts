import { checkPluginKey, type PluginKeyCheckOptions, type PluginKeyFetch, type SecretCheck } from '../accounts'

/**
 * ElevenLabs' API (ADR-0205; the plugins plan's slice 12): every call goes to `api.elevenlabs.io` with the account's
 * key in the `xi-api-key` header, and to no other host. A key is checked by reading the account's subscription,
 * `GET /v1/user/subscription`, which makes nothing and so spends nothing, before it is kept.
 */
export const ELEVENLABS_API = 'https://api.elevenlabs.io'
/** How ElevenLabs is reached: a narrow GET-only `fetch` with no redirect followed. */
export type ElevenLabsFetch = PluginKeyFetch
const ELEVENLABS_CHECK = { base: ELEVENLABS_API, path: '/v1/user/subscription', authHeader: (key: string) => ({ 'xi-api-key': key }), refusedStatuses: [401, 403] } as const

/** Refuses unknown or restricted keys (401/403), marks 429 busy, and keeps nothing of the answer (spending is Sotto's own count). */
export function checkElevenLabsKey(fetcher: ElevenLabsFetch, key: string, options: PluginKeyCheckOptions = {}): Promise<SecretCheck> {
  return checkPluginKey(fetcher, key, ELEVENLABS_CHECK, options)
}
