/**
 * Verifies against the built Electron app (`out/main/index.js`) that launching with `out-of-process-engine=1`
 * never loads the lazy `createDesktopEngine` chunk into Electron main's module cache, while the in-process
 * default loads it on demand (ADR-0210).
 */
import { expect, test } from '@playwright/test'
import { closeSotto, launchSotto } from './support/sottoLaunch'

async function loadedEngineChunks(launched: Awaited<ReturnType<typeof launchSotto>>): Promise<string[]> {
  return launched.app.evaluate(() => {
    const mod = process.getBuiltinModule('node:module') as { _cache?: Record<string, unknown> }
    return Object.keys(mod._cache ?? {}).filter(key => key.includes('createDesktopEngine'))
  })
}

test('keeps the createDesktopEngine chunk out of Electron main when out-of-process-engine is on', async () => {
  const previous = process.env.SOTTO_OWL_FEATURES
  process.env.SOTTO_OWL_FEATURES = 'out-of-process-engine=1'
  try {
    const launched = await launchSotto()
    try {
      const hostId = await launched.page.evaluate(async () => (await window.sotto!.agents!.get()).hostId ?? null)
      expect(hostId).toBeTruthy()
      expect(await loadedEngineChunks(launched)).toEqual([])
    } finally {
      await closeSotto(launched)
    }
  } finally {
    if (previous === undefined) delete process.env.SOTTO_OWL_FEATURES
    else process.env.SOTTO_OWL_FEATURES = previous
  }
})

test('loads the createDesktopEngine chunk in Electron main when running in-process', async () => {
  const previous = process.env.SOTTO_OWL_FEATURES
  delete process.env.SOTTO_OWL_FEATURES
  try {
    const launched = await launchSotto()
    try {
      const hostId = await launched.page.evaluate(async () => (await window.sotto!.agents!.get()).hostId ?? null)
      expect(hostId).toBeTruthy()
      expect((await loadedEngineChunks(launched)).length).toBeGreaterThan(0)
    } finally {
      await closeSotto(launched)
    }
  } finally {
    if (previous !== undefined) process.env.SOTTO_OWL_FEATURES = previous
  }
})
