// A change of a thread's permission mode on a Rust host (#2973): a thread with no session yet takes any, and a started
// one takes it only where its adapter puts the session into the new mode. Everywhere else the host refuses it, asks the
// provider nothing and leaves the thread showing the mode it had.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'

/** What the fake was asked that shows its session took Ask for approval, for each provider whose Rust adapter applies a change. */
const APPLIED: Readonly<Record<string, RegExp>> = {
  claude: /"method":"resume".*"--permission-mode","default"/u,
  codex: /"method":"thread\/resume".*"approvalPolicy":"untrusted".*"sandbox":"read-only"/u,
  // Ask first runs on Devin's Accept edits mode under the profile that allows nothing, as Node runs it.
  devin: /"method":"session\/set_config_option".*"configId":"mode".*"value":"accept-edits"/u,
  muse: /"method":"session\/setApprovalMode".*"mode":"promptUnmatched"/u,
  opencode: /"method":"session\.update".*"action":"shell","effect":"ask"/u,
}

export interface PermissionThread {
  readonly provider: string
  readonly dataDir: string
  /** Asks for a mode from one client, and answers the error that client is told. */
  readonly ask: (client: 'desktop' | 'iphone', runtimeMode: string) => Promise<unknown>
  /** Waits until every client shows the thread in this mode. */
  readonly shown: (runtimeMode: string) => Promise<void>
}

/** Devin's own setting a client picks for each mode a test asks for; the thread then shows the mode its allowance runs in. */
const DEVIN_SETTINGS: Readonly<Record<string, string>> = { 'full-access': 'bypass', 'approval-required': 'ask-first' }

/** The command a client sends to ask for a mode: Devin's picker offers Devin's own settings, the others offer the modes. */
export function permissionCommand(provider: string, threadId: string, runtimeMode: string): Record<string, unknown> {
  return provider === 'devin'
    ? { type: 'configure-thread', threadId, providerMode: DEVIN_SETTINGS[runtimeMode] }
    : { type: 'configure-thread', threadId, runtimeMode }
}

const asked = ({ dataDir }: PermissionThread): Promise<string> => readFile(join(dataDir, 'requests.jsonl'), 'utf8')

export async function expectUnstartedTakesMode(thread: PermissionThread): Promise<void> {
  expect(await thread.ask('desktop', 'full-access')).toBeNull()
  await thread.shown('full-access')
}

export async function expectStartedNarrows(thread: PermissionThread): Promise<void> {
  const before = await asked(thread)
  const error = await thread.ask('iphone', 'approval-required')
  if (APPLIED[thread.provider]) {
    expect(error).toBeNull()
    await thread.shown('approval-required')
    return
  }
  expect(error).toMatch(/’s permission mode can’t change on this host once a thread has started\. Nothing was changed\. /u)
  // A new thread is offered only where its first start uses the mode.
  expect(error).toContain(thread.provider === 'grok' ? 'Start a new thread in the mode you want.' : 'A host set to Node follows the modes it offers.')
  expect(await thread.ask('desktop', 'approval-required')).toBe(error)
  await thread.shown('full-access')
  expect(await asked(thread)).toBe(before)
}

/** Once the next turn runs: a provider that took the change was told of it. */
export async function expectNextTurnFollows(thread: PermissionThread): Promise<void> {
  const applied = APPLIED[thread.provider]
  if (applied) expect((await asked(thread)).split('\n').some(line => applied.test(line)), `${thread.provider} never took the mode`).toBe(true)
}
