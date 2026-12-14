import { createCipheriv, randomBytes } from 'node:crypto'
import { PROVIDER_LABELS, type AgentState, type AgentThread } from '../../shared/agents'
import { SOTTO_CONNECT_RELAY } from '../../shared/relayAddress'
import { watcherThreadVisible } from '../../shared/watcherVisibility'
import type { HostService } from '../agents/hostService'
import type { PairedClients, PushRegistration } from '../agents/pairing'
import { connectPublicKey, signPush, type ConnectKey } from './keys'

type AlertKind = 'question' | 'permission' | 'finished' | 'failed'
type Mark = 'finished' | 'failed' | 'other'
type Alert = { computer: string; threadId: string; title: string; body: string }
export type PushEvent = 'connect-push-sent' | 'connect-push-failed' | 'connect-limit'

/** Match the iPhone's ThreadWatch and ThreadState on the same host publications. A first list is a baseline. */
export class PhoneAlertWatch {
  private marks?: Map<string, Mark>
  private readonly seen = new Set<string>()

  observe(threads: readonly AgentThread[], emit: (thread: AgentThread, kind: AlertKind) => void): void {
    const before = this.marks
    this.marks = new Map()
    for (const thread of threads) {
      if (thread.owlet || !watcherThreadVisible(thread, false)) continue
      const done = !thread.requests.length && thread.compaction?.status !== 'running' && thread.status === 'idle' && !thread.backgroundWork?.length
      const mark = thread.status === 'error' ? 'failed' : thread.finishedUnread && done ? 'finished' : 'other'
      this.marks.set(thread.id, mark)
      let fresh
      for (const request of thread.requests) {
        const id = thread.id + '/' + request.id
        if (this.seen.has(id)) continue
        this.seen.add(id)
        fresh ??= request
      }
      if (!before) continue
      const previous = before.get(thread.id)
      if (fresh) emit(thread, fresh.kind)
      else if (previous && previous !== mark && mark !== 'other') emit(thread, mark)
    }
    if (this.seen.size > 1_000) {
      this.seen.clear()
      for (const thread of threads) for (const request of thread.requests) this.seen.add(thread.id + '/' + request.id)
    }
  }
}

/** The same short lines as the phone. A request's own words never enter a notification. */
function alertFor(thread: AgentThread, kind: AlertKind, computer: string): Alert {
  const agent = thread.providerId ? PROVIDER_LABELS[thread.providerId] : 'The agent'
  const action = kind === 'finished' ? 'finished' : kind === 'failed' ? 'stopped with an error'
    : kind === 'permission' ? 'is asking for permission' : 'is asking a question'
  const title = thread.title.trim() ? thread.title : 'A thread'
  return { computer, threadId: thread.id, title, body: `${agent} ${action} on ${computer}.` }
}

function seal(alert: Alert, counter: number, push: PushRegistration, handshakeKey: Buffer): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('chacha20-poly1305', Buffer.from(push.alertKey, 'base64url'), nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.concat([handshakeKey, Buffer.from(push.token, 'hex')]))
  const text = JSON.stringify({ ...alert, sentAt: Math.floor(Date.now() / 1000), counter })
  return Buffer.concat([nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

interface PushOptions {
  service: HostService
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
  const { handshakePublicKey } = connectPublicKey(key)
  const recent = new Map<string, number>()
  let unsubscribe: (() => void) | undefined
  let closed = false

  async function send(clientId: string, push: PushRegistration, alert: Alert): Promise<void> {
    const counter = await pairing.nextPushCounter(clientId, push)
    if (!counter || closed || !options.enabled() || options.connected(clientId)) return
    const sealed = seal(alert, counter, push, handshakePublicKey)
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

  function due(thread: AgentThread, kind: AlertKind): void {
    if (closed || !options.enabled() || service.watcherPhoneExclusions?.().threadIds.includes(thread.id)) return
    const now = Date.now()
    for (const [id, at] of recent) {
      if (at > now - 60_000) break
      recent.delete(id)
    }
    const alert = alertFor(thread, kind, options.name())
    const setting = kind === 'question' || kind === 'permission' ? 'needsYou' : kind
    for (const { clientId, push } of pairing.pushClients()) {
      if (!push[setting] || options.connected(clientId) || Number(push.grant.split('.')[0]) <= now / 1000) continue
      const id = JSON.stringify([clientId, alert.threadId, alert.title, alert.body])
      if (recent.has(id)) continue
      recent.set(id, now)
      void send(clientId, push, alert).catch(() => options.log?.('connect-push-failed'))
    }
  }

  function refresh(): void {
    if (closed || !pairing.pushClients().length) {
      unsubscribe?.()
      unsubscribe = undefined
      recent.clear()
    } else if (!unsubscribe) {
      const watch = new PhoneAlertWatch()
      const observe = (state: AgentState) => watch.observe(state.host.threads, due)
      const baseline = service.replyView?.() ?? service.view?.()
      if (baseline) observe(baseline)
      unsubscribe = service.subscribe(observe)
    }
  }
  refresh()
  return { refresh, close() { closed = true; refresh() } }
}
