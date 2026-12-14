// @vitest-environment node
import { createDecipheriv } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PairedClients } from '../../../../src/main/agents/pairing'
import { connectPublicKey, makeConnectKey } from '../../../../src/main/connect/keys'
import { x25519KeyPair } from '../../../../src/main/connect/noise'
import { computerPushes, PhoneAlertWatch } from '../../../../src/main/connect/pushes'
import type { AgentState, AgentThread } from '../../../../src/shared/agents'
import { agentThread, threadsStateFixture } from '../../../fixtures/agentState'
import { pushRegistration } from '../../../fixtures/fakeConnectRelay'
import { OWNER_SCALE } from '../../../fixtures/ownerScale'
import { countedThreads, threadVisits } from '../../../fixtures/threadVisits'

async function fixture(threads: AgentThread[], computer: string) {
  const directory = await mkdtemp(join(tmpdir(), 'sotto-push-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const pairing = new PairedClients(directory)
  await pairing.load()
  const { clientId } = await pairing.redeem(pairing.issuePairingCode('connect').code, 'Phone', x25519KeyPair().publicKey.toString('base64url'))
  const clients = vi.spyOn(pairing, 'pushClients')
  const key = makeConnectKey()
  const state = threadsStateFixture({ host: { threads }, cloneOverrides: false })
  let observe: ((state: AgentState) => void) | undefined
  const pushes = computerPushes({
    pairing, key, name: () => computer, enabled: () => true, connected: () => false,
    service: { replyView: () => state, subscribe(listener) { observe = listener; return () => { observe = undefined } } },
  })
  onTestFinished(pushes.close)
  async function register(push: ReturnType<typeof pushRegistration> | null) {
    await pairing.setPush(clientId, push)
    pushes.refresh()
  }
  return { key, clients, publish: () => observe?.(state), register }
}

it('does no publication work without registrations and visits only current threads and requests regardless of history', async () => {
  const threads = Array.from({ length: OWNER_SCALE.threads }, (_, index) => agentThread({ id: String(index) }))
  const first = threads[0]!
  let requests = 0
  const open = { get id() { requests++; return 'open' }, kind: 'question' as const, text: '', options: [] }
  first.requests = [open]
  const { clients, publish, register } = await fixture(countedThreads(threads), 'Studio')
  function count() {
    const writes = vi.spyOn(Map.prototype, 'set')
    threadVisits.count = requests = 0
    threadVisits.on = true
    try {
      publish()
      return { visits: threadVisits.count, requests, mapWrites: writes.mock.calls.length, clientLists: clients.mock.calls.length }
    } finally { threadVisits.on = false; writes.mockRestore() }
  }
  const idle = { visits: 0, requests: 0, mapWrites: 0, clientLists: 0 }
  expect(count()).toEqual(idle)
  for (const history of [OWNER_SCALE.retirements / 4, OWNER_SCALE.retirements]) {
    // Seed the baseline, then retire all but one question. Reading any past message counts as an extra visit.
    first.requests = [open, ...Array.from({ length: history }, (_, i) => ({ ...open, id: String(i) }))]
    first.messages = countedThreads(Array.from({ length: history }, (_, i) => ({
      id: String(i), role: 'assistant' as const, text: '', createdAt: '2026-12-14T00:00:00Z',
    })))
    await register(pushRegistration())
    clients.mockClear()
    first.requests = [open]
    expect(count()).toEqual({ ...idle, visits: OWNER_SCALE.threads, requests: 1 })
    await register(null)
    expect(count()).toEqual(idle)
  }
})

it('shortens a long title before sealing so the whole Apple payload fits', async () => {
  const computer = '机'.repeat(63)
  const thread = agentThread({ id: '件'.repeat(512), title: '工事🚧'.repeat(128), providerId: 'codex' })
  const { key, publish, register } = await fixture([thread], computer)
  const push = pushRegistration()
  await register(push)
  const post = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  onTestFinished(() => post.mockRestore())
  thread.requests.push({ id: 'open', kind: 'question', text: '', options: [] })
  publish()
  await expect.poll(() => post.mock.calls.length).toBe(1)
  const { sealed } = JSON.parse(String(post.mock.calls[0]![1]?.body))
  const aps = { alert: { body: 'A thread on your computer needs a look.' }, 'mutable-content': 1 }
  expect(Buffer.byteLength(JSON.stringify({ aps, sealed }))).toBeLessThanOrEqual(4096)
  const bytes = Buffer.from(sealed, 'base64url')
  const cipher = createDecipheriv('chacha20-poly1305', Buffer.from(push.alertKey, 'base64url'), bytes.subarray(0, 12), { authTagLength: 16 })
  cipher.setAAD(Buffer.concat([connectPublicKey(key).handshakePublicKey, Buffer.from(push.token, 'hex')]))
  cipher.setAuthTag(bytes.subarray(-16))
  const alert = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString())
  expect(alert.computer).toBe(computer)
  expect(alert.title.endsWith('…') && thread.title.startsWith(alert.title.slice(0, -1))).toBe(true)
})

it('uses the phone’s alert transitions and treats the first list and repeated updates as already seen', () => {
  const watch = new PhoneAlertWatch()
  const alerts: string[] = []
  const thread: AgentThread = { id: 'thread', projectId: 'project', modelId: 'model', title: 'Workshop', status: 'idle', messages: [], requests: [] }
  function observe(change: Partial<AgentThread>) {
    watch.observe([{ ...thread, ...change }], (_, kind) => alerts.push(kind))
  }
  const question = { id: 'q', kind: 'question' as const, text: 'Question', options: [] }
  observe({ requests: [question] })
  observe({ requests: [question] })
  observe({ requests: [question, { ...question, kind: 'permission', id: 'p' }], status: 'error' })
  observe({ status: 'error' })
  observe({ finishedUnread: true, backgroundWork: [{ id: 'work', label: 'Build', type: 'workflow' }] })
  expect(alerts).toEqual(['permission'])
  observe({ finishedUnread: true })
  observe({ finishedUnread: true })
  observe({ status: 'error' })
  observe({ status: 'error' })
  expect(alerts).toEqual(['permission', 'finished', 'failed'])
})
