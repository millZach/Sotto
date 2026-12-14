import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { BUDGET_NAME } from '../src/env'
import { base64url, decodeBase64url } from '../src/wire'
import worker from '../src/worker'
import { freshAddress, makeComputerKey, ORIGIN, type ComputerKey } from './clients'

const utf8 = new TextEncoder()
const random = (size: number) => base64url(crypto.getRandomValues(new Uint8Array(size)))
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A throwaway .p8 and a fake Apple endpoint. The Worker itself has no host override. */
async function relay() {
  const apple = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const der = await crypto.subtle.exportKey('pkcs8', apple.privateKey) as ArrayBuffer
  const bindings = {
    ...env,
    APNS_AUTH_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))}\n-----END PRIVATE KEY-----`,
    APNS_KEY_ID: random(8),
    APNS_TEAM_ID: random(8),
    PUSH_GRANT_KEY: random(32),
  }
  const received: Request[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    received.push(new Request(url, init))
    return new Response(null, { status: 200 })
  })
  const address = freshAddress()
  const post = (path: string, body: object, ip = address) => {
    const request = new Request(ORIGIN + path, {
      method: 'POST', headers: { 'CF-Connecting-IP': ip, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return worker.fetch(request as Parameters<typeof worker.fetch>[0], bindings)
  }
  const computer = await makeComputerKey()
  const phone = { token: token(), relayId: computer.relayId, requestId: random(16) }
  return { apple, bindings, received, post, computer, phone }
}

async function signed(key: ComputerKey, token: string, grant: string, relayId = key.relayId) {
  const sealed = random(100)
  const message = ['sotto-connect push v1', token, relayId, grant, sealed].join('\n')
  const signature = await crypto.subtle.sign('Ed25519', key.keys.privateKey, utf8.encode(message))
  const proof = base64url(Uint8Array.from([...key.publicKey, ...new Uint8Array(signature)]))
  return { token, relayId, grant, sealed, proof }
}

it('delivers the 30-day grant only in a silent push, then sends the fixed line and the signed sealed alert', async () => {
  const { apple, bindings, received, post, computer, phone } = await relay()
  const now = Math.floor(Date.now() / 1000)
  const response = await post('/v1/push/grant', phone)
  expect(response.status).toBe(204)
  expect(response.body).toBeNull()
  const background = await received[0].json<{ grant: string; requestId: string; aps: object }>()
  expect(Object.keys(background).sort()).toEqual(['aps', 'grant', 'requestId'])
  expect(background.aps).toEqual({ 'content-available': 1 })
  expect(background.requestId === phone.requestId).toBe(true)
  const [expires, mac] = background.grant.split('.')
  expect(Number(expires) - now).toBeGreaterThanOrEqual(30 * 86400)
  expect(Number(expires) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(30 * 86400)
  const key = await crypto.subtle.importKey('raw', decodeBase64url(bindings.PUSH_GRANT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  const message = ['sotto-connect grant v1', phone.token, phone.relayId, expires].join('\n')
  expect(await crypto.subtle.verify('HMAC', key, decodeBase64url(mac), utf8.encode(message))).toBe(true)

  const push = await signed(computer, phone.token, background.grant)
  expect((await post('/v1/push', push)).status).toBe(204)
  expect(received).toHaveLength(2)
  for (const [index, request] of received.entries()) {
    expect(request.method).toBe('POST')
    expect(request.url === `https://api.push.apple.com/3/device/${phone.token}`).toBe(true)
    expect(request.headers.get('apns-topic')).toBe('com.millzach.sotto.ios')
    expect(request.headers.get('apns-push-type')).toBe(index === 0 ? 'background' : 'alert')
    expect(request.headers.get('apns-priority')).toBe(index === 0 ? '5' : '10')
  }
  const alert = await received[1].json<{ sealed: string; aps: object }>()
  expect(Object.keys(alert).sort()).toEqual(['aps', 'sealed'])
  expect(alert.sealed === push.sealed).toBe(true)
  expect(alert.aps).toEqual({ alert: { body: 'A thread on your computer needs a look.' }, 'mutable-content': 1 })

  const auth = received[0].headers.get('authorization')!
  expect(auth.startsWith('bearer ') && auth === received[1].headers.get('authorization')).toBe(true)
  const [header, claims, signature] = auth.slice(7).split('.')
  const decode = (text: string) => JSON.parse(new TextDecoder().decode(decodeBase64url(text)))
  expect(decode(header)).toEqual({ alg: 'ES256', kid: bindings.APNS_KEY_ID })
  expect(decode(claims)).toEqual({ iss: bindings.APNS_TEAM_ID, iat: expect.any(Number) })
  expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, apple.publicKey, decodeBase64url(signature), utf8.encode(`${header}.${claims}`))).toBe(true)
})

it('refuses a different phone, relay ID, signing key, changed alert or expired grant before Apple', async () => {
  const { post, received, computer, phone } = await relay()
  await post('/v1/push/grant', phone)
  const { grant } = await received[0].json<{ grant: string }>()
  const other = await makeComputerKey()
  const valid = await signed(computer, phone.token, grant)
  for (const invalid of [
    await signed(computer, token(), grant),
    await signed(other, phone.token, grant),
    await signed(other, phone.token, grant, phone.relayId),
    { ...valid, sealed: random(100) },
  ]) {
    expect((await post('/v1/push', invalid)).status).toBe(403)
  }
  vi.spyOn(Date, 'now').mockReturnValue(Number(grant.split('.')[0]) * 1000)
  expect((await post('/v1/push', valid)).status).toBe(403)
  expect(received).toHaveLength(1)
})

it('counts grants and alerts together at 30 per relay ID, 60 per address and within the shared day', async () => {
  const { post, received, computer, phone } = await relay()
  await post('/v1/push/grant', phone)
  const { grant } = await received[0].json<{ grant: string }>()
  for (let index = 1; index < 30; index++) {
    expect((await post('/v1/push', await signed(computer, phone.token, grant))).status).toBe(204)
  }
  expect((await post('/v1/push/grant', phone, freshAddress())).status).toBe(429)
  const second = { ...phone, relayId: random(16) }
  for (let index = 0; index < 30; index++) expect((await post('/v1/push/grant', second)).status).toBe(204)
  const third = { ...phone, relayId: random(16) }
  expect((await post('/v1/push/grant', third)).status).toBe(429)
  const budget = env.BUDGET.getByName(BUDGET_NAME)
  // The pushes have already spent some of the day, so adding the nominal allowance takes it over.
  expect(await budget.spend(Number(env.DAILY_BYTE_BUDGET))).toBe(true)
  expect(await (await post('/v1/push/grant', third, freshAddress())).text()).toBe('over-budget')
  expect(received).toHaveLength(60)
})
