// @vitest-environment node
// End-to-end provider switching to and from Antigravity over the real AntigravityAcpHost (fakeAntigravityAgent.mjs),
// ConfiguredProviderHost, WorkspaceHost, AgentControl and ContinueService.
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ContinueService } from '../../src/main/agents/continueThread'
import type { AgentHostCommand, AgentHostResult, ThreadHostEvent } from '../../src/main/agents/host'
import { ConfiguredProviderHost } from '../../src/main/agents/providerSwitch'
import { SottoThreadHost, ThreadRegistry } from '../../src/main/agents/threads'
import { WorkspaceHost } from '../../src/main/agents/workspace'
import type { AgentMessage, AgentThread, ProviderId } from '../../src/shared/agents'
import { hostEntityKey } from '../../src/shared/clientIdentity'
import { CONTINUE_HANDOVER_CLOSE } from '../../src/shared/continueThread'
import { HANDOVER_LEAD } from '../../src/shared/handover'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { antigravityFixture } from '../fixtures/fakeAntigravityFixture'
import { FakeProviderHost } from '../fixtures/fakeProviderHost'

/** Event-sourced FakeProviderHost so it matches real adapters alongside AntigravityAcpHost in WorkspaceHost. */
class EventFakeProviderHost extends FakeProviderHost {
  private readonly eventListeners = new Set<(event: ThreadHostEvent) => void>()
  subscribeEvents(listener: (event: ThreadHostEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => { this.eventListeners.delete(listener) }
  }
  emitMessage(threadId: string, message: AgentMessage): void {
    const event: ThreadHostEvent = { threadId, event: { kind: 'message-added', at: message.createdAt, message } }
    for (const listener of this.eventListeners) listener(event)
  }
  override async execute(command: AgentHostCommand): Promise<AgentHostResult> {
    const result = await super.execute(command)
    if (command.type === 'send') {
      const thread = this.state.threads.find(item => item.id === command.threadId)
      const added = thread?.messages.find(message => message.id === command.messageId)
      if (added) this.emitMessage(command.threadId, added)
    }
    return result
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'sotto-agy-switch-'))
  const agy = await antigravityFixture()
  const claudeDir = join(root, 'claude')
  const codexDir = join(root, 'codex')
  const agyProjectDir = join(root, 'repo')
  await Promise.all([mkdir(claudeDir, { recursive: true }), mkdir(codexDir, { recursive: true }), mkdir(agyProjectDir, { recursive: true })])

  const claude = new EventFakeProviderHost()
  claude.state.projects[0]!.path = claudeDir
  claude.state.models[0]!.reasoningEfforts = ['low', 'high']
  claude.state.models[0]!.defaultReasoningEffort = 'low'
  // Claude model omits `auto` so switching an unstarted Antigravity thread on `auto` verifies mode cleanup.
  claude.state.models[0]!.runtimeModes = ['approval-required', 'auto-accept-edits', 'full-access']
  claude.state.capabilities.configureThread = true

  const codex = new EventFakeProviderHost()
  codex.state.projects[0]!.path = codexDir
  codex.state.models[0]!.reasoningEfforts = ['low', 'high']
  codex.state.models[0]!.defaultReasoningEffort = 'high'
  codex.state.models[0]!.runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
  codex.state.capabilities.configureThread = true

  const registry = new ThreadRegistry(root)
  const native = new ConfiguredProviderHost({
    directory: root,
    provider: () => 'antigravity',
    enabledProviders: () => ['antigravity', 'claude', 'codex'],
    threadProvider: id => registry.byThread(id)?.provider,
    hosts: {
      antigravity: new SottoThreadHost('antigravity', agy.host, registry),
      claude: new SottoThreadHost('claude', claude, registry),
      codex: new SottoThreadHost('codex', codex, registry),
      grok: new FakeProviderHost(),
      devin: new FakeProviderHost(),
      muse: new FakeProviderHost(),
      opencode: new FakeProviderHost(),
      cursor: new FakeProviderHost(),
      deepseek: new FakeProviderHost(),
      hermes: new FakeProviderHost(),
    },
  })
  const workspace = new WorkspaceHost(native, root, { historyEnabled: () => true, watcherEnabled: false })
  await workspace.initialize()
  const f = await agentControlFixture({
    directory: root,
    host: workspace,
    credentialOptions: { mode: 'unavailable' },
    control: { historyEnabled: () => true, watcherEnabled: false },
  })
  const service = new ContinueService({ control: f.control, host: workspace })
  cleanups.push(async () => {
    service.close()
    f.control.dispose()
    await f.control.closed()
    workspace.disconnect()
    await workspace.privacyChanged()
    await registry.flush()
    workspace.dispose()
    await agy.cleanup()
    if (dirname(resolve(root)) === resolve(tmpdir()) && root.includes('sotto-agy-switch-')) {
      await rm(root, { recursive: true, force: true })
    }
  })

  await f.control.start()
  for (const provider of ['antigravity', 'claude', 'codex'] as const) {
    const connected = await f.control.commandShell({ type: 'connect', provider })
    expect(connected.error).toBeNull()
  }
  const createdProject = await f.control.commandShell({ type: 'create-project', provider: 'antigravity', title: 'Repo', path: agyProjectDir, useExisting: true })
  expect(createdProject.error).toBeNull()
  const projectId = f.control.shell().host.projects.find(item => item.path === agyProjectDir)!.id

  const model = (provider: ProviderId) => f.control.shell().host.models.find(item => item.providerId === provider)!
  const thread = (id: string): AgentThread | undefined => f.control.shell().host.threads.find(item => item.id === id)
  const sends = (adapter: EventFakeProviderHost) => adapter.commands.filter((command): command is Extract<AgentHostCommand, { type: 'send' }> => command.type === 'send')
  const finishAntigravityTurn = async (threadId: string, reply: string) => {
    const sessionId = registry.byThread(threadId)!.sessionId
    await agy.driver.completeTurn(sessionId, reply)
    await expect.poll(async () => thread(threadId)?.status).toBe('idle')
  }
  const finishFakeTurn = async (adapter: EventFakeProviderHost, threadId: string, reply: string) => {
    const binding = registry.byThread(threadId)!
    const nativeThread = adapter.state.threads.find(item => item.id === binding.sessionId)!
    const message: AgentMessage = { id: randomUUID(), role: 'assistant', text: reply, createdAt: new Date().toISOString() }
    nativeThread.messages.push(message)
    adapter.emitMessage(binding.sessionId, message)
    nativeThread.lastTurn = { id: nativeThread.messages.findLast(m => m.role === 'user')!.id, status: 'completed' }
    nativeThread.status = 'idle'
    adapter.emit()
    await f.control.commandShell({ type: 'refresh', provider: binding.provider as ProviderId })
  }

  return { control: f.control, service, agy, claude, codex, registry, projectId, model, thread, sends, finishAntigravityTurn, finishFakeTurn }
}

describe('Antigravity provider switching parity', () => {
  it('switches an unstarted Antigravity thread to Claude Code, drops unsupported auto mode, and sends on Claude', async () => {
    const f = await setup()
    const threadId = randomUUID()
    const created = await f.control.commandShell({
      type: 'create-thread', threadId, projectId: f.projectId, title: 'Switch before send',
      modelId: f.model('antigravity').id, workingCopy: 'shared', runtimeMode: 'auto',
    })
    expect(created.error).toBeNull()
    expect(f.thread(threadId)).toMatchObject({ providerId: 'antigravity', runtimeMode: 'auto', nativeSessionStarted: false })

    const switched = await f.control.commandShell({ type: 'configure-thread', threadId, modelId: f.model('claude').id })
    expect(switched.error).toBeNull()
    expect(f.thread(threadId)).toMatchObject({ providerId: 'claude', modelId: f.model('claude').id, nativeSessionStarted: false })
    expect(f.thread(threadId)!.runtimeMode).toBeUndefined()

    const beforePrompts = (await f.agy.requests()).filter(r => r.method === 'session/prompt').length
    const sent = await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Run on Claude instead' })
    expect(sent.error).toBeNull()
    expect(f.sends(f.claude).map(cmd => cmd.text)).toEqual(['Run on Claude instead'])
    expect((await f.agy.requests()).filter(r => r.method === 'session/prompt')).toHaveLength(beforePrompts)
  })

  it('switches an unstarted Claude Code thread to Antigravity and starts on Antigravity on first send', async () => {
    const f = await setup()
    const threadId = randomUUID()
    expect((await f.control.commandShell({
      type: 'create-thread', threadId, projectId: f.projectId, title: 'Move to Antigravity',
      modelId: f.model('claude').id, workingCopy: 'shared', runtimeMode: 'approval-required',
    })).error).toBeNull()

    const switched = await f.control.commandShell({ type: 'configure-thread', threadId, modelId: f.model('antigravity').id })
    expect(switched.error).toBeNull()
    expect(f.thread(threadId)).toMatchObject({ providerId: 'antigravity', modelId: f.model('antigravity').id, runtimeMode: 'approval-required', nativeSessionStarted: false })

    const sent = await f.control.commandShell({ type: 'manual-send', threadId, draftId: randomUUID(), text: 'Hello Gemini' })
    expect(sent.error).toBeNull()
    await f.finishAntigravityTurn(threadId, 'Hello from Gemini.')
    expect(f.sends(f.claude)).toHaveLength(0)
    expect(f.registry.byThread(threadId)?.provider).toBe('antigravity')
  })

  it('continues a started Antigravity thread on Codex with a handover of Antigravity’s messages', async () => {
    const f = await setup()
    const sourceId = randomUUID()
    expect((await f.control.commandShell({
      type: 'create-thread', threadId: sourceId, projectId: f.projectId, title: 'Antigravity task', titleSource: 'user',
      modelId: f.model('antigravity').id, workingCopy: 'shared', runtimeMode: 'approval-required',
    })).error).toBeNull()
    expect((await f.control.commandShell({ type: 'manual-send', threadId: sourceId, draftId: randomUUID(), text: 'Inspect the parser bug.' })).error).toBeNull()
    await f.finishAntigravityTurn(sourceId, 'The parser skips escaped quotes at the end of a line.')

    const preview = f.service.read({ threadId: sourceId, words: true })
    expect(preview.status).toBe('ok')
    if (preview.status === 'ok') {
      expect(preview.counts.carried).toBeGreaterThanOrEqual(2)
      expect(preview.text).toContain('Inspect the parser bug.')
      expect(preview.text).toContain('The parser skips escaped quotes at the end of a line.')
    }

    const newThreadId = randomUUID()
    const continued = await f.service.start({
      threadId: sourceId, newThreadId, modelId: f.model('codex').id,
      workingCopy: 'same', draftId: randomUUID(), text: 'Now patch and test it on Codex.',
    })
    expect(continued).toEqual({ status: 'ok', threadId: hostEntityKey(f.control.hostId(), newThreadId) })
    const [codexSend] = f.sends(f.codex)
    expect(codexSend!.text.startsWith(HANDOVER_LEAD)).toBe(true)
    expect(codexSend!.text).toContain('Inspect the parser bug.')
    expect(codexSend!.text).toContain('The parser skips escaped quotes at the end of a line.')
    expect(codexSend!.text).toContain(`${CONTINUE_HANDOVER_CLOSE}\n\nNow patch and test it on Codex.`)
    expect(f.thread(newThreadId)).toMatchObject({ providerId: 'codex', continuedFrom: { threadId: sourceId, provider: 'antigravity' } })
    expect(f.thread(sourceId)!.continuedIn).toEqual([expect.objectContaining({ threadId: newThreadId, provider: 'codex' })])
  })

  it('continues a started Claude Code thread on Antigravity with a handover of Claude’s messages', async () => {
    const f = await setup()
    const claudeProject = f.control.shell().host.projects.find(item => item.providerId === 'claude')!
    const sourceId = randomUUID()
    expect((await f.control.commandShell({
      type: 'create-thread', threadId: sourceId, projectId: claudeProject.id, title: 'Claude task', titleSource: 'user',
      modelId: f.model('claude').id, workingCopy: 'shared', runtimeMode: 'approval-required',
    })).error).toBeNull()
    expect((await f.control.commandShell({ type: 'manual-send', threadId: sourceId, draftId: randomUUID(), text: 'Check why build fails.' })).error).toBeNull()
    await f.finishFakeTurn(f.claude, sourceId, 'Found a missing export in index.ts.')

    const newThreadId = randomUUID()
    const continued = await f.service.start({
      threadId: sourceId, newThreadId, modelId: f.model('antigravity').id,
      workingCopy: 'same', draftId: randomUUID(), text: 'Add the export and verify.',
    })
    expect(continued).toEqual({ status: 'ok', threadId: hostEntityKey(f.control.hostId(), newThreadId) })
    await f.finishAntigravityTurn(newThreadId, 'Added the export and verified.')
    const agyPrompts = (await f.agy.requests()).filter(r => r.method === 'session/prompt')
    const sentPrompt = JSON.stringify(agyPrompts.at(-1)?.params ?? {})
    expect(sentPrompt).toContain('Check why build fails.')
    expect(sentPrompt).toContain('Found a missing export in index.ts.')
    expect(sentPrompt).toContain('Add the export and verify.')
    expect(f.thread(newThreadId)).toMatchObject({ providerId: 'antigravity', continuedFrom: { threadId: sourceId, provider: 'claude' } })
    expect(f.thread(sourceId)!.continuedIn).toEqual([expect.objectContaining({ threadId: newThreadId, provider: 'antigravity' })])
  })
})
