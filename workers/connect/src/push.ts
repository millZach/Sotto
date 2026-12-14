import { sendToApple } from './apns'
import { BUDGET_NAME, type Env } from './env'
import { PROOF_LENGTH, base64url, readBase64url, readRelayId, verifiesRelaySignature } from './wire'

const GRANT_SECONDS = 30 * 24 * 60 * 60
const MAX_REQUEST_BYTES = 8 * 1024
const MAX_TOKEN_BYTES = 256
const MAX_APNS_BYTES = 4096
const ALERT_LINE = 'A thread on your computer needs a look.'
const utf8 = new TextEncoder()

/** Bound even a chunked request before parsing it. Only the relay's own fields go to Apple. */
async function fields(request: Request): Promise<Record<string, string> | null> {
  if (!request.body) return null
  const bytes = new Uint8Array(MAX_REQUEST_BYTES)
  let size = 0
  for await (const part of request.body) {
    if (size + part.length > bytes.length) return null
    bytes.set(part, size)
    size += part.length
  }
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))
  if (!value || typeof value !== 'object' || !Object.values(value).every(field => typeof field === 'string')) return null
  return value as Record<string, string>
}

function grantMessage(token: string, relayId: string, expires: number): Uint8Array {
  return utf8.encode(`sotto-connect grant v1\n${token}\n${relayId}\n${expires}`)
}

async function validGrant(key: CryptoKey, token: string, relayId: string, grant: string, now: number): Promise<boolean> {
  const match = /^(\d+)\.([A-Za-z0-9_-]{43})$/.exec(grant)
  if (!match) return false
  const expires = Number(match[1])
  const mac = readBase64url(match[2], 32)
  if (!mac || !Number.isSafeInteger(expires) || String(expires) !== match[1] || expires <= now) return false
  return crypto.subtle.verify('HMAC', key, mac, grantMessage(token, relayId, expires))
}

/** ADR-0224, decision 8. Only the phone that receives the background push can pass its grant to the computer. */
export async function push(request: Request, env: Env, address: string, type: 'background' | 'alert'): Promise<Response> {
  if (env.RELAY_OFF === 'true') return new Response('relay-off', { status: 503 })
  const secret = env.PUSH_GRANT_KEY && readBase64url(env.PUSH_GRANT_KEY, 32)
  if (!secret || !env.APNS_AUTH_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return new Response('push-off', { status: 503 })

  const body = await fields(request).catch(() => null)
  const id = body && readRelayId(body.relayId)
  if (!body || !id || body.token?.length > MAX_TOKEN_BYTES * 2 || !/^(?:[0-9a-f]{2})+$/.test(body.token)) {
    return new Response('malformed', { status: 400 })
  }
  const { token, relayId, requestId, grant, sealed, proof } = body
  try {
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    const now = Math.floor(Date.now() / 1000)
    let payload: string
    if (type === 'background') {
      // A fresh request ID lets the phone match the grant without telling Apple the relay ID.
      if (Object.keys(body).length !== 3 || !readBase64url(requestId, 16)) return new Response('malformed', { status: 400 })
      const expires = now + GRANT_SECONDS
      const mac = await crypto.subtle.sign('HMAC', key, grantMessage(token, relayId, expires))
      payload = JSON.stringify({ aps: { 'content-available': 1 }, requestId, grant: `${expires}.${base64url(new Uint8Array(mac))}` })
    } else {
      const signature = readBase64url(proof, PROOF_LENGTH)
      const alert = readBase64url(sealed)
      // A sealed alert has a 12-byte nonce and a 16-byte tag around its ciphertext.
      if (Object.keys(body).length !== 5 || !signature || !alert || alert.length <= 12 + 16) return new Response('malformed', { status: 400 })
      const message = utf8.encode(`sotto-connect push v1\n${token}\n${relayId}\n${grant}\n${sealed}`)
      if (!await validGrant(key, token, relayId, grant, now) || !await verifiesRelaySignature(id, message, signature)) {
        return new Response('not-proven', { status: 403 })
      }
      payload = JSON.stringify({ aps: { alert: { body: ALERT_LINE }, 'mutable-content': 1 }, sealed })
    }

    // Both payloads are ASCII. Reserve each attempt before sending, including a background grant.
    if (payload.length > MAX_APNS_BYTES) return new Response('push-too-large', { status: 413 })
    const refusal = await env.BUDGET.getByName(BUDGET_NAME).takePush(relayId, address, payload.length)
    if (refusal) return new Response(refusal, { status: 429 })
    return await sendToApple(env, token, type, payload)
  } catch {
    // Exceptions can carry the APNs URL, which includes the push token.
    return new Response('push-failed', { status: 502 })
  }
}
