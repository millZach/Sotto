import type { DesktopConnectStatus } from '../../shared/connect'
import { SOTTO_CONNECT_RELAY } from '../../shared/relayAddress'
import type { AppSettings } from '../../shared/settings'
import { startConnectListener } from '../connect/connectListener'
import type { ConnectKeyStore } from '../connect/keyStore'
import { relayOrigin } from '../connect/relayAddress'

type ListenerOptions = Parameters<typeof startConnectListener>[0]
type PhoneListenerHooks = Omit<ListenerOptions, 'key' | 'relayAddress' | 'onStatus' | 'webSocket' | 'phonesAdmitted'> & {
  hasPushes(): boolean
  forgetPushes(): Promise<void>
}

export interface DesktopConnectOptions {
  readonly keys: ConnectKeyStore
  readonly settings: () => Pick<AppSettings, 'connectEnabled' | 'connectRelayAddress'>
  readonly webSocket?: (url: string) => WebSocket
}

/** One relay attachment per computer. It shares phone access's pairings but never waits for Tailscale. */
export class DesktopConnect {
  private address: string | undefined
  private queue = Promise.resolve()
  private active: Awaited<ReturnType<typeof startConnectListener>> | undefined
  private current: DesktopConnectStatus = { state: 'off' }

  constructor(
    private readonly options: DesktopConnectOptions,
    private readonly phoneListenerHooks: PhoneListenerHooks,
    private readonly publish: () => void,
    private readonly log?: (event: 'connect-listener-start-failed') => void,
  ) {}

  get status(): DesktopConnectStatus { return this.current }
  get listener() { return this.active }

  settingsChanged(): void {
    const settings = this.options.settings()
    this.change(settings.connectEnabled ? settings.connectRelayAddress || SOTTO_CONNECT_RELAY : undefined, !settings.connectEnabled)
  }

  settled(): Promise<void> { return this.queue }
  close(): Promise<void> { this.change(undefined); return this.queue }

  private report(status: DesktopConnectStatus): void {
    // The client schedules its retry immediately after a refusal. Keep the reason until it tries again.
    if (status.state === 'retrying' && this.current.state === 'refused') return
    this.current = status
    this.publish()
  }

  private change(address: string | undefined, switchedOff = false): void {
    if (address === this.address && !(switchedOff && this.phoneListenerHooks.hasPushes())) return
    this.address = address
    // Finish closing the old attachment before opening another, even across a pending credential write.
    this.queue = this.queue.then(async () => {
      const previous = this.active
      this.active = undefined
      previous?.cancelLink()
      await previous?.close()
      // Quitting or changing relays leaves registrations alone. An explicit switch-off forgets them.
      if (switchedOff) await this.phoneListenerHooks.forgetPushes()
      if (address !== this.address) return
      if (address === undefined) return this.report({ state: 'off' })
      const key = await this.options.keys.ensure()
      if (address !== this.address) return
      const origin = relayOrigin(address)
      if (!origin) {
        this.report({ state: 'failed', reason: 'invalid-address' })
        return
      }
      this.active = await startConnectListener({
        ...this.phoneListenerHooks, key, relayAddress: origin,
        ...(this.options.webSocket ? { webSocket: this.options.webSocket } : {}),
        phonesAdmitted: () => this.address === address,
        onStatus: status => this.report(status),
      })
    }).catch(() => {
      this.report({ state: 'failed', reason: 'start-failed' })
      this.log?.('connect-listener-start-failed')
    })
  }
}
