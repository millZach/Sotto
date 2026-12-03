// A stand-in for Cursor's CLI (`agent`), shaped on the frames Cursor 2026.10.22-27dcf5f sent live (ADR-0128,
// docs/research/cursor-cli.md Appendix B). `node fakeCursorAgent.mjs <root> [flags] acp` speaks ACP on stdio as one
// thread's process; `--version`, `status --format json`, `login`, `logout` and `update` answer as Cursor's do.
// Sessions are kept one file each under <root>/sessions, so `session/load` in a later process replays them.
// script.json may name `models` (Cursor's own list shape) and `commands` (the skills a session lists), and `httpMcp: false`
// says the client takes no HTTP MCP servers. The `mcp-call` action calls one tool on one of a session's servers over HTTP,
// as Cursor's model would, and records `fixture/mcp-call` with what the server answered. `dropPromptAck` loses the next prompt's
// acknowledgement. `holdInitialize` holds the next start's `initialize` answer until the test writes `release-initialize`.
// `ignoreModel` answers a model change without making it, `ignoreEffort` answers an effort change with nothing and without
// making it, and `longSessionId` makes sessions with IDs longer than Node keeps. Each process records the rules file it
// started on (`rules`, the text of `cli-config.json` in CURSOR_CONFIG_DIR, or null). oneshot.json scripts a side call:
// its `text`, `fail`, or `tool` for a model that reads a file first.
// `background-task` starts a subagent and moves it to the background, the way Cursor 2026.11 does (#2631): a client that
// said it takes `subagents` hears it spawned, keeps its prompt open while it runs and hears it end on `background-task-end`;
// any other client has its prompt answered at once and hears nothing more of it. Its `child` names the subagent's session,
// which two processes can then share.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearInterval, setInterval } from 'node:timers'

const root = process.argv[2]
const args = process.argv.slice(3)
const path = name => join(root, name)
const read = (name, fallback) => { try { return JSON.parse(readFileSync(path(name), 'utf8')) } catch { return fallback } }
const violation = reason => appendFileSync(path('violations.jsonl'), JSON.stringify({ reason }) + '\n')
const startup = read('script.json', {})
const version = startup.cliVersion ?? '2026.10.22-27dcf5f'

if (args.includes('--version')) { process.stdout.write(`${version}\n`); process.exit(0) }
if (args[0] === 'status') {
  appendFileSync(path('commands.jsonl'), JSON.stringify({ command: 'status', env: { CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR } }) + '\n')
  const signedOut = startup.signedOut === true || existsSync(path('signed-out'))
  process.stdout.write(JSON.stringify({ status: signedOut ? 'unauthenticated' : 'authenticated', isAuthenticated: !signedOut, userInfo: { email: 'fixture@example.com' } }, null, 2) + '\n')
  process.exit(0)
}
if (args[0] === 'logout') { writeFileSync(path('signed-out'), ''); appendFileSync(path('commands.jsonl'), JSON.stringify({ command: 'logout' }) + '\n'); process.exit(0) }
if (args[0] === 'update') { appendFileSync(path('commands.jsonl'), JSON.stringify({ command: 'update', env: { CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR } }) + '\n'); process.exit(0) }
if (args[0] === 'login') {
  appendFileSync(path('commands.jsonl'), JSON.stringify({ command: 'login', env: { NO_OPEN_BROWSER: process.env.NO_OPEN_BROWSER, CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR } }) + '\n')
  const login = read('login.json', {})
  if (login.fail) { process.stderr.write('Login failed\n'); process.exit(1) }
  process.stdout.write('\nCursor Agent\n\nPress any key to sign in...\n')
  process.stdout.write(`Open this link to sign in: ${login.page ?? 'https://cursor.com/loginDeepControl?challenge=fixture&uuid=fixture&mode=login'}\n`)
  // Signed in once the test says so, the way Cursor's login finishes once the user signs in on the page.
  const timer = setInterval(() => { if (existsSync(path('login-done'))) { clearInterval(timer); rmSync(path('signed-out'), { force: true }); process.exit(0) } }, 20)
  process.stdin.resume()
  await new Promise(() => {})
}

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const record = frame => appendFileSync(path('requests.jsonl'), JSON.stringify({ ...frame, process: process.pid }) + '\n')
const rulesAtStart = (() => { try { return process.env.CURSOR_CONFIG_DIR ? readFileSync(join(process.env.CURSOR_CONFIG_DIR, 'cli-config.json'), 'utf8') : null } catch { return null } })()
record({ method: 'fixture/process', params: { pid: process.pid, version, args, cwd: process.cwd(), rules: rulesAtStart, environment: {
  CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR, NO_OPEN_BROWSER: process.env.NO_OPEN_BROWSER, CURSOR_INVOKED_AS: process.env.CURSOR_INVOKED_AS,
  CURSOR_API_KEY: process.env.CURSOR_API_KEY, CURSOR_AUTH_TOKEN: process.env.CURSOR_AUTH_TOKEN, OPENAI_API_KEY: process.env.OPENAI_API_KEY } } })

const effort = (id, current, values) => ({ id, name: 'Reasoning', category: 'thought_level', type: 'select', currentValue: current, options: values.map(value => ({ value, name: value })) })
const CATALOG = startup.models ?? [
  { value: 'default', name: 'Auto', configOptions: [] },
  { value: 'gpt-fixture', name: 'GPT Fixture', configOptions: [effort('reasoning', 'medium', ['none', 'low', 'medium', 'high']),
    { id: 'fast', name: 'Fast', category: 'model_config', type: 'select', currentValue: 'false', options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'Fast' }] }] },
  { value: 'claude-fixture', name: 'Claude Fixture', configOptions: [{ id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'true', options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }] },
    effort('effort', 'high', ['low', 'medium', 'high', 'max'])] },
]
const modelOf = id => CATALOG.find(model => model.value === id)
const effortOf = model => model?.configOptions.find(option => option.category === 'thought_level' && option.id !== 'thinking')

mkdirSync(path('sessions'), { recursive: true })
const sessionFile = id => path(`sessions/${id}.json`)
const sessions = new Map()
const resident = new Set()
const loadSession = id => { if (sessions.has(id)) return sessions.get(id); try { const session = JSON.parse(readFileSync(sessionFile(id), 'utf8')); sessions.set(id, session); return session } catch { return undefined } }
let saveSerial = 0
const save = id => {
  const staged = path(`sessions/${id}.${process.pid}.${++saveSerial}.tmp`)
  writeFileSync(staged, JSON.stringify(sessions.get(id)))
  renameSync(staged, sessionFile(id))
}
const configOptions = session => {
  const model = modelOf(session.model), option = effortOf(model)
  return [{ id: 'mode', category: 'mode', type: 'select', currentValue: session.mode, options: ['agent', 'plan', 'ask'].map(value => ({ value, name: value })) },
    { id: 'model', category: 'model', type: 'select', currentValue: session.model, options: CATALOG.map(entry => ({ value: entry.value, name: entry.name })) },
    ...(option ? [{ ...option, currentValue: session.effort ?? option.currentValue }] : [])]
}
const answer = session => ({ modes: { currentModeId: session.mode, availableModes: [] }, models: { currentModelId: session.model, availableModels: CATALOG.map(entry => ({ modelId: entry.value, name: entry.name })) }, configOptions: configOptions(session) })
const update = (sessionId, body, keep = true) => {
  const session = sessions.get(sessionId)
  if (keep && session) { session.history.push(body); save(sessionId) }
  send({ method: 'session/update', params: { sessionId, update: body } })
}
const commands = sessionId => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: read('script.json', {}).commands ?? [
  { name: 'review', description: 'Review the change (global)' }, { name: 'fixture-skill', description: 'A project skill' }] } } })
/** The servers each session was given on this process, by name, for the model's tool calls. */
const sessionServers = new Map()
const keepServers = (sessionId, servers) => sessionServers.set(sessionId, new Map((servers ?? []).map(server => [server.name, server])))

const pending = new Map(); let serial = 0
let prompt
/** Whether the client said it takes subagents, and each session's subagent running in the background. */
let takesSubagents = false
const backgroundTasks = new Map()
function finish(reason) {
  if (!prompt) return
  send({ id: prompt.id, result: { stopReason: reason } })
  prompt = undefined
}
function validate(frame, request) {
  const outcome = frame.result?.outcome
  if (request.kind === 'ack') return frame.error ? 'Extension notifications are answered, not refused' : undefined
  if (frame.error) return 'A request Sotto reads is answered, not refused'
  if (!outcome || typeof outcome.outcome !== 'string') return 'Expected an outcome'
  if (request.kind === 'permission') {
    if (!['selected', 'cancelled'].includes(outcome.outcome)) return 'Expected selected or cancelled'
    if (outcome.outcome === 'selected' && !['allow-once', 'reject-once'].includes(outcome.optionId)) return `Sotto must answer allow-once or reject-once, not ${outcome.optionId}`
  }
  if (request.kind === 'question' && !['answered', 'skipped', 'cancelled'].includes(outcome.outcome)) return 'Expected answered, skipped or cancelled'
  if (request.kind === 'question' && outcome.outcome === 'answered' && !(Array.isArray(outcome.answers) && outcome.answers.every(entry => entry.questionId === 'color' && Array.isArray(entry.selectedOptionIds)))) return 'Expected answers by question ID'
  if (request.kind === 'plan' && !['accepted', 'rejected', 'cancelled'].includes(outcome.outcome)) return 'Expected accepted, rejected or cancelled'
  return undefined
}

createInterface({ input: process.stdin }).on('line', line => {
  check()
  const frame = JSON.parse(line)
  const p = frame.params ?? {}
  const side = frame.method === 'session/prompt' && sessions.get(p.sessionId)?.mode === 'ask'
  if (side) {
    // Sotto's side writing (ADR-0026): its prompt is recorded apart, never with the threads' traffic.
    const session = sessions.get(p.sessionId)
    appendFileSync(path('oneshot.jsonl'), JSON.stringify({ cwd: session.cwd, model: session.model, effort: session.effort, mode: session.mode, material: p.prompt.map(part => part.text ?? '').join('') }) + '\n')
    const script = read('oneshot.json', {})
    if (script.fail) { send({ id: frame.id, error: { code: -32603, message: 'Scripted failure' } }); return }
    const answer = () => {
      // `tool`: the model reads a file before it answers, as Cursor's ask mode can, and ends its turn as if nothing stopped it.
      if (script.tool) {
        const toolCallId = `call_side_${randomUUID()}\nfc_fixture`
        update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Read README.md', kind: 'read', status: 'pending', rawInput: { path: join(session.cwd, 'README.md') } })
        update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { content: 'Synthetic file content' } })
      }
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.text ?? 'Fixture title' } })
      send({ id: frame.id, result: { stopReason: 'end_turn' } })
    }
    // `delayMs` stands for a client that takes that long to answer, so a caller's deadline can pass first.
    if (script.delayMs) setTimeout(answer, script.delayMs); else answer()
    return
  }
  // A side session stopped by Sotto is recorded apart too, with the Cursor folder its process ran with.
  if (frame.method === 'session/cancel' && sessions.get(p.sessionId)?.mode === 'ask') {
    appendFileSync(path('oneshot-cancels.jsonl'), JSON.stringify({ sessionId: p.sessionId, configDirectory: process.env.CURSOR_CONFIG_DIR }) + '\n')
    return
  }
  record(frame)
  if (!frame.method) {
    const request = pending.get(frame.id)
    if (!request) { violation('Unknown or repeated response ID'); return }
    pending.delete(frame.id)
    const reason = validate(frame, request)
    if (reason) violation(reason)
    return
  }
  const script = read('script.json', {})
  if (frame.method === 'initialize') {
    const said = value => value === true || (value !== null && typeof value === 'object')
    takesSubagents = said(p.clientCapabilities?.subagents) || said(p.clientCapabilities?._meta?.subagents)
    if (p.clientCapabilities?._meta?.parameterizedModelPicker !== true) violation('Sotto must ask for the parameterized model picker')
    if (p.clientCapabilities?.fs?.writeTextFile !== false || p.clientCapabilities?.terminal !== false) violation('Sotto offers no file or terminal capability')
    // `startDelayMs` holds the answer as a slow start would, the way Cursor's own 256 MB bundle can on a busy machine.
    const ready = () => send({ id: frame.id, result: { protocolVersion: script.protocolVersion ?? 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: script.httpMcp !== false, sse: true },
      promptCapabilities: { audio: false, embeddedContext: false, image: true }, sessionCapabilities: { list: {}, ...(takesSubagents ? { subagents: {} } : {}) } },
      authMethods: [{ id: 'cursor_login', name: 'Cursor Login', description: 'Run agent login first.' }] } })
    // A hold is spent once, and the script moved into place whole, as `dropPromptAck`'s is.
    if (script.holdInitialize) {
      const staged = path(`script.json.${process.pid}.tmp`); writeFileSync(staged, JSON.stringify({ ...script, holdInitialize: undefined })); renameSync(staged, path('script.json'))
      const timer = setInterval(() => { if (existsSync(path('release-initialize'))) { clearInterval(timer); ready() } }, 10)
    } else if (script.startDelayMs) setTimeout(ready, script.startDelayMs); else ready()
  } else if (frame.method === 'cursor/list_available_models') {
    send({ id: frame.id, result: { models: script.signedOutModels ? [] : CATALOG } })
  } else if (frame.method === 'session/new') {
    // `longSessionId` names a session longer than Node's record keeps, which is never saved to a file.
    const sessionId = script.longSessionId ? randomUUID().repeat(8) : randomUUID()
    sessions.set(sessionId, { cwd: p.cwd, model: 'default', effort: undefined, mode: 'agent', history: [], mcpServers: (p.mcpServers ?? []).map(server => server.name) })
    if (!script.longSessionId) save(sessionId)
    resident.add(sessionId); keepServers(sessionId, p.mcpServers)
    record({ method: 'fixture/session-resident', params: { sessionId, resident: true } })
    send({ id: frame.id, result: { sessionId, ...answer(sessions.get(sessionId)) } })
    commands(sessionId)
  } else if (frame.method === 'session/load') {
    const session = loadSession(p.sessionId)
    if (!session || script.rejectLoad) { send({ id: frame.id, error: { code: -32602, message: 'Session not found' } }); return }
    resident.add(p.sessionId); session.mcpServers = (p.mcpServers ?? []).map(server => server.name); keepServers(p.sessionId, p.mcpServers)
    record({ method: 'fixture/session-resident', params: { sessionId: p.sessionId, resident: true } })
    // The whole conversation again, one message per frame, as Cursor's own load does.
    for (const body of session.history) send({ method: 'session/update', params: { sessionId: p.sessionId, update: body } })
    send({ id: frame.id, result: answer(session) })
    commands(p.sessionId)
  } else if (frame.method === 'session/set_config_option') {
    const session = loadSession(p.sessionId)
    if (!session) { send({ id: frame.id, error: { code: -32602, message: 'Session not found' } }); return }
    if (script.rejectSettings) { send({ id: frame.id, error: { code: -32602, message: 'Rejected' } }); return }
    if (p.configId === 'model') {
      if (!modelOf(p.value)) { send({ id: frame.id, error: { code: -32602, message: 'Unknown model' } }); return }
      if (!script.ignoreModel) { session.model = p.value; session.effort = undefined }
    } else if (p.configId === 'mode') {
      session.mode = p.value
      send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: p.value } } })
    } else {
      const option = effortOf(modelOf(session.model))
      if (!option || option.id !== p.configId || !option.options.some(entry => entry.value === p.value)) { send({ id: frame.id, error: { code: -32602, message: 'Unknown option' } }); return }
      if (script.ignoreEffort) { send({ id: frame.id, result: {} }); return }
      session.effort = p.value
    }
    save(p.sessionId)
    send({ id: frame.id, result: { configOptions: configOptions(session) } })
  } else if (frame.method === 'session/prompt') {
    const session = loadSession(p.sessionId)
    if (!session || !resident.has(p.sessionId)) { violation('Prompt for a session this process has not opened'); send({ id: frame.id, error: { code: -32602, message: 'Session not found' } }); return }
    const text = p.prompt.filter(part => part.type === 'text').map(part => part.text).join('')
    session.history.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }); save(p.sessionId)
    prompt = { id: frame.id, sessionId: p.sessionId }
    // Cursor names a session on its first prompt; it is also the first sign the prompt was taken. `dropPromptAck` loses
    // that sign for one prompt: the fake shows nothing of the prompt until a test moves its turn on.
    if (!script.dropPromptAck) send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Fixture title' } } })
    // A drop is spent once. The script is rewritten only then, and moved into place whole, so a process starting
    // meanwhile, or the fixture merging a script of its own, never reads half a file and takes it for none.
    if (script.dropPromptAck) { const staged = path(`script.json.${process.pid}.tmp`); writeFileSync(staged, JSON.stringify({ ...script, dropPromptAck: undefined })); renameSync(staged, path('script.json')) }
  } else if (frame.method === 'session/cancel') {
    // A stop ends the prompt's subagents too, and Cursor says so before it answers the prompt.
    const running = backgroundTasks.get(p.sessionId); backgroundTasks.delete(p.sessionId)
    if (running) update(p.sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: running.child, state: 'cancelled', _meta: running.meta }, false)
    finish('cancelled')
  } else if (frame.id !== undefined) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } })
}).on('close', () => {
  clearInterval(control)
  for (const sessionId of resident) record({ method: 'fixture/session-resident', params: { sessionId, resident: false } })
  process.exit(0)
})

// A test drives a session through control.json; the process holding the session carries the command out once.
let last
function check() {
  if (!existsSync(path('control.json'))) return
  const command = read('control.json', {})
  if (!command.id || command.id === last || !resident.has(command.sessionId)) return
  last = command.id
  try { mkdirSync(path('control-claims'), { recursive: true }); writeFileSync(path(`control-claims/${command.id}`), String(process.pid), { flag: 'wx' }) } catch { return }
  run(command)
}
const control = setInterval(check, 10)
function ask(kind, method, params) {
  const id = `cursor-${++serial}`
  pending.set(id, { kind })
  send({ id, method, params })
}
function run(command) {
  const sessionId = command.sessionId
  if (command.type === 'complete') {
    const text = command.text ?? ''
    if (command.thought) update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: command.thought } })
    if (text) {
      // Streamed in two pieces, kept as one whole message, as Cursor's replay has it.
      const middle = Math.ceil(text.length / 2)
      for (const piece of [text.slice(0, middle), text.slice(middle)]) update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } }, false)
      sessions.get(sessionId).history.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); save(sessionId)
    }
    finish(command.reason ?? 'end_turn')
  }
  if (command.type === 'takeover') update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: command.text } })
  // A tool call, opened and completed, live with Cursor's own ID and in the replayed history with the replay's.
  const toolCall = (opening, completion) => {
    const toolCallId = `call_${randomUUID()}\nfc_fixture`
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, ...opening }, false)
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, ...completion }, false)
    const turn = sessions.get(sessionId).history.filter(body => body.sessionUpdate === 'user_message_chunk').length - 1
    const replayed = `replay-${turn}-${sessions.get(sessionId).history.length}`
    sessions.get(sessionId).history.push({ sessionUpdate: 'tool_call', toolCallId: replayed, ...opening }, { sessionUpdate: 'tool_call_update', toolCallId: replayed, ...completion })
    save(sessionId)
  }
  if (command.type === 'tool') toolCall({ title: `\`${command.command}\``, kind: 'execute', status: 'pending', rawInput: { command: command.command } },
    { status: 'completed', rawOutput: { exitCode: 0, stdout: command.output ?? '', stderr: '' } })
  // A tool that hands a picture back, as ACP image content after its words (ADR-0170).
  if (command.type === 'screenshot') toolCall({ title: 'screenshot', kind: 'other', status: 'pending' }, { status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Took a screenshot.' } }, { type: 'content', content: { type: 'image', data: command.data, mimeType: 'image/png' } }] })
  if (command.type === 'permission') ask('permission', 'session/request_permission', { sessionId, toolCall: { toolCallId: `call_${serial}`, title: command.text, kind: 'execute', status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: `Not in allowlist: ${command.text}` } }] },
    options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] })
  if (command.type === 'question') ask('question', 'cursor/ask_question', { toolCallId: `call_q${serial}`, title: command.text,
    questions: [{ id: 'color', prompt: command.text, options: [{ id: 'Blue', label: 'Blue' }, { id: 'Red', label: 'Red' }], allowMultiple: false }] })
  if (command.type === 'plan') ask('plan', 'cursor/create_plan', { toolCallId: `call_p${serial}`, name: 'fixture-plan', overview: command.text, plan: '1. First\n2. Second', todos: [{ id: 'a', content: 'First', status: 'pending' }] })
  if (command.type === 'todos') ask('ack', 'cursor/update_todos', { toolCallId: `call_t${serial}`, todos: command.todos, merge: false })
  if (command.type === 'mcp-call') void callTool(sessionId, command)
  // An image Cursor made: told once while it works, with no file, and again with the file it saved (ADR-0170).
  if (command.type === 'image') ask('ack', 'cursor/generate_image', { toolCallId: command.toolCallId ?? 'call_image', description: command.text, ...(command.filePath ? { filePath: command.filePath } : {}) })
  if (command.type === 'background-task') {
    const toolCallId = `call_${randomUUID()}\nfc_fixture`, child = command.child ?? randomUUID(), meta = { cursor: { toolCallId, agentId: child } }
    const task = { toolCallId, description: command.text, prompt: `${command.text}\nWrite the drawing to the folder.`, subagentType: 'generalPurpose' }
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Task', kind: 'other', status: 'pending', rawInput: { ...task, runInBackground: true } }, false)
    if (takesSubagents) update(sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: child, name: 'generalPurpose', task: task.prompt, capabilities: {}, _meta: meta }, false)
    ask('ack', 'cursor/task', task)
    // The Task tool call returns as the subagent moves to the background: with how long that took, and `isBackground`.
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { durationMs: 12, isBackground: true } }, false)
    ask('ack', 'cursor/task', { ...task, durationMs: 12 })
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started it in the background.' } }, false)
    backgroundTasks.set(sessionId, { child, meta })
    if (!takesSubagents) { finish('end_turn'); return }
    // The subagent's own session goes on working, and can ask the user something on it.
    update(child, { sessionUpdate: 'tool_call', toolCallId: `call_${randomUUID()}\nfc_fixture`, title: 'Write drawing.svg', kind: 'edit', status: 'pending' }, false)
    if (command.permission) ask('permission', 'session/request_permission', { sessionId: child, toolCall: { toolCallId: `call_${serial}`, title: command.permission, kind: 'execute', status: 'pending' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] })
  }
  if (command.type === 'background-task-end') {
    const running = backgroundTasks.get(sessionId)
    backgroundTasks.delete(sessionId)
    record({ method: 'fixture/background-task-ended', params: { sessionId, told: takesSubagents && running !== undefined } })
    // Only a client that takes subagents hears the end; Cursor then hands the parent the result and answers the prompt.
    if (takesSubagents && running) {
      update(sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: running.child, state: command.state ?? 'completed', _meta: running.meta }, false)
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The drawing is done.' } }, false)
      finish('end_turn')
    }
  }
  if (command.type === 'task') ask('ack', 'cursor/task', { toolCallId: command.toolCallId ?? `call_task`, description: command.text, prompt: command.text, subagentType: 'explore', ...(command.durationMs === undefined ? {} : { durationMs: command.durationMs }) })
}

/** One tool call as Cursor's model makes it, on the session's server of that name, over streamable HTTP with its headers. */
async function callTool(sessionId, command) {
  const server = sessionServers.get(sessionId)?.get(command.server)
  if (!server) { record({ method: 'fixture/mcp-call', params: { sessionId, server: command.server, tool: command.tool, callId: command.callId, missing: true } }); return }
  const headers = Object.fromEntries((server.headers ?? []).map(header => [header.name, header.value]))
  try {
    const response = await globalThis.fetch(server.url, { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name: command.tool, arguments: command.arguments ?? {} } }) })
    const reply = await response.json()
    record({ method: 'fixture/mcp-call', params: { sessionId, server: command.server, tool: command.tool, callId: command.callId, status: response.status, result: reply.result?.structuredContent ?? null } })
  } catch (error) {
    record({ method: 'fixture/mcp-call', params: { sessionId, server: command.server, tool: command.tool, callId: command.callId, failed: String(error?.name ?? 'Error') } })
  }
}
