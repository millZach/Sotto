import { app, BrowserWindow, dialog, type WebContents } from 'electron'
import { isAbsolute } from 'node:path'
import { stat } from 'node:fs/promises'
import { resolveE2EConfiguration } from '../e2e/e2eBoundary'

/**
 * Native folder picker for `AGENT_CHOOSE_PROJECT_DIRECTORY`, kept in a shell-only module so
 * Electron main does not statically import `ipcCore.ts` when the engine runs out of process (ADR-0210).
 */
export async function chooseProjectDirectoryInElectron(event: { readonly sender: unknown }): Promise<string | null> {
  const parent = BrowserWindow.fromWebContents(event.sender as WebContents)
  if (parent === null || parent.isDestroyed()) throw new Error('AGENT_MAIN_WINDOW_REQUIRED')
  if (resolveE2EConfiguration(app.isPackaged, process.env) !== null) {
    const path = process.env.SOTTO_E2E_PROJECT_DIRECTORY
    if (path === undefined) return null
    if (!isAbsolute(path) || !(await stat(path)).isDirectory()) throw new Error('AGENT_E2E_PROJECT_DIRECTORY_INVALID')
    return path
  }
  const result = await dialog.showOpenDialog(parent, { properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0] || null
}
