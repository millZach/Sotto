// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WATCHER_WAKE_DIAGNOSTICS_BYTES, WATCHER_WAKE_DIAGNOSTICS_FILE, WATCHER_WAKE_DIAGNOSTICS_PER_RUN, watcherWakeDiagnostics } from '../../../src/main/agents/watcherWakeDiagnostics'
import type { WatcherWakeDiagnostic } from '../../../src/main/agents/watcherWakeUp'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const done of cleanup.splice(0).reverse()) await done() })
const stalled: WatcherWakeDiagnostic = { event: 'watcher-wake-stalled', gate: 'cannot-deliver', waitedMs: 600_000, waiting: 2, kinds: ['thread-ready', 'thread-told'], misses: 0, retryFailures: 0 }

it('appends one line per watchdog finding with its time, and stops at the run’s limit (#2992)', async () => {
  const lines: string[] = []
  const report = watcherWakeDiagnostics('/synthetic', async (path, line) => { expect(path).toBe(join('/synthetic', WATCHER_WAKE_DIAGNOSTICS_FILE)); lines.push(line) }, () => new Date('2026-12-05T22:00:00.000Z'))
  for (let line = 0; line < WATCHER_WAKE_DIAGNOSTICS_PER_RUN + 5; line++) report({ ...stalled, waiting: line })
  await vi.waitFor(() => { expect(lines).toHaveLength(WATCHER_WAKE_DIAGNOSTICS_PER_RUN) })
  expect(JSON.parse(lines[0]!)).toEqual({ at: '2026-12-05T22:00:00.000Z', ...stalled, waiting: 0 })
  expect(lines.every(line => line.endsWith('\n') && !line.slice(0, -1).includes('\n'))).toBe(true)
})

it('writes the file in the folder it is given', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sotto-wake-diagnostics-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  watcherWakeDiagnostics(root)(stalled)
  await vi.waitFor(async () => { expect(await readFile(join(root, WATCHER_WAKE_DIAGNOSTICS_FILE), 'utf8')).toContain('"gate":"cannot-deliver"') })
})

it('sets a file past its size aside before a run first writes, so runs cannot grow it without end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sotto-wake-diagnostics-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const path = join(root, WATCHER_WAKE_DIAGNOSTICS_FILE)
  await writeFile(path, 'x'.repeat(WATCHER_WAKE_DIAGNOSTICS_BYTES + 1))
  watcherWakeDiagnostics(root)(stalled)
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).toContain('"gate":"cannot-deliver"') })
  expect((await readFile(path, 'utf8')).length).toBeLessThan(1_000)
  expect((await readFile(`${path}.1`, 'utf8')).length).toBe(WATCHER_WAKE_DIAGNOSTICS_BYTES + 1)
})
