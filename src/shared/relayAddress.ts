import { CONNECT_RELAY_ADDRESS_MAX_LENGTH } from './settings'

export const SOTTO_CONNECT_RELAY = 'https://connect.saysotto.com'

/**
 * A Connect relay's address (ADR-0224, decision 3): Sotto's, or the https address of the same Worker on the user's own
 * Cloudflare account. It is an https origin, a host and maybe a port, with at most a trailing slash after it.
 */

/** `https://`, a host with no user, path, query or fragment, maybe a port, maybe one trailing slash. */
const ORIGIN_SHAPE = /^https:\/\/[^/?#@\\\s]+\/?$/i

/**
 * The relay address as its https origin, lower-cased, or null when it is not one. The shape is checked on the text as
 * given, before URL parsing tidies it, so `https:relay.example` or `https://relay.example/a/..` is refused rather than
 * quietly turned into a different address.
 */
export function relayOrigin(address: string): string | null {
  if (address.length > CONNECT_RELAY_ADDRESS_MAX_LENGTH || !ORIGIN_SHAPE.test(address)) return null
  let url: URL
  try { url = new URL(address) } catch { return null }
  if (url.port === '0' || url.hostname.endsWith('.')) return null
  for (const label of url.hostname.toLowerCase().split('.')) {
    if (label.startsWith('xn--') && !isPunycode(label.slice(4))) return null
  }
  return url.protocol === 'https:' && url.pathname === '/' && url.origin.length <= CONNECT_RELAY_ADDRESS_MAX_LENGTH ? url.origin : null
}

/** RFC 3492, sections 6.1 and 6.2, as in ConnectLink.swift. Only the output count is needed to check the scalars. */
function isPunycode(text: string): boolean {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700, initialBias = 72, initialN = 128
  const digits = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let count = Math.max(0, text.lastIndexOf('-'))
  let pos = count === 0 ? 0 : count + 1
  if (pos === text.length) return false
  let n = initialN, i = 0, bias = initialBias
  while (pos < text.length) {
    const old = i
    let weight = 1, k = base
    while (true) {
      if (pos === text.length) return false
      const digit = digits.indexOf(text[pos++]!)
      if (digit < 0) return false
      i += digit * weight
      // A larger index cannot give a Unicode scalar. This also bounds the next weight.
      if (Math.floor(i / (count + 1)) > 0x10FFFF - n) return false
      const threshold = Math.min(tMax, Math.max(tMin, k - bias))
      if (digit < threshold) break
      weight *= base - threshold
      k += base
    }
    count += 1
    let delta = Math.floor((i - old) / (old === 0 ? damp : 2))
    delta += Math.floor(delta / count)
    bias = 0
    while (delta > (base - tMin) * tMax / 2) {
      delta = Math.floor(delta / (base - tMin))
      bias += base
    }
    bias += Math.floor((base - tMin + 1) * delta / (delta + skew))
    n += Math.floor(i / count)
    if (n >= 0xD800 && n <= 0xDFFF) return false
    i = i % count + 1
  }
  return true
}
