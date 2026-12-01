// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DESKTOP_CLIENTS_FILE } from '../../src/shared/desktopClients'
import { startFixtureHeadlessHost as startHeadlessHost } from '../fixtures/desktopHostStack'
import { SocketHostService } from '../../src/main/agents/socketHostService'
import { antigravityFolders } from '../../src/main/agents/antigravityFolders'
import { E2EAgentHost } from '../../src/main/e2e/agentEffects'
import { version as packageVersion } from '../../package.json'

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
})

function makeAntigravityStandIn(dataDir: string, resolved: { conversationId?: string }) {
  const host = new E2EAgentHost()
  const internal = host as unknown as { state: { models: { id: string; name: string; provider: string; providerId?: string }[] } }
  internal.state.models = internal.state.models.map(m => ({
    ...m,
    id: 'gemini-4-neon-high',
    name: 'Gemini 4 Neon',
    provider: 'Antigravity',
    providerId: 'antigravity',
  }))
  const appData = antigravityFolders(dataDir).appData
  return Object.assign(host, {
    swarmSessionInfo: async (_adapterThreadId: string) => {
      void _adapterThreadId
      return resolved.conversationId ? { appData, conversationId: resolved.conversationId } : undefined
    },
  })
}

async function startSwarmHost(options: { readonly hostEnabled: boolean; readonly desktopEnabled: boolean; readonly recordDesktop?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'sotto-socket-swarm-'))
  cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
  const resolved: { conversationId?: string } = {}
  const antigravity = makeAntigravityStandIn(dir, resolved)
  const host = await startHeadlessHost({
    dataDirectory: dir,
    port: 0,
    sottoVersion: packageVersion,
    owlFeatures: { 'antigravity-swarm-board': options.hostEnabled },
    providers: { antigravity },
  })
  cleanups.push(() => host.close())

  const url = `http://127.0.0.1:${host.descriptor!.port}`
  const pair = await SocketHostService.pair(url, host.pairing.issuePairingCode().code, 'Swarm desktop')
  if (options.recordDesktop !== false) {
    await writeFile(join(dir, DESKTOP_CLIENTS_FILE), JSON.stringify([pair.clientId]), 'utf8')
  }
  const client = new SocketHostService({
    url,
    token: pair.token,
    expectedHostId: pair.hostId,
    heldProviders: new Set(),
    antigravitySwarmBoardEnabled: options.desktopEnabled,
  })
  cleanups.push(() => client.close())
  await client.connect()
  return { dir, host, client, resolved }
}

describe('paired-host Antigravity swarm board forwarding (ADR-0223)', () => {
  it('advertises antigravity-swarm-board to recorded desktops and forwards swarm board & safe screenshots', async () => {
    const { dir, client, resolved } = await startSwarmHost({ hostEnabled: true, desktopEnabled: true })
    expect(client.supportsAntigravitySwarmBoard).toBe(true)

    const projectDir = join(dir, 'repo')
    await mkdir(projectDir, { recursive: true })
    const configured = await client.command({ type: 'configure', patch: { provider: 'antigravity', enabledProviders: ['antigravity'] } })
    expect(configured.error).toBeNull()
    const connected = await client.command({ type: 'connect', provider: 'antigravity' })
    expect(connected.error).toBeNull()
    const modelId = connected.host.models.find(m => m.providerId === 'antigravity')?.id ?? connected.host.models[0]!.id
    const createdProject = await client.command({ type: 'create-project', title: 'Demo', path: projectDir, provider: 'antigravity', useExisting: true })
    expect(createdProject.error).toBeNull()
    const projectId = createdProject.host.projects.find(p => p.path === projectDir)!.id
    const createdThread = await client.command({
      type: 'create-thread',
      projectId,
      title: 'Swarm run',
      modelId,
      workingCopy: 'shared',
    })
    expect(createdThread.error).toBeNull()
    const thread = createdThread.host.threads.find(t => t.title === 'Swarm run')!
    await client.command({ type: 'observe-threads', threadIds: [thread.id] })
    const sent = await client.command({ type: 'manual-send', threadId: thread.id, text: '/swarm build' })
    expect(sent.error).toBeNull()

    const convId = '11112222-3333-4444-5555-666677778888'
    const workerConv = '99998888-7777-6666-5555-444433332222'
    resolved.conversationId = convId

    const appData = antigravityFolders(dir).appData
    const swarmDir = join(appData, 'brain', convId, '.system_generated', 'swarm')
    const workerDir = join(appData, 'brain', workerConv)
    await mkdir(swarmDir, { recursive: true })
    await mkdir(workerDir, { recursive: true })
    const shotPath = join(workerDir, 'forge-proof.png')
    await writeFile(shotPath, VALID_PNG)
    await writeFile(join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Forge remote swarm',
      members: {
        coordinator: { conversation_id: convId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false, applied_model: 'gemini-4-neon-high' },
        builder: { conversation_id: workerConv, role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false, applied_model: 'gemini-4-neon-high' },
      },
    }), 'utf8')
    await writeFile(join(swarmDir, 'plan.json'), JSON.stringify({
      goal: { title: 'Run remote build on forge', line: 'Compile and verify.' },
      tasks: { builder: 'Compile on Linux' },
      threads: [{ id: 'g-1', title: 'Build', goal: 'Green compile.', tasks: ['builder'] }],
    }), 'utf8')
    await writeFile(join(swarmDir, 'board.jsonl'), JSON.stringify({
      seq: 1,
      agent: 'builder',
      text: `@coordinator [done] Built cleanly.\nScreenshot: ${shotPath} | Forge build verified`,
      time: '2026-11-30 12:00:00',
    }), 'utf8')

    const board = await client.antigravitySwarmRead({ threadId: thread.id })
    expect(board.source).toBe('disk')
    expect(board.title).toBe('Forge remote swarm')
    expect(board.counts.working).toBe(1)
    expect(board.screenshots).toHaveLength(1)
    expect(board.screenshots[0]?.available).toBe(true)

    const image = await client.antigravitySwarmImage({ threadId: thread.id, screenshotId: board.screenshots[0]!.id })
    expect(image?.mimeType).toBe('image/png')
    expect(image?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  }, 60_000)

  it('degrades gracefully when the remote host does not advertise antigravity-swarm-board', async () => {
    const { host, client } = await startSwarmHost({ hostEnabled: false, desktopEnabled: true })
    expect(host.descriptor!.features).not.toContain('antigravity-swarm-board')
    expect(client.supportsAntigravitySwarmBoard).toBe(false)
    await expect(client.antigravitySwarmRead({ threadId: 'any-thread' })).rejects.toThrow()
  }, 60_000)

  it('does not negotiate antigravity-swarm-board when the desktop Owl feature is off', async () => {
    const { client } = await startSwarmHost({ hostEnabled: true, desktopEnabled: false })
    expect(client.supportsAntigravitySwarmBoard).toBe(false)
    await expect(client.antigravitySwarmRead({ threadId: 'any-thread' })).rejects.toThrow()
  }, 60_000)
})
