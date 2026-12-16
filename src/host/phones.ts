import type { HostService } from '../main/agents/hostService'
import type { PairedClients } from '../main/agents/pairing'
import type { SecureSettings } from '../main/agents/secureSettings'
import type { DesktopConnectOptions } from '../main/phones/desktopConnect'
import { PhoneAccess, type PhoneAccessEvent, type PhoneAccessOptions, type PhoneAccessPolicy, type PhoneAccessTailscale } from '../main/phones/phoneAccess'
import { TailscaleCli } from '../main/phones/tailscale'
import type { AppSettings } from '../shared/settings'
import type { HostPhoneAccessSummary } from '../shared/hostProtocol'
import type { HostAdminPhonesCommand, PhonesState } from '../shared/phones'
import { relayOrigin } from '../shared/relayAddress'
import type { DesktopClients } from './desktopClients'
import type { HostPhonesAdministration, HostPhonesAnswer, HostTailnetAnswer } from './socketServer'

/**
 * A headless host's phone access (ADR-0050): the desktop's own phone access, run here over this host's service and
 * its one pairing store, so the iPhone reaches this host's threads through Tailscale Serve on this machine. The
 * `phoneAccess` setting lives in this host's settings, so the host puts Serve back each time it starts, on the
 * loopback port it remembers while that port is free and on another when something else holds it, and takes it away
 * when it stops. Either way Serve stays on the same Serve port, so phones keep the host's address.
 *
 * Its listener is the host's tailnet listener, which carries paired desktops' tailnet connections too (ADR-0053). The
 * host's own `tailnetConnections` setting keeps it, and Serve, up for them with phone access off. The launch script
 * records which clients are desktops; the host turns the setting off itself once the last of them is revoked, so Forget
 * leaves no Serve setting behind for desktops.
 *
 * Nothing here has a page. The desktop that reaches this host over SSH reads and changes it on the administrative
 * routes, and opens Tailscale's consent page, when there is one, on its own computer.
 */
export interface HostPhoneAccessOptions {
  readonly directory: string
  readonly service: HostService
  readonly pairing: PairedClients
  readonly policy?: PhoneAccessPolicy | undefined
  readonly settings: Pick<SecureSettings, 'update'>
  readonly startup: Pick<AppSettings, 'phoneAccess' | 'phoneAccessName' | 'tailnetConnections' | 'connectEnabled' | 'connectRelayAddress'>
  readonly connect?: Omit<DesktopConnectOptions, 'settings'>
  /** The clients the launch script recorded as desktops. */
  readonly desktops: DesktopClients
  /** What the tailnet listener takes for desktops besides: provider sign-in, client updates, the shared receipts, and what health says. */
  readonly listener?: Omit<NonNullable<PhoneAccessOptions['listener']>, 'desktops' | 'phoneAccess' | 'onRevoked'> | undefined
  /** Told when a client was revoked on either listener, before anything else is done about it. */
  readonly onClientRevoked?: ((clientId: string) => void) | undefined
  /** Tests and end-to-end runs stand in for this machine's Tailscale. */
  readonly tailscale?: PhoneAccessTailscale | undefined
  readonly log?: ((event: PhoneAccessEvent | 'phone-access-setting-failed' | 'tailnet-connections-setting-failed' | 'tailnet-connections-off-failed') => void) | undefined
}

export interface HostPhoneAccess {
  readonly administration: HostPhonesAdministration
  /** The tailnet address, `https://<MagicDNS name>:<port>`, while Serve carries the tailnet listener, and nothing otherwise. */
  address(): string | undefined
  /** Phone access in the words the desktop's row uses, for a desktop's hello. */
  summary(): HostPhoneAccessSummary
  /** How many paired clients hold an open socket on the tailnet listener. */
  peers(): number
  /** Whether a desktop on the tailnet listener wants the host's next prompts now (ADR-0173). */
  nextPromptsWanted(): boolean
  /** Told the tailnet address whenever phone access or the listener changed, so the host can record a new one. */
  subscribe(listener: (address: string | undefined) => void): () => void
  /** Told after a client was revoked on either listener: a desktop leaves the record, and the last one turns `tailnetConnections` off. */
  revoked(clientId: string): void
  /** Whether this client paired as a phone, whose answers only Remove takes away. */
  isPhone(clientId: string): boolean
  close(): Promise<void>
}

const NO_PAGE = 'Tailscale did not give a page to open. Open the Tailscale admin console to turn on Serve.'
/** For the first 5 minutes after a host starts, its phone access looks again at a Tailscale that is missing or a Serve that failed. */
export const HOST_START_RETRY_WINDOW_MS = 5 * 60_000
const NOT_SAVED = 'Phone access could not be saved on this host. Nothing was changed. Try again.'
export const CONNECT_NOT_OFFERED = 'This host does not offer Sotto Connect.'
const ALWAYS_ANSWERS = 'A paired phone can always answer now. To stop a phone answering, remove it. Nothing was changed.'
const TAILNET_NOT_SAVED = 'Tailnet connections could not be saved on this host. Nothing was changed. Try again.'
const HOST_STOPPING = 'This host is stopping. Nothing was changed. Try again once it is running.'
const CONNECT_PRINT_STOPPING = 'This host is stopping. Sotto Connect was turned on; print a link once it is running.'

/** The tailnet address in a phone access state: there only while Serve carries the listener. */
const tailnetAddress = (state: Pick<PhonesState, 'phase' | 'address'>): string | undefined => state.phase === 'on' && state.address ? state.address : undefined

/** A phone access state in the row's words: off, starting, on with its paired phones, or that it needs the owner. */
export function phoneAccessSummary(state: Pick<PhonesState, 'enabled' | 'phase'> & { readonly phones: number }): HostPhoneAccessSummary {
  const { phones } = state
  if (!state.enabled) return { status: 'off', phones }
  if (state.phase === 'failed' || state.phase === 'cleanup-failed') return { status: 'needs-you', phones }
  if (state.phase === 'starting') return { status: 'starting', phones }
  return { status: state.phase === 'on' ? 'on' : 'off', phones }
}

export function startHostPhoneAccess(options: HostPhoneAccessOptions): HostPhoneAccess {
  let current = { phoneAccess: options.startup.phoneAccess, phoneAccessName: options.startup.phoneAccessName, tailnetConnections: options.startup.tailnetConnections }
  let connectSettings = options.connect
    ? { connectEnabled: options.startup.connectEnabled, connectRelayAddress: options.startup.connectRelayAddress }
    : undefined
  let closed = false
  let closing: Promise<void> | undefined
  const access: PhoneAccess = new PhoneAccess({
    directory: options.directory, service: options.service, pairing: options.pairing,
    tailscale: options.tailscale ?? new TailscaleCli(),
    settings: () => current, policy: options.policy,
    ...(options.connect ? { connect: { ...options.connect, settings: () => connectSettings! } } : {}),
    // A host has no browser. The desktop asks for the page with `open-serve-setup` and opens it itself.
    openExternal: async () => { throw new Error(NO_PAGE) },
    // A host its boot unit started may come up before tailscaled, which a user unit cannot wait for (ADR-0054).
    startRetryWindowMs: HOST_START_RETRY_WINDOW_MS,
    listener: { ...options.listener, desktops: options.desktops, phoneAccess: (): HostPhoneAccessSummary => phoneAccessSummary(access.brief()), onRevoked: clientId => revoked(clientId) },
    ...(options.log ? { log: options.log } : {}),
  })
  // Tailscale's checks take seconds, so they run beside the host's start rather than in front of it.
  const started = access.start().catch(() => options.log?.('phone-access-start-failed'))
  /** Serializes settings writes and desktop revocations behind startup in exact arrival order. */
  let mutations: Promise<void> = started
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = mutations.then(operation, operation)
    mutations = next.then(() => undefined, () => undefined)
    return next
  }
  const stopping = (): HostPhonesAnswer => ({ state: access.get(), error: HOST_STOPPING })
  /** Persists a settings patch inside `mutate`, updates in-memory state, and notifies its owner unless stopping. */
  async function persist(patch: Partial<AppSettings>, apply: () => void, notify: () => void, onError: () => string): Promise<string | undefined> {
    try { await options.settings.update(patch) }
    catch { return onError() }
    apply()
    if (!closed) notify()
    return undefined
  }
  const persistTailnet = (enabled: boolean): Promise<string | undefined> =>
    current.tailnetConnections === enabled
      ? Promise.resolve(undefined)
      : persist(
          { tailnetConnections: enabled },
          () => { current = { ...current, tailnetConnections: enabled } },
          () => access.settingsChanged(),
          () => { options.log?.('tailnet-connections-setting-failed'); return TAILNET_NOT_SAVED },
        )
  const revoked = (clientId: string): void => {
    // Runs even while stopping so an already-committed pairing revocation still clears desktop account copies (ADR-0205).
    options.onClientRevoked?.(clientId)
    if (closed) return
    void mutate(async () => {
      try {
        const left = await options.desktops.remove(clientId)
        // Only a desktop's revocation counts, and a record that cannot be read says nothing about who is left: either way
        // the setting stays as the owner set it.
        if (!left || !current.tailnetConnections) return
        if (options.pairing.list().some(client => left.has(client.clientId))) return
        if (await persistTailnet(false)) options.log?.('tailnet-connections-off-failed')
      } catch {
        options.log?.('tailnet-connections-off-failed')
      }
    })
  }
  const command = async (request: HostAdminPhonesCommand): Promise<HostPhonesAnswer> => {
    if (closed) return stopping()
    if (request.type === 'set-connect' || request.type === 'set-relay-address' || request.type === 'connect-link') {
      const connect = access.connect
      if (!connect || !connectSettings) return { state: access.get(), error: CONNECT_NOT_OFFERED }
      if (request.type === 'set-relay-address' && request.address && !relayOrigin(request.address)) {
        return { state: access.get(), error: 'Enter the https:// address of your Connect relay. Nothing was changed.' }
      }
      const writes = request.type !== 'connect-link' || request.action === 'print'
      const error = await mutate(async () => {
        if (closed) return HOST_STOPPING
        if (!writes) return undefined
        const patch = request.type === 'set-relay-address'
          ? { connectRelayAddress: request.address }
          : { connectEnabled: request.type === 'connect-link' || request.enabled }
        return persist(
          patch,
          () => { if (connectSettings) connectSettings = { ...connectSettings, ...patch } },
          () => connect.settingsChanged(),
          () => 'Sotto Connect could not be saved on this host. Nothing was changed. Try again.',
        )
      })
      if (error) return { state: access.get(), error }
      await connect.settled()
      if (request.type !== 'connect-link') return { state: access.get() }
      if (closed) return writes ? { state: access.get(), connectLink: null, error: CONNECT_PRINT_STOPPING } : stopping()
      if (request.action === 'cancel') {
        connect.listener?.cancelLink()
        return { state: access.get() }
      }
      const connectLink = connect.listener?.mintLink(request.action === 'print' ? 'terminal' : 'dialog') ?? null
      return { state: access.get(), connectLink }
    }
    if (request.type === 'set-enabled') {
      const error = await mutate(async () => {
        if (closed) return HOST_STOPPING
        return persist(
          { phoneAccess: request.enabled },
          () => { current = { ...current, phoneAccess: request.enabled } },
          () => access.settingsChanged(),
          () => { options.log?.('phone-access-setting-failed'); return NOT_SAVED },
        )
      })
      return error ? { state: access.get(), error } : { state: access.get() }
    }
    await started
    if (closed) return stopping()
    if (request.type === 'open-serve-setup') {
      const url = access.serveSetupUrl()
      return url ? { state: access.get(), url } : { state: access.get(), error: NO_PAGE }
    }
    // Only a desktop from before pairing granted answers sends this (see `hostAdminPhonesCommandSchema`).
    if (request.type === 'set-can-answer') return request.allowed ? { state: access.get() } : { state: access.get(), error: ALWAYS_ANSWERS }
    // Each refusal is a sentence written for the owner: that a phone is gone, that a code needs phone access on.
    try { return { state: await access.command(request) } }
    catch (error) { return { state: access.get(), error: error instanceof Error ? error.message : 'Phone access could not be changed. Nothing was changed. Try again.' } }
  }
  /** Turns tailnet connections on or off and waits for Serve to follow, so the answer says how it came out. */
  async function setTailnet(enabled: boolean): Promise<HostTailnetAnswer> {
    if (closed) return { enabled: current.tailnetConnections, state: access.get(), error: HOST_STOPPING }
    const error = await mutate(async () => {
      if (closed) return HOST_STOPPING
      return persistTailnet(enabled)
    })
    if (error) return { enabled: current.tailnetConnections, state: access.get(), error }
    await access.settled()
    return { enabled: current.tailnetConnections, state: access.get() }
  }
  const tailnet = async (request: { readonly enabled?: boolean | undefined }): Promise<HostTailnetAnswer> => {
    if (request.enabled !== undefined) return setTailnet(request.enabled)
    // A revocation or toggle still settling is part of what the setting is now.
    await mutations
    await access.settled()
    return { enabled: current.tailnetConnections, state: access.get() }
  }
  const close = (): Promise<void> => {
    closing ??= (async () => {
      closed = true
      await mutations
      await access.close()
    })()
    return closing
  }
  return {
    administration: { get: () => access.get(), command, tailnet },
    // Health reads these on every request, unmetered, so they skip the per-phone policy lookups `get()` makes.
    address: () => tailnetAddress(access.brief()),
    summary: () => phoneAccessSummary(access.brief()),
    peers: () => access.peers(),
    nextPromptsWanted: () => access.nextPromptsWanted(),
    subscribe: listener => access.watch(brief => listener(tailnetAddress(brief))),
    revoked,
    isPhone: clientId => access.isPhone(clientId),
    close,
  }
}
