/**
 * A Connect relay's address (ADR-0224, decision 3): Sotto's, or the https address of the same Worker on the user's own
 * Cloudflare account. It is an https origin, a host and maybe a port, with at most a trailing slash after it.
 */

/** `https://`, a host with no user, path, query or fragment, maybe a port, maybe one trailing slash. */
const ORIGIN_SHAPE = /^https:\/\/[^/?#@\\\s]+\/?$/i

/** Longer than any real origin (a 253-character host and a port), and well inside what an attach message can name. */
const MAX_ADDRESS_LENGTH = 300

/**
 * The relay address as its https origin, lower-cased, or null when it is not one. The shape is checked on the text as
 * given, before URL parsing tidies it, so `https:relay.example` or `https://relay.example/a/..` is refused rather than
 * quietly turned into a different address.
 */
export function relayOrigin(address: string): string | null {
  if (address.length > MAX_ADDRESS_LENGTH || !ORIGIN_SHAPE.test(address)) return null
  let url: URL
  try { url = new URL(address) } catch { return null }
  return url.protocol === 'https:' && url.pathname === '/' && url.origin.length <= MAX_ADDRESS_LENGTH ? url.origin : null
}
