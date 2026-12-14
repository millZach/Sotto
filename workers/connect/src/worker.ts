import { ADDRESS_HEADER, BUDGET_NAME, ROLE_HEADER, type Env } from './env'
import { push } from './push'
import { logEvent, readRelayId, refuse } from './wire'

export { Relay } from './relay'
export { AddressLimits, RelayBudget } from './limits'

/** `/v1/relay/<relay ID>/computer` or `/v1/relay/<relay ID>/phone`, each a WebSocket. */
const PATH = /^\/v1\/relay\/([A-Za-z0-9_-]{22})\/(computer|phone)$/

/**
 * Sotto Connect's relay (ADR-0224, decision 3). Every attach passes the kill switch, the whole relay's budget and its
 * address's limits here, before it reaches the relay object for its relay ID.
 */
export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url)
    // Cloudflare sets this on every request it serves; a run without it shares one address.
    const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    if (request.method === 'POST' && (pathname === '/v1/push/grant' || pathname === '/v1/push')) {
      const response = await push(request, env, address, pathname === '/v1/push/grant' ? 'grant' : 'alert')
      if (response.status === 429 || response.status === 413) logEvent('connect-limit')
      else logEvent(response.ok ? 'connect-push-sent' : 'connect-push-failed')
      return response
    }
    const match = PATH.exec(pathname)
    if (!match || !readRelayId(match[1])) return new Response(null, { status: 404 })
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426, headers: { Upgrade: 'websocket' } })
    if (env.RELAY_OFF === 'true') return refuse('relay-off')
    const [, relayId, role] = match
    if (await env.BUDGET.getByName(BUDGET_NAME).isOver()) return refuse('over-budget')
    const refusal = await env.ADDRESSES.getByName(address).attach(relayId)
    if (refusal) return refuse(refusal)
    const headers = new Headers(request.headers)
    headers.set(ROLE_HEADER, role)
    headers.set(ADDRESS_HEADER, address)
    try {
      return await env.RELAY.getByName(relayId).fetch(new Request(request, { headers }))
    } catch {
      // The relay object never took the connection, so the hold just taken for it goes back.
      logEvent('handoff-failed')
      await env.ADDRESSES.getByName(address).release(relayId).catch(() => logEvent('release-failed'))
      return new Response(null, { status: 503 })
    }
  },
} satisfies ExportedHandler<Env>
