import { appendFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WatcherWakeDiagnostic } from './watcherWakeUp'

/**
 * Where the wake-up watchdog's lines go (#2992), one JSON line each: when, and what held news that needs Watcher, by gate
 * names, kinds of news, counts and times. Nothing names a thread or carries anything a person wrote. Main's console
 * reaches no file in a packaged build, and on December 4 and 5, 2026 thirty hours of untold news left no trace of why.
 */
export const WATCHER_WAKE_DIAGNOSTICS_FILE = 'watcher-wake-diagnostics.jsonl'
/** How many lines one run writes at most. The watchdog writes one only when what holds the news changes, so this is ample. */
export const WATCHER_WAKE_DIAGNOSTICS_PER_RUN = 100
/** Past this size the file is set aside as `.1`, replacing the last one, before a run first writes, so runs cannot grow it without end. */
export const WATCHER_WAKE_DIAGNOSTICS_BYTES = 256 * 1024

export type AppendLine = (path: string, line: string) => Promise<void>
const appendLine: AppendLine = (path, line) => appendFile(path, line, { encoding: 'utf8', mode: 0o600 })

/** The watchdog's listener: each line appended in the order heard, off the caller's turn, and a failure dropped. */
export function watcherWakeDiagnostics(directory: string, append: AppendLine = appendLine, now: () => Date = () => new Date()): (line: WatcherWakeDiagnostic) => void {
  const path = join(directory, WATCHER_WAKE_DIAGNOSTICS_FILE)
  let written = 0
  let chain: Promise<void> = Promise.resolve()
  return line => {
    if (written >= WATCHER_WAKE_DIAGNOSTICS_PER_RUN) return
    if (written === 0) chain = chain.then(async () => {
      if (((await stat(path).catch(() => undefined))?.size ?? 0) > WATCHER_WAKE_DIAGNOSTICS_BYTES) await rename(path, `${path}.1`)
    }).catch(() => undefined)
    written += 1
    const text = `${JSON.stringify({ at: now().toISOString(), ...line })}\n`
    chain = chain.then(() => append(path, text)).catch(() => undefined)
  }
}
