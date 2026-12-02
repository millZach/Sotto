import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers'
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
// A scripted `muse serve` (MSP over stdio), in the shape Sotto's Muse adapter speaks. Files in the root
// steer it, as with the other fakes: `script.json` (cliVersion, schemaVersion, models, delayTurnMs,
// suppressNotifications, dropSteer), `control.json` (one driver action at a time), `oneshot.json` (side-writing text).
// `reportUsage` makes each completed reply a model call that reports `session/tokenUsage` the way Muse 1.4.9 does (turn,
// prompt tokens and the durable records it was folded from), after which this host's `usage/read` answers its subscription
// window, as Muse's serve host keeps the last one it saw; `usageChanged` also says so with `usage/changed`. `noUsageRead`
// answers `usage/read` as a client without the method does. `usage/read` on a host that has seen no model call answers `{}`.
// A process started with --no-session-log is one of Sotto's memory-only hosts (connect probe or side call):
// its frames are recorded apart, in oneshot.jsonl, and its sessions are never durable.
// Session tool servers (`config.mcpServers`) need the `sessionMcp` capability, granted when asked for unless
// script.json says `sessionMcp: false`. A host that builds a session's runtime with servers connects to each one,
// as Muse does, and records what it listed as `fixture/mcp-tools`. A later resume on the same host may leave the
// servers out, or repeat them exactly; a different set is refused, as Muse refuses it.
// The `mcp-call` action calls one tool on one of a session's servers as Muse's model would, giving up after the
// `Sotto-Tool-Wait` the server was given, as Muse gives up after its own limit, and records `fixture/mcp-call`.
// `session/start` takes a `permissionProfile` (Muse's `:ask-me` and `:auto-review`), refused when script.json says
// `permissionProfiles: false`; a session started with one reports its reviewer in `permissionState`, or the one
// script.json's `reviewerAuthority` names, to a connection that asked for the experimental API and unless script.json
// says `permissionStateHidden`. `session/read` serves a stored session without attaching it; `rejectRead` refuses it,
// `noSessionRead` answers as a host with no such method, as a memory-only one does, or by the JSON-RPC code alone when it
// is `code`, `pageRead` serves only that many of its items, naming a next page, and `holdRead` never answers it.
// `parkSetModel` holds one session/setModel for the model it names until a `release-set-model` action answers it,
// saying nothing.
// `parkInterruptEnd` answers one turn/interrupt, says `session/contextUsage` of `parkInterruptEnd` tokens, and holds the
// turn's end until a `release-interrupt-end` action, so a reader of the usage knows the answer was read before the end.
// `silentSetModel` accepts a model change without session/modelChanged, as an answer can arrive without one.
// `moveDuringApprovalMode` and `moveDuringResume` each move the session to the model they name once, saying so with
// session/modelChanged before answering session/setApprovalMode or session/resume: a resume's description is then older
// than Muse's own word.
// `session/setModel` is refused, with Muse's error shape, when script.json's `rejectSetModel` is true or lists the model,
// and never answered when `holdSetModel` is true. The `model-changed` action moves a session to another model on Muse's
// side and says so, as Muse does with session/modelChanged; `moveAfterSetModel` does the same once, to the model it
// names, after accepting a session/setModel and before answering it. Each turn the session opens records the model it ran on in
// the stored session's `turnModels`.
// A command whose `commandId` is not a UUIDv7 is refused, in Muse's own words, on the methods Muse 1.4.25 was seen to refuse
// a v4 on (`COMMAND_ID_REFUSED`); one without an ID is refused the same way. It took a v4 on session/setApprovalMode, and
// was not asked about the rest.
const root = process.argv[2]
const ephemeral = process.argv.includes('--no-session-log')
// The serve arguments Sotto started this host with, one line per process, beside the frame logs.
try { appendFileSync(join(root, 'argv.jsonl'), JSON.stringify(process.argv.slice(3)) + '\n') } catch { /* The root is the fixture's; a missing record fails its reader, not the host. */ }
const path = name => join(root, name)
const read = (name, fallback) => { try { return JSON.parse(readFileSync(path(name), 'utf8')) } catch { return fallback } }
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const record = frame => appendFileSync(path(ephemeral ? 'oneshot.jsonl' : 'requests.jsonl'), JSON.stringify({ ...frame, process: process.pid }) + '\n')
const startup = read('script.json', {})
const MODELS = startup.models ?? [{ modelId: 'fixture-model', providerId: 'meta', displayLabel: 'Fixture Muse', isDefault: true, cost: null, contextWindow: null, profileId: null }]
const pause = new Int32Array(new SharedArrayBuffer(4))
const running = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
function locked(work) {
  const lock = path('native-sessions.lock')
  for (;;) {
    try { const fd = openSync(lock, 'wx'); try { writeSync(fd, String(process.pid)) } finally { closeSync(fd) } break } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      try {
        const before = statSync(lock, { bigint: true }).ino
        const holder = Number(readFileSync(lock, 'utf8'))
        if (holder && !running(holder) && statSync(lock, { bigint: true }).ino === before) rmSync(lock, { force: true })
      } catch { /* Released meanwhile. */ }
      Atomics.wait(pause, 0, 0, 2)
    }
  }
  try { return work() } finally { rmSync(lock, { force: true }) }
}
const stored = () => read('native-sessions.json', { sessions: {}, starts: {} })
const current = () => locked(stored)
const sessions = {}
const save = () => { if (!ephemeral && Object.keys(sessions).length) locked(() => { const all = stored(); Object.assign(all.sessions, sessions); writeFileSync(path('native-sessions.json'), JSON.stringify(all)) }) }
function hold(sessionId) {
  // A session taken from disk carries no live turn: the host that ran it is gone, as with a real restart.
  if (!sessions[sessionId]) { const session = ephemeral ? undefined : current().sessions[sessionId]; if (!session) return undefined; delete session.activeTurnId; sessions[sessionId] = session }
  return sessions[sessionId]
}
const holders = () => path('holders')
function holding(sessionId, held) {
  if (ephemeral) return
  mkdirSync(holders(), { recursive: true })
  const file = join(holders(), sessionId)
  if (held) { writeFileSync(file, String(process.pid)); record({ method: 'fixture/session-resident', params: { sessionId, resident: true } }); return }
  try { if (Number(readFileSync(file, 'utf8')) === process.pid) { rmSync(file, { force: true }); record({ method: 'fixture/session-resident', params: { sessionId, resident: false } }) } } catch { /* Not held here. */ }
}
const held = new Set()
const cursor = session => `cursor-${session.items.length}-${session.items.reduce((sum, item) => sum + item.revision, 0)}`
const REVIEWERS = { ':ask-me': 'human', ':read-only': 'human', ':auto-review': 'autoReview', ':unrestricted': 'none' }
// `reopenedAsDefault` describes a resumed or read session by the catalog's default model, as Muse 1.4.10 does, though
// the session runs the model it was started on or last set to, as its start reply and session/modelChanged say.
// `approvalMode` describes every session with it, whatever mode it is in, and null leaves it out.
const described = session => { const { approvalMode } = read('script.json', {}); return approvalMode === undefined ? { mode: session.mode, source: 'startup', lastCommandId: null } : approvalMode ?? undefined }
const view = (session, reopened = false) => ({
  sessionId: session.sessionId, path: `fixture:///${session.sessionId}`, status: session.activeTurnId ? 'running' : 'idle', ephemeral,
  modelId: reopened && read('script.json', {}).reopenedAsDefault ? MODELS.find(model => model.isDefault)?.modelId ?? session.modelId : session.modelId, providerId: 'meta', workspaceRoot: session.cwd, cwd: session.cwd, approvalMode: described(session),
  activeTurnId: session.activeTurnId ?? null, turnCount: session.turns ?? 0, createdAt: session.createdAt, updatedAt: session.createdAt,
  ...(session.profileId && experimental && !read('script.json', {}).permissionStateHidden ? { permissionState: { profileId: session.profileId, reviewerAttached: false,
    reviewerAuthority: read('script.json', {}).reviewerAuthority ?? REVIEWERS[session.profileId] ?? 'autoReview' } } : {}),
})
// The approval modes a real Muse has been seen to name or take (docs/verification/muse-provider.md). Any other is refused.
const APPROVAL_MODES = ['denyUnmatched', 'promptUnmatched', 'onRequest', 'allowAll']
const notify = (method, params) => send({ method, params })
function approvalUpdate(approval) {
  return { approvalId: approval.approvalId, sessionId: approval.sessionId, subject: approval.subject,
    availableChoices: approval.availableChoices, currentRequirementId: approval.currentRequirementId,
    change: { kind: 'requirementAdvanced', requirementId: approval.currentRequirementId } }
}
function advanceApproval(approval) {
  const sourceIndex = approval.currentRequirementId.sourceIndex + 1
  approval.currentRequirementId = { approvalId: approval.approvalId, sourceIndex }
  approval.subject = { ...approval.subject, command: `${approval.fixtureCommand} (stage ${sourceIndex + 1})` }
}
function requestApproval(session, action) {
  const approvalId = `approval-${randomUUID()}`
  const tool = action.toolName !== undefined
  const approval = { approvalId, sessionId: session.sessionId, turnId: session.activeTurnId ?? 'unknown', toolName: tool ? action.toolName : 'bash', toolCallId: `call-${approvalId}`,
    itemId: `item-${approvalId}`, rawArgs: JSON.stringify(tool ? {} : { command: action.text }), streamSeq: 1, subject: tool ? { kind: 'tool', toolName: action.toolName } : { kind: 'shell', command: action.text },
    warnings: [], judge: { lane: 'policy', verdict: 'prompt', adopted: true }, requirements: [{ approvalId, sourceIndex: 0, promptSeq: 1, status: 'current' }],
    availableChoices: action.choices ?? [{ choiceId: 'yes', decision: 'approved', label: 'Allow once', scope: 'once' }, { choiceId: 'no', decision: 'denied', label: 'Deny', scope: 'once' }],
    currentRequirementId: { approvalId, sourceIndex: 0 }, askedAt: stamp(), fixtureCommand: action.text,
    ...(action.subagent ? { subagentOrigin: { childRunId: `run-${approvalId}`, childSessionId: `child-${approvalId}`, subagentId: 'researcher' } } : {}),
    fixtureStages: action.stages ?? 1, fixtureUpdateTiming: action.updateTiming ?? 'before' }
  session.pendingApprovals = [...(session.pendingApprovals ?? []), approval]; save()
  if (!read('script.json', {}).suppressApproval) notify('approval/requested', approval)
}
const askedInputs = session => (session.pendingInputs ?? []).map(item => ({ userInputId: item.userInputId, sessionId: session.sessionId, turnId: session.activeTurnId ?? 'unknown',
  toolName: 'request_user_input', questions: item.questions ?? [{ id: 'q1', header: 'Fixture', question: item.text, selection: { mode: 'single' }, options: [] }] }))
function addItem(session, item, tell = true) {
  const at = session.items.findIndex(candidate => candidate.itemId === item.itemId)
  if (at >= 0) session.items[at] = item; else session.items.push(item)
  save()
  if (tell) notify(item.status === 'inProgress' && at < 0 ? 'item/started' : item.status === 'inProgress' ? 'item/updated' : 'item/completed',
    { sessionId: session.sessionId, item, viewCursor: cursor(session) })
}
let clock = 0
const stamp = () => new Date(Date.UTC(2026, 9, 12, 12, 0, clock++)).toISOString()
function openTurn(session, commandId, text, steered = false, displayText = undefined) {
  const turnId = session.activeTurnId ?? `turn-${randomUUID()}`
  if (!session.activeTurnId) { session.activeTurnId = turnId; session.turns = (session.turns ?? 0) + 1; session.turnModels = [...(session.turnModels ?? []), session.modelId]; notify('turn/started', { sessionId: session.sessionId, turnId, ...(commandId ? { commandId } : {}), viewCursor: cursor(session) }) }
  // script.json may have Muse keep no display text (`dropDisplayText`), or cut the message to `truncateUserText` characters.
  const script = read('script.json', {})
  if (script.dropDisplayText) displayText = undefined
  const cut = script.truncateUserText !== undefined && text.length > script.truncateUserText
  if (cut) { text = text.slice(0, script.truncateUserText); if (displayText !== undefined) displayText = displayText.slice(0, script.truncateUserText) }
  addItem(session, { itemId: `item-${randomUUID()}`, kind: 'userMessage', status: 'completed', revision: 1, turnId, recordedAt: stamp(), text, ...(displayText !== undefined ? { displayText } : {}), ...(cut ? { truncated: true } : {}), ...(commandId ? { commandId } : {}), ...(steered ? { steered: true } : {}) }, !script.suppressUserMessage)
  return turnId
}
/** The session whose turn `dropSteer: 'gap-end-on-read'` ends just before answering its next resume. */
let endOnResume
function endTurn(session, terminal = 'completed', error = undefined) {
  const turnId = session.activeTurnId
  if (!turnId) return
  session.activeTurnId = undefined; save()
  if (!read('script.json', {}).suppressTurnCompleted) notify('turn/completed', { sessionId: session.sessionId, turnId, terminal, durationMs: 1, viewCursor: cursor(session), ...(error ? { error, reason: error.message } : {}) })
}
/** This host's last-observed subscription window, which only a model call fills, as on Muse's serve host. */
let hostUsage
let usageCalls = 0
function reportUsage(session) {
  const script = read('script.json', {})
  if (!script.reportUsage) return
  usageCalls++
  const record = `record-${session.sessionId}-${usageCalls}`
  session.usageTotals = { prompt: (session.usageTotals?.prompt ?? 0) + 100, output: (session.usageTotals?.output ?? 0) + 7 }
  notify('session/tokenUsage', { sessionId: session.sessionId, turnId: session.activeTurnId ?? 'unknown', modelId: session.modelId, promptTokens: 100, totalTokens: 107,
    usage: { inputTokens: 100, outputTokens: 7, cachedTokens: 40, cacheReadTokens: 40, cacheWriteTokens: 5, reasoningTokens: 2 },
    cumulative: { promptTokens: session.usageTotals.prompt, outputTokens: session.usageTotals.output, totalTokens: session.usageTotals.prompt + session.usageTotals.output },
    sourceRange: { first: { id: record, sequence: usageCalls }, last: { id: record, sequence: usageCalls }, stream: { id: session.sessionId, kind: 'session' } },
    viewCursor: cursor(session) })
  hostUsage = script.reportUsage === true ? { observedAtMs: Date.now(), tier: 'fixture-tier',
    window: { resetsAtMs: Date.now() + 3 * 3_600_000, usedPercent: 12, windowDurationMins: 300 },
    weekly: { resetsAtMs: Date.now() + 4 * 86_400_000, usedPercent: 47 } } : script.reportUsage
}
function completeReply(session, text) {
  const itemId = `item-${randomUUID()}`
  const base = { itemId, kind: 'agentMessage', status: 'inProgress', revision: 1, turnId: session.activeTurnId ?? null, recordedAt: stamp(), text: '' }
  addItem(session, base)
  notify('item/delta', { sessionId: session.sessionId, itemId, delta: text, field: 'text', viewCursor: cursor(session) })
  addItem(session, { ...base, status: 'completed', revision: 2, text })
  reportUsage(session)
  endTurn(session)
  if (hostUsage && read('script.json', {}).usageChanged) notify('usage/changed', hostUsage)
}
let seenAction, pendingListReply, parkedSetModel, parkedInterruptEnd, parkedFork
function check() {
  if (ephemeral) return
  const action = read('control.json', undefined)
  if (!action || action.id === seenAction) return
  const session = action.sessionId ? sessions[action.sessionId] : undefined
  if (!session) return
  seenAction = action.id
  rmSync(path('control.json'), { force: true })
  if (action.type === 'takeover') openTurn(session, undefined, action.text)
  else if (action.type === 'complete') completeReply(session, action.text)
  else if (action.type === 'reply-start') addItem(session, { itemId: `item-${randomUUID()}`, kind: 'agentMessage', status: 'inProgress', revision: 1,
    turnId: session.activeTurnId ?? null, recordedAt: stamp(), text: action.text })
  // Work a turn leaves running, shaped on Muse Code 1.4.20's live frames (#2636): `background` opens a toolCall (`kind:
  // 'command'`), a workflow or a standalone subagent and, with `text`, completes the turn while it is still in progress.
  // `background-end` completes it on the turn that started it, and Muse then runs a turn of its own to report it.
  else if (action.type === 'background') {
    // Muse's items always name a turn; with none running, the work comes in a turn of Muse's own.
    if (!session.activeTurnId) { session.activeTurnId = `turn-${randomUUID()}`; save(); notify('turn/started', { sessionId: session.sessionId, turnId: session.activeTurnId, viewCursor: cursor(session) }) }
    const kind = action.kind ?? 'command', itemId = `item-${randomUUID()}`
    const item = kind === 'workflow' ? { itemId, kind: 'workflow', status: 'inProgress', revision: 1, turnId: session.activeTurnId ?? null, recordedAt: stamp(), entryId: action.description, fallbackText: `Workflow: ${action.description}` }
      : kind === 'subagent' ? { itemId, kind: 'subagent', status: 'inProgress', revision: 1, turnId: session.activeTurnId ?? null, recordedAt: stamp(), controlStatus: 'running', objective: action.description, ...(action.workflowRunId ? { workflowRunId: action.workflowRunId } : {}) }
      : { itemId, kind: 'toolCall', status: 'inProgress', revision: 1, turnId: session.activeTurnId ?? null, recordedAt: stamp(), tool: 'exec_command', callId: `call-${randomUUID()}`, args: JSON.stringify({ command: action.command ?? 'sleep 45', description: action.description }) }
    session.backgroundItems = [...session.backgroundItems ?? [], item]; save()
    addItem(session, item)
    if (typeof action.text === 'string') completeReply(session, action.text)
  }
  else if (action.type === 'background-end') {
    const item = (session.backgroundItems ?? []).shift(); save()
    if (item) {
      // `controlStatus` gives a subagent's own ending, such as Muse's `resultReady`, `timedOut` or `rejected`.
      addItem(session, { ...item, status: action.status ?? 'completed', revision: item.revision + 1, ...(item.kind === 'subagent' ? { controlStatus: action.controlStatus ?? 'closed' } : {}) })
      if (action.report !== false) {
        const turnId = `turn-${randomUUID()}`
        session.activeTurnId = turnId; session.turns = (session.turns ?? 0) + 1; save()
        notify('turn/started', { sessionId: session.sessionId, turnId, viewCursor: cursor(session) })
        completeReply(session, action.reply ?? 'It finished.')
      }
    }
  }
  else if (action.type === 'tool-item') addItem(session, { itemId: `item-${randomUUID()}`, kind: 'toolCall', status: 'completed', revision: 1,
    turnId: session.activeTurnId ?? null, recordedAt: stamp(), tool: action.tool ?? 'read_file', callId: `call-${randomUUID()}`, args: '{}' })
  else if (action.type === 'exit') process.exit(0)
  else if (action.type === 'release-set-model') { const answer = parkedSetModel; parkedSetModel = undefined; answer?.() }
  else if (action.type === 'release-fork') { const answer = parkedFork; parkedFork = undefined; answer?.() }
  else if (action.type === 'release-interrupt-end') { const end = parkedInterruptEnd; parkedInterruptEnd = undefined; end?.() }
  // `line` writes any one line, as it is.
  else if (action.type === 'line') process.stdout.write(action.line + '\n')
  else if (action.type === 'malformed') notify('item/delta', { sessionId: session.sessionId, itemId: 1 })
  else if (action.type === 'usage') {
    // How full the context is, then token counts that arrive after it.
    notify('session/contextUsage', { sessionId: session.sessionId, usedTokens: action.context })
    notify('session/tokenUsage', { sessionId: session.sessionId, usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 }, cumulative: { promptTokens: 10, outputTokens: 5 } })
  }
  else if (action.type === 'gap') {
    if (action.text) addItem(session, { itemId: `item-${randomUUID()}`, kind: 'agentMessage', status: 'completed', revision: 1,
      turnId: session.activeTurnId ?? null, recordedAt: stamp(), text: action.text }, false)
    notify('view/gap', { sessionId: session.sessionId })
    if (action.repeat) notify('view/gap', { sessionId: session.sessionId })
  }
  else if (action.type === 'question') {
    const userInputId = `input-${randomUUID()}`
    const questions = [{ id: 'q1', header: 'Fixture', question: action.text, selection: { mode: 'single' }, options: [] },
      ...(action.optional ? [{ id: 'q2', header: 'Optional', question: 'Anything else?', selection: { mode: 'single', minSelections: 0 }, options: [] }] : [])]
    session.pendingInputs = [...(session.pendingInputs ?? []), { userInputId, text: action.text, questions }]; save()
    if (!read('script.json', {}).suppressQuestion) notify('userInput/requested', { userInputId, sessionId: session.sessionId, turnId: session.activeTurnId ?? 'unknown', toolName: 'request_user_input', questions, ...(action.omit ? { [action.omit]: undefined } : {}) })
  } else if (action.type === 'permission-update') {
    const approval = session.pendingApprovals?.[0]
    if (!approval) return
    advanceApproval(approval); save()
    // `omit` leaves one field out of what Muse says, here and in a repeat or a question.
    if (!action.silent) notify('approval/updated', { ...approvalUpdate(approval), ...(action.omit ? { [action.omit]: undefined } : {}) })
  } else if (action.type === 'repeat-permission') {
    // Muse asks again for the first approval it holds, as a race can, with nothing about it changed.
    const approval = session.pendingApprovals?.[0]
    if (approval) notify('approval/requested', { ...approval, ...(action.omit ? { [action.omit]: undefined } : {}) })
  } else if (action.type === 'permission-read-release') {
    pendingListReply?.(); pendingListReply = undefined
  } else if (action.type === 'permission') {
    requestApproval(session, action)
  } else if (action.type === 'tool-permission') {
    if (!session.activeTurnId) openTurn(session, undefined, 'A turn that calls a tool')
    requestApproval(session, action)
  } else if (action.type === 'mcp-call') void callTool(session, action)
  else if (action.type === 'model-changed') {
    session.modelId = action.modelId; save()
    notify('session/modelChanged', { sessionId: session.sessionId, modelId: session.modelId })
  }
}
/** One tool call as Muse's model makes it, on the session's server whose name is the plain name and the thread's suffix. */
async function callTool(session, action) {
  const servers = sessionServers.get(session.sessionId) ?? {}
  const name = Object.keys(servers).find(key => key === action.server || key.replace(/_[0-9a-f]{10}$/u, '') === action.server)
  const server = name ? servers[name] : undefined
  const started = Date.now()
  if (!server) { record({ method: 'fixture/mcp-call', params: { sessionId: session.sessionId, server: action.server, tool: action.tool, missing: true } }); return }
  const limit = Number(server.headers?.['Sotto-Tool-Wait'] ?? 300) * 1000
  try {
    const response = await globalThis.fetch(server.url, { method: 'POST', signal: globalThis.AbortSignal.timeout(limit),
      headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name: action.tool, arguments: action.arguments ?? {} } }) })
    const reply = await response.json()
    record({ method: 'fixture/mcp-call', params: { sessionId: session.sessionId, server: name, tool: action.tool, callId: action.callId,
      elapsedMs: Date.now() - started, limitMs: limit, result: reply.result?.structuredContent ?? null } })
  } catch (error) {
    record({ method: 'fixture/mcp-call', params: { sessionId: session.sessionId, server: name, tool: action.tool, callId: action.callId,
      elapsedMs: Date.now() - started, limitMs: limit, timedOut: error?.name === 'TimeoutError' || error?.name === 'AbortError' } })
  }
}
setInterval(check, 20)
record({ method: 'fixture/process', params: { pid: process.pid, version: startup.cliVersion ?? '1.1.1', args: process.argv.slice(3), environment: Object.fromEntries(Object.entries(process.env).filter(([key]) => ['META_API_KEY'].includes(key))) } })
process.on('exit', () => { for (const sessionId of held) holding(sessionId, false); save() })
let granted = []
let experimental = false
/** What this host built each session's runtime with: the servers' JSON, or null for none. */
const loadedServers = new Map()
// `compactedToolsBug` plays Muse 1.4.12: a compacted session whose runtime a new host builds with tool servers fails
// every turn at once with a config error. A fork of it builds cleanly; the fork's runtime loads, without servers, in the
// host that made it, and its history is rebuilt: the compaction's summary takes the first message's item, and an
// assistant item Muse writes itself follows it. A commandId asked again answers the copy it made. `rejectFork` refuses session/fork.
// `holdFork` makes the copy and answers only once the driver's `release-fork` says so.
const auditBroken = new Set()
const AUDIT_FAILED = { kind: 'configError', message: 'invalid run configuration: MCP startup audit failed; MCP is disabled for this runtime', retryable: false }
/** The servers themselves, by session, for the model's tool calls. */
const sessionServers = new Map()
const capabilityRequired = id => send({ id, error: { code: -32010, message: 'capability required', data: { kind: 'capabilityRequired', capability: 'sessionMcp' } } })
async function listServerTools(sessionId, servers) {
  for (const [name, server] of Object.entries(servers)) {
    const post = async (body, id) => {
      const response = await globalThis.fetch(server.url, { method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), ...body }) })
      return id === undefined ? undefined : (await response.json()).result
    }
    try {
      await post({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }, 1)
      await post({ method: 'notifications/initialized' })
      const listed = await post({ method: 'tools/list', params: {} }, 2)
      record({ method: 'fixture/mcp-tools', params: { sessionId, server: name, transport: server.transport, mode: server.mode, wait: server.headers?.['Sotto-Tool-Wait'] ?? null,
        tools: listed.tools.map(tool => ({ name: tool.name, readOnly: tool.annotations?.readOnlyHint === true })) } })
    } catch { record({ method: 'fixture/mcp-tools', params: { sessionId, server: name, failed: true } }) }
  }
}
/** Build a session's runtime on this host, or check a later resume against it. False when Muse would refuse the config. */
function load(sessionId, config) {
  const servers = config?.mcpServers && Object.keys(config.mcpServers).length ? config.mcpServers : null
  if (loadedServers.has(sessionId)) return config?.mcpServers === undefined || loadedServers.get(sessionId) === JSON.stringify(servers)
  loadedServers.set(sessionId, JSON.stringify(servers))
  if (servers && sessions[sessionId]?.compacted && read('script.json', {}).compactedToolsBug) auditBroken.add(sessionId)
  if (servers) { sessionServers.set(sessionId, servers); void listServerTools(sessionId, servers) }
  return true
}
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const COMMAND_ID_REFUSED = {
  'session/start': 'invalid session/start commandId: expected UUIDv7',
  'session/fork': 'invalid commandId: expected UUIDv7',
  ...Object.fromEntries(['turn/start', 'turn/interrupt', 'session/setModel', 'session/compact'].map(method => [method, `Invalid params: invalid ${method} commandId: expected UUIDv7`])),
}
const textOf = input => (input ?? []).filter(part => part?.type === 'text').map(part => part.text).join('')
createInterface({ input: process.stdin }).on('line', line => {
  check()
  const frame = JSON.parse(line); record(frame)
  if (!frame.method) { appendFileSync(path('violations.jsonl'), JSON.stringify({ reason: 'A client reply Muse never asked for' }) + '\n'); return }
  const p = frame.params ?? {}; const script = read('script.json', {})
  const result = value => send({ id: frame.id, result: value })
  const fail = (kind, message, reason) => send({ id: frame.id, error: { code: -32602, message, data: { kind, ...(reason ? { reason } : {}) } } })
  // `exitOn` ends this host on the method it names, before that is answered. `answers` gives a method the line it is answered
  // with instead, as it is written but for `$id`, so it need not be one Muse would write.
  if (script.exitOn === frame.method) process.exit(0)
  if (script.answers?.[frame.method]) { process.stdout.write(script.answers[frame.method].replace('$id', frame.id) + '\n'); return }
  if (Object.hasOwn(COMMAND_ID_REFUSED, frame.method) && !UUID_V7.test(p.commandId)) { fail('invalidParams', COMMAND_ID_REFUSED[frame.method]); return }
  if (frame.method === 'initialize') {
    granted = script.sessionMcp !== false && startup.sessionMcp !== false && (p.capabilities?.requestedCapabilities ?? []).includes('sessionMcp') ? ['sessionMcp'] : []
    experimental = p.capabilities?.experimentalApi === true
    result({ grantedCapabilities: granted, serverInfo: { name: 'muse-code-fixture', title: 'Muse fixture', version: startup.cliVersion ?? '1.1.1' }, schema: { family: 'msp', version: startup.schemaVersion ?? 1 }, sessionDurability: { state: 'durable' }, userAgent: 'fixture', museHome: root, workspaceTrust: { state: 'untrusted' }, subagentControl: { state: 'disabled' }, requests: {}, notifications: {} })
  } else if (frame.method === 'initialized') { /* A notification. */ }
  else if (frame.method === 'model/list') result({ models: MODELS, defaultModelId: MODELS.find(model => model.isDefault)?.modelId ?? null, source: script.catalogSource ?? startup.catalogSource ?? (MODELS.length ? 'providerCatalog' : 'bundledCatalog') })
  else if (frame.method === 'session/start') {
    if (p.config?.mcpServers && !granted.includes('sessionMcp')) { capabilityRequired(frame.id); return }
    if (p.approvalMode !== undefined && !APPROVAL_MODES.includes(p.approvalMode)) { fail('invalidParams', `Unknown approval mode ${p.approvalMode}`); return }
    if (script.ceiling && ['allowAll', 'onRequest'].includes(p.approvalMode)) { fail('commandRejected', 'Refused by the fixture ceiling', 'approval_mode_ceiling'); return }
    if (p.permissionProfile !== undefined && (script.permissionProfiles === false || ephemeral)) { fail('commandRejected', 'Unknown permission profile', ephemeral ? 'permission_profile_ephemeral_fixed' : 'permission_profile_unknown'); return }
    let sessionId = p.sessionId
    if (!sessionId && !ephemeral) {
      const all = current()
      sessionId = all.starts[p.commandId]
      if (sessionId && all.startRequests?.[p.commandId] !== JSON.stringify(p)) { fail('commandRejected', 'Changed replay payload', 'command_id_conflict'); return }
    }
    if (!sessionId) sessionId = ephemeral ? `side-${randomUUID()}` : randomUUID()
    let session = hold(sessionId)
    if (!session) {
      session = { sessionId, cwd: p.workspaceRoot, modelId: p.modelId ?? 'fixture-model', mode: p.approvalMode ?? 'promptUnmatched', items: [], createdAt: stamp(), pendingApprovals: [], pendingInputs: [],
        ...(p.permissionProfile ? { profileId: p.permissionProfile } : {}) }
      sessions[sessionId] = session
      if (!ephemeral) locked(() => { const all = stored(); all.starts[p.commandId] = sessionId; (all.startRequests ??= {})[p.commandId] = JSON.stringify(p); all.sessions[sessionId] = session; writeFileSync(path('native-sessions.json'), JSON.stringify(all)) })
      held.add(sessionId); holding(sessionId, true)
    }
    if (!load(sessionId, p.config)) { fail('commandRejected', 'Session tool servers conflict with the loaded runtime', 'session_configuration_conflict'); return }
    if (!ephemeral && script.loseStartAckOnce) { writeFileSync(path('script.json'), JSON.stringify({ ...script, loseStartAckOnce: false })); return }
    result({ session: view(session), viewCursor: cursor(session) })
  } else if (frame.method === 'session/resume') {
    if (script.rejectResume) { fail('commandRejected', 'Scripted resume refusal'); return }
    if (p.config?.mcpServers && !granted.includes('sessionMcp')) { capabilityRequired(frame.id); return }
    const session = hold(p.sessionId)
    if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    if (!load(session.sessionId, p.config)) { fail('commandRejected', 'Session tool servers conflict with the loaded runtime', 'session_configuration_conflict'); return }
    held.add(session.sessionId); holding(session.sessionId, true)
    if (endOnResume === session.sessionId) { endOnResume = undefined; endTurn(session) }
    const pendingRequests = [...(session.pendingApprovals ?? []).map(item => ({ kind: 'approval', approvalId: item.approvalId })),
      ...(session.pendingInputs ?? []).map(item => ({ kind: 'userInput', userInputId: item.userInputId }))]
    const snapshot = globalThis.structuredClone({ session: view(session, true), history: { mode: 'inline', items: p.excludeItems ? null : session.items, totalItemCount: session.items.length, nextCursor: null, snapshot: null }, pendingRequests, viewCursor: cursor(session) })
    // `resumeAsksAgain` has Muse ask for everything it holds again before it answers the resume, each approval without the
    // field it names when it names one.
    if (script.resumeAsksAgain) {
      for (const approval of session.pendingApprovals ?? []) notify('approval/requested', { ...approval, [script.resumeAsksAgain]: undefined })
      for (const input of askedInputs(session)) notify('userInput/requested', input)
    }
    if (script.moveDuringResume) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, moveDuringResume: undefined }))
      session.modelId = script.moveDuringResume; save()
      notify('session/modelChanged', { sessionId: session.sessionId, modelId: session.modelId })
    }
    if (script.resumeReplyRace) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, resumeReplyRace: undefined }))
      const item = session.items.findLast(candidate => candidate.kind === 'agentMessage' && candidate.status === 'inProgress')
      const suffix = script.resumeReplyRace.suffix
      notify('item/delta', { sessionId: session.sessionId, itemId: item.itemId, delta: suffix, field: 'text', viewCursor: cursor(session) })
      const updated = { ...item, text: item.text + suffix }
      if (script.resumeReplyRace.complete) {
        addItem(session, { ...updated, status: 'completed', revision: item.revision + 1 })
        endTurn(session)
      } else addItem(session, updated, false)
      result(snapshot)
      notify('session/contextUsage', { sessionId: session.sessionId, usedTokens: 655 })
    } else if (script.resumeTurnRace) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, resumeTurnRace: undefined }))
      if (script.resumeTurnRace === 'start') openTurn(session, undefined, 'A newer native turn')
      else if (script.resumeTurnRace === 'complete') completeReply(session, 'Finished after the resume snapshot')
      result(snapshot)
      notify('session/contextUsage', { sessionId: session.sessionId, usedTokens: 654 })
    } else result(snapshot)
  } else if (frame.method === 'session/read') {
    if (script.holdRead) return
    if (script.noSessionRead === 'code') { send({ id: frame.id, error: { code: -32601, message: 'method not found' } }); return }
    if (script.noSessionRead) { fail('methodNotFound', 'method not found'); return }
    if (script.rejectRead) { fail('commandRejected', 'Scripted read refusal'); return }
    const session = sessions[p.sessionId] ?? (ephemeral ? undefined : current().sessions[p.sessionId])
    if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    result({ session: view(session, true), history: { mode: 'inline', items: p.excludeItems === false ? session.items.slice(0, script.pageRead) : null, totalItemCount: session.items.length, nextCursor: script.pageRead < session.items.length ? 'page-2' : null, snapshot: null }, pendingRequests: [], viewCursor: cursor(session) })
  } else if (frame.method === 'session/list') result({ sessions: Object.values(ephemeral ? sessions : current().sessions).map(view) })
  else if (frame.method === 'session/setModel') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    if (script.holdSetModel) return
    if (script.rejectSetModel === true || script.rejectSetModel?.includes?.(p.model.modelId)) { fail('commandRejected', 'Refused by the fixture', 'model_unavailable'); return }
    if (script.parkSetModel === p.model.modelId) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, parkSetModel: undefined }))
      parkedSetModel = () => {
        const previous = session.modelId; session.modelId = p.model.modelId; save()
        result({ modelId: p.model.modelId, previousModelId: previous })
      }
      return
    }
    const previousModelId = session.modelId; session.modelId = p.model.modelId; save()
    if (!script.silentSetModel) notify('session/modelChanged', { sessionId: session.sessionId, modelId: session.modelId })
    if (script.moveAfterSetModel) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, moveAfterSetModel: undefined }))
      session.modelId = script.moveAfterSetModel; save()
      notify('session/modelChanged', { sessionId: session.sessionId, modelId: session.modelId })
    }
    result({ modelId: p.model.modelId, previousModelId })
  } else if (frame.method === 'session/setApprovalMode') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    if (!APPROVAL_MODES.includes(p.mode)) { fail('invalidParams', `Unknown approval mode ${p.mode}`); return }
    if (script.ceiling && ['allowAll', 'onRequest'].includes(p.mode)) { fail('commandRejected', 'Refused by the fixture ceiling', 'approval_mode_ceiling'); return }
    const applyOutcome = session.mode === p.mode ? 'noop' : 'completed'; session.mode = p.mode; save()
    const effectiveMode = { mode: p.mode, source: 'approvalReconfigure', lastCommandId: p.commandId }
    notify('session/approvalModeChanged', { sessionId: session.sessionId, commandId: p.commandId, clientName: 'sotto', mode: p.mode, source: effectiveMode.source, viewCursor: cursor(session) })
    if (script.moveDuringApprovalMode) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, moveDuringApprovalMode: undefined }))
      session.modelId = script.moveDuringApprovalMode; save()
      notify('session/modelChanged', { sessionId: session.sessionId, modelId: session.modelId })
    }
    result({ commandId: p.commandId, status: 'accepted', applyOutcome, effectiveMode })
  } else if (frame.method === 'turn/start' || frame.method === 'turn/steer') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    const steer = frame.method === 'turn/steer'
    // `dropSteer` admits one steer and never delivers it, as Muse does when the turn ends first (#1408): `end-turn` ends the
    // turn just after acknowledging, `end-turn-first` just before, and `hold` leaves the turn running for a later end.
    // `gap` takes the steer but the stream drops its user message, says so with a gap, and ends the turn before the read.
    // `gap-end-on-read` does not take it, says there was a gap, and ends the turn while answering the read after it.
    if (steer && script.dropSteer && session.activeTurnId) {
      const { dropSteer } = script
      writeFileSync(path('script.json'), JSON.stringify({ ...script, dropSteer: undefined }))
      if (dropSteer === 'gap') {
        const turnId = session.activeTurnId
        addItem(session, { itemId: `item-${randomUUID()}`, kind: 'userMessage', status: 'completed', revision: 1, turnId, recordedAt: stamp(), text: textOf(p.input), commandId: p.commandId, steered: true }, false)
        result({ turnId, disposition: 'steered' })
        notify('view/gap', { sessionId: session.sessionId })
        endTurn(session)
        return
      }
      if (dropSteer === 'gap-end-on-read') {
        endOnResume = session.sessionId
        result({ turnId: session.activeTurnId, disposition: 'steered' })
        notify('view/gap', { sessionId: session.sessionId })
        return
      }
      if (dropSteer === 'end-turn-first') endTurn(session)
      result({ turnId: session.activeTurnId ?? p.expectedTurnId, disposition: 'steered' })
      if (dropSteer === 'end-turn') setImmediate(() => endTurn(session))
      return
    }
    const go = () => {
      const turnId = openTurn(session, p.commandId, textOf(p.input), steer, p.displayText)
      if (auditBroken.has(session.sessionId)) { setImmediate(() => endTurn(session, 'failed', AUDIT_FAILED)); return turnId }
      if (ephemeral) completeReply(session, read('oneshot.json', {}).text ?? 'Fixture title')
      return turnId
    }
    if (script.delayTurnMs) {
      const { delayTurnMs } = script
      writeFileSync(path('script.json'), JSON.stringify({ ...script, delayTurnMs: 0 }))
      setTimeout(() => { const turnId = go(); result({ turnId, disposition: steer ? 'steered' : 'started' }) }, delayTurnMs)
    } else result({ turnId: go(), disposition: steer ? 'steered' : 'started' })
  } else if (frame.method === 'turn/interrupt') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    result({ outcome: 'interruptQueued' })
    // Stopping the turn cancels what it was waiting on, as Muse does: the requests resolve without anyone's decision.
    for (const approval of session.pendingApprovals ?? []) notify('approval/resolved', { approvalId: approval.approvalId, sessionId: session.sessionId, decision: 'cancelled', resolvedBy: 'policy' })
    for (const input of session.pendingInputs ?? []) notify('userInput/settled', { userInputId: input.userInputId, sessionId: session.sessionId, outcome: 'cancelled' })
    session.pendingApprovals = []; session.pendingInputs = []; save()
    if (script.parkInterruptEnd) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, parkInterruptEnd: undefined }))
      notify('session/contextUsage', { sessionId: session.sessionId, usedTokens: script.parkInterruptEnd })
      parkedInterruptEnd = () => endTurn(session, 'cancelled')
      return
    }
    endTurn(session, 'cancelled')
  } else if (frame.method === 'approval/listPending') {
    // `rejectPendingList` refuses every read of the open requests while it is set, as the kind it names when it names one,
    // and `pendingList` is served in place of them.
    if (script.rejectPendingList) { fail(script.rejectPendingList === true ? 'commandRejected' : script.rejectPendingList, 'Scripted list refusal'); return }
    if (script.pendingList !== undefined) { result(script.pendingList); return }
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    const snapshot = globalThis.structuredClone({ approvals: session.pendingApprovals ?? [], userInputs: askedInputs(session) })
    if (script.pendingListRace) {
      writeFileSync(path('script.json'), JSON.stringify({ ...script, pendingListRace: undefined, holdPendingList: undefined }))
      if (script.pendingListRace === 'request') requestApproval(session, { text: 'A new approval after the read' })
      else if (script.pendingListRace === 'stage') {
        const approval = session.pendingApprovals[0]; advanceApproval(approval); save()
        notify('approval/updated', approvalUpdate(approval))
      } else if (script.pendingListRace === 'resolved') {
        const approval = session.pendingApprovals.shift(); save()
        notify('approval/resolved', { sessionId: session.sessionId, approvalId: approval.approvalId, decision: 'denied' })
      }
      const reply = () => {
        result(snapshot)
        // A later observable stream fact proves the preceding stale read response was drained.
        notify('session/contextUsage', { sessionId: session.sessionId, usedTokens: 789 })
      }
      if (script.holdPendingList) pendingListReply = reply
      else reply()
    } else result(snapshot)
  } else if (frame.method === 'approval/decide') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    const previous = session.approvalDecisions?.[p.commandId]
    if (previous) {
      if (previous.payload !== JSON.stringify(p)) fail('commandRejected', 'Changed replay payload', 'command_id_conflict')
      else result(previous.ack)
      return
    }
    const approval = (session.pendingApprovals ?? []).find(item => item.approvalId === p.approvalId)
    if (!approval) { fail('approvalAlreadyResolved', 'Already decided'); return }
    if (p.requirementId?.approvalId !== approval.currentRequirementId.approvalId
      || p.requirementId?.sourceIndex !== approval.currentRequirementId.sourceIndex) { fail('approvalRequirementStale', 'The requirement changed'); return }
    if (script.rejectApprovalChoice || !approval.availableChoices.some(choice => choice.choiceId === p.choiceId)) { fail('approvalChoiceInvalid', 'This choice was rejected'); return }
    // `exitOnApprovalDecide` ends this host on the next decision, before it is answered, as a host that goes away does.
    if (script.exitOnApprovalDecide) { writeFileSync(path('script.json'), JSON.stringify({ ...script, exitOnApprovalDecide: undefined })); process.exit(0) }
    // `loseApprovalDecide` takes nothing of the next decision and answers it with words that do not read as an acknowledgement.
    if (script.loseApprovalDecide) { writeFileSync(path('script.json'), JSON.stringify({ ...script, loseApprovalDecide: undefined })); result({ status: 'lost' }); return }
    const terminal = p.choiceId !== 'yes' || approval.currentRequirementId.sourceIndex + 1 >= approval.fixtureStages
    const ack = { commandId: p.commandId, status: 'accepted', approvalId: p.approvalId, terminal }
    const acknowledge = () => result(script.unreadableApprovalAck ? { commandId: p.commandId, status: 'accepted' } : ack)
    session.approvalDecisions ??= {}
    session.approvalDecisions[p.commandId] = { payload: JSON.stringify(p), ack }
    if (terminal) {
      session.pendingApprovals = session.pendingApprovals.filter(item => item.approvalId !== p.approvalId); save()
      notify('approval/resolved', { approvalId: p.approvalId, sessionId: session.sessionId, decision: p.choiceId === 'yes' ? 'approved' : 'denied' })
      acknowledge()
    } else {
      advanceApproval(approval); save()
      if (approval.fixtureUpdateTiming === 'before') notify('approval/updated', approvalUpdate(approval))
      acknowledge()
      if (approval.fixtureUpdateTiming === 'after') setImmediate(() => notify('approval/updated', approvalUpdate(approval)))
    }
  } else if (frame.method === 'userInput/answer' || frame.method === 'userInput/cancel') {
    const session = hold(p.sessionId); if (!session) { fail('sessionNotFound', 'Unknown session'); return }
    if (!(session.pendingInputs ?? []).some(item => item.userInputId === p.userInputId)) { fail('userInputAlreadySettled', 'Already settled'); return }
    session.pendingInputs = session.pendingInputs.filter(item => item.userInputId !== p.userInputId); save()
    const outcome = frame.method.endsWith('cancel') ? 'cancelled' : 'answered'
    notify('userInput/settled', { userInputId: p.userInputId, sessionId: session.sessionId, outcome })
    result({ outcome })
  } else if (frame.method === 'session/compact') {
    const session = hold(p.sessionId)
    if (session && script.compactedToolsBug) { session.compacted = true; addItem(session, { itemId: `item-${randomUUID()}`, kind: 'compaction', status: 'completed', revision: 1, turnId: null, recordedAt: stamp() }); result({ outcome: 'compacted' }) } else result({ outcome: 'noop' })
  } else if (frame.method === 'session/fork') {
    if (script.rejectFork) { fail('commandRejected', 'Scripted fork refusal'); return }
    const source = hold(p.sessionId); if (!source) { fail('sessionNotFound', 'Unknown session'); return }
    const made = Object.values(current().sessions).find(session => session.forkCommandId === p.commandId)
    const sessionId = made?.sessionId ?? randomUUID(), first = source.items.findIndex(item => item.kind === 'userMessage')
    const items = source.items.filter(item => !source.activeTurnId || item.turnId !== source.activeTurnId).map((item, index) => index === first ? { ...item, text: 'summary: what the conversation held', displayText: undefined } : item)
    if (first >= 0) items.splice(first + 1, 0, { itemId: `item-${randomUUID()}`, kind: 'agentMessage', status: 'completed', revision: 1, turnId: items[first].turnId, recordedAt: stamp(), text: '[Previous turn ended without an assistant reply.]' })
    const session = made ? hold(sessionId) : { ...globalThis.structuredClone(source), sessionId, items, compacted: false, activeTurnId: undefined, pendingApprovals: [], pendingInputs: [], forkedFrom: source.sessionId, forkCommandId: p.commandId }
    sessions[sessionId] = session; save(); held.add(sessionId); holding(sessionId, true); load(sessionId, undefined)
    const answer = () => result({ session: view(session), history: { mode: 'inline', items: p.excludeItems ? null : session.items, totalItemCount: session.items.length, nextCursor: null, snapshot: null }, pendingRequests: [], viewCursor: cursor(session) })
    if (script.holdFork) parkedFork = answer; else answer()
  }
  else if (frame.method === 'usage/read' && !script.noUsageRead) result(hostUsage ? { usage: hostUsage } : {})
  else if (frame.id !== undefined) fail('methodNotFound', 'Not in this fixture')
}).on('close', () => process.exit(0))
