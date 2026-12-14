import { randomBytes } from 'node:crypto'
import { z } from 'zod'

import type { HostHealth, HostSession } from '../../shared/hostProtocol'
import { pushRegistrationSchema, SESSION_LIFETIME_MS, type PairedClients } from '../agents/pairing'
import { connectPublicKey, relayIdOf, type ConnectKey } from './keys'
import { LINK_ID_LENGTH, writeConnectLink } from './link'
import { Handshake, isUsableX25519PublicKey, KEY_LENGTH, NoiseError } from './noise'
import { CONTROL_STREAM, mayDeflate, RecordError, RecordReader, RecordWriter, type ControlCall } from './records'

/** Message 1 only. Both ends hash its entire clear prefix as the Noise prologue (ADR-0224, decision 5). */
export const CONNECT_PATTERN = { IK: 0x01, IKpsk2: 0x02 } as const

export function readConnectFirstMessage(frame: Buffer) {
  const pairing = frame[0] === CONNECT_PATTERN.IKpsk2
  if (!pairing && frame[0] !== CONNECT_PATTERN.IK) throw new NoiseError('Unknown Connect handshake.')
  const length = pairing ? 1 + LINK_ID_LENGTH : 1
  if (frame.length < length) throw new NoiseError('The Connect link ID is incomplete.')
  const prologue = frame.subarray(0, length)
  return {
    pattern: pairing ? 'IKpsk2' as const : 'IK' as const,
    prologue, linkId: pairing ? prologue.subarray(1) : undefined, message: frame.subarray(length),
  }
}

const token = z.string().min(1).max(2048)
const control = z.discriminatedUnion('call', [
  z.object({ call: z.literal('health') }).strict(),
  z.object({ call: z.literal('pair'), code: z.string().min(1).max(32), name: z.string().min(1).max(256) }).strict(),
  z.object({ call: z.literal('session'), token }).strict(),
  z.object({ call: z.literal('revoke'), token }).strict(),
  z.object({ call: z.literal('push'), push: pushRegistrationSchema.nullable() }).strict(),
])

function readCall(message: Buffer, deflated: boolean) {
  let raw: unknown
  try { raw = JSON.parse(message.toString('utf8')) } catch { throw new RecordError('Unreadable Connect call.') }
  const parsed = control.safeParse(raw)
  if (!parsed.success) throw new RecordError('Unknown or incomplete Connect call.')
  if (deflated && !mayDeflate('phone', CONTROL_STREAM, parsed.data.call)) throw new RecordError('A Connect call carrying a secret was compressed.')
  return parsed.data
}

interface Computer {
  key: ConnectKey
  relayAddress: string
  pairing: PairedClients
  health(): HostHealth
  onPaired?(clientId: string): void
  onRevoked?(clientId: string): void
  onPushChanged?(): void
}

interface Phone {
  send(record: Buffer): void
  admit(clientId: string): void
  close?(): void
  onFrame(stream: number, text: string, session: HostSession): void
}

export interface ConnectSession {
  /** Deliver records in order. A rejection ends this phone's connection. */
  receive(record: Buffer): Promise<void>
  /** Pass { deflate: false } for a secret alongside text chosen by the peer. */
  sendFrame(stream: number, text: string, options?: { deflate?: boolean }): void
  close(): void
}

interface LiveLink {
  source: 'dialog' | 'terminal'
  linkId: Buffer
  secret: Buffer
  code: string
  expiresAt: string
  claimed: boolean
}

/** One computer, with one link across all its phone connections. Only the pairing survives a restart. */
export function connectSessions(computer: Computer) {
  const { pairing, key, relayAddress } = computer
  let live: LiveLink | undefined

  function spend(link: LiveLink): void {
    if (live !== link) return
    pairing.cancelPairingCode(link.code)
    live = undefined
  }

  function cancelLink(): void {
    if (live) spend(live)
  }

  function mintLink(source: LiveLink['source'] = 'dialog') {
    cancelLink()
    const { signingPublicKey, handshakePublicKey } = connectPublicKey(key)
    const { code, expiresAt } = pairing.issuePairingCode('connect')
    const linkId = randomBytes(LINK_ID_LENGTH), secret = randomBytes(KEY_LENGTH)
    live = { source, linkId, secret, code, expiresAt, claimed: false }
    const link = writeConnectLink({ relayAddress, relayId: relayIdOf(signingPublicKey), handshakeKey: handshakePublicKey, linkId, secret, code })
    return { link, expiresAt }
  }

  function claim(id: Buffer): LiveLink {
    if (!live || live.claimed || !live.linkId.equals(id) || Date.parse(live.expiresAt) <= Date.now()) {
      throw new NoiseError('This Connect link is not available. Make a new link on the computer.')
    }
    // Reserve before reading Noise message 1. A replay cannot claim or spend another connection's attempt.
    live.claimed = true
    return live
  }

  function open(phone: Phone): ConnectSession {
    let link: LiveLink | undefined
    let phoneKey: string
    let reader: RecordReader | undefined
    let writer: RecordWriter
    let session: HostSession | undefined
    let admitted = false
    let closed = false

    function handshake(frame: Buffer): void {
      const { pattern, prologue, linkId, message } = readConnectFirstMessage(frame)
      if (linkId) link = claim(linkId)
      const responder = new Handshake({
        pattern, prologue, initiator: false, staticPrivateKey: key.handshakePrivateKey,
        ...(link ? { psk: link.secret } : {}),
        authorize: remote => link ? isUsableX25519PublicKey(remote) : pairing.hasConnectKey(remote.toString('base64url')),
      })
      responder.readMessage(message)
      const reply = responder.writeMessage()
      const transport = responder.split()
      phoneKey = transport.remoteStaticKey.toString('base64url')
      reader = new RecordReader(transport.receive, 'phone')
      writer = new RecordWriter(transport.send, 'computer')
      phone.send(reply)
    }

    function answer(call: ControlCall, body: unknown, clientId?: string): void {
      if (closed) return
      if (!admitted && clientId) {
        admitted = true
        phone.admit(clientId)
      }
      const options = call === 'health' ? undefined : { deflate: false }
      for (const record of writer.write(CONTROL_STREAM, Buffer.from(JSON.stringify(body)), call, options)) phone.send(record)
    }

    async function handle(call: z.infer<typeof control>): Promise<void> {
      if (link) {
        if (link !== live || call.call !== 'pair' || call.code !== link.code) throw new NoiseError('This Connect link did not pair the phone.')
        // The first sealed call is the phone's proof of the PSK. Never redeem a code from another link.
        const paired = await pairing.redeem(link.code, call.name, phoneKey)
        spend(link)
        // Only dialog pairings join the phone list that grants answers at pairing and every restart (ADR-0050).
        if (link.source === 'dialog') computer.onPaired?.(paired.clientId)
        link = undefined
        answer('pair', { v: 1, hostId: computer.health().hostId, ...paired }, paired.clientId)
        return
      }
      if (call.call === 'pair') throw new NoiseError('Pairing needs a Connect link.')
      if (call.call === 'health') return answer('health', computer.health())
      if (call.call === 'push') {
        if (!session || pairing.verifySession(session.session) !== session.clientId) throw new NoiseError('This phone needs a session.')
        await pairing.setPush(session.clientId, call.push)
        computer.onPushChanged?.()
        return answer('push', { v: 1, hostId: session.hostId, enabled: call.push !== null })
      }
      const clientId = pairing.verifyToken(call.token)
      if (!clientId || !pairing.hasConnectKey(phoneKey, clientId)) throw new NoiseError('This phone is not paired with this computer.')
      const hostId = computer.health().hostId
      if (call.call === 'revoke') {
        const revoked = await pairing.revoke(clientId)
        answer('revoke', { v: 1, hostId, revoked })
        phone.close?.()
        computer.onRevoked?.(clientId)
        close()
        return
      }
      const now = Date.now()
      session = { v: 1, hostId, clientId, session: pairing.signSession(clientId, now), expiresAt: new Date(now + SESSION_LIFETIME_MS).toISOString() }
      answer('session', session, clientId)
    }

    async function receive(record: Buffer): Promise<void> {
      if (closed) throw new RecordError('This Connect connection has ended.')
      try {
        if (!reader) return handshake(record)
        const incoming = reader.read(record)
        if (!incoming) return
        const { stream, message, deflated } = incoming
        if (stream === CONTROL_STREAM) await handle(readCall(message, deflated))
        else {
          if (!session || pairing.verifySession(session.session) !== session.clientId) throw new NoiseError('This phone needs a session.')
          phone.onFrame(stream, message.toString('utf8'), session)
        }
      } catch (error) {
        close()
        throw error
      }
    }

    function sendFrame(stream: number, text: string, options?: { deflate?: boolean }): void {
      if (closed || !session) throw new RecordError('This phone has no open session.')
      for (const record of writer.write(stream, Buffer.from(text), undefined, options)) phone.send(record)
    }

    function close(): void {
      if (closed) return
      closed = true
      if (link) spend(link)
      try { reader?.finish() } catch { /* A partial message cannot be recovered here. Keep the original error. */ }
    }

    return { receive, sendFrame, close }
  }

  return { mintLink, cancelLink, open }
}
