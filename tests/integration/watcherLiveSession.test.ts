// @vitest-environment node
// December 5, 2026: Watcher's own thread was outside the live-session set, so the session reaper stopped an idle
// Antigravity Watcher after half an hour. The next send started it again, and Antigravity stopped every background task
// Watcher had running. Sotto sends Watcher wake-ups unasked, so its thread's session is live like the threads it watches.
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { WatcherService } from '../../src/main/agents/watcher'
import { WatcherToolServer } from '../../src/main/agents/watcherTools'
import { agentControlFixture } from '../fixtures/agentControlFixture'
import { workspaceFixture } from '../fixtures/workspaceFixture'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

it('keeps Watcher\'s own thread in the live-session set while the user looks at another thread', async () => {
  const workspace = await workspaceFixture()
  cleanups.push(workspace.remove)
  const live: string[][] = []
  const keep = workspace.host.keepSessionsLive.bind(workspace.host)
  vi.spyOn(workspace.host, 'keepSessionsLive').mockImplementation(ids => { live.push([...ids]); keep(ids) })
  const fixture = await agentControlFixture({ directory: workspace.root, host: workspace.host, credentialOptions: { mode: 'unavailable' },
    control: { watcherEnabled: true, historyEnabled: () => true } })
  const control = fixture.control
  const service = new WatcherService({ directory: fixture.root, host: workspace.host, control, historyEnabled: () => true })
  const tools = new WatcherToolServer(service)
  workspace.host.useWatcherTools(tools)
  cleanups.push(async () => { service.close(); await tools.close(); await fixture.dispose(); await control.closed(); await workspace.stop() })
  await control.start(); await control.commandShell({ type: 'connect', provider: 'codex' }); await service.recover()
  const model = control.watcherSnapshot().models.find(item => item.providerId === 'codex')!
  const project = control.watcherSnapshot().projects.find(item => item.providerId === 'codex')!
  expect(await service.open({ provider: 'codex', modelId: model.id })).toMatchObject({ status: 'ok' })
  const watcher = service.state().current!.target
  await vi.waitFor(() => expect(live.at(-1)).toContain(watcher.threadId))
  // The user moves to a thread of their own, so no window shows Watcher.
  const other = randomUUID()
  expect((await control.commandShell({ type: 'create-thread', threadId: other, projectId: project.id, modelId: model.id, title: 'Synthetic thread', runtimeMode: 'approval-required', workingCopy: 'shared' })).error).toBeNull()
  expect(control.shell().activeThreadId).toBe(other)
  await control.commandShell({ type: 'manual-send', threadId: other, draftId: randomUUID(), text: 'Synthetic prompt' })
  expect(live.at(-1)).toContain(watcher.threadId)
})
