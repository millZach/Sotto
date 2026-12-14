import type { Env } from './env'
import { base64url } from './wire'

const TOPIC = 'com.millzach.sotto.ios'
const REFRESH_AFTER_SECONDS = 50 * 60
const utf8 = new TextEncoder()

// Apple asks for the same provider token for 20 to 60 minutes. Share it only within these bindings, never
// across key changes. No device token, grant or payload goes into the cache.
const providers = new WeakMap<Env, { issued: number; jwt: string }>()

async function providerToken(env: Env): Promise<string> {
  const issued = Math.floor(Date.now() / 1000)
  const cached = providers.get(env)
  if (cached && issued - cached.issued < REFRESH_AFTER_SECONDS) return cached.jwt

  const pem = env.APNS_AUTH_KEY!.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')
  const pkcs8 = Uint8Array.from(atob(pem), character => character.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const header = base64url(utf8.encode(JSON.stringify({ alg: 'ES256', kid: env.APNS_KEY_ID })))
  const claims = base64url(utf8.encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: issued })))
  const message = `${header}.${claims}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8.encode(message))
  const jwt = `${message}.${base64url(new Uint8Array(signature))}`
  providers.set(env, { issued, jwt })
  return jwt
}

export async function sendToApple(env: Env, token: string, type: 'background' | 'alert', body: string): Promise<Response> {
  const response = await fetch(`https://api.push.apple.com/3/device/${token}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      authorization: `bearer ${await providerToken(env)}`,
      'content-type': 'application/json',
      'apns-topic': TOPIC,
      'apns-push-type': type,
      'apns-priority': type === 'background' ? '5' : '10',
    },
    body,
  })
  // The computer stops using a retired token. Never forward Apple's response or the background grant.
  if (response.status === 200) return new Response(null, { status: 204 })
  if (response.status === 410 || (response.status === 400 && (await response.json<{ reason: string }>()).reason === 'BadDeviceToken')) {
    return new Response('token-gone', { status: 410 })
  }
  return new Response('push-failed', { status: 502 })
}
