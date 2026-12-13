import { Handshake, x25519PublicKey, type HandshakeOptions } from '../../../src/main/connect/noise'

/** Only the vector tests supply the ephemeral pair that a live handshake generates for itself. */
export function fixedEphemeral(options: HandshakeOptions, privateKey: Buffer): Handshake {
  const handshake = new Handshake(options)
  handshake['e'] = { privateKey, publicKey: x25519PublicKey(privateKey) }
  return handshake
}
