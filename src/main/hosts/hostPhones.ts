import { t } from '@lingui/core/macro'
import { z } from 'zod'

import { phonesStateSchema, type HostPhonesCommand } from '../../shared/phones'
import type { DesktopConnectLink } from '../../shared/connect'
import type { HostPhonesView } from '../../shared/hosts'
import type { PressConnection } from './adminConnection'
import { HOST_ADMIN_COMMAND_TIMEOUT_MS, HostAdminRefused, hostAdminRequest } from './hostAdminRequest'
import { isTailscaleApprovalUrl } from './tailscaleApproval'

/**
 * Phones on a remote host (ADR-0050). Each connected host runs its own phone access, the desktop's own over its host
 * service, and this reads and changes it for the Hosts page's Phones dialog: through the host's administrative routes
 * on the port an SSH connection forwards, with the host's administrative token, which that connection's launch handed
 * back. The token stays with the connection: each request asks the connection for it, and nothing here keeps it. The
 * connection is the SSH connection the host is on, or its admin connection (ADR-0053). Every SSH command is a full
 * sign-in, so nothing here runs one, and only the dialog's reads and presses may open an admin connection.
 *
 * A host is read once when it connects, so its row can say whether phones reach it, and again every couple of seconds
 * while it is still setting up, or while the dialog is open, so a phone pairing or connecting shows up there. A read
 * nobody asked for goes only over a connection already open, so it never signs in. Nothing else is read for a host
 * nobody is looking at. What a host last said stays when it disconnects; the dialog says it cannot change anything then.
 */

/** A saved host, while it is connected. */
export interface HostPhonesLink {
  readonly id: string
  readonly name: string
  /** The host's own ID, which every answer must carry. */
  readonly hostId: string
  /** Which connect the host is on now: a new one is read afresh. */
  readonly generation: number
  /**
   * Runs one request over what a press goes over: the SSH connection the host is on, or its admin connection, opened for
   * the request when it is not open (ADR-0053). The connection stays open until the request ends.
   */
  press<T>(request: (connection: PressConnection) => Promise<T>): Promise<T>
  /** The same, over a connection already open, opening none: undefined when there is none. */
  pressIfOpen<T>(request: (connection: PressConnection) => Promise<T>): Promise<T | undefined>
}
export interface HostPhonesHosts {
  /** Every saved host connected now. */
  links(): HostPhonesLink[]
  subscribe(listener: () => void): () => void
}
export interface HostPhonesOptions {
  readonly hosts: HostPhonesHosts
  readonly connectAvailable?: boolean
  /** Opens Tailscale's page for turning Serve on, on this computer, on the user's press. */
  readonly openExternal: (url: string) => Promise<void>
  readonly fetch?: typeof fetch
  /** How often an open dialog reads its host again. */
  readonly pollMs?: number
  /** Stable event names only. */
  readonly log?: (event: 'host-phones-read-failed' | 'host-phones-command-failed') => void
}

/** What the host's phone access routes answer: its state, and a page to open or a sentence when there is one. */
export const hostPhonesAnswerSchema = z.object({
  v: z.literal(1), hostId: z.uuid(), state: phonesStateSchema,
  connectLink: z.object({ link: z.string().startsWith('sotto://connect#').max(2048), expiresAt: z.iso.datetime() }).nullish(),
  url: z.string().max(2100).optional(), error: z.string().max(1000).optional(),
})
type Answer = z.infer<typeof hostPhonesAnswerSchema>

/** A read can wait on nothing slow; a command can wait on Tailscale (HOST_ADMIN_COMMAND_TIMEOUT_MS). */
const READ_TIMEOUT_MS = 10_000
const POLL_MS = 2_000
/** An open dialog says so again well inside this, so a window that went away without closing it stops the reads. */
export const HOST_PHONES_WATCH_MS = 60_000


interface Entry {
  view: HostPhonesView
  /** The connect the view came from; a new one is read afresh. */
  generation?: number | undefined
  reading?: { generation: number; open: boolean; promise: Promise<void> } | undefined
  /** Until when an open dialog wants this host read again and again. */
  watchUntil: number
  timer?: ReturnType<typeof setInterval> | undefined
  startingTimer?: ReturnType<typeof setTimeout> | undefined
  /** Reads and commands go one at a time, so an older read cannot replace a command's answer. */
  pending: Promise<unknown>
  /** Queued and running commands keep the dialog busy, including while they wait behind a read. */
  pendingCommands: number
}

export class HostPhones {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<() => void>()
  private readonly off: () => void
  private closed = false

  constructor(private readonly options: HostPhonesOptions) {
    this.off = options.hosts.subscribe(() => this.sync())
    this.sync()
  }

  state(): HostPhonesView[] { return [...this.entries.values()].map(entry => entry.view) }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  /**
   * The dialog is open (true, said again every half minute while it stays open) or closed (false) for this host. While
   * it is open the host is read every couple of seconds; a watch not renewed in a minute ends by itself.
   */
  watch(id: string, watching: boolean): void {
    if (this.closed) return
    const entry = this.entry(id)
    entry.watchUntil = watching ? Date.now() + HOST_PHONES_WATCH_MS : 0
    if (!watching) { this.stopWatching(entry); return }
    this.clearStartingTimer(entry)
    if (entry.generation !== undefined) void this.read(id, true)
    if (entry.timer) return
    entry.timer = setInterval(() => {
      if (Date.now() > entry.watchUntil) this.stopWatching(entry)
      else if (entry.generation !== undefined) void this.read(id, true)
    }, this.options.pollMs ?? POLL_MS)
    entry.timer.unref?.()
  }

  private stopWatching(entry: Entry): void { if (entry.timer) clearInterval(entry.timer); entry.timer = undefined }
  private clearStartingTimer(entry: Entry): void { if (entry.startingTimer) clearTimeout(entry.startingTimer); entry.startingTimer = undefined }
  private notConnectedError(): Error { return new Error(t`This host is not connected, so its phone access cannot be changed. Nothing was changed. Connect it, then try again.`) }
  private reconnectedError(name: string): Error { return new Error(t`${name} reconnected before this could finish. Nothing was changed. Try again.`) }

  /** One press in the dialog. A refusal throws its sentence; the state the host answered with is shown either way. */
  async command(id: string, command: HostPhonesCommand): Promise<void> {
    await this.press(id, command)
  }

  connectLink(id: string, action: 'mint' | 'cancel'): Promise<DesktopConnectLink | null> {
    return this.press(id, { type: 'connect-link', action })
  }

  private async press(id: string, command: HostPhonesCommand | { type: 'connect-link'; action: 'mint' | 'cancel' }): Promise<DesktopConnectLink | null> {
    const entry = this.entries.get(id), link = this.link(id)
    if (this.closed || !entry || !link) throw this.notConnectedError()
    if (command.type === 'set-connect' || command.type === 'set-relay-address' || command.type === 'connect-link') {
      if (!this.options.connectAvailable) throw new Error(t`This computer doesn’t offer Sotto Connect. Nothing was changed. Open Sotto Owl and try again.`)
      if (!entry.view.state?.connectStatus) throw new Error(t`This host doesn’t offer Sotto Connect. Nothing was changed. Update the host to Sotto Owl and try again.`)
    }
    entry.pendingCommands++
    const run = entry.pending.then(async () => {
      if (this.closed || entry.generation === undefined) throw this.notConnectedError()
      if (entry.generation !== link.generation) throw this.reconnectedError(link.name)
      let answer: Answer
      try { answer = await link.press(connection => this.post(connection, link, 'phones-command', { command }, HOST_ADMIN_COMMAND_TIMEOUT_MS)) }
      catch (error) {
        if (!this.closed) this.options.log?.('host-phones-command-failed')
        throw new Error(this.failure(link.name, error), { cause: error })
      }
      if (this.closed) return null
      if (entry.generation === link.generation) {
        this.set(id, { state: answer.state, error: undefined, readAt: new Date().toISOString() })
        if (answer.state.phase !== 'starting') this.clearStartingTimer(entry)
      }
      if (answer.error) throw new Error(answer.error)
      if (command.type === 'open-serve-setup') {
        if (entry.generation !== link.generation) {
          throw entry.generation === undefined ? this.notConnectedError() : this.reconnectedError(link.name)
        }
        if (!answer.url || !isTailscaleApprovalUrl(answer.url)) throw new Error(t`Tailscale did not give a page to open. Open the Tailscale admin console to turn on Serve.`)
        await this.options.openExternal(answer.url)
      }
      // Return any minted link the host already created so PairPhoneDialog can display or withdraw it on close.
      return answer.connectLink ?? null
    }).finally(() => {
      entry.pendingCommands--
      this.set(id, { busy: entry.pendingCommands > 0 })
    })
    // Never retain the one-use link on the queue or in the state sent to every window.
    entry.pending = run.then(() => undefined, () => undefined)
    this.set(id, { busy: true })
    return run
  }

  close(): void {
    this.closed = true
    this.off()
    for (const entry of this.entries.values()) {
      this.stopWatching(entry)
      this.clearStartingTimer(entry)
    }
  }

  /** Follows the connected hosts: a new connection is read once, and a dropped one keeps what it last said. */
  private sync(): void {
    if (this.closed) return
    const links = this.options.hosts.links()
    for (const link of links) {
      const entry = this.entry(link.id)
      if (entry.generation === link.generation) continue
      this.clearStartingTimer(entry)
      entry.generation = link.generation
      void this.read(link.id, false)
    }
    for (const [id, entry] of this.entries) {
      if (links.some(link => link.id === id)) continue
      // Disconnected: keep what it last said, and the open dialog's watch, for when it connects again.
      this.clearStartingTimer(entry)
      entry.generation = undefined
    }
  }

  /** Reads a host's phone access. Only a read the dialog asked for (`open`) may open an admin connection for it. */
  private async read(id: string, open: boolean): Promise<void> {
    if (this.closed) return
    const entry = this.entries.get(id), link = this.link(id)
    if (!entry || !link) return
    // A dialog read (`open`) must never coalesce onto an in-flight passive read (`pressIfOpen`), which will not sign in.
    if (entry.reading?.generation === link.generation && (entry.reading.open || !open)) return entry.reading.promise
    const run = entry.pending.then(async () => {
      if (this.closed || entry.generation !== link.generation) return
      try {
        const request = (connection: PressConnection): Promise<Answer> => this.post(connection, link, 'phones', {}, READ_TIMEOUT_MS)
        const answer = open ? await link.press(request) : await link.pressIfOpen(request)
        if (this.closed || !answer || entry.generation !== link.generation) return
        this.set(id, { state: answer.state, error: undefined, readAt: new Date().toISOString() })
        this.clearStartingTimer(entry)
        // A host that has just started is still checking Tailscale: read it again until it says how that went, so the
        // row does not keep saying it is starting.
        if (answer.state.phase === 'starting' && !entry.timer) {
          entry.startingTimer = setTimeout(() => {
            entry.startingTimer = undefined
            if (!this.closed && entry.generation === link.generation) void this.read(id, false)
          }, this.options.pollMs ?? POLL_MS)
          entry.startingTimer.unref?.()
        }
      } catch (error) {
        if (this.closed || entry.generation !== link.generation) return
        this.options.log?.('host-phones-read-failed')
        this.set(id, { error: this.failure(link.name, error) })
      }
    }).finally(() => { if (entry.reading?.promise === run) entry.reading = undefined })
    entry.reading = { generation: link.generation, open, promise: run }
    entry.pending = run
    return run
  }

  /** One administrative request over a connection (see `hostAdminRequest`). */
  private post(connection: PressConnection, link: HostPhonesLink, route: 'phones' | 'phones-command', body: unknown, timeoutMs: number): Promise<Answer> {
    return hostAdminRequest(connection, route, body, hostPhonesAnswerSchema, link.hostId, timeoutMs, this.options.fetch ?? fetch)
  }

  private failure(name: string, error: unknown): string {
    if (error instanceof Error && error.name === 'TimeoutError') return t`${name} did not answer about phone access in time. Nothing was changed. Try again.`
    // The host answered, but not with phone access: it has no such route, or answered with something else.
    if (error instanceof HostAdminRefused && error.status !== 401) {
      return t`The host on ${name} can’t share phone access with this computer. Nothing was changed. Update the host on ${name} from the Threads page, then try again.`
    }
    return t`Phone access on ${name} could not be reached. Nothing was changed. Check that ${name} is connected, then try again.`
  }

  private link(id: string): HostPhonesLink | undefined { return this.options.hosts.links().find(link => link.id === id) }

  private entry(id: string): Entry {
    let entry = this.entries.get(id)
    if (!entry) { entry = { view: { id }, watchUntil: 0, pending: Promise.resolve(), pendingCommands: 0 }; this.entries.set(id, entry) }
    return entry
  }

  private set(id: string, patch: Partial<Omit<HostPhonesView, 'id'>>): void {
    if (this.closed) return
    const entry = this.entries.get(id)
    if (!entry) return
    const view: HostPhonesView = { ...entry.view, ...patch }
    for (const key of Object.keys(view) as (keyof HostPhonesView)[]) if (view[key] === undefined) delete view[key]
    entry.view = view
    for (const listener of this.listeners) listener()
  }
}
