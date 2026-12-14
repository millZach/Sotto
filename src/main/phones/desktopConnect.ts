import type { AppSettings } from '../../shared/settings'
import { startConnectListener } from '../connect/connectListener'
import type { ConnectKeyStore } from '../connect/keyStore'
import { INVALID_RELAY_ADDRESS } from '../connect/keys'
import { relayOrigin } from '../connect/relayAddress'
import type { ConnectRelayStatus } from '../connect/relayClient'

type ListenerOptions = Parameters<typeof startConnectListener>[0]
type PhoneHost = Omit<ListenerOptions, 'key' | 'relayAddress' | 'onStatus' | 'webSocket' | 'phonesAdmitted'>
type Status = ConnectRelayStatus | { state: 'off' } | { state: 'failed'; message: string }

export interface DesktopConnectOptions {
  readonly keys: ConnectKeyStore
  readonly settings: () => Pick<AppSettings, 'connectEnabled' | 'connectRelayAddress'>
  readonly webSocket?: (url: string) => WebSocket
}

/** The desktop's one relay attachment. It shares phone access's pairings but never waits for Tailscale. */
export class DesktopConnect {
  private address: string | undefined
  private queue = Promise.resolve()
  private active: Awaited<ReturnType<typeof startConnectListener>> | undefined
  private current: Status = { state: 'off' }

  constructor(private readonly options: DesktopConnectOptions, private readonly host: PhoneHost) {}

  get status(): Status { return this.current }
  get listener() { return this.active }

  settingsChanged(): void {
    const settings = this.options.settings()
    this.change(settings.connectEnabled ? settings.connectRelayAddress : undefined)
  }

  settled(): Promise<void> { return this.queue }
  close(): Promise<void> { this.change(undefined); return this.queue }

  private change(address: string | undefined): void {
    if (address === this.address) return
    this.address = address
    // Finish closing the old attachment before opening another, even across a pending credential write.
    this.queue = this.queue.then(async () => {
      const previous = this.active
      this.active = undefined
      await previous?.close()
      this.current = { state: 'off' }
      if (address === undefined || address !== this.address) return
      const key = await this.options.keys.ensure()
      if (address !== this.address) return
      const origin = relayOrigin(address)
      if (!origin) {
        this.current = { state: 'failed', message: INVALID_RELAY_ADDRESS }
        return
      }
      this.active = await startConnectListener({
        ...this.host, key, relayAddress: origin,
        ...(this.options.webSocket ? { webSocket: this.options.webSocket } : {}),
        phonesAdmitted: () => this.address === address,
        onStatus: status => { this.current = status },
      })
    }).catch(() => { this.current = { state: 'failed', message: 'Sotto could not start the Connect listener.' } })
  }
}
