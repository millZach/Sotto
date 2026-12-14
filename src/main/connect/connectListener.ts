import { startSocketServer, type PeerTransport, type SocketServerOptions } from '../../host/socketServer'
import { connectSessions } from './connectSession'
import { ConnectKeyError, INVALID_RELAY_ADDRESS } from './keys'
import { relayOrigin } from './relayAddress'
import { ConnectRelayClient, type ConnectRelayOptions } from './relayClient'

type ConnectListenerOptions = Pick<ConnectRelayOptions, 'key' | 'relayAddress' | 'onStatus' | 'webSocket'> &
  Pick<SocketServerOptions, 'service' | 'pairing' | 'mayAnswer' | 'onPaired' | 'onRevoked' | 'onPeersChanged' |
    'name' | 'about' | 'sottoVersion' | 'receipts' | 'pullRequestConfirmations'> & {
    /** The owner admits phones while phone access or Sotto Connect is on. */
    phonesAdmitted(): boolean
  }

/** One outbound relay attachment. Each phone has one Noise session and each socket stream its own host peer. */
export async function startConnectListener(options: ConnectListenerOptions) {
  const { key, relayAddress, onStatus, webSocket, phonesAdmitted, ...host } = options
  const origin = relayOrigin(relayAddress)
  if (!origin) throw new ConnectKeyError(INVALID_RELAY_ADDRESS)
  const server = await startSocketServer({
    ...host, admin: false, observationKey: 'connect-observations',
    connect: { port: Number(new URL(origin).port || 443), phonesAdmitted },
  })
  const sessions = connectSessions({
    key, relayAddress: origin, pairing: host.pairing,
    health() {
      const name = host.name?.()?.trim()
      return { ...server.descriptor, ...host.about?.(), status: 'ready', ...(name ? { name } : {}) }
    },
    onPaired: id => host.onPaired?.(id),
    onRevoked(id) { server.dropRevoked(); host.onRevoked?.(id) },
  })

  const phones = new Map<number, { receive(record: Buffer): void; close(): void }>()
  const relay = new ConnectRelayClient({
    key, relayAddress: origin, onStatus, ...(webSocket ? { webSocket } : {}),
    onPhoneOpened(connection) {
      if (!phonesAdmitted()) return relay.close(connection)
      const streams = new Map<number, (text: string) => void>()
      const ended = new Set<() => void>()
      let closed = false
      const session = sessions.open({
        send: record => relay.send(connection, record),
        admit: () => relay.admit(connection),
        close: () => relay.close(connection),
        onFrame(stream, text, auth) {
          let receive = streams.get(stream)
          if (!receive) {
            const frames: PeerTransport = {
              get isClosed() { return closed },
              onClose(listener) { ended.add(listener); return () => ended.delete(listener) },
              // Closing any peer ends all streams. The phone must open a new relay connection.
              close: () => relay.close(connection),
              send(value) { return this.sendText(JSON.stringify(value)) },
              sendText(message) {
                if (closed) return false
                session.sendFrame(stream, message)
                return true
              },
              // Records go straight to the relay. WebSocket heartbeats and drain events belong to the socket transport.
              setClientLiveness() {}, lastClose: undefined, backlogged: false, drained: () => Promise.resolve(),
            }
            const dispatch = server.openConnectStream(frames, auth.session)
            if (!dispatch) return relay.close(connection)
            streams.set(stream, dispatch)
            receive = dispatch
          }
          receive(text)
        },
      })
      // Keep records in wire order even while a pairing or revocation is being saved.
      let pending = Promise.resolve()
      phones.set(connection, {
        receive(record) {
          pending = pending.then(() => {
            if (closed) return
            if (!phonesAdmitted()) return relay.close(connection)
            return session.receive(record)
          }).catch(() => { if (!closed) relay.close(connection) })
        },
        close() {
          closed = true
          session.close()
          for (const end of ended) end()
        },
      })
    },
    onPhoneRecord(connection, record) { phones.get(connection)?.receive(record) },
    onPhoneClosed(connection) {
      phones.get(connection)?.close()
      phones.delete(connection)
    },
  })

  return {
    mintLink: sessions.mintLink,
    cancelLink: sessions.cancelLink,
    peers: server.peers,
    connectedClients: server.connectedClients,
    dropRevoked: server.dropRevoked,
    async close() { relay.stop(); await server.close() },
  }
}
