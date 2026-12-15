import { AdminConnection, type PressConnection } from './adminConnection'
import { SshHostLauncher, type SshApproval, type SshHostConfiguration, type SshPrompt } from './sshLauncher'

/** A saved host as its admin connection signs in to it. */
export interface AdminHost {
  /** The saved host's ID. */
  readonly id: string
  readonly route: SshHostConfiguration
  /** The host's own ID, once this computer has met it: a host that answers with another one is refused. */
  readonly hostId?: string | undefined
  /** Forget's connection: a host that is not running has its boot unit taken away before the sign-in fails (ADR-0054). */
  readonly removeBoot?: boolean
}

/** What an admin connection's sign-in reports to the host's row, which shows it wherever the user is. */
export interface AdminSignInReport {
  /** True while the sign-in runs, false once it opened or failed. */
  readonly signingIn?: boolean
  /** SSH's question, or (null) none any more. */
  readonly prompt?: SshPrompt | null
  /** Tailscale's approval, or (null) none any more. */
  readonly approval?: SshApproval | null
}

export interface AdminConnectionsOptions {
  /** The launcher for one host's admin connection. */
  readonly launcher?: () => SshHostLauncher
  readonly report: (id: string, report: AdminSignInReport) => void
  /** The Node the host's launch script ran under, for the command that revokes this computer there by hand. */
  readonly node: (id: string, node: string) => void
  /** The host's system as its launch script named it, which names the archive a host update downloads (ADR-0077). */
  readonly system?: (id: string, system: string) => void
  /** A host whose ID is not the one saved: the error the press fails with. */
  readonly identityChanged: () => Error
  readonly idleMs?: number
}

/** What one active sign-in has put on the host's row, so stopping or finishing clears only its own. */
interface ActiveSignIn {
  asking?: string | undefined
  approval: boolean
}

/** One host's admin connection, the launcher it signs in with, its latest host details, and any sign-in under way. */
interface Entry {
  readonly connection: AdminConnection
  readonly launcher: SshHostLauncher
  host: AdminHost
  active?: ActiveSignIn | undefined
  live: boolean
}

/**
 * Each saved host's admin connection (ADR-0053), while one is open or opening. The row shows a sign-in's SSH question and
 * Tailscale approval, and the window's answer goes back to the sign-in that asked.
 */
export class AdminConnections {
  private readonly entries = new Map<string, Entry>()
  /** Closes still running by saved host ID, so another close or closeAll waits until teardown finishes. */
  private readonly closing = new Map<string, Promise<void>>()

  constructor(private readonly options: AdminConnectionsOptions) {}

  /** Runs one press over the host's admin connection, opening it when it is not open. */
  run<T>(host: AdminHost, press: (connection: PressConnection) => Promise<T>): Promise<T> { return this.entry(host).connection.run(press) }

  /** Runs one press over the host's admin connection only if it is open now. Undefined when it is not. */
  runIfOpen<T>(id: string, press: (connection: PressConnection) => Promise<T>): Promise<T | undefined> {
    return this.entries.get(id)?.connection.runIfOpen(press) ?? Promise.resolve(undefined)
  }

  /** Sends an answer to the sign-in that asked this question. False when no admin connection asked it. */
  answer(id: string, promptId: string, answer: string): boolean {
    const entry = this.entries.get(id)
    if (entry?.active?.asking !== promptId) return false
    entry.launcher.answerPrompt(promptId, answer)
    return true
  }

  /** Stops a host's sign-in under way. False when none was. */
  stopSigningIn(id: string): Promise<boolean> {
    const entry = this.entries.get(id)
    if (!entry) return Promise.resolve(false)
    this.clearSignIn(entry)
    return entry.connection.stopSigningIn()
  }

  /** Closes a host's admin connection, and any sign-in still under way. */
  async close(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (entry) {
      this.entries.delete(id)
      this.clearSignIn(entry)
      entry.live = false
      return this.trackClose(id, entry.connection.close())
    }
    await this.closing.get(id)
  }

  async closeAll(): Promise<void> {
    const ids = new Set([...this.entries.keys(), ...this.closing.keys()])
    await Promise.allSettled([...ids].map(id => this.close(id)))
  }

  private clearSignIn(entry: Entry): void {
    const active = entry.active
    if (!active) return
    entry.active = undefined
    if (!entry.live) return
    this.options.report(entry.host.id, {
      ...(active.asking ? { prompt: null } : {}),
      ...(active.approval ? { approval: null } : {}),
      signingIn: false,
    })
  }

  private trackClose(id: string, closing: Promise<void>): Promise<void> {
    const previous = this.closing.get(id)
    const settled = closing.catch(() => undefined)
    const combined = previous ? Promise.all([previous, settled]).then(() => undefined) : settled
    const tracked = combined.finally(() => { if (this.closing.get(id) === tracked) this.closing.delete(id) })
    this.closing.set(id, tracked)
    return tracked
  }

  private entry(host: AdminHost): Entry {
    const existing = this.entries.get(host.id)
    if (existing) {
      existing.host = host
      return existing
    }
    const launcher = this.options.launcher?.() ?? new SshHostLauncher()
    const entry: Entry = {
      connection: new AdminConnection({
        open: dropped => this.signIn(entry, dropped),
        close: () => launcher.disconnect(),
        ...(this.options.idleMs ? { idleMs: this.options.idleMs } : {}),
      }),
      launcher,
      host,
      live: true,
    }
    this.entries.set(host.id, entry)
    return entry
  }

  /** One sign-in: the launch finds the running host and starts none. What it asks reaches the row only while it is current. */
  private async signIn(entry: Entry, dropped: () => void) {
    const host = entry.host
    const active: ActiveSignIn = { approval: false }
    entry.active = active
    const isCurrent = (): boolean => entry.live && entry.active === active
    const report = (value: AdminSignInReport): void => { if (isCurrent()) this.options.report(host.id, value) }
    report({ signingIn: true })
    try {
      const connection = await entry.launcher.connect(host.route, {
        onPrompt: prompt => {
          if (!isCurrent()) return
          active.asking = prompt?.id
          report({ prompt })
        },
        onApproval: value => {
          if (!isCurrent()) return
          active.approval = value !== null
          report({ approval: value })
        },
        onDisconnected: dropped,
      }, { start: false, ...(host.removeBoot ? { removeBoot: true } : {}) })
      if (!isCurrent()) return connection
      if (host.hostId && connection.hostId !== host.hostId) { await connection.close(); throw this.options.identityChanged() }
      if (connection.node) this.options.node(host.id, connection.node)
      if (connection.system) this.options.system?.(host.id, connection.system)
      return connection
    } finally {
      if (entry.active === active) this.clearSignIn(entry)
    }
  }
}
