// A change of a thread's permission mode on a Rust host (#2973): a thread with no session yet takes any, and a started
// one takes it only where its adapter puts the session into the new mode. Everywhere else the host refuses it, asks the
// provider nothing and leaves the thread showing the mode it had.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'

interface Frame {
  readonly method?: string
  readonly process?: number
  readonly params?: {
    readonly args?: unknown
    readonly _meta?: { readonly yoloMode?: boolean; readonly autoMode?: boolean }
    readonly configId?: unknown
    readonly value?: unknown
    readonly modeId?: unknown
  }
}

/** Whether Antigravity took the second prompt while keeping its session out of Auto (`default` mode). */
function antigravityPromptedAsking(frames: readonly Frame[]): boolean {
  const prompts = frames.filter(frame => frame.method === 'session/prompt')
  if (prompts.length < 2) return false
  const lastMode = frames
    .filter(frame => (frame.method === 'session/set_config_option' && frame.params?.configId === 'mode') || frame.method === 'session/set_mode')
    .map(frame => frame.params?.value ?? frame.params?.modeId)
    .at(-1)
  return lastMode === undefined || lastMode === 'default'
}

/** Whether the turn after a change ran on a Cursor process started in Ask for approval, which takes no mode flag: Cursor
 *  takes its approval mode when its process starts, so a change stops the old one and the next send starts another. */
function cursorPromptedAsking(frames: readonly Frame[]): boolean {
  const prompts = frames.filter(frame => frame.method === 'session/prompt')
  if (prompts.length < 2) return false
  const started = frames.find(frame => frame.method === 'fixture/process' && frame.process === prompts.at(-1)!.process)
  return JSON.stringify(started?.params?.args) === JSON.stringify(['acp'])
}

/** Whether Grok closed the resident session and loaded it in Ask for approval (`yoloMode: false, autoMode: false`), or
 *  loaded it on a fresh process, before taking the second prompt. */
function grokPromptedAsking(frames: readonly Frame[]): boolean {
  const firstPrompt = frames.findIndex(frame => frame.method === 'session/prompt')
  const lastPrompt = frames.findLastIndex(frame => frame.method === 'session/prompt')
  if (firstPrompt < 0 || lastPrompt <= firstPrompt) return false
  const firstProc = frames[firstPrompt]!.process
  const lastProc = frames[lastPrompt]!.process
  const between = frames.slice(firstPrompt + 1, lastPrompt).filter(frame => frame.process === lastProc)
  const loadIdx = between.findLastIndex(frame => frame.method === 'session/load'
    && frame.params?._meta?.yoloMode === false && frame.params?._meta?.autoMode === false)
  if (loadIdx < 0) return false
  if (lastProc !== firstProc) return true
  const closeIdx = between.slice(0, loadIdx).findLastIndex(frame => frame.method === '_x.ai/session/close')
  return closeIdx >= 0
}

/** What the fake was asked that shows its session took Ask for approval, for each provider whose Rust adapter applies a change. */
const APPLIED: Readonly<Record<string, RegExp | ((frames: readonly Frame[]) => boolean)>> = {
  antigravity: antigravityPromptedAsking,
  claude: /"method":"resume".*"--permission-mode","default"/u,
  codex: /"method":"thread\/resume".*"approvalPolicy":"untrusted".*"sandbox":"read-only"/u,
  cursor: cursorPromptedAsking,
  // Ask first runs on Devin's Accept edits mode under the profile that allows nothing, as Node runs it.
  devin: /"method":"session\/set_config_option".*"configId":"mode".*"value":"accept-edits"/u,
  grok: grokPromptedAsking,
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

/** The fakes that record every ACP frame they are sent, prompts included, in `requests.jsonl`. */
const RECORDS_PROMPTS: ReadonlySet<string> = new Set(['antigravity', 'cursor', 'devin', 'grok'])

const recorded = async (dataDir: string): Promise<Frame[]> =>
  (await readFile(join(dataDir, 'requests.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Frame)

/**
 * Waits until the fake has taken its `count`th prompt, where it records them, so a control the test writes next acts on a
 * turn the fake has rather than on none (docs/ci.md): a running thread says only that its prompt was queued.
 */
export async function promptTaken(dataDir: string, provider: string, count: number): Promise<void> {
  if (!RECORDS_PROMPTS.has(provider)) return
  const taken = async (): Promise<boolean> => (await recorded(dataDir)).filter(frame => frame.method === 'session/prompt').length >= count
  for (const deadline = Date.now() + 10_000; !(await taken()) && Date.now() < deadline;) await new Promise(done => setTimeout(done, 20))
  expect(await taken(), `${provider} never took prompt ${count}`).toBe(true)
}

/** Once the next turn runs: a provider that took the change was told of it. Cursor's is read once its prompt is there. */
export async function expectNextTurnFollows(thread: PermissionThread): Promise<void> {
  const applied = APPLIED[thread.provider]
  if (!applied) return
  if (applied instanceof RegExp) {
    expect((await asked(thread)).split('\n').some(line => applied.test(line)), `${thread.provider} never took the mode`).toBe(true)
    return
  }
  await promptTaken(thread.dataDir, thread.provider, 2)
  expect(applied(await recorded(thread.dataDir)), `${thread.provider} never took the mode`).toBe(true)
  // Ask and Full access both run `agy` in `default`, so also assert Antigravity persisted `approval-required`
  // (the subsequent turn's permission request in `rustHostAllProviders` separately proves it waits for the user).
  if (thread.provider === 'antigravity') {
    const store = JSON.parse(await readFile(join(thread.dataDir, 'antigravity-threads.json'), 'utf8')) as Record<string, { runtimeMode?: string }>
    expect(Object.values(store).some(entry => entry.runtimeMode === 'approval-required')).toBe(true)
  }
}
