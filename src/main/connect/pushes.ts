import { createCipheriv, randomBytes } from 'node:crypto'
import { PROVIDER_LABELS, type AgentState, type AgentThread } from '../../shared/agents'
import { SOTTO_CONNECT_RELAY } from '../../shared/relayAddress'
import { watcherThreadVisible } from '../../shared/watcherVisibility'
import type { HostService } from '../agents/hostService'
import { grantExpiresAt, type PairedClients, type PushRegistration } from '../agents/pairing'
import { connectPublicKey, signPush, type ConnectKey } from './keys'

type AlertKind = 'question' | 'permission' | 'finished' | 'failed'
type AlertState = 'finished' | 'failed' | 'none'
type Alert = { computer: string; threadId: string; title: string; body: string }
export type PushEvent = 'connect-push-sent' | 'connect-push-failed' | 'connect-limit'

/** Match the iPhone's ThreadWatch and ThreadState on the same host publications. A first list is a baseline. */
export class PhoneAlertWatch {
  private readonly states = new Map<string, { publication: number; state: AlertState }>()
  private publication = 0
  private readonly seenRequests = new Map<string, Set<string>>()
  private seenCount = 0

  // Use the existing IDs directly. Joining them would allocate a string for every open request on every update.
  private rememberRequest(threadId: string, requestId: string): boolean {
    let seen = this.seenRequests.get(threadId)
    if (!seen) this.seenRequests.set(threadId, seen = new Set())
    if (seen.has(requestId)) return false
    seen.add(requestId)
    this.seenCount++
    return true
  }

  observe(threads: readonly AgentThread[], emit: (thread: AgentThread, kind: AlertKind) => void): void {
    const publication = ++this.publication
    let visible = 0
    for (const thread of threads) {
      if (thread.owlet || !watcherThreadVisible(thread, false)) continue
      visible++
      const requests = thread.requests
      const finishedUnread = thread.finishedUnread && !requests.length && thread.compaction?.status !== 'running' && thread.status === 'idle' && !thread.backgroundWork?.length
      const state = thread.status === 'error' ? 'failed' : finishedUnread ? 'finished' : 'none'
      const row = this.states.get(thread.id)
      const previous = row?.state
      if (row) {
        row.publication = publication
        row.state = state
      } else this.states.set(thread.id, { publication, state })
      let fresh
      for (const request of requests) {
        if (this.rememberRequest(thread.id, request.id)) fresh ??= request
      }
      if (publication === 1) continue
      if (fresh) emit(thread, fresh.kind)
      else if (previous && previous !== state && state !== 'none') emit(thread, state)
    }
    // Reuse the rows across publications. Only look for departures when a thread disappeared.
    if (visible < this.states.size) {
      for (const [id, row] of this.states) if (row.publication !== publication) this.states.delete(id)
    }
    if (this.seenCount > 1_000) {
      this.seenRequests.clear()
      this.seenCount = 0
      for (const thread of threads) for (const request of thread.requests) this.rememberRequest(thread.id, request.id)
    }
  }
}

/** The same short lines as the phone. A request's own words never enter a notification. */
const alerts: Record<AlertKind, { line: string; setting: 'needsYou' | 'finished' | 'failed' }> = {
  question: { line: 'is asking a question', setting: 'needsYou' },
  permission: { line: 'is asking for permission', setting: 'needsYou' },
  finished: { line: 'finished', setting: 'finished' },
  failed: { line: 'stopped with an error', setting: 'failed' },
}

function alertFor(thread: AgentThread, kind: AlertKind, computer: string): Alert {
  const agent = thread.providerId ? PROVIDER_LABELS[thread.providerId] : 'The agent'
  const title = thread.title.trim() ? thread.title : 'A thread'
  return { computer, threadId: thread.id, title, body: `${agent} ${alerts[kind].line} on ${computer}.` }
}

// Match the relay's Apple envelope. The rest holds base64url of the nonce, plaintext-sized ciphertext and tag.
const MAX_APNS_BYTES = 4096
const envelopeBytes = Buffer.byteLength(JSON.stringify({
  aps: { alert: { body: 'A thread on your computer needs a look.' }, 'mutable-content': 1 }, sealed: '',
}))
const MAX_ALERT_BYTES = Math.floor((MAX_APNS_BYTES - envelopeBytes) * 3 / 4) - 12 - 16

function alertText(alert: Alert, counter: number): string {
  const payload = { ...alert, sentAt: Math.floor(Date.now() / 1000), counter }
  const text = JSON.stringify(payload)
  if (Buffer.byteLength(text) <= MAX_ALERT_BYTES) return text

  // Count JSON escapes as well as UTF-8 bytes, stopping only between whole characters.
  let room = MAX_ALERT_BYTES - Buffer.byteLength(JSON.stringify({ ...payload, title: '…' }))
  if (room < 0) throw new Error('The alert cannot fit in a push.')
  let title = ''
  for (const character of alert.title) {
    room -= Buffer.byteLength(JSON.stringify(character)) - 2
    if (room < 0) break
    title += character
  }
  return JSON.stringify({ ...payload, title: title + '…' })
}

function seal(alert: Alert, counter: number, push: PushRegistration, handshakeKey: Buffer): string {
  const text = alertText(alert, counter)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('chacha20-poly1305', Buffer.from(push.alertKey, 'base64url'), nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.concat([handshakeKey, Buffer.from(push.token, 'hex')]))
  return Buffer.concat([nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

interface PushOptions {
  service: Pick<HostService, 'subscribe' | 'view' | 'replyView' | 'watcherPhoneExclusions'>
  pairing: PairedClients
  key: ConnectKey
  name(): string
  enabled(): boolean
  connected(clientId: string): boolean
  log?(event: PushEvent): void
}

/** One subscription for this computer, only while at least one phone has asked for pushed alerts. */
export function computerPushes(options: PushOptions) {
  const { service, pairing, key } = options
  let watching: {
    clients: ReturnType<PairedClients['pushClients']>
    handshakePublicKey: Buffer
    recent: Map<string, number>
    unsubscribe(): void
  } | undefined
  let closed = false

  async function send(clientId: string, push: PushRegistration, alert: Alert): Promise<void> {
    const counter = await pairing.nextPushCounter(clientId, push)
    if (!counter || !watching || !options.enabled() || options.connected(clientId)) return
    const sealed = seal(alert, counter, push, watching.handshakePublicKey)
    // Even a computer attached to its own relay sends pushes only through Sotto's relay.
    const response = await fetch(SOTTO_CONNECT_RELAY + '/v1/push', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signPush(key, push.token, push.grant, sealed)),
    })
    if (response.status === 410) {
      await pairing.setPush(clientId, null, push)
      refresh()
    }
    const limited = response.status === 429 || response.status === 413
    options.log?.(response.ok ? 'connect-push-sent' : limited ? 'connect-limit' : 'connect-push-failed')
  }

  function sendAlertToPhones(thread: AgentThread, kind: AlertKind): void {
    if (!watching || !options.enabled() || service.watcherPhoneExclusions?.().threadIds.includes(thread.id)) return
    const { recent, clients } = watching
    const now = Date.now()
    for (const [id, at] of recent) {
      if (at > now - 60_000) break
      recent.delete(id)
    }
    const alert = alertFor(thread, kind, options.name())
    for (const { clientId, push } of clients) {
      if (!push[alerts[kind].setting] || options.connected(clientId) || grantExpiresAt(push.grant) <= now) continue
      const id = JSON.stringify([clientId, alert.threadId, alert.title, alert.body])
      if (recent.has(id)) continue
      recent.set(id, now)
      void send(clientId, push, alert).catch(() => options.log?.('connect-push-failed'))
    }
  }

  function refresh(): void {
    if (closed || !pairing.hasPushes()) {
      watching?.unsubscribe()
      watching = undefined
      return
    }
    const clients = pairing.pushClients()
    if (watching) {
      watching.clients = clients
      return
    }
    const watch = new PhoneAlertWatch()
    const observe = (state: AgentState) => watch.observe(state.host.threads, sendAlertToPhones)
    const baseline = service.replyView?.() ?? service.view?.()
    if (baseline) observe(baseline)
    const { handshakePublicKey } = connectPublicKey(key)
    watching = { clients, handshakePublicKey, recent: new Map(), unsubscribe: service.subscribe(observe) }
  }
  refresh()
  return { refresh, close() { closed = true; refresh() } }
}
