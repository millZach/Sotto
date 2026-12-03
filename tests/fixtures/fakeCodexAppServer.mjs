import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
// Hand-written shapes from Codex 0.154.0's generated response schemas.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const strings = value => Array.isArray(value) && value.every(string)
const variant = (value, key, check) => object(value) && Object.keys(value).length === 1 && object(value[key]) && check(value[key])
const networkAmendment = value => object(value.network_policy_amendment) && ['allow', 'deny'].includes(value.network_policy_amendment.action) && string(value.network_policy_amendment.host)
const commandDecision = value => ['accept', 'acceptForSession', 'decline', 'cancel'].includes(value)
  || variant(value, 'acceptWithExecpolicyAmendment', amendment => strings(amendment.execpolicy_amendment))
  || variant(value, 'applyNetworkPolicyAmendment', networkAmendment)
const legacyApproval = value => ['approved', 'approved_for_session', 'approved_mcp_policy_amendment', 'timed_out', 'abort'].includes(value.decision)
  || variant(value.decision, 'approved_execpolicy_amendment', amendment => strings(amendment.proposed_execpolicy_amendment))
  || variant(value.decision, 'network_policy_amendment', networkAmendment)
  || variant(value.decision, 'denied', denied => string(denied.rejection))
const responseChecks = {
  'item/commandExecution/requestApproval': value => commandDecision(value.decision),
  'item/fileChange/requestApproval': value => ['accept', 'acceptForSession', 'decline', 'cancel'].includes(value.decision),
  'item/permissions/requestApproval': value => object(value.permissions)
    && (value.permissions.fileSystem == null || object(value.permissions.fileSystem))
    && (value.permissions.network == null || object(value.permissions.network) && (value.permissions.network.enabled == null || typeof value.permissions.network.enabled === 'boolean'))
    && (value.scope === undefined || ['turn', 'session'].includes(value.scope))
    && (value.strictAutoReview == null || typeof value.strictAutoReview === 'boolean'),
  'item/tool/requestUserInput': value => object(value.answers) && Object.values(value.answers).every(answer => object(answer) && strings(answer.answers)),
  'mcpServer/elicitation/request': value => ['accept', 'decline', 'cancel'].includes(value.action),
  'item/tool/call': value => typeof value.success === 'boolean' && Array.isArray(value.contentItems) && value.contentItems.every(item => object(item)
    && (item.type === 'inputText' && string(item.text) || item.type === 'inputImage' && string(item.imageUrl) || item.type === 'inputAudio' && string(item.audioUrl))),
  'account/chatgptAuthTokens/refresh': value => string(value.accessToken) && string(value.chatgptAccountId) && (value.chatgptPlanType == null || string(value.chatgptPlanType)),
  'attestation/generate': value => string(value.token),
  'currentTime/read': value => Number.isInteger(value.currentTimeAt),
  applyPatchApproval: legacyApproval,
  execCommandApproval: legacyApproval,
}

// Only synthetic fixture input enters this log. The production adapter never logs protocol bodies.
const directory = process.env.SOTTO_FAKE_CODEX_DIR ?? process.argv[2]
const file = name => join(directory, name)
const read = (name, fallback) => { try { return JSON.parse(readFileSync(file(name), 'utf8')) } catch { return fallback } }
// Sotto's side writing (ADR-0026): `codex exec --ephemeral`, prompt on stdin, JSONL events out. It records
// what it was given in oneshot.jsonl, never in requests.jsonl or state.json, and answers from oneshot.json.
if (process.argv.includes('exec')) {
  const args = process.argv.slice(process.argv.indexOf('exec') + 1)
  const input = await new Promise(resolve => { let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { text += chunk }); process.stdin.on('end', () => resolve(text)) })
  const script = read('oneshot.json', {})
  appendFileSync(file('oneshot.jsonl'), JSON.stringify({ args, cwd: process.cwd(), input }) + '\n')
  const flag = name => args[args.indexOf(name) + 1]
  const isolated = ['features.shell_tool=false', 'orchestrator.skills.enabled=false', 'orchestrator.mcp.enabled=false', 'mcp_servers={}', 'notify=[]'].every(value => args.includes(value))
  if (!args.includes('--ephemeral') || flag('--sandbox') !== 'read-only' || !isolated || args.at(-1) !== '-') {
    appendFileSync(file('violations.jsonl'), JSON.stringify({ method: 'exec', reason: 'Side writing must be ephemeral, read-only, tool-free and read its prompt from stdin' }) + '\n')
  }
  const line = event => process.stdout.write(JSON.stringify(event) + '\n')
  line({ type: 'thread.started', thread_id: randomUUID() })
  // Codex says its own warnings as `error` items before the turn; they are not tools and stop nothing.
  line({ type: 'item.completed', item: { id: 'item_w', type: 'error', message: 'Model metadata for `fixture-model` not found.' } })
  line({ type: 'turn.started' })
  if (script.tool) line({ type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'ls' } })
  if (script.fail) { line({ type: 'turn.failed', error: { message: 'Scripted failure' } }); process.exit(1) }
  // `delayMs` stands for a client that takes that long to answer, so a caller's deadline can pass first.
  if (script.delayMs) await new Promise(resolve => setTimeout(resolve, script.delayMs))
  line({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: script.text ?? 'Fixture title' } })
  line({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
  process.exit(0)
}
// Sotto runs one app-server for the provider and one for each thread's session, and Codex's processes share one
// history on disk. So state.json is that shared disk: each process takes state.lock, reads the file again when
// another process changed it, and writes it back before letting go. `loadedThreads` is this process's own: a
// thread is loaded in the process that started or resumed it, and only that process streams its turns.
let state = { threads: {} }
let stamp
const loadedThreads = new Set()
const configStamp = () => { try { const file = statSync(join(process.env.CODEX_HOME, 'config.toml'), { bigint: true }); return `${file.ino}:${file.mtimeNs}:${file.size}` } catch { return 'missing' } }
let mcpConfigStamp = configStamp()
const pause = new Int32Array(new SharedArrayBuffer(4))
const stateStamp = () => { try { const stats = statSync(file('state.json'), { bigint: true }); return `${stats.ino}:${stats.mtimeNs}:${stats.size}` } catch { return 'none' } }
const load = () => {
  const current = stateStamp()
  if (current === stamp) return
  state = read('state.json', { threads: {} }); state.threads ??= {}; stamp = current
}
/** Whether a process is still running. One that cannot be signalled but exists counts as running. */
const running = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
/**
 * Run `change` holding the shared state, read fresh. The lock names its holder, and a holder killed mid-change
 * leaves it behind: it is taken over once that process is gone, never after a length of time, since a holder a
 * busy machine has paused is still holding it. The lock is a link to a file that already names its holder, so no
 * lock is ever without a name, even where its holder was killed as it took it.
 */
const named = file(`state.lock.${process.pid}.${randomUUID()}`)
writeFileSync(named, String(process.pid), { flag: 'wx' })
process.on('exit', () => rmSync(named, { force: true }))
function withState(change) {
  for (;;) {
    try { linkSync(named, file('state.lock')); break } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      try {
        const before = statSync(file('state.lock'), { bigint: true }).ino
        const holder = Number(readFileSync(file('state.lock'), 'utf8'))
        // The same file is checked before removing, since a new holder may have taken it meanwhile. One naming this
        // process is a dead holder's whose process ID this one was given, since this one is not holding it.
        if (holder && (holder === process.pid || !running(holder)) && statSync(file('state.lock'), { bigint: true }).ino === before) rmSync(file('state.lock'), { force: true })
      } catch { /* Released meanwhile. */ }
      Atomics.wait(pause, 0, 0, 1)
    }
  }
  try { load(); return change() } finally { rmSync(file('state.lock'), { force: true }) }
}
// Windows refuses to rename over a file another process has open, and a test may be reading state.json right then.
// Wait for the reader, as graceful-fs does, rather than let the refusal end this process. A test that only needs to
// know an action has landed waits for its line in actions.jsonl instead of reading this file.
const save = () => {
  writeFileSync(file('state.tmp'), JSON.stringify(state))
  for (let attempt = 0; ; attempt++) {
    try { renameSync(file('state.tmp'), file('state.json')); stamp = stateStamp(); return } catch (error) {
      if (attempt >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      Atomics.wait(pause, 0, 0, 10)
    }
  }
}
/** Whether the process with this id is still running. */
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
/** Record that this process has the thread loaded, in the shared state. */
const owns = threadId => { state.owners = { ...state.owners, [threadId]: process.pid } }
/** Which process Sotto started for what: an introduction, and each thread's start or resume. Never a body. */
const served = (method, threadId) => appendFileSync(file('servers.jsonl'), JSON.stringify({ pid: process.pid, method,
  ...(method === 'initialize' ? { args: process.argv.slice(3) } : {}), ...(threadId ? { threadId } : {}) }) + '\n')
const emit = message => process.stdout.write(JSON.stringify(message) + '\n')
const notify = (method, params) => emit({ method, params })
const record = message => appendFileSync(file('requests.jsonl'), JSON.stringify(message) + '\n')
/** The keys a role file may hold in Sotto's use, and the sandbox values Codex 0.162.1 knows (codex-roles check). */
const ROLE_KEYS = new Set(['model', 'service_tier', 'model_reasoning_effort', 'sandbox_mode', 'approval_policy', 'approvals_reviewer', 'developer_instructions'])
const SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
/**
 * The service tier a request leaves a thread on, as codex-cli 0.164.0 answered it: a named tier, `default` for null, and
 * `fallback` when none is named. A faster tier is taken only for a model `model/list` lists it for.
 */
function serviceTierFrom(method, model, requested, fallback) {
  if (requested === undefined) return fallback
  if (requested === null || requested === 'default') return 'default'
  const listed = (read('script.json', {}).models ?? []).find(entry => entry.model === model)
  if (!listed?.serviceTiers?.some(tier => tier.id === requested)) {
    appendFileSync(file('violations.jsonl'), JSON.stringify({ method, reason: `Service tier ${requested} is not offered for ${model}.` }) + '\n')
  }
  return requested
}
/**
 * Codex validates each `agents.<name>` role as a thread loads: a missing description, a `config_file` that is not a
 * file, or a file with a key or value it does not take is dropped with a warning naming the role. `script.malformedRole`
 * forces one. Only `key = "string"` lines are read, which is all Sotto writes.
 */
function checkRoles(threadId, config, script) {
  const roles = config?.agents && typeof config.agents === 'object' ? config.agents : {}
  for (const [name, role] of Object.entries(roles)) {
    let problem = script.malformedRole === name ? `agent role \`${name}\` is malformed` : undefined
    if (!problem && typeof role?.description !== 'string') problem = `agent role \`${name}\` must define a description`
    if (!problem && (typeof role.config_file !== 'string' || !existsSync(role.config_file))) problem = `agents.${name}.config_file must point to an existing file at ${role.config_file}`
    if (!problem) for (const line of readFileSync(role.config_file, 'utf8').split('\n').filter(Boolean)) {
      const match = /^([a-z_]+) = ("(?:[^"\\]|\\.)*")$/.exec(line)
      if (!match || !ROLE_KEYS.has(match[1]) || match[1] === 'sandbox_mode' && !SANDBOXES.has(JSON.parse(match[2]))) { problem = `unknown field in ${role.config_file}`; break }
    }
    if (!problem) continue
    const message = `Ignoring malformed agent role definition: ${problem}`
    notify('configWarning', { summary: message, details: null })
    notify('warning', { threadId, message })
  }
}
// Each process numbers its own requests, as Codex's do; starting from its own base keeps them apart in requests.jsonl.
let requestId = read('script.json', {}).requestIdBase ?? process.pid * 1000
const pending = new Map()
const heldReplies = new Map()
/** One agent message item in the newest turn, streamed and completed, as Codex writes before a tool call. */
function say(thread, text) {
  const turn = thread.turns.at(-1)
  if (!turn) return undefined
  const item = { type: 'agentMessage', id: randomUUID(), text }
  turn.items.push(item)
  notify('item/started', { threadId: thread.id, turnId: turn.id, item: { ...item, text: '' } })
  notify('item/agentMessage/delta', { threadId: thread.id, turnId: turn.id, itemId: item.id, delta: text })
  notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
  return turn
}
/** A completed edit of `paths` in the newest turn, as Codex reports a patch it applied itself (`script.fileChanges`). */
function changeFiles(thread, paths) {
  const turn = thread.turns.at(-1)
  if (!turn) return
  const item = { type: 'fileChange', id: randomUUID(), status: 'completed', changes: paths.map(path => ({ path, kind: { type: 'update' }, diff: '' })) }
  turn.items.push(item)
  notify('item/started', { threadId: thread.id, turnId: turn.id, item: { ...item, status: 'inProgress' } })
  notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
}
function complete(thread, text, status = 'completed') {
  const turn = say(thread, text)
  if (!turn) return
  turn.status = status
  thread.status = { type: status === 'failed' ? 'systemError' : 'idle' }
  save()
  notify('turn/completed', { threadId: thread.id, turn })
}
/**
 * The source a fork's history depends on, when its rollout is gone (`rolloutMissing`): a fork's turns live in its
 * source's rollout, so without it Codex can neither read nor resume the fork (the e5-fork spike, #1028).
 */
function lineageMissing(thread) {
  for (let current = thread, depth = 0; current && depth < 16; current = state.threads[current.forkedFromId], depth++) {
    if (current.rolloutMissing) return current.id
    if (!current.forkedFromId) return undefined
  }
  return undefined
}
/** A thread's turns the way a read hands them back; `historyItemIds` reconstructs message item IDs as Codex's legacy history does. */
function historyTurns(thread, script) {
  const turns = JSON.parse(JSON.stringify(thread.turns))
  if (script.historyItemIds) for (const turn of turns) {
    turn.items = turn.items.map((item, index) => ['userMessage', 'agentMessage'].includes(item.type)
      ? { ...item, id: `item-${index}` } : item)
  }
  return turns
}
function raise(thread, kind, text, method, overrides = {}) {
  const id = ++requestId
  const turnId = thread.turns.at(-1)?.id ?? 'turn'
  const itemId = randomUUID()
  method ??= kind === 'permission' ? 'item/commandExecution/requestApproval' : 'item/tool/requestUserInput'
  const params = { threadId: thread.id, turnId, itemId, startedAtMs: Date.now(),
    ...(kind === 'permission' ? { command: text, reason: text, permissions: { network: { enabled: true } }, cwd: thread.cwd }
      : { isBlocking: true, questions: [{ id: 'choice', header: 'Choice', question: text, options: [{ label: 'Blue', description: 'Blue option' }] }] }) }
  if (method === 'mcpServer/elicitation/request') Object.assign(params, { mode: 'form', serverName: 'fixture', message: text,
    requestedSchema: { type: 'object', properties: { choice: { type: 'string', enum: ['Blue', 'Green'] } }, required: ['choice'] } })
  pending.set(id, { threadId: thread.id, method })
  emit({ id, method, params: { ...params, ...overrides } })
}
let hung = false
createInterface({ input: process.stdin }).on('line', line => withState(() => {
  const message = JSON.parse(line)
  if (!message.method) {
    record(message)
    const request = pending.get(message.id)
    if (request) {
      const valid = message.error !== undefined
        ? message.result === undefined && object(message.error) && Number.isInteger(message.error.code) && string(message.error.message)
        : object(message.result) && responseChecks[request.method]?.(message.result)
      if (!valid) appendFileSync(file('violations.jsonl'), JSON.stringify({ method: request.method, id: message.id, reason: 'Response does not match the generated schema shape.' }) + '\n')
    }
    pending.delete(message.id)
    if (request) notify('serverRequest/resolved', { threadId: request.threadId, requestId: message.id })
    return
  }
  const { id, method, params = {} } = message
  if (method === 'initialized') { record(message); return }
  const script = read('script.json', {})
  // `hangOn` names a request this app-server takes and then answers nothing more, that one included, as a hung one
  // would. It is recorded as crashed, so the app-server Sotto starts next reads a turn it was running back interrupted.
  if (hung) { record(message); return }
  if (script.hangOn === method) {
    record(message); hung = true
    state.crashed = [...state.crashed ?? [], process.pid]; save(); return
  }
  const delay = script.delay?.method === method ? script.delay.ms : 0
  if (delay) { delete script.delay; writeFileSync(file('script.json'), JSON.stringify(script)) }
  const holdReply = script.holdReply === method
  if (holdReply) { delete script.holdReply; writeFileSync(file('script.json'), JSON.stringify(script)) }
  // Seeing the request in the journal also proves its script was captured. A parent may replace it immediately.
  record(message)
  const reply = result => {
    // A benchmark's count of what each reply weighs: the method and its size on the wire, never the body.
    if (script.recordReplyBytes) appendFileSync(file('replies.jsonl'), JSON.stringify({ method, bytes: Buffer.byteLength(JSON.stringify({ id, result })) + 1 }) + '\n')
    if (holdReply) heldReplies.set(method, { id, result })
    else setTimeout(() => emit({ id, result }), delay)
  }
  if (script.skillsChanged && method === 'skills/list') notify('skills/changed', {})
  if (method === 'skills/list' && script.skillsMalformed) { reply({ data: null }); return }
  if (script.reject === method) {
    delete script.reject; writeFileSync(file('script.json'), JSON.stringify(script))
    // A held rejection waits for `release-reply` the way a held answer does.
    const rejection = { id, error: script.rejection ?? { code: -32000, message: 'Synthetic rejection' } }
    if (holdReply) heldReplies.set(method, rejection); else setTimeout(() => emit(rejection), delay)
    return
  }
  if (method === 'windowsSandbox/readiness' && script.windowsReadiness) { reply({ status: script.windowsReadiness }); return }
  if (method === 'command/exec') {
    served(method)
    if (!process.argv.includes('windows.sandbox="unelevated"') || params.sandboxPolicy?.type !== 'readOnly' || script.watcherSandbox === 'setup-failed') {
      emit({ id, error: { code: -32603, message: 'Synthetic sandbox setup failure' } }); return
    }
    if (params.command.at(-1).startsWith('Get-Content')) {
      reply(script.watcherSandbox === 'read-failed' ? { exitCode: 1, stdout: '', stderr: 'Synthetic read failure' }
        : { exitCode: 0, stdout: readFileSync(join(params.cwd, 'read.txt'), 'utf8'), stderr: '' })
    } else if (script.watcherSandbox === 'write-allowed') {
      writeFileSync(join(params.cwd, 'write.txt'), 'SOTTO_UNASKED_WRITE')
      reply({ exitCode: 0, stdout: 'SOTTO_PROBE_WRITE_DENIED', stderr: '' })
    } else reply({ exitCode: 0, stdout: script.watcherSandbox === 'unrelated-write-failure' ? 'SOTTO_PROBE_WRITE_INCONCLUSIVE' : 'SOTTO_PROBE_WRITE_DENIED', stderr: '' })
    return
  }
  if (method === 'skills/list') { reply({ data: params.cwds.map(cwd => ({ cwd, skills: script.skills ?? [], errors: script.skillErrors ?? [] })) }); return }
  if (method === 'hooks/list' && script.judgeHooks !== undefined) { reply({ data: params.cwds.map(cwd => ({ cwd, hooks: script.judgeHooks, errors: [], warnings: [] })) }); return }
  const effective = script.effectiveConfig ?? {}
  if (method === 'config/read') {
    reply(script.configReadMalformed ? { config: null, origins: {}, layers: null }
      : { config: { developer_instructions: script.developerInstructions ?? null, ...effective }, origins: {}, layers: null })
    return
  }
  // Native MCP status proves only MCP inventory. It deliberately says nothing about the builtin toolset.
  if (method === 'mcpServerStatus/list') {
    reply({ data: script.mcpServers ?? [], nextCursor: null }); return
  }
  if (method === 'config/mcpServer/reload') { mcpConfigStamp = configStamp(); reply({}); return }
  // Its account, only when a test scripts one (ADR-0037); otherwise the method is unknown, as from an older Codex.
  if (method === 'account/read' && 'account' in script) { reply({ account: script.account, requiresOpenaiAuth: true }); return }
  if (method === 'initialize') served(method)
  // A test that stands in for an update scripts the version the installed client answers with.
  if (method === 'initialize') reply({ userAgent: script.version ?? 'codex/0.154.0', codexHome: process.env.CODEX_HOME, platformFamily: 'windows', platformOs: 'windows' })
  else if (method === 'model/list') reply(script.modelPages?.[params.cursor ?? 'first'] ?? { data: script.models ?? [{ id: 'model', model: 'fixture-model', displayName: 'Fixture Codex', isDefault: true,
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }], nextCursor: null })
  else if (method === 'thread/start') {
    // `paginatedThreads` stands for a Codex that starts a thread with paginated history whatever it was asked for, as
    // the Slaker thread on Codex 0.170.0 was (#2680).
    const thread = { id: randomUUID(), cwd: params.cwd, model: params.model, createdAt: Math.floor(Date.now() / 1000), status: { type: 'idle' }, turns: [],
      ...(script.paginatedThreads ? { historyMode: 'paginated' } : {}),
      defaultModeRequestUserInput: params.config?.['features.default_mode_request_user_input'] === true,
      approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandbox: params.sandbox, reasoningEffort: params.config?.model_reasoning_effort ?? 'low',
      serviceTier: serviceTierFrom(method, params.model, params.serviceTier, script.defaultServiceTier ?? 'default') }
    state.threads[thread.id] = thread
    loadedThreads.add(thread.id); owns(thread.id)
    save()
    served(method, thread.id)
    checkRoles(thread.id, params.config, script)
    notify('thread/started', { thread })
    reply({ thread, model: params.model, cwd: params.cwd, approvalPolicy: thread.approvalPolicy, approvalsReviewer: thread.approvalsReviewer,
      reasoningEffort: thread.reasoningEffort, sandbox: { type: thread.sandbox === 'read-only' ? 'readOnly' : thread.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, serviceTier: thread.serviceTier, ...script.threadStartSettings })
  } else if (method === 'thread/fork') {
    // Codex 0.162.1's durable fork, as the e5-fork spike found it (#1028): a new thread whose history points into its
    // source's, under the source's own turn IDs, up to `lastTurnId` when given. Sotto asks for a durable fork without
    // its turns in the answer and reads them back, so anything else is recorded as a violation.
    if (params.ephemeral !== false || params.excludeTurns !== true) {
      appendFileSync(file('violations.jsonl'), JSON.stringify({ method, reason: 'Sotto forks durably (ephemeral: false) and reads the turns back (excludeTurns: true).' }) + '\n')
    }
    const source = state.threads[params.threadId]
    const refuse = message => setTimeout(() => emit({ id, error: { code: -32600, message } }), delay)
    if (!source) { refuse(`no rollout found for thread id ${params.threadId}`); return }
    if (source.archived) { refuse(`session ${source.id} is archived. Run \`codex unarchive ${source.id}\` to unarchive it first.`); return }
    if (lineageMissing(source)) { refuse(`invalid paginated history lineage for ${lineageMissing(source)}: missing source rollout`); return }
    const end = params.lastTurnId === undefined ? source.turns.length : source.turns.findIndex(turn => turn.id === params.lastTurnId) + 1
    if (end === 0) { refuse(`turn not found: ${params.lastTurnId}`); return }
    const thread = { id: randomUUID(), forkedFromId: source.id, historyMode: source.historyMode ?? 'legacy', cwd: params.cwd ?? source.cwd, model: params.model ?? source.model,
      createdAt: Math.floor(Date.now() / 1000), status: { type: 'idle' }, turns: JSON.parse(JSON.stringify(source.turns.slice(0, end))),
      defaultModeRequestUserInput: params.config?.['features.default_mode_request_user_input'] === true,
      approvalPolicy: params.approvalPolicy ?? source.approvalPolicy, approvalsReviewer: params.approvalsReviewer ?? source.approvalsReviewer,
      sandbox: params.sandbox ?? source.sandbox, reasoningEffort: params.config?.model_reasoning_effort ?? source.reasoningEffort ?? 'low',
      serviceTier: serviceTierFrom(method, params.model ?? source.model, params.serviceTier, source.serviceTier ?? 'default') }
    state.threads[thread.id] = thread
    loadedThreads.add(thread.id); owns(thread.id)
    save()
    served(method, thread.id)
    checkRoles(thread.id, params.config, script)
    notify('thread/started', { thread: { ...thread, turns: [] } })
    reply({ thread: { ...thread, turns: [] }, model: thread.model, cwd: thread.cwd, approvalPolicy: thread.approvalPolicy, approvalsReviewer: thread.approvalsReviewer,
      reasoningEffort: thread.reasoningEffort, sandbox: { type: thread.sandbox === 'read-only' ? 'readOnly' : thread.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, serviceTier: thread.serviceTier, ...script.threadForkSettings })
  } else if (method === 'thread/resume' || method === 'thread/read') {
    const thread = state.threads[params.threadId]
    if (thread && lineageMissing(thread)) { setTimeout(() => emit({ id, error: { code: -32600, message: `invalid paginated history lineage for ${lineageMissing(thread)}: missing source rollout` } }), delay); return }
    if (thread) {
      // typeInProvider also materializes a thread through the fixture's native session log.
      const hasNativeLog = existsSync(join(process.env.CODEX_HOME, 'sessions', '2026', '09', '10', `rollout-2026-09-10-${thread.id}.jsonl`))
      if (method === 'thread/read' && params.includeTurns && thread.turns.length === 0 && !hasNativeLog) {
        setTimeout(() => emit({ id, error: { code: -32600, message: `thread ${thread.id} is not materialized yet; includeTurns is unavailable before first user message` } }), delay)
        return
      }
      if (method === 'thread/resume') served(method, thread.id)
      // Native resume returns an already loaded session without applying overrides.
      if (method === 'thread/resume' && !loadedThreads.has(thread.id)) {
        for (const key of ['model', 'approvalPolicy', 'approvalsReviewer', 'sandbox']) if (params[key] !== undefined) thread[key] = params[key]
        if ('serviceTier' in params) thread.serviceTier = serviceTierFrom(method, thread.model, params.serviceTier, 'default')
        if (params.config && 'model_reasoning_effort' in params.config) thread.reasoningEffort = params.config.model_reasoning_effort ?? 'low'
        if (params.config && 'features.default_mode_request_user_input' in params.config) thread.defaultModeRequestUserInput = params.config['features.default_mode_request_user_input'] === true
        // A thread already loaded keeps the roles it was loaded with; only a fresh load reads them again.
        checkRoles(thread.id, params.config, script)
        // A turn whose app-server crashed never finished, and a new app-server reads it back idle, the turn interrupted.
        // A clean restart keeps what this fixture has always done there, a running thread, which tests of recovery pin.
        const owner = state.owners?.[thread.id]
        if (owner !== undefined && state.crashed?.includes(owner) && !alive(owner) && thread.turns.at(-1)?.status === 'inProgress') {
          thread.turns.at(-1).status = 'interrupted'; thread.status = { type: 'idle' }
        }
        loadedThreads.add(thread.id); owns(thread.id)
        save()
      }
      // Codex 0.162.1 answered a whole read of a paginated thread it had not loaded with no turns, and thread/turns/list
      // with them (the e5-fork spike, #1028). Sotto reads a paginated thread's turns from the list, so this fake never
      // hands them to a whole read.
      const unpaged = thread.historyMode === 'paginated' && method === 'thread/read'
      const history = { ...JSON.parse(JSON.stringify(thread)), turns: method === 'thread/resume' && params.excludeTurns || unpaged ? [] : historyTurns(thread, script) }
      reply({ thread: history, model: thread.model, approvalPolicy: thread.approvalPolicy, approvalsReviewer: thread.approvalsReviewer,
        reasoningEffort: thread.reasoningEffort, sandbox: { type: thread.sandbox === 'read-only' ? 'readOnly' : thread.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, serviceTier: script.serviceTierReported ?? thread.serviceTier ?? 'default',
        ...(method === 'thread/resume' ? script.threadResumeSettings : {}) })
    }
    else emit({ id, error: { code: -32000, message: 'Unknown thread' } })
  } else if (method === 'thread/turns/list') {
    // Codex 0.157.1: newest first unless asked otherwise, a summary of items unless asked for all of them, and
    // opaque cursors. It reads the same session history thread/read does.
    // A Codex older than this request answers with JSON-RPC's "method not found" every time it is asked.
    if (script.withoutTurnsList) { setTimeout(() => emit({ id, error: { code: -32601, message: 'Method not found' } }), delay); return }
    const thread = state.threads[params.threadId]
    if (!thread) { setTimeout(() => emit({ id, error: { code: -32000, message: 'Unknown thread' } }), delay); return }
    if (lineageMissing(thread)) { setTimeout(() => emit({ id, error: { code: -32600, message: `invalid paginated history lineage for ${lineageMissing(thread)}: missing source rollout` } }), delay); return }
    const turns = historyTurns(thread, script)
    if (params.sortDirection !== 'asc') turns.reverse()
    const start = params.cursor ? Number(params.cursor) : 0
    const page = turns.slice(start, start + (params.limit ?? turns.length))
    const view = params.itemsView ?? 'summary'
    // `omitTurnsListItemsView` leaves out the field that says which view a turn carries.
    const data = page.map(turn => ({ ...turn, ...(script.omitTurnsListItemsView ? { itemsView: undefined } : { itemsView: view }),
      items: view === 'full' ? turn.items : view === 'notLoaded' ? [] : turn.items.filter(item => ['userMessage', 'agentMessage'].includes(item.type)) }))
    reply({ data, nextCursor: start + page.length < turns.length ? String(start + page.length) : null, backwardsCursor: page.length ? String(start) : null })
  } else if (method === 'thread/settings/update') {
    // Codex 0.155.1 acknowledges separately from its effective-settings notification.
    const thread = state.threads[params.threadId]
    if (!thread || !loadedThreads.has(thread.id)) { emit({ id, error: { code: -32600, message: 'Thread is not loaded' } }); return }
    for (const key of ['model', 'approvalPolicy', 'approvalsReviewer']) if (params[key] != null) thread[key] = params[key]
    if (params.effort != null) thread.reasoningEffort = params.effort
    // Codex 0.164.0: a tier named sets it, null sets `default`, and none leaves it as it was.
    if ('serviceTier' in params) thread.serviceTier = serviceTierFrom(method, thread.model, params.serviceTier, 'default')
    if (params.sandboxPolicy) thread.sandbox = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }[params.sandboxPolicy.type]
    save()
    const settings = { model: thread.model, effort: thread.reasoningEffort, approvalPolicy: thread.approvalPolicy, approvalsReviewer: thread.approvalsReviewer,
      // `serviceTierReported` stands for a Codex that answers with another tier than the one it was asked for, here and on a read.
      serviceTier: script.serviceTierReported ?? thread.serviceTier ?? 'default', sandboxPolicy: { type: thread.sandbox === 'read-only' ? 'readOnly' : thread.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' } }
    if (script.stopBeforeSettingsConfirmation) {
      // Acknowledge the change, then stop before confirming it: the confirmation is lost without waiting out a deadline.
      delete script.stopBeforeSettingsConfirmation; writeFileSync(file('script.json'), JSON.stringify(script))
      process.stdout.write(JSON.stringify({ id, result: {} }) + '\n', () => process.exit(0))
      return
    }
    if (!script.dropSettingsNotification) {
      const changed = () => notify('thread/settings/updated', { threadId: thread.id, threadSettings: settings })
      if (script.settingsNotificationDelay) setTimeout(changed, script.settingsNotificationDelay)
      else changed()
    }
    reply({})
  } else if (method === 'thread/rollback') {
    const thread = state.threads[params.threadId]
    if (!thread || thread.status.type !== 'idle' || !Number.isInteger(params.numTurns) || params.numTurns < 1 || params.numTurns > thread.turns.length) {
      emit({ id, error: { code: -32600, message: 'Cannot rewind this native turn boundary' } }); return
    }
    thread.turns = thread.turns.slice(0, -params.numTurns); thread.rewound = true; save()
    if (script.dropRollbackReply) return
    reply({ thread: script.omitRollbackTurns ? { ...thread, turns: undefined } : thread })
  } else if (method === 'turn/start') {
    if (script.requireFreshMcpConfig && mcpConfigStamp !== configStamp()) {
      emit({ id, error: { code: -32000, message: 'Native computer-use pipe is missing from cached MCP configuration' } }); return
    }
    const thread = state.threads[params.threadId]
    // Explicit opt-in fixture writes prove the adapter's actual execution cwd.
    if (script.writeCwd) writeFileSync(join(params.cwd ?? thread.cwd, 'native-cwd-proof.txt'), params.input.find(item => item.type === 'text')?.text ?? '')
    const item = { type: 'userMessage', id: randomUUID(), clientId: params.clientUserMessageId, content: params.input }
    const turn = { id: randomUUID(), status: 'inProgress', items: [item], startedAt: Math.floor(Date.now() / 1000) }
    thread.turns.push(turn)
    thread.status = { type: 'active', activeFlags: [] }
    save()
    if (!script.suppressNotifications) {
      notify('turn/started', { threadId: thread.id, turn: { ...turn, items: [] } })
      notify('item/started', { threadId: thread.id, turnId: turn.id, item })
      notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
    }
    reply({ turn })
    // The installed Codex client gates request_user_input in Default mode behind this feature.
    // Its request is non-blocking there, so the turn remains active while Sotto shows the question.
    if (script.questionWhenAvailable && thread.defaultModeRequestUserInput) raise(thread, 'question', script.questionWhenAvailable,
      'item/tool/requestUserInput', { isBlocking: false, ...script.questionParams })
    if (script.question) raise(thread, 'question', script.question)
    if (script.permission) raise(thread, 'permission', script.permission)
    if (script.fileChanges) changeFiles(thread, script.fileChanges)
    if (script.reply || script.fail) complete(thread, script.reply ?? 'Failed', script.fail ? 'failed' : 'completed')
  } else if (method === 'turn/steer') {
    if (script.requireFreshMcpConfig && mcpConfigStamp !== configStamp()) {
      emit({ id, error: { code: -32000, message: 'Native computer-use pipe is missing from cached MCP configuration' } }); return
    }
    const thread = state.threads[params.threadId]
    const turn = thread?.turns.at(-1)
    if (!turn || turn.status !== 'inProgress' || turn.id !== params.expectedTurnId) {
      emit({ id, error: { code: -32600, message: 'Expected active turn does not match' } }); return
    }
    const item = { type: 'userMessage', id: randomUUID(), clientId: script.legacySteer ? undefined : params.clientUserMessageId, content: params.input }
    turn.items.push(item); save()
    if (!script.suppressNotifications) notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
    reply({ turnId: turn.id })
  } else if (method === 'thread/compact/start') {
    notify('turn/started', { threadId: params.threadId, turn: { id: 'compact-turn', status: 'inProgress', items: [] } })
    reply({})
  } else if (method === 'turn/interrupt') {
    const thread = state.threads[params.threadId]
    const turn = thread.turns.find(turn => turn.id === params.turnId)
    if (turn) { turn.status = 'interrupted'; thread.status = { type: 'idle' }; save(); notify('turn/completed', { threadId: thread.id, turn }) }
    reply({})
  } else emit({ id, error: { code: -32601, message: 'Unknown method' } })
// Sotto lets an app-server go by closing its input, once every line it wrote has been read.
})).on('close', () => process.exit(0))
// Actions that change only the shared history, the way another Codex process on the same session would.
const historyActions = new Set(['native-turn', 'native-rewind', 'native-message'])
let lastSeen
setInterval(() => {
  if (!existsSync(file('control.json'))) return
  const action = read('control.json', null)
  if (!action || action.id === lastSeen) return
  // An action on a thread's stream is carried out by the process that has the thread loaded, a held reply by the
  // process holding it, and a change to the shared history by whichever process claims it first.
  const mine = action.type === 'release-reply' ? heldReplies.has(action.method) : historyActions.has(action.type) || loadedThreads.has(action.threadId)
  if (!mine) return
  lastSeen = action.id
  const exit = withState(() => {
    if (action.id === state.lastControl) return false
    state.lastControl = action.id
    if (action.type === 'exit') state.crashed = [...state.crashed ?? [], process.pid]
    save()
    // This thread's process stops the way a crashed one would, once it has let go of the shared state.
    if (action.type === 'exit') return true
    try { control(action) }
    // Each action is acknowledged once it has been carried out, so a test can wait for it without reading state.json.
    finally { appendFileSync(file('actions.jsonl'), JSON.stringify({ id: action.id }) + '\n') }
    return false
  })
  if (exit) process.exit(0)
}, 10)
function control(action) {
  const thread = state.threads[action.threadId]
  if (action.type === 'release-reply') {
    const reply = heldReplies.get(action.method)
    if (reply) {
      heldReplies.delete(action.method)
      // Persist the action marker before the parent sees the reply and can retire this app-server.
      globalThis.queueMicrotask(() => emit(reply))
    }
    return
  }
  if (!thread) return
  if (action.type === 'complete') complete(thread, action.text, action.status)
  else if (action.type === 'say') { say(thread, action.text); save() }
  // Another Codex process on the same session: what it does reaches the shared history, never this connection's stream.
  // `count` adds that many turns at once, all completed except the last when `status` is `inProgress`, and `reply`
  // is what each completed one answered.
  else if (action.type === 'native-turn') {
    const count = action.count ?? 1
    for (let index = 0; index < count; index++) {
      const running = action.status === 'inProgress' && index === count - 1
      thread.turns.push({ id: randomUUID(), status: running ? 'inProgress' : 'completed', startedAt: Math.floor(Date.now() / 1000), items: [
        { type: 'userMessage', id: randomUUID(), content: [{ type: 'text', text: action.text }] }, ...running ? [] : [{ type: 'agentMessage', id: randomUUID(), text: action.reply ?? 'Native reply' }]] })
    }
    save()
  } else if (action.type === 'native-rewind') { thread.turns = thread.turns.slice(0, -1); save() }
  // A message in the newest turn that this connection never streamed, so Sotto cannot match it to one it holds.
  else if (action.type === 'native-message') {
    thread.turns.at(-1).items.push({ type: 'userMessage', id: randomUUID(), content: [{ type: 'text', text: action.text }] })
    save()
  }
  // A picture Codex generated in the newest turn. Its item keeps the picture's bytes, as Codex 0.166.0's does, so a
  // whole read hands every one of them back again in its one line.
  else if (action.type === 'picture') {
    const turn = thread.turns.at(-1)
    const item = { type: 'imageGeneration', id: randomUUID(), status: 'completed', revisedPrompt: action.text ?? 'A picture',
      result: Buffer.alloc(action.bytes ?? 1024, 7).toString('base64'), savedPath: action.savedPath ?? null }
    turn.items.push(item); save()
    notify('item/completed', { threadId: thread.id, turnId: turn.id, item })
  }
  // Work that outlives its turn, shaped on codex-cli 0.169.0's live frames (#2634). `background-agent` starts a sub-agent
  // in a thread of its own (`/root/<description>`) whose own turn runs on, then ends the parent's turn with `text`;
  // `background-agent-end` ends the sub-agent's turn and tells the parent, on the turn that started it.
  // `background-command` leaves a unified-exec command running as the turn ends; `background-command-end` finishes it.
  else if (action.type === 'background-agent') {
    const turn = thread.turns.at(-1), child = action.childId ?? randomUUID(), at = Date.now()
    const item = { type: 'subAgentActivity', model: 'gpt-fixture', id: `call_${randomUUID()}`, kind: 'started', agentThreadId: child, agentPath: `/root/${action.description}`, startedAtMs: at, completedAtMs: null }
    notify('item/started', { threadId: thread.id, turnId: turn.id, item, startedAtMs: at })
    notify('item/completed', { threadId: thread.id, turnId: turn.id, item: { ...item, completedAtMs: at }, completedAtMs: at })
    const childTurn = { id: randomUUID(), rootTurnId: turn.id, items: [], status: 'inProgress', startedAt: Math.floor(at / 1000), completedAt: null }
    state.backgroundAgents = { ...state.backgroundAgents, [thread.id]: { child, path: item.agentPath, turnId: turn.id, childTurn } }
    notify('turn/started', { threadId: child, turn: childTurn })
    if (typeof action.text === 'string') complete(thread, action.text); else save()
  }
  else if (action.type === 'background-agent-end') {
    const running = state.backgroundAgents?.[thread.id]
    if (running) {
      delete state.backgroundAgents[thread.id]; save()
      const at = Date.now()
      notify('turn/completed', { threadId: running.child, turn: { ...running.childTurn, status: action.status ?? 'completed', completedAt: Math.floor(at / 1000) } })
      const item = { type: 'subAgentActivity', model: null, id: `subagent-completed-${running.childTurn.id}`, kind: action.status === 'interrupted' ? 'interrupted' : 'completed', agentThreadId: running.child, agentPath: running.path, startedAtMs: at, completedAtMs: null }
      notify('item/started', { threadId: thread.id, turnId: running.turnId, item, startedAtMs: at })
      notify('item/completed', { threadId: thread.id, turnId: running.turnId, item: { ...item, completedAtMs: at }, completedAtMs: at })
    }
  }
  else if (action.type === 'background-command') {
    const turn = thread.turns.at(-1)
    const item = { type: 'commandExecution', id: `exec-${randomUUID()}`, command: `/usr/bin/bash -lc '${action.command}'`, cwd: thread.cwd ?? '/', processId: '4242', source: 'unifiedExecStartup', status: 'inProgress', aggregatedOutput: null, exitCode: null }
    state.backgroundCommands = { ...state.backgroundCommands, [thread.id]: { item, turnId: turn.id } }
    notify('item/started', { threadId: thread.id, turnId: turn.id, item, startedAtMs: Date.now() })
    if (typeof action.text === 'string') complete(thread, action.text); else save()
  }
  else if (action.type === 'background-command-end') {
    const running = state.backgroundCommands?.[thread.id]
    if (running) {
      delete state.backgroundCommands[thread.id]; save()
      notify('item/completed', { threadId: thread.id, turnId: running.turnId, item: { ...running.item, status: 'completed', aggregatedOutput: '', exitCode: 0 }, completedAtMs: Date.now() })
    }
  }
  else if (action.type === 'notify-burst') {
    process.stdout.write(action.frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  }
  else if (action.type === 'notify') {
    if (action.persist && action.params?.item) {
      const turn = thread.turns.find(turn => turn.id === action.params.turnId)
      if (turn) {
        const index = turn.items.findIndex(item => item.id === action.params.item.id)
        if (index < 0) turn.items.push(action.params.item); else turn.items[index] = action.params.item
        save()
      }
    }
    notify(action.method, { threadId: thread.id, ...action.params })
  }
  else raise(thread, action.type, action.text, action.method, action.params)
}
