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
  /** Tests stand in for the relay listener without opening sockets. */
  readonly startListener?: typeof startConnectListener
}

/** One relay attachment per computer. It shares phone access's pairings but never waits for Tailscale. */
export class DesktopConnect {
  private address: string | undefined
  private queue = Promise.resolve()
  private active: Awaited<ReturnType<typeof startConnectListener>> | undefined
  private current: DesktopConnectStatus = { state: 'off' }
  /** Monotonic transition counter so superseded starts and stale callbacks cannot take effect. */
  private generation = 0
  /** Generation that reported a refusal, scoping the refusal-over-retrying hold to one transition. */
  private refusalGeneration: number | undefined
  private closed = false

  constructor(
    private readonly options: DesktopConnectOptions,
    private readonly phoneListenerHooks: PhoneListenerHooks,
    private readonly publish: () => void,
    private readonly log?: (event: 'connect-listener-start-failed') => void,
  ) {}

  get status(): DesktopConnectStatus { return this.current }
  get listener() { return this.active }

  settingsChanged(): void {
    if (this.closed) return
    const settings = this.options.settings()
    this.change(settings.connectEnabled ? settings.connectRelayAddress || SOTTO_CONNECT_RELAY : undefined, !settings.connectEnabled)
  }

  settled(): Promise<void> { return this.queue }

  close(): Promise<void> {
    if (this.closed) return this.queue
    this.closed = true
    const generation = ++this.generation
    this.address = undefined
    this.queue = this.queue.then(async () => {
      await this.stopActive()
      if (this.current.state !== 'off') this.report({ state: 'off' }, generation)
    })
    return this.queue
  }

  private async stopActive(): Promise<void> {
    const previous = this.active
    this.active = undefined
    if (!previous) return
    previous.cancelLink()
    // The old attachment is already detached; a close error must not block switching relays, switching off or quitting.
    try { await previous.close() } catch { /* Best-effort teardown of the detached listener. */ }
  }

  private report(status: DesktopConnectStatus, generation: number): void {
    // The client schedules its retry immediately after a refusal. Keep the reason until it tries again.
    if (status.state === 'retrying' && this.current.state === 'refused' && this.refusalGeneration === generation) return
    if (status.state === 'connecting' && this.current.state === 'connecting') return
    this.current = status
    this.refusalGeneration = status.state === 'refused' ? generation : undefined
    this.publish()
  }

  private change(address: string | undefined, switchedOff = false): void {
    if (address === this.address && !(switchedOff && this.phoneListenerHooks.hasPushes())) return
    this.address = address
    const generation = ++this.generation
    const stale = (): boolean => generation !== this.generation
    const start = this.options.startListener ?? startConnectListener
    // Finish closing the old attachment before opening another, even across a pending credential write.
    this.queue = this.queue.then(async () => {
      await this.stopActive()
      // Quitting or changing relays leaves registrations alone. An explicit switch-off forgets them.
      if (switchedOff) await this.phoneListenerHooks.forgetPushes()
      if (stale()) return
      if (address === undefined) return this.report({ state: 'off' }, generation)
      const key = await this.options.keys.ensure()
      if (stale()) return
      const origin = relayOrigin(address)
      if (!origin) {
        this.report({ state: 'failed', reason: 'invalid-address' }, generation)
        return
      }
      this.report({ state: 'connecting' }, generation)
      let failed = false
      const listener = await start({
        ...this.phoneListenerHooks, key, relayAddress: origin,
        ...(this.options.webSocket ? { webSocket: this.options.webSocket } : {}),
        phonesAdmitted: () => !failed && !stale(),
        onStatus: status => { if (!failed && !stale()) this.report(status, generation) },
      }).catch((error: unknown) => {
        failed = true
        throw error
      })
      if (stale()) {
        listener.cancelLink()
        await listener.close()
        return
      }
      this.active = listener
    }).catch(() => {
      if (stale()) return
      if (address === undefined) {
        if (this.current.state !== 'off') this.report({ state: 'off' }, generation)
        return
      }
      this.report({ state: 'failed', reason: 'start-failed' }, generation)
      this.log?.('connect-listener-start-failed')
    })
  }
}
