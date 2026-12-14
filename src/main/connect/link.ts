import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from '../agents/pairing'
import { RELAY_ID_LENGTH } from './keys'
import { isUsableX25519PublicKey, KEY_LENGTH } from './noise'
import { relayOrigin } from './relayAddress'

/**
 * The Connect link (ADR-0224, decision 5): what pairs a phone over Sotto Connect, shown as a QR code and as
 *
 *   sotto://connect#v=1&relay=…&id=…&key=…&link=…&secret=…&code=…
 *
 * Everything sits after `#`, so no part of it reaches a server when the link is opened. `relay` is the relay's
 * https origin, percent-encoded; `id`, `key`, `link` and `secret` are base64url without padding; `code` is the
 * pairing code minted with the secret. A link with any part missing, repeated, malformed or unknown is refused, and
 * the refusal names the part. Each link has one spelling, and a reader refuses any other.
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
export type ConnectLinkPart = 'link' | 'version' | 'relay address' | 'relay ID' | 'Connect key' | 'link ID' | 'secret' | 'pairing code'

export class ConnectLinkError extends Error {
  constructor(readonly part: ConnectLinkPart, message: string) {
    super(message)
    this.name = 'ConnectLinkError'
  }
}

/** Each parameter in the link, in the order it is written, and the part it is. */
const PARTS = { v: 'version', relay: 'relay address', id: 'relay ID', key: 'Connect key', link: 'link ID', secret: 'secret', code: 'pairing code' } as const satisfies Record<string, ConnectLinkPart>
type Parameter = keyof typeof PARTS
const isParameter = (name: string): name is Parameter => Object.hasOwn(PARTS, name)
const ORDER = Object.keys(PARTS) as Parameter[]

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

/** The link's text, for the QR code and for Copy link. */
export function writeConnectLink(link: ConnectLink): string {
  const relay = relayOrigin(link.relayAddress)
  if (!relay) throw new ConnectLinkError('relay address', 'The relay address must be an https address with nothing after the host. Change it in Settings, then make a new link.')
  // The rest come from this computer's own key and the link it just minted, so a failure is Sotto's: say so and offer a retry.
  for (const { parameter, field, length } of BINARY_PARTS) {
    if (link[field].length !== length) throw new ConnectLinkError(PARTS[parameter], `Sotto could not make a Connect link: its ${PARTS[parameter]} must be ${length} bytes. Make a new link.`)
  }
  if (!isUsableX25519PublicKey(link.handshakeKey)) throw new ConnectLinkError('Connect key', 'Sotto could not make a Connect link: its Connect key cannot take part in a handshake. Make a new link.')
  if (!CODE.test(link.code)) throw new ConnectLinkError('pairing code', 'Sotto could not make a Connect link: its pairing code is not one Sotto issues. Make a new link.')
  const values = { v: VERSION, relay: encodeURIComponent(relay), code: link.code } as Record<Parameter, string>
  for (const { parameter, field } of BINARY_PARTS) values[parameter] = link[field].toString('base64url')
  return CONNECT_LINK_PREFIX + ORDER.map(name => `${name}=${values[name]}`).join('&')
}

/** Reads a Connect link, or refuses it naming the part that is wrong. */
export function readConnectLink(text: string): ConnectLink {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CONNECT_LINK_PREFIX)) throw new ConnectLinkError('link', 'This is not a Sotto Connect link. Copy the link again from the computer, or make a new one there.')
  const pairs = trimmed.slice(CONNECT_LINK_PREFIX.length).split('&')
  const required = (name: Parameter, found: string | undefined): string => {
    if (found === undefined) throw new ConnectLinkError(PARTS[name], `This Connect link has no ${PARTS[name]}. ${NEW_LINK}`)
    if (found === '') throw new ConnectLinkError(PARTS[name], `This Connect link's ${PARTS[name]} is empty. ${NEW_LINK}`)
    return found
  }
  // Another version may use different parts or put them in a different order.
  const version = pairs.find(pair => pair === 'v' || pair.startsWith('v='))
  if (required('v', version?.slice(2)) !== VERSION) throw new ConnectLinkError('version', 'This Connect link is for another version of Sotto. Update Sotto on this phone and on the computer.')

  const values = new Map<Parameter, string>()
  let last = -1
  for (const [index, pair] of pairs.entries()) {
    const equals = pair.indexOf('=')
    const name = equals < 0 ? pair : pair.slice(0, equals)
    if (!isParameter(name)) {
      // A link cut off inside the next part's name, or just before it, as a short copy leaves it, names that part.
      const next = ORDER[last + 1]
      const cut = equals < 0 && index === pairs.length - 1 && next?.startsWith(name) ? next : undefined
      if (cut) throw new ConnectLinkError(PARTS[cut], `This Connect link is cut off before its ${PARTS[cut]}. Copy the whole link again from the computer.`)
      throw new ConnectLinkError('link', `This Connect link has a part Sotto does not know. ${NEW_LINK}`)
    }
    if (values.has(name)) throw new ConnectLinkError(PARTS[name], `This Connect link has its ${PARTS[name]} twice. ${NEW_LINK}`)
    const place = ORDER.indexOf(name)
    if (place < last) throw new ConnectLinkError('link', `This Connect link's parts are out of order. ${NEW_LINK}`)
    last = place
    values.set(name, equals < 0 ? '' : pair.slice(equals + 1))
  }
  const value = (name: Parameter): string => required(name, values.get(name))

  const encodedRelay = value('relay')
  let decoded: string | null = null
  try { decoded = decodeURIComponent(encodedRelay) } catch { /* refused below */ }
  const relay = decoded === null ? null : relayOrigin(decoded)
  if (!relay) throw new ConnectLinkError('relay address', `This Connect link's relay address is not an https address. ${NEW_LINK}`)
  if (encodeURIComponent(relay) !== encodedRelay) throw new ConnectLinkError('relay address', `This Connect link's relay address is damaged. ${NEW_LINK}`)

  const binary = {} as Record<BinaryField, Buffer>
  for (const { parameter, field, length } of BINARY_PARTS) {
    const encoded = value(parameter)
    const bytes = /^[A-Za-z0-9_-]+$/.test(encoded) ? Buffer.from(encoded, 'base64url') : null
    // Base64url read back must be the same text, so one link has exactly one spelling.
    if (!bytes || bytes.length !== length || bytes.toString('base64url') !== encoded) throw new ConnectLinkError(PARTS[parameter], `This Connect link's ${PARTS[parameter]} is damaged. ${NEW_LINK}`)
    binary[field] = bytes
  }
  if (!isUsableX25519PublicKey(binary.handshakeKey)) throw new ConnectLinkError('Connect key', `This Connect link's Connect key cannot be used. ${NEW_LINK}`)
  const code = value('code')
  if (!CODE.test(code)) throw new ConnectLinkError('pairing code', `This Connect link's pairing code is damaged. ${NEW_LINK}`)
  return { relayAddress: relay, ...binary, code }
}
