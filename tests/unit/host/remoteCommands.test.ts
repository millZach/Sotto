// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { REMOTE_COMMANDS, REMOTE_CONFIGURATION_FIELDS, REMOTE_HOST_UPDATE_ACTIONS, REMOTE_OPENCODE_SIGN_IN_OPERATIONS, REMOTE_SIGN_IN_OPERATIONS, REMOTE_USAGE_OPERATIONS, remoteCommandRefusal, remoteHostUpdateRefusal, remoteUsageRefusal } from '../../../src/host/remoteCommands'
import { agentCommandSchema, agentQuestionAnswersSchema, type AgentCommand, WORKTREE_CONFIRMED_ITEMS_MAX, WORKTREE_CONFIRMED_REPOSITORIES_MAX } from '../../../src/shared/agents'
import { boundedRecords } from '../../../src/shared/boundedRecord'
import { HOST_DESKTOP_FEATURES, HOST_FEATURE_LIST_MAX, HOST_FEATURES, HOST_UPDATE_REQUEST_ACTIONS, hostHealthFeatures, hostPushSchema, hostRequestSchema, commandFromProtocolV1, protocolAgentCommandSchema } from '../../../src/shared/hostProtocol'
import { CHECK_QUEUE_VIEW_MAX } from '../../../src/shared/checkQueue'
import { watcherToolSchemas } from '../../../src/shared/watcher'

/** Commands that stay on the host machine. A new command type must land here or in REMOTE_COMMANDS. */
// Clear now and its preview act on the computer whose Settings set them (ADR-0140 decision 7).
const HOST_LOCAL = ['set-aside-send', 'set-thread-dynamic', 'set-thread-routed', 'credential', 'check-reasoning', 'update-client', 'open-thread-folder', 'preview-clear-threads', 'clear-threads']
/** Fields only the desktop window sends, which its router reads and never forwards to a host (ADR-0074). */
// The desktop's router reads these and never sends them on: the host a patch or Update all's press names (ADR-0074, ADR-0077).
// A desktop window names the machine a command acts on and its router never sends the name on (ADR-0074, ADR-0077):
// a settings save, Update all, and Settings > Providers' presses on this computer's own clients.
const WINDOW_ONLY: Partial<Record<AgentCommand['type'], string[]>> = { configure: ['hostId'], 'queue-client-updates': ['hostId'],
  connect: ['hostId'], disconnect: ['hostId'], refresh: ['hostId'], 'check-client-updates': ['hostId'], 'update-client': ['hostId'],
  // The reading the window showed, which the router names when it asks a paired host for a confirmation receipt (#1691).
  'git-pull-request-action': ['readId'],
  // A thread on another machine cannot be Dynamic (ADR-0191), so only this computer's window starts one.
  'create-thread': ['dynamic', 'routed'] }
/**
 * Fields only the host's own socket server sets, on what it tells its host service: which observed threads its paired
 * desktops show (ADR-0092). A paired client never sends them; one that tries is refused.
 */
const HOST_INTERNAL: Partial<Record<AgentCommand['type'], string[]>> = { 'observe-threads': ['shownThreadIds'],
  // A worker started from a moved branch (#1033): only the host's own Watcher or delegation names the move it starts from,
  // and the thread whose branch it was (#1030), and that a start is a check its queue runs (#1312).
  'create-thread': ['startFromMove', 'madeFrom', 'check'],
  // The head a confirmation receipt was given on, set from the receipt as the socket server spends it (#1691).
  'git-pull-request-action': ['matchHeadCommit'] }
type Option = { shape: { type: { value?: string; options?: string[] } } & Record<string, unknown> }
const schemaFields = new Map((agentCommandSchema.options as unknown as Option[]).flatMap(option => {
  const types = option.shape.type.options ?? [option.shape.type.value!]
  return types.map(type => [type, Object.keys(option.shape).filter(key => key !== 'type').sort()] as const)
}))
const refuse = (command: AgentCommand, mayAnswer = false, askingProviderModes?: string[]) => remoteCommandRefusal(command, { mayAnswer, askingProviderModes })

describe('remote command allow-list', () => {
  it('lets a paired client carry a confirmation receipt on a pull request press, never the head it holds (#1691)', () => {
    const merge = { type: 'git-pull-request-action', threadId: 'thread', url: 'https://github.com/o/r/pull/1', action: 'merge', method: 'squash' } as const
    expect(refuse({ ...merge, confirmation: '11111111-1111-4111-8111-111111111111' })).toBeNull()
    expect(refuse({ ...merge, matchHeadCommit: 'a'.repeat(40) }, true)).toBe('forbidden')
    expect(refuse({ ...merge, readId: '11111111-1111-4111-8111-111111111111' }, true)).toBe('forbidden')
    expect(agentCommandSchema.safeParse({ ...merge, matchHeadCommit: '--admin' }).success).toBe(false)
  })
  it('keeps unconfirmed-send recovery desktop-only', () => {
    const command = agentCommandSchema.parse({ type: 'set-aside-send', threadId: 'thread', draftId: 'bc746d85-565c-4e06-b091-556d98551676' })
    expect(refuse(command, true)).toBe('forbidden')
    expect(commandFromProtocolV1(protocolAgentCommandSchema.parse(command))).toEqual(command)
  })

  it('accepts v1 connects with optional false-only feedback without granting any other field or command', () => {
    for (const provider of [undefined, 'codex'] as const) {
      for (const feedback of [{}, { notice: false }] as const) {
        const command = { type: 'connect', ...(provider ? { provider } : {}), ...feedback } as const
        const wire = { v: 1, id: 'connect', session: 'session', op: 'command', command }
        expect(hostRequestSchema.safeParse(wire).success).toBe(true)
        expect(commandFromProtocolV1(protocolAgentCommandSchema.parse(command))).toEqual(command)
        for (const mayAnswer of [false, true]) expect(refuse(command, mayAnswer)).toBeNull()
      }
    }
    for (const notice of [true, 'Approved', {}, null]) {
      const command = { type: 'connect', notice }
      expect(protocolAgentCommandSchema.safeParse(command).success).toBe(false)
      expect(refuse(command as unknown as AgentCommand, true)).toBe('forbidden')
    }
    for (const command of [
      { type: 'connect', notice: false, approved: true },
      { type: 'interrupt', threadId: 'thread', notice: false },
      { type: 'voice', action: 'mute', notice: false },
    ]) {
      expect(protocolAgentCommandSchema.safeParse(command).success).toBe(false)
      expect(refuse(command as unknown as AgentCommand, true)).toBe('forbidden')
    }
  })
  it('lets a paired client change only the coordinator settings decided on purpose, none of them a key, endpoint or voice engine', () => {
    expect([...REMOTE_CONFIGURATION_FIELDS].sort()).toEqual(['defaultModelId', 'enabled', 'enabledProviders', 'museDisableSandbox', 'newThreadModelId', 'newThreadReasoningEffort',
      'newThreadRuntimeMode', 'newThreadSpeed', 'projectsDirectory', 'provider', 'reasoning', 'reasoningEffort', 'reasoningModel'])
    for (const patch of [{ speak: false }, { followupLimit: 3 }]) expect(() => commandFromProtocolV1(protocolAgentCommandSchema.parse({ type: 'configure', patch })), Object.keys(patch)[0]).toThrow()
    for (const patch of [{ speechVoice: 'F2' }, { speechProvider: 'grok' }, { wakeModelDirectory: '/tmp' }])
      expect(refuse({ type: 'configure', patch } as AgentCommand, true), Object.keys(patch)[0]).toBe('forbidden')
    // Client update checks are the host's own Settings' to change.
    expect(refuse({ type: 'configure', patch: { checkClientUpdates: false } } as AgentCommand, true)).toBe('forbidden')
  })
  it('takes a host’s projects directory and new-thread defaults, and a permission default only with the answer policy (ADR-0074)', () => {
    for (const patch of [{ projectsDirectory: '/home/zach/projects' }, { newThreadModelId: 'claude:sonnet' }, { newThreadReasoningEffort: 'high' },
      { newThreadSpeed: 'ultrafast' }, { newThreadSpeed: null }, { newThreadRuntimeMode: 'approval-required' }, { newThreadRuntimeMode: null }] as const)
      expect(refuse({ type: 'configure', patch } as AgentCommand), Object.keys(patch)[0]).toBeNull()
    for (const mode of ['auto-accept-edits', 'auto', 'full-access'] as const) {
      expect(refuse({ type: 'configure', patch: { newThreadRuntimeMode: mode } }), mode).toBe('forbidden')
      expect(refuse({ type: 'configure', patch: { newThreadRuntimeMode: mode } }, true), mode).toBeNull()
    }
    // Muse's shell sandbox goes back on from any paired client, and off from none, whatever its answer policy (ADR-0079).
    expect(refuse({ type: 'configure', patch: { museDisableSandbox: false } })).toBeNull()
    expect(refuse({ type: 'configure', patch: { museDisableSandbox: false } }, true)).toBeNull()
    expect(refuse({ type: 'configure', patch: { museDisableSandbox: true } })).toBe('forbidden')
    expect(refuse({ type: 'configure', patch: { museDisableSandbox: true } }, true)).toBe('forbidden')
    expect(refuse({ type: 'configure', patch: { projectsDirectory: '/srv', museDisableSandbox: true } }, true)).toBe('forbidden')
    expect(commandFromProtocolV1(protocolAgentCommandSchema.parse({ type: 'configure', patch: { museDisableSandbox: false } }))).toEqual({ type: 'configure', patch: { museDisableSandbox: false } })
    // The desktop's router reads which host a patch is for; a paired client never names one.
    expect(refuse({ type: 'configure', patch: { projectsDirectory: '/srv' }, hostId: '11111111-1111-4111-8111-111111111111' }, true)).toBe('forbidden')
  })
  it('decides every command type and every field the schema knows, so nothing new is remote by default', () => {
    for (const [type, fields] of schemaFields) {
      if (HOST_LOCAL.includes(type)) { expect(REMOTE_COMMANDS[type as AgentCommand['type']], type).toBeUndefined(); continue }
      const own = [...WINDOW_ONLY[type as AgentCommand['type']] ?? [], ...HOST_INTERNAL[type as AgentCommand['type']] ?? []]
      expect([...(REMOTE_COMMANDS[type as AgentCommand['type']] ?? ['(missing)'])].sort(), type).toEqual(fields.filter(field => !own.includes(field)))
    }
    expect([...schemaFields.keys()].sort()).toEqual([...new Set([...HOST_LOCAL, ...Object.keys(REMOTE_COMMANDS)])].sort())
    // A paired client cannot say which threads count as shown for every client on the host.
    expect(refuse({ type: 'observe-threads', threadIds: ['thread'], shownThreadIds: [] }, true)).toBe('forbidden')
    expect(refuse({ type: 'observe-threads', threadIds: ['thread'] }, true)).toBeNull()
  })
  it('decides every host request: reads and the session, commands through their own list, sign-in and Usage requests', () => {
    expect([...REMOTE_SIGN_IN_OPERATIONS]).toEqual(['sign-in-start', 'sign-in-read', 'sign-in-code', 'sign-in-cancel', 'hermes-sign-out'])
    expect([...REMOTE_USAGE_OPERATIONS]).toEqual(['usage-read', 'usage-refresh', 'usage-clear'])
    const decided = ['hello', 'shell', 'detail', 'events', 'observe', 'command', 'preview', 'receipt', 'git-refs', 'git-changed-files', 'git-pull-request', 'git-pull-request-list',
      'stage-attachment', 'attachment-content', 'host-folders', ...REMOTE_SIGN_IN_OPERATIONS,
      // An attached file in parts (ADR-0131): staging, the same trust as an image's, which pairing gives.
      'stage-file-part',
      // How many parts of its own video upload the host holds, so the client carries on where it stopped (ADR-0131, November 9 amendment): a read of its own upload.
      'file-upload-progress',
      // A sent file's bytes by its message, for the iPhone's Quick Look: a read, as `preview` is.
      'attachment-file',
      // One picture an agent's step carries, by its handle (ADR-0170): a read on the preview guard, as `preview` is.
      'thread-media',
      // One part of a video an agent wrote, by its handle (ADR-0170, part 4): a read on the same guard, as `thread-media` is.
      'thread-media-part',
      // A host's own OpenCode signed in to model sources for the desktop that asks (#1107): the same trust as a sign-in.
      ...REMOTE_OPENCODE_SIGN_IN_OPERATIONS,
      // Numeric Usage reads grant nothing; Clear requires the client's current remote-answer policy (ADR-0078).
      ...REMOTE_USAGE_OPERATIONS,
      // Explicit native recovery requires answer-check and current remote-answer authority; it sends no answer.
      'check-answer',
      // Optional Watcher paths require an SSH-recorded desktop and use their own owning-host guards.
      // Neither becomes an ordinary remote command or grants answer authority.
      'watcher-control', 'watcher-read',
      'watcher-phone-read', 'watcher-phone-send', 'watcher-phone-answer', 'watcher-phone-prepare-stop-all', 'watcher-phone-stop-all',
      // Optional phone management: pairing admits watching; permissive mode changes recheck the answers grant.
      'watcher-phone-set-permission', 'watcher-phone-watch', 'watcher-phone-unwatch',
      // Optional phone steering: removing the user's own follow-up for Watcher, by its queue item, needs only the pairing (#1229).
      'watcher-phone-remove-followup',
      // Optional phone photos: one photo of the current Watcher's message, a read on the preview guard (October 23, 2026).
      'watcher-phone-preview',
      // Optional phone composer: Watcher's own model, effort and speed, New Watcher, Stop on Watcher's own turn and putting
      // the handover away, each naming the current Watcher (October 31, 2026). Pairing admits them, as it admits watching:
      // a new Watcher keeps the saved permission mode, and none answers anything.
      'watcher-phone-open', 'watcher-phone-new', 'watcher-phone-stop-turn', 'watcher-phone-dismiss-handover',
      // A thread's Files, Changes and Agents, and a linked file's place, preview and parts (ADR-0120): reads only, never commands (ADR-0025, October 5 amendment).
      'thread-files', 'thread-file-preview', 'thread-file-link', 'thread-linked-file', 'thread-changes', 'thread-changes-review', 'subagent-page', 'subagent-assignments',
      // The machine's host facts: numbers and the system's own name, read only by a desktop that lists host-facts (#1031).
      'host-facts',
      // Each project's GitHub repository, read only by a desktop that lists project-origins, to place a worker (#1032).
      'project-origins',
      // A copy of a GitHub repository set up for a worker placed there (#1690), only for a desktop that lists project-setup,
      // as create-project already takes a path from a paired client. It answers nothing and grants nothing.
      'project-setup',
      // A recorded desktop's new-thread default and worker roles for host delegation (#1310): settings, never a grant.
      'desktop-defaults',
      // Account copies (ADR-0205, amending ADR-0025): a plugin account's secret and settings, taken only from the desktop
      // the launch script recorded, on a host that lists plugin-account-copies. The one credential a client may send.
      // Letting a copy go and listing which are held take the same desktop; nothing answers with a secret.
      'plugin-account-copy', 'plugin-account-copy-remove', 'plugin-account-copies',
      // Who the host's own gh is signed in as (ADR-0205), a read for a recorded desktop's Plugins page: a name, never a token.
      'plugin-github-sign-in',
      // Shared spending (ADR-0205): a recorded desktop's count of its Meshy accounts' credits, or its ElevenLabs accounts'
      // cents, kept for the copies it sent, answered with the host's own count. Counts and account IDs, never a secret,
      // and it grants nothing.
      'plugin-meshy-spending', 'plugin-elevenlabs-spending',
      // A host thread's 3D models (the Meshy plan's ticket 6, part 2), reads for a recorded desktop's window by the host's
      // IDs, and removing the record of one whose files the host finds gone: never a file, never a path, never a grant.
      'plugin-meshy-models', 'plugin-meshy-model', 'plugin-meshy-model-bytes', 'plugin-meshy-model-remove',
      // A host thread's sounds (the plugins plan's slice 12, part 4b), reads for a recorded desktop's window by the host's
      // IDs: one sound's view and its MP3 in parts. Never a path, never a grant.
      'plugin-elevenlabs-sound', 'plugin-elevenlabs-sound-bytes',
      // A host thread's delegations and a delegated thread's newest brief, reads for a recorded desktop's window on a
      // listener that offers delegation-views (#1310), never a reply and never a grant.
      'delegation-views', 'delegation-brief',
      // A started thread's handover, read only on a listener that offers thread-starts, and only when the user asks (#1028).
      'start-handover',
      // A host update the host runs on itself: a recorded desktop whose remote-answer policy lets it answer (ADR-0088).
      'host-update',
      // One activity record whole, a read for a desktop that accepted activity-bodies (ADR-0025, October 18 amendment).
      'activity-body',
      // A thread's delegated threads for the iPhone's Agents view: a read on a listener that offers agents-view (ADR-0103).
      'thread-delegations',
      // The prompts above a pane's window, a read for the message scrubber on a listener that offers thread-prompts (ADR-0109).
      'thread-prompts',
      // The threads whose messages hold a search's words, for Search threads, on a listener that offers thread-words: a
      // read of quotes, never a thread's whole history.
      'thread-words',
      // Moves this client's own step window back (ADR-0194): a read, which may widen the thread's window as Show earlier
      // messages does, on a listener that offers step-window.
      'earlier-steps',
      // A branch move with a recorded desktop: it writes only a new incoming ref and answers nothing (ADR-0105 decision 8).
      'branch-move',
      // A thread moved here from another machine, for a recorded desktop (#1178): the host makes it from the incoming ref a
      // branch move wrote and sends its first prompt, once per move, held to what the host lets that desktop give. Where the
      // host lists thread-move-source it also holds one of its own threads for a move, by its own record, gives its handover,
      // and settles or lets go of it (part 3). It answers nothing and grants nothing.
      'thread-move',
      // The desktop relay's answer to an ask the host pushed, and news of a relayed delegation's outcome (#1316): only on a
      // listener that offers delegation-relay, from a recorded desktop whose hello accepted it. Neither answers or grants anything.
      'delegation-relay-answer', 'delegation-relay-news', 'watcher-tell-answer',
      // The name the relaying desktop saved for this host, kept as words for the away refusal (Zach, October 27, 2026).
      'delegation-relay-name',
      // Detached runs from elsewhere (#2749): a recorded desktop asks the host to look again after its own turn ends, and
      // ends a run the host reported, which carries that desktop's own thread's mark, by its user's Stop and the host's
      // look-again rule. Only on a listener that offers detached-runs-elsewhere; neither answers or grants anything.
      'detached-runs-look', 'detached-run-elsewhere-stop',
      // A delegation on this host for a thread on another machine, asked by a recorded desktop on a listener that offers
      // delegation-remote (#1316 part 2): admitted by the host's own delegation under its own rules, never a grant.
      'delegation-remote-ask',
      // Antigravity native `/swarm` board and safe timeline screenshots for a recorded desktop's window (ADR-0223;
      // Owl only, antigravity-swarm-board): read-only, opaque screenshot IDs, never a path and never a grant.
      'antigravity-swarm-read', 'antigravity-swarm-image',
      // Parent-to-parent coordination views and on-demand reply reads for a recorded desktop's window (ADR-0216 Slice 3;
      // Owl only, thread-coordination-views): read-only, never a grant.
      'coordination-views', 'coordination-reply',
      // Cross-machine parent-to-parent coordination relay (ADR-0216 Slice 3; Owl only, thread-coordination-relay): only
      // from a recorded desktop whose hello accepted it. Target hosts enforce every ADR-0004 permission ceiling, hop cap,
      // and remote-answer clamp locally; none answers a card or grants permission.
      'coordination-relay-answer', 'coordination-relay-news', 'coordination-remote-ask',
      // A confirmation receipt for the merge, close or auto-merge the client sends next (#1691): evidence of a second step,
      // never a grant, given only for a pull request the host read for that client.
      'pull-request-confirmation',
      // Whether a desktop that accepted next-prompts wants them now (ADR-0173): the user's switch, which only decides whether
      // the host asks its providers for suggestions. It answers nothing and grants nothing.
      'next-prompts-wanted',
      // Sotto's browser for the host's own threads (ADR-0198), only for a desktop whose hello accepted `browser`. Driving,
      // sharing and Stop are the user's own acts there; answering a waiting request and the setting need a recorded desktop
      // whose remote-answer policy lets it answer, checked in the socket server.
      'browser',
      // The settled threads a phone's list leaves out, a page at a time (ADR-0028, November 1 amendment): a read of the
      // same thread records `shell` carries, with the same trust.
      'settled-threads']
    const ops = (hostRequestSchema.options as unknown as { shape: { op: { value: string } } }[]).map(option => option.shape.op.value)
    expect(ops.sort()).toEqual([...decided].sort())
  })

  it('reads the health of a host that lists every feature, and of a later one that lists many this build does not know', () => {
    // A host that listed one feature past the old cap of 64 was read as another version of Sotto (October 30, 2026).
    const health = (features: string[]) => hostHealthFeatures({ v: 1, status: 'ready', hostId: randomUUID(), pid: 1, port: 1, sottoVersion: '0.1.41', features })
    expect(health([...HOST_FEATURES])?.features).toEqual([...HOST_FEATURES])
    const later = [...HOST_FEATURES, ...Array.from({ length: 200 }, (_, index) => `later-feature-${index}`)]
    expect(health(later)?.features).toHaveLength(later.length)
    // Room for every feature to come for a long while: the list is read far past what any build lists.
    expect(HOST_FEATURES.length).toBeLessThanOrEqual(HOST_FEATURE_LIST_MAX / 4)
  })

  it('carries a check on a Watcher start as a flag on watcher-control, no operation of its own, under watcher-check-queue (#1312)', () => {
    // A host keeps its own check queue only where its Owl answer turns on Work across machines; an older host's strict
    // start refuses the flag, and a stable desktop never sends it.
    expect(HOST_FEATURES).toContain('watcher-check-queue')
    const check = watcherToolSchemas.start_thread.input.shape.check
    expect(check.safeParse(true).success).toBe(true)
    for (const value of [false, 'yes', 1]) expect(check.safeParse(value).success).toBe(false)
    const ops = (hostRequestSchema.options as unknown as { shape: { op: { value: string } } }[]).map(option => option.shape.op.value)
    expect(ops).not.toContain('check')
  })
  it('takes a waiting check out of a host’s queue with watcher-control’s own stop_thread, no operation or field of its own, under watcher-check-stop (#1637)', () => {
    // The stop names the waiting start's target, as a stop names any thread's; the host answers it exactly, as it answers
    // any operation it admitted, so a lost answer is read back by its receipt.
    expect(HOST_FEATURES).toContain('watcher-check-stop')
    const ops = (hostRequestSchema.options as unknown as { shape: { op: { value: string } } }[]).map(option => option.shape.op.value)
    // A detached run's Stop from a desktop (#2749) is the user's Stop on a run, not a check's: a check still has none.
    expect(ops.filter(op => op.includes('stop')).sort()).toEqual(['detached-run-elsewhere-stop', 'watcher-phone-prepare-stop-all', 'watcher-phone-stop-all', 'watcher-phone-stop-turn'])
    expect(Object.keys(watcherToolSchemas.stop_thread.input.shape).sort()).toEqual(['requestId', 'retryKey', 'target'])
  })
  it('sends a host\u2019s own check queue to a recorded desktop as a push under check-queue-views, no request of its own, and only ids and names (#1312)', () => {
    expect(HOST_FEATURES).toContain('check-queue-views')
    expect(HOST_DESKTOP_FEATURES).toContain('check-queue-views')
    const ops = (hostRequestSchema.options as unknown as { shape: { op: { value: string } } }[]).map(option => option.shape.op.value)
    expect(ops.filter(op => op.includes('check'))).toEqual(['check-answer'])
    const push = (checks: unknown) => hostPushSchema.safeParse({ v: 1, event: 'check-queue', checks })
    expect(push([{ id: 'ticket', whose: 'thread', thread: 'child', by: 'parent', title: 'Linux journeys', work: 'building', provider: 'codex' }]).success).toBe(true)
    expect(push([]).success).toBe(true)
    // A brief, a reply or anything else is refused, and so is a queue longer than the panel lists.
    expect(push([{ id: 'ticket', brief: 'Run the suite' }]).success).toBe(false)
    expect(push(Array.from({ length: CHECK_QUEUE_VIEW_MAX + 1 }, (_, index) => ({ id: `t${index}` }))).success).toBe(false)
  })
  it('lets only a recorded desktop that may answer have its host update itself, naming a version and never a URL or path (ADR-0088)', () => {
    expect([...REMOTE_HOST_UPDATE_ACTIONS]).toEqual([...HOST_UPDATE_REQUEST_ACTIONS])
    expect(remoteHostUpdateRefusal({ desktop: true, mayAnswer: true })).toBeNull()
    // A phone, a desktop the launch script never recorded, and a desktop whose grant was revoked with --deny-answers.
    expect(remoteHostUpdateRefusal({ desktop: false, mayAnswer: true })).toBe('forbidden')
    expect(remoteHostUpdateRefusal({ desktop: false, mayAnswer: false })).toBe('forbidden')
    expect(remoteHostUpdateRefusal({ desktop: true, mayAnswer: false })).toBe('forbidden')
    const base = { v: 1, id: 'update', session: 'session', op: 'host-update' }
    for (const action of HOST_UPDATE_REQUEST_ACTIONS) expect(hostRequestSchema.safeParse({ ...base, action }).success, action).toBe(true)
    expect(hostRequestSchema.safeParse({ ...base, action: 'install', version: '0.2.0', file: 'Sotto-host-0.2.0-linux-x64.tar.gz', sha256: 'a'.repeat(64) }).success).toBe(true)
    for (const extra of [{ releasesUrl: 'http://127.0.0.1:1' }, { installPath: '/tmp' }, { op: 'host-update', action: 'rollback' }, { sha256: 'not hex' }, { node: '/usr/bin/node' }])
      expect(hostRequestSchema.safeParse({ ...base, action: 'fetch', ...extra }).success, JSON.stringify(extra)).toBe(false)
  })
  it('admits numeric Usage reads and refreshes, and requires the answer policy for Clear', () => {
    for (const operation of ['usage-read', 'usage-refresh'] as const) {
      for (const mayAnswer of [false, true]) expect(remoteUsageRefusal(operation, mayAnswer), operation).toBeNull()
    }
    expect(remoteUsageRefusal('usage-clear', false)).toBe('forbidden')
    expect(remoteUsageRefusal('usage-clear', true)).toBeNull()
    const base = { v: 1, id: 'usage', session: 'session' }
    for (const request of [
      { ...base, op: 'usage-read', query: { providerIds: ['claude'] } },
      { ...base, op: 'usage-refresh', providerIds: ['claude'] },
      { ...base, op: 'usage-clear', request: { expectedRevision: 1 } },
    ]) {
      expect(hostRequestSchema.safeParse(request).success, request.op).toBe(true)
      expect(hostRequestSchema.safeParse({ ...request, approved: true }).success, request.op).toBe(false)
    }
    expect(hostRequestSchema.safeParse({ ...base, op: 'usage-read', query: { hostIds: ['other-host'] } }).success).toBe(false)
    expect(hostRequestSchema.safeParse({ ...base, op: 'usage-clear', request: { expectedRevision: 1, approved: true } }).success).toBe(false)
  })
  it('takes the client update line only on a listener that offers client-updates, and the waiting update-client nowhere (#480)', () => {
    for (const command of [{ type: 'queue-client-updates', providers: ['codex', 'grok'] }, { type: 'cancel-client-updates', providers: ['codex'] }] as AgentCommand[]) {
      expect(refuse(command, true), command.type).toBe('forbidden')
      expect(remoteCommandRefusal(command, { mayAnswer: false, clientUpdates: true }), command.type).toBeNull()
    }
    expect(remoteCommandRefusal({ type: 'update-client', provider: 'codex' }, { mayAnswer: true, clientUpdates: true })).toBe('forbidden')
  })
  it('takes Continue as a thread only on a listener that offers thread-starts, with no field beyond its own (#1028)', () => {
    const command = { type: 'continue-agent', threadId: 'thread', agentId: 'codex-agent-1', newThreadId: '7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b', modelId: 'codex:model', workingCopy: 'shared' } as AgentCommand
    expect(remoteCommandRefusal(command, { mayAnswer: true })).toBe('forbidden')
    expect(remoteCommandRefusal(command, { mayAnswer: false, threadStarts: true })).toBeNull()
    expect(remoteCommandRefusal({ ...command, approved: true } as unknown as AgentCommand, { mayAnswer: true, threadStarts: true })).toBe('forbidden')
    // Fork from here goes the same way (E5b).
    const fork = { type: 'fork-thread', threadId: 'thread', messageId: 'reply', newThreadId: '7a4c2e1f-0b3d-4e5f-8a9b-1c2d3e4f5a6b', modelId: 'codex:model', workingCopy: 'independent', baseBranch: 'main' } as AgentCommand
    expect(remoteCommandRefusal(fork, { mayAnswer: true })).toBe('forbidden')
    expect(remoteCommandRefusal(fork, { mayAnswer: false, threadStarts: true })).toBeNull()
    expect(remoteCommandRefusal({ ...fork, agentId: 'codex-agent-1' } as unknown as AgentCommand, { mayAnswer: true, threadStarts: true })).toBe('forbidden')
    const base = { v: 1, id: 'read', session: 'session' }
    expect(hostRequestSchema.safeParse({ ...base, op: 'start-handover', threadId: 'thread' }).success).toBe(true)
    expect(hostRequestSchema.safeParse({ ...base, op: 'start-handover', threadId: 'thread', text: 'words' }).success).toBe(false)
  })
  it('deletes a thread only on a listener that offers thread-delete, and only for a client that may answer (ADR-0140)', () => {
    const remove = { type: 'delete-thread', threadId: 'thread' } as AgentCommand
    const preview = { type: 'preview-delete-thread', threadId: 'thread' } as AgentCommand
    // A host that does not offer it refuses both, whatever the client's policy.
    expect(remoteCommandRefusal(remove, { mayAnswer: true })).toBe('forbidden')
    expect(remoteCommandRefusal(preview, { mayAnswer: true })).toBe('forbidden')
    // A deletion cannot be taken back, so it is the user's answer: pairing alone is not enough.
    expect(remoteCommandRefusal(remove, { mayAnswer: false, threadDelete: true })).toBe('forbidden')
    expect(remoteCommandRefusal(remove, { mayAnswer: true, threadDelete: true })).toBeNull()
    const ticked = { ...remove, confirmedIgnored: ['dist/'], confirmedItems: [{ path: 'dist/', fileCount: 3 }] } as AgentCommand
    expect(remoteCommandRefusal(ticked, { mayAnswer: true, threadDelete: true })).toBeNull()
    // Deleting never answers the uncommitted-changes question: a thread with them is kept.
    expect(remoteCommandRefusal({ ...remove, withUncommittedChanges: true } as unknown as AgentCommand, { mayAnswer: true, threadDelete: true })).toBe('forbidden')
    // The preview reads; it deletes nothing.
    expect(remoteCommandRefusal(preview, { mayAnswer: false, threadDelete: true })).toBeNull()
    expect(agentCommandSchema.safeParse({ type: 'clear-threads', olderThanDays: 30, threadIds: [] }).success).toBe(false)
    expect(agentCommandSchema.safeParse({ type: 'preview-clear-threads', olderThanDays: 14 }).success).toBe(false)
  })
  it('takes the user’s Babysit pull request and Stop babysitting without the answer policy, and no field beyond the pull request (ADR-0061)', () => {
    const url = 'https://github.com/o/r/pull/42'
    expect(refuse({ type: 'babysit-pull-request', threadId: 'thread', url })).toBeNull()
    expect(refuse({ type: 'stop-babysitting', threadId: 'thread', url })).toBeNull()
    expect(refuse({ type: 'babysit-pull-request', threadId: 'thread', url, startedBy: 'agent' } as AgentCommand, true)).toBe('forbidden')
  })
  it('takes git init on a new project from a paired client, as it takes the folder: it answers nothing and grants nothing', () => {
    expect(refuse({ type: 'create-project', title: 'Fresh', path: '/home/zach/Fresh', gitInit: true })).toBeNull()
    expect(refuse({ type: 'create-project', title: 'Fresh', gitInit: true })).toBeNull()
  })
  it('refuses host-local commands and fields outside the list', () => {
    for (const command of [
      { type: 'credential', slot: 'reasoning', value: 'not-a-real-key' },
      { type: 'open-thread-folder', threadId: 'thread' }, { type: 'update-client', provider: 'codex' }, { type: 'voice', action: 'mute' },
    ] as AgentCommand[]) expect(refuse(command, true), command.type).toBe('forbidden')
    expect(refuse({ type: 'interrupt', threadId: 'thread', extra: true } as unknown as AgentCommand, true)).toBe('forbidden')
    expect(refuse({ type: 'interrupt', threadId: 'thread' })).toBeNull()
    expect(remoteCommandRefusal({ type: 'send' }, { mayAnswer: false, draftRequestId: 'request' })).toBe('forbidden')
    expect(remoteCommandRefusal({ type: 'send' }, { mayAnswer: true, draftRequestId: 'request' })).toBeNull()
    expect(remoteCommandRefusal({ type: 'send' }, { mayAnswer: false, draftRequestId: null })).toBeNull()
    expect(refuse({ type: 'save-thread-draft', threadId: 'thread', draftId: 'draft', text: 'Blue' })).toBeNull()
    // The window's own refresh is a read, which asks GitHub less, not more (#820).
    expect(refuse({ type: 'refresh-thread-worktree', threadId: 'thread', background: true })).toBeNull()
  })
  it('binds an atomic Send to this socket selection and refuses every unlisted draft field', () => {
    const draft = { threadId: 'thread', text: 'Blue', attachments: [] }
    const command = { type: 'send', draft } as const
    const context = { mayAnswer: true, selectedThreadId: 'thread', draftRequestId: 'native-question' }
    expect(remoteCommandRefusal(command, context)).toBeNull()
    for (const selectedThreadId of [undefined, null, 'other-thread']) {
      expect(remoteCommandRefusal(command, { ...context, selectedThreadId })).toBe('forbidden')
    }
    expect(remoteCommandRefusal(command, { ...context, mayAnswer: false })).toBe('forbidden')
    expect(remoteCommandRefusal(command, { ...context, mayAnswer: false, draftRequestId: null })).toBeNull()
    for (const field of ['approved', 'requestId', 'providerId', 'permissionChoice', 'extra']) {
      const extended = { ...command, draft: { ...draft, [field]: 'claimed' } }
      expect(remoteCommandRefusal(extended, context), field).toBe('forbidden')
      expect(hostRequestSchema.safeParse({ v: 1, id: 'command', session: 'session', op: 'command', command: extended }).success, field).toBe(false)
    }
    expect(hostRequestSchema.safeParse({ v: 1, id: 'command', session: 'session', op: 'command', command }).success).toBe(true)
    expect(hostRequestSchema.safeParse({ v: 1, id: 'legacy', session: 'session', op: 'command', command: { type: 'send' } }).success).toBe(true)
  })
  it('binds a targeted Compose to this socket selection without changing legacy Compose', () => {
    const command = { type: 'compose' as const, threadId: 'thread', text: 'The retained draft', attachments: [] }
    const context = { mayAnswer: true, selectedThreadId: 'thread', draftRequestId: 'native-question' }
    expect(remoteCommandRefusal(command, context)).toBeNull()
    for (const selectedThreadId of [undefined, null, 'other-thread']) {
      expect(remoteCommandRefusal(command, { ...context, selectedThreadId })).toBe('forbidden')
    }
    expect(remoteCommandRefusal(command, { ...context, mayAnswer: false })).toBe('forbidden')
    expect(remoteCommandRefusal({ type: 'compose', text: 'Legacy draft' }, { mayAnswer: false })).toBeNull()
    for (const field of ['approved', 'requestId', 'providerId', 'permissionChoice', 'extra']) {
      const extended = { ...command, [field]: 'claimed' }
      expect(remoteCommandRefusal(extended, context), field).toBe('forbidden')
      expect(hostRequestSchema.safeParse({ v: 1, id: 'save', session: 'session', op: 'command', command: extended }).success, field).toBe(false)
    }
    expect(hostRequestSchema.safeParse({ v: 1, id: 'save', session: 'session', op: 'command', command }).success).toBe(true)
  })
  it('applies command admission consistently while composing', () => {
    const command = { type: 'compose', text: 'Draft text' } as const
    expect(remoteCommandRefusal(command, { mayAnswer: false, draftRequestId: 'request' })).toBe('forbidden')
    expect(remoteCommandRefusal(command, { mayAnswer: true, draftRequestId: 'request' })).toBeNull()
    expect(remoteCommandRefusal(command, { mayAnswer: false, draftRequestId: null })).toBeNull()
  })
  it('asks for the answer policy before a permission setting or discarding uncommitted work', () => {
    const gated: AgentCommand[] = [
      { type: 'create-thread', projectId: 'project', title: 'Bypass', modelId: 'devin', providerMode: 'bypass' },
      { type: 'configure-thread', threadId: 'thread', providerMode: 'bypass' },
      { type: 'create-thread', projectId: 'project', title: 'Full', modelId: 'codex', runtimeMode: 'full-access' },
      { type: 'configure-thread', threadId: 'thread', runtimeMode: 'full-access' },
      { type: 'configure-thread', threadId: 'thread', runtimeMode: 'auto-accept-edits' },
      { type: 'create-thread', projectId: 'project', title: 'Auto', modelId: 'codex', runtimeMode: 'auto' },
      { type: 'reclaim-thread-worktree', threadId: 'thread', withUncommittedChanges: true },
      { type: 'reclaim-thread-worktree', threadId: 'thread', confirmedIgnored: ['.env'] },
      // Nested work and the ignored items it takes are confirmations of their own (ADR-0041), whatever else the command carries.
      { type: 'reclaim-thread-worktree', threadId: 'thread', confirmedRepositories: [{ path: 'nested/', changeCount: 1, unpushedCommitCount: 2, kind: 'repository' }] },
      { type: 'reclaim-thread-worktree', threadId: 'thread', confirmedItems: [{ path: 'build/', fileCount: 3 }] },
      { type: 'restore-thread-branch', threadId: 'thread', withUncommittedChanges: true },
      { type: 'answer', threadId: 'thread', requestId: 'request', answer: 'Allow', approved: true },
      { type: 'save-thread-draft', threadId: 'thread', draftId: 'draft', text: 'Blue', requestId: 'request' },
    ]
    for (const command of gated) {
      expect(refuse(command, false, ['ask']), command.type).toBe('forbidden')
      expect(refuse(command, true, ['ask']), command.type).toBeNull()
    }
  })
  it('lets a device without the policy pick a mode that allows nothing and leave clean folders', () => {
    // Asking first is the runtime mode that grants nothing, so a paired device can always lower a thread back to it.
    expect(refuse({ type: 'configure-thread', threadId: 'thread', runtimeMode: 'approval-required' })).toBeNull()
    // Fast mode changes speed and price, as a model does, and answers no permission (ADR-0143).
    expect(refuse({ type: 'configure-thread', threadId: 'thread', fastMode: true })).toBeNull()
    for (const speed of ['fast', 'ultrafast', null] as const) {
      expect(refuse({ type: 'configure-thread', threadId: 'thread', speed })).toBeNull()
    }
    expect(refuse({ type: 'create-thread', projectId: 'project', title: 'Asks', modelId: 'codex', runtimeMode: 'approval-required' })).toBeNull()
    expect(refuse({ type: 'create-thread', projectId: 'project', title: 'Asks', modelId: 'devin', providerMode: 'ask' }, false, ['ask-first', 'ask'])).toBeNull()
    expect(refuse({ type: 'configure-thread', threadId: 'thread', providerMode: 'ask' }, false, ['ask-first', 'ask'])).toBeNull()
    expect(refuse({ type: 'configure-thread', threadId: 'thread', providerMode: 'ask' }, false, undefined)).toBe('forbidden')
    // Being first in the list is not what makes a mode free: Smart allows edits wherever the provider lists it.
    expect(refuse({ type: 'configure-thread', threadId: 'thread', providerMode: 'smart' }, false, ['plan'])).toBe('forbidden')
    expect(refuse({ type: 'reclaim-thread-worktree', threadId: 'thread', withUncommittedChanges: false })).toBeNull()
    expect(refuse({ type: 'restore-thread-branch', threadId: 'thread' })).toBeNull()
  })
  it('lets a paired iPhone settle and restore a thread without the answer policy, carrying only its ID', () => {
    // The iPhone's ••• menu sends these (ADR-0033). Settling stops nothing and grants nothing, so pairing is enough.
    for (const type of ['settle-thread', 'restore-thread'] as const) {
      expect(refuse({ type, threadId: 'thread' }), type).toBeNull()
      expect(refuse({ type, threadId: 'thread', projectId: 'project' } as unknown as AgentCommand), type).toBe('forbidden')
    }
  })
})

type Definition = { type: string; checks?: { _zod: { def: { check: string } } }[]; [key: string]: unknown }
const definition = (schema: unknown): Definition => (schema as { _zod: { def: Definition } })._zod.def
/**
 * The collections a paired client may send that have no bound: an array without a maximum, or a record, set or map not
 * made by `boundedRecord`. Each makes one issue per bad entry, so one frame of them could exhaust the host (#2273).
 */
function unboundedCollections(root: z.ZodType): string[] {
  const found: string[] = []
  const seen = new Set<unknown>()
  const visit = (schema: unknown, path: string): void => {
    if (!schema || seen.has(schema)) return
    seen.add(schema)
    const def = definition(schema)
    const checks = (def.checks ?? []).map(check => check._zod.def.check)
    if (boundedRecords.has(schema as z.ZodType)) { visit(definition(def.out).valueType, path + '{}'); return }
    switch (def.type) {
      case 'array': if (!checks.includes('max_length') && !checks.includes('length_equals')) found.push(path); visit(def.element, path + '[]'); return
      case 'record': case 'set': case 'map': found.push(path); return
      case 'object': for (const [key, value] of Object.entries(def.shape as object)) visit(value, path + '.' + key); if (def.catchall) visit(def.catchall, path + '.*'); return
      case 'union': (def.options as unknown[]).forEach((option, index) => visit(option, `${path}|${index}`)); return
      case 'intersection': visit(def.left, path); visit(def.right, path); return
      case 'tuple': (def.items as unknown[]).forEach((item, index) => visit(item, `${path}[${index}]`)); if (def.rest) visit(def.rest, path + '[...]'); return
      case 'optional': case 'nullable': case 'default': case 'prefault': case 'readonly': case 'nonoptional': case 'catch': visit(def.innerType, path); return
      case 'pipe': visit(def.in, path); visit(def.out, path); return
      case 'lazy': visit((def.getter as () => unknown)(), path); return
    }
  }
  visit(root, 'request')
  return found
}

describe('collections a paired client sends (#2273)', () => {
  it('bounds every array and record in a request', () => {
    expect(unboundedCollections(hostRequestSchema)).toEqual([])
  })
  it('refuses an oversized list with one issue for the list, not one for each entry', () => {
    const request = (command: Record<string, unknown>) => hostRequestSchema.safeParse({ v: 1, id: 'id', session: 'session', op: 'command', command })
    const repository = { path: 'nested/', changeCount: 0, kind: 'repository' }
    expect(request({ type: 'reclaim-thread-worktree', threadId: 'thread', confirmedRepositories: new Array(WORKTREE_CONFIRMED_REPOSITORIES_MAX).fill(repository) }).success).toBe(true)
    expect(request({ type: 'delete-thread', threadId: 'thread', confirmedIgnored: new Array(WORKTREE_CONFIRMED_ITEMS_MAX).fill('build/') }).success).toBe(true)
    for (const [field, entries] of [['confirmedRepositories', WORKTREE_CONFIRMED_REPOSITORIES_MAX], ['confirmedItems', WORKTREE_CONFIRMED_ITEMS_MAX], ['confirmedIgnored', WORKTREE_CONFIRMED_ITEMS_MAX]] as const) {
      const command = agentCommandSchema.safeParse({ type: 'reclaim-thread-worktree', threadId: 'thread', [field]: new Array(entries * 10).fill(0) })
      expect(command.error?.issues, field).toHaveLength(1)
      expect(command.error?.issues[0], field).toMatchObject({ code: 'too_big', path: [field] })
    }
  })
  it('counts an answer record\'s keys before it reads any of them', () => {
    const answers = (count: number, value: unknown) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`question-${index}`, value]))
    expect(agentQuestionAnswersSchema.safeParse(answers(1_000, { optionIds: ['yes'] })).success).toBe(true)
    const refused = agentQuestionAnswersSchema.safeParse(answers(100_000, 0))
    expect(refused.error?.issues).toHaveLength(1)
    expect(refused.error?.issues[0]).toMatchObject({ code: 'too_big', maximum: 1_000 })
  })
})
