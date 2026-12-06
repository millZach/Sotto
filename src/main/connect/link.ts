import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from '../agents/pairing'
import { RELAY_ID_LENGTH } from './keys'
import { KEY_LENGTH } from './noise'

/**
 * The Connect link (ADR-0224, decision 5): what pairs a phone over Sotto Connect, shown as a QR code and as
 *
 *   sotto://connect#v=1&relay=…&id=…&key=…&link=…&secret=…&code=…
 *
 * Everything sits after `#`, so no part of it reaches a server when the link is opened. `relay` is the relay's
 * https origin, percent-encoded; `id`, `key`, `link` and `secret` are base64url without padding; `code` is the
 * pairing code minted with the secret. A link with any part missing, repeated, malformed or unknown is refused, and
 * the refusal names the part.
 */
export interface ConnectLink {
  /** The relay's https origin, such as `https://connect.saysotto.com`. */
  relayAddress: string
  /** The computer's relay ID. */
  relayId: Buffer
  /** The public key of the handshake half of the computer's Connect key, which the phone pins. */
  handshakeKey: Buffer
  /** Names this link in the phone's first pairing message, so the computer knows which secret to try. */
  linkId: Buffer
  /** The one-time secret, the IKpsk2 pre-shared key. */
  secret: Buffer
  /** The pairing code the phone redeems with `pair` once the handshake has passed. */
  code: string
}

export const CONNECT_LINK_PREFIX = 'sotto://connect#'
export const LINK_ID_LENGTH = 16
const VERSION = '1'

/** A part of a Connect link, as a refusal names it; `link` is the link as a whole. */
export type ConnectLinkPart = 'link' | 'version' | 'relay address' | 'relay ID' | 'computer key' | 'link ID' | 'secret' | 'pairing code'

export class ConnectLinkError extends Error {
  constructor(readonly part: ConnectLinkPart, message: string) {
    super(message)
    this.name = 'ConnectLinkError'
  }
}

/** Each parameter in the link, in the order it is written, and the part it is. */
const PARTS = { v: 'version', relay: 'relay address', id: 'relay ID', key: 'computer key', link: 'link ID', secret: 'secret', code: 'pairing code' } as const satisfies Record<string, ConnectLinkPart>
type Parameter = keyof typeof PARTS
const isParameter = (name: string): name is Parameter => Object.hasOwn(PARTS, name)

/** The base64url parts: their parameter, the field they fill and their length in bytes. */
const BINARY_PARTS = [
  { parameter: 'id', field: 'relayId', length: RELAY_ID_LENGTH },
  { parameter: 'key', field: 'handshakeKey', length: KEY_LENGTH },
  { parameter: 'link', field: 'linkId', length: LINK_ID_LENGTH },
  { parameter: 'secret', field: 'secret', length: KEY_LENGTH },
] as const
type BinaryField = (typeof BINARY_PARTS)[number]['field']

const CODE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`)
const NEW_LINK = 'Make a new link on the computer.'

/** The relay address as an https origin, or null when it is not one. */
export function relayOrigin(address: string): string | null {
  let url: URL
  try { url = new URL(address) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null
  return url.origin
}

/** The link's text, for the QR code and for Copy link. */
export function writeConnectLink(link: ConnectLink): string {
  const relay = relayOrigin(link.relayAddress)
  if (!relay) throw new ConnectLinkError('relay address', 'A Connect link\'s relay address must be an https address with nothing after the host.')
  for (const { parameter, field, length } of BINARY_PARTS) {
    if (link[field].length !== length) throw new ConnectLinkError(PARTS[parameter], `A Connect link's ${PARTS[parameter]} must be ${length} bytes.`)
  }
  if (!CODE.test(link.code)) throw new ConnectLinkError('pairing code', `A Connect link's pairing code must be ${PAIRING_CODE_LENGTH} characters of a pairing code.`)
  const values: Record<Parameter, string> = {
    v: VERSION,
    relay: encodeURIComponent(relay),
    id: link.relayId.toString('base64url'),
    key: link.handshakeKey.toString('base64url'),
    link: link.linkId.toString('base64url'),
    secret: link.secret.toString('base64url'),
    code: link.code,
  }
  return CONNECT_LINK_PREFIX + Object.keys(PARTS).map(name => `${name}=${values[name as Parameter]}`).join('&')
}

/** Reads a Connect link, or refuses it naming the part that is wrong. */
export function readConnectLink(text: string): ConnectLink {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CONNECT_LINK_PREFIX)) throw new ConnectLinkError('link', 'This is not a Sotto Connect link.')
  const values = new Map<Parameter, string>()
  for (const pair of trimmed.slice(CONNECT_LINK_PREFIX.length).split('&')) {
    const equals = pair.indexOf('=')
    const name = equals < 0 ? pair : pair.slice(0, equals)
    if (!isParameter(name)) throw new ConnectLinkError('link', `This Connect link has a part Sotto does not know. ${NEW_LINK}`)
    if (values.has(name)) throw new ConnectLinkError(PARTS[name], `This Connect link has its ${PARTS[name]} twice. ${NEW_LINK}`)
    values.set(name, equals < 0 ? '' : pair.slice(equals + 1))
  }
  const value = (name: Parameter): string => {
    const found = values.get(name)
    if (!found) throw new ConnectLinkError(PARTS[name], `This Connect link has no ${PARTS[name]}. ${NEW_LINK}`)
    return found
  }

  if (value('v') !== VERSION) throw new ConnectLinkError('version', 'This Connect link is for another version of Sotto. Update Sotto on this phone and on the computer.')
  let decoded: string | null = null
  try { decoded = decodeURIComponent(value('relay')) } catch { /* refused below */ }
  const relay = decoded === null ? null : relayOrigin(decoded)
  if (!relay || relay !== decoded) throw new ConnectLinkError('relay address', `This Connect link's relay address is not an https address. ${NEW_LINK}`)

  const binary = {} as Record<BinaryField, Buffer>
  for (const { parameter, field, length } of BINARY_PARTS) {
    const encoded = value(parameter)
    const bytes = /^[A-Za-z0-9_-]+$/.test(encoded) ? Buffer.from(encoded, 'base64url') : null
    // Base64url read back must be the same text, so one link has exactly one spelling.
    if (!bytes || bytes.length !== length || bytes.toString('base64url') !== encoded) throw new ConnectLinkError(PARTS[parameter], `This Connect link's ${PARTS[parameter]} is damaged. ${NEW_LINK}`)
    binary[field] = bytes
  }
  const code = value('code')
  if (!CODE.test(code)) throw new ConnectLinkError('pairing code', `This Connect link's pairing code is damaged. ${NEW_LINK}`)
  return { relayAddress: relay, ...binary, code }
}
