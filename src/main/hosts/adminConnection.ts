import { i18n } from '@lingui/core'
import { msg, t } from '@lingui/core/macro'
import type { SshHostConnection } from './sshLauncher'

/**
 * What a press that changes something on a host goes over (ADR-0053): the launch script's operations, and the host's
 * administrative routes on the port the connection forwards with the token its launch read. It is the host's SSH
 * connection while the socket is on it, and otherwise its admin connection.
 */
export type PressConnection = Pick<SshHostConnection, 'url' | 'hostId' | 'owned' | 'revokeClient' | 'hostAdminToken' | 'stopHost' | 'updateHost' | 'ensureDesktopAnswers' | 'bootStart' | 'boot'>

/** How long an admin connection stays open after its last press finishes. */
export const ADMIN_IDLE_MS = 60_000

/** The user stopped an admin connection's sign-in while it waited for them: nothing was sent to the host. */
export class SignInStopped extends Error {
  constructor() { super(t`Sotto stopped signing in to the host. Nothing was changed.`) }
}

export interface AdminConnectionOptions {
  /**
   * Signs in over SSH and finds the running host, starting none. `dropped` is called if that SSH connection ends by
   * itself. Its prompts and approval go wherever the caller shows them.
   */
  readonly open: (dropped: () => void) => Promise<SshHostConnection>
  /** Ends the SSH connection `open` made, or the sign-in still under way, and anything it still has open. */
  readonly close: () => Promise<void>
  readonly idleMs?: number
}

/** One open SSH connection, with the presses running on it now. */
interface Open { readonly connection: SshHostConnection; uses: number; timer?: ReturnType<typeof setTimeout> | undefined; dropped?: boolean }

/** Mutable flags for one sign-in attempt, shared by its callbacks and cancellation paths. */
interface OpeningState { started: boolean; stopped: boolean }

/** One sign-in under way, from waiting for an earlier close through opening the SSH connection. */
interface Opening { readonly promise: Promise<Open>; readonly state: OpeningState }

const CLOSED = msg`Sotto closed the connection to the host. Nothing was changed. Try again.`

/**
 * One saved host's admin connection (ADR-0053): opened by the first press that needs it, shared by every press while it
 * is open, and closed a minute after the last press finishes, taking the host's administrative token with it. A press
 * holds it for as long as the press runs, including any request it sends through the forward, so the Phones dialog's
 * reads every couple of seconds keep it open for as long as the dialog is open.
 */
export class AdminConnection {
  /** The sign-in under way, until it opens or fails. */
  private opening: Opening | undefined
  /** The close still running, so a new sign-in or another close waits for it to finish. */
  private closing: Promise<void> | undefined
  private current: Open | undefined
  private closed = false

  constructor(private readonly options: AdminConnectionOptions) {}

  /** Runs one press over the open connection, or a new one. A connect that fails is not kept, so the next press tries again. */
  async run<T>(press: (connection: PressConnection) => Promise<T>): Promise<T> {
    for (;;) {
      const open = await this.connect()
      if (open.dropped) continue
      return this.hold(open, press)
    }
  }

  /** Runs one press over the connection only if it is open now, opening none. Undefined when it is not. */
  async runIfOpen<T>(press: (connection: PressConnection) => Promise<T>): Promise<T | undefined> {
    return this.current ? this.hold(this.current, press) : undefined
  }

  /** Ends a sign-in still under way, before anything is sent: its press fails with `SignInStopped`. False when none was. */
  async stopSigningIn(): Promise<boolean> {
    const opening = this.opening
    if (!opening) return false
    opening.state.stopped = true
    this.opening = undefined
    await this.finishClose(opening.state.started)
    return true
  }

  /** Closes it now: the host was forgotten, edited or disconnected, or Sotto is quitting. Nothing opens it again. */
  async close(): Promise<void> {
    this.closed = true
    const had = this.opening?.state.started === true || this.current !== undefined
    if (this.current) this.end(this.current)
    this.opening = undefined
    await this.finishClose(had)
  }

  private cancelledError(state: OpeningState): Error {
    return state.stopped ? new SignInStopped() : new Error(i18n._(CLOSED))
  }

  private finishClose(shouldClose: boolean): Promise<void> {
    if (shouldClose) return this.queueClose()
    return this.closing ?? Promise.resolve()
  }

  private queueClose(): Promise<void> {
    const run = (this.closing ?? Promise.resolve()).then(() => this.options.close()).catch(() => undefined)
    const tracked = run.finally(() => { if (this.closing === tracked) this.closing = undefined })
    this.closing = tracked
    return tracked
  }

  private connect(): Promise<Open> {
    if (this.closed) return Promise.reject(new Error(i18n._(CLOSED)))
    if (this.current) return Promise.resolve(this.current)
    if (this.opening) return this.opening.promise
    let open: Open | undefined, gone = false
    // The SSH connection ended by itself: the next press opens another.
    const dropped = (): void => { gone = true; if (open) { open.dropped = true; this.end(open) } }
    const state: OpeningState = { started: false, stopped: false }
    const barrier = this.closing
    let attempt: Promise<SshHostConnection>
    if (barrier) {
      attempt = barrier.then(() => {
        if (this.opening !== opening || this.closed) {
          if (this.opening === opening) this.opening = undefined
          throw this.cancelledError(state)
        }
        state.started = true
        return this.options.open(dropped)
      })
    } else {
      state.started = true
      attempt = this.options.open(dropped)
    }
    const promise: Promise<Open> = attempt.then(connection => {
      if (this.opening !== opening || this.closed || gone) {
        if (this.opening === opening) this.opening = undefined
        void connection.close().catch(() => undefined)
        throw this.cancelledError(state)
      }
      this.opening = undefined
      open = this.current = { connection, uses: 0 }
      this.idle(open)
      return open
    }, (error: unknown) => {
      if (this.opening === opening) this.opening = undefined
      throw state.stopped ? new SignInStopped() : error
    })
    const opening: Opening = { promise, state }
    this.opening = opening
    return promise
  }

  /** Counts the whole press as a use of this connection, so no idle close lands inside it. */
  private async hold<T>(open: Open, press: (connection: PressConnection) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error(i18n._(CLOSED))
    open.uses++
    clearTimeout(open.timer); open.timer = undefined
    try { return await press(this.view(open)) }
    finally { open.uses--; this.idle(open) }
  }

  /** Closes the connection once no press has used it for the idle time. A connection already replaced is left alone. */
  private idle(open: Open): void {
    if (this.current !== open || open.uses > 0) return
    clearTimeout(open.timer)
    open.timer = setTimeout(() => {
      if (this.current !== open || open.uses > 0) return
      this.end(open)
      void this.queueClose()
    }, this.options.idleMs ?? ADMIN_IDLE_MS)
    open.timer.unref?.()
  }

  /** Forgets the connection, so the next press opens another. */
  private end(open: Open): void {
    clearTimeout(open.timer); open.timer = undefined
    if (this.current === open) this.current = undefined
  }

  /** The connection as a press sees it. Stop host ends the SSH connection it ran on, so the next press opens another. */
  private view(open: Open): PressConnection {
    const connection = open.connection
    return {
      url: connection.url, hostId: connection.hostId, owned: connection.owned, ...(connection.bootStart ? { bootStart: connection.bootStart } : {}),
      revokeClient: clientId => connection.revokeClient(clientId),
      ensureDesktopAnswers: (clientId, desktopHostId) => connection.ensureDesktopAnswers(clientId, desktopHostId),
      hostAdminToken: () => connection.hostAdminToken(),
      stopHost: async () => { try { return await connection.stopHost() } finally { this.end(open) } },
      updateHost: (operation, options) => connection.updateHost(operation, options),
      boot: operation => connection.boot(operation),
    }
  }
}
