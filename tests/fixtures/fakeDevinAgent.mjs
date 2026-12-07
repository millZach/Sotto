import { randomUUID } from 'node:crypto'
import { clearInterval } from 'node:timers'
import { appendFileSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isNotFoundError, isTransientFsError, pidAlive, TRANSIENT_FS_ATTEMPTS, TRANSIENT_FS_DELAY_MS } from './devinFs.mjs'
import { devinOtelDefaults as otelDefaults } from './devinOtel.mjs'

// Synthetic ACP peer grounded in the native 3000.10.31 experiment, answering in the shapes 3000.14.30821 uses.
// Only fixture data is recorded.
const root = process.argv[2]
const path = name => join(root, name)
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
const retryTransientFsSync = operation => {
 for (let attempt = 0; attempt < TRANSIENT_FS_ATTEMPTS; attempt++) {
  try { return operation() } catch (error) {
   if (isTransientFsError(error) && attempt < TRANSIENT_FS_ATTEMPTS - 1) { Atomics.wait(sleepBuffer, 0, 0, TRANSIENT_FS_DELAY_MS); continue }
   throw error
  }
 }
}
const read = (name, fallback) => {
 const file = path(name)
 try { return retryTransientFsSync(() => JSON.parse(readFileSync(file, 'utf8'))) } catch (error) {
  if (isNotFoundError(error)) return fallback
  throw error
 }
}
const writeFileAtomic = (file, text) => {
 const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
 try {
  writeFileSync(temp, text, { flag: 'wx' })
  retryTransientFsSync(() => { renameSync(temp, file) })
 } catch (error) {
  try { unlinkSync(temp) } catch { /* Already gone. */ }
  throw error
 }
}
const write = (name, value) => writeFileAtomic(path(name), JSON.stringify(value))
class FixtureLogError extends Error {}
const appendJsonLine = (name, value) => {
 try { retryTransientFsSync(() => { appendFileSync(path(name), JSON.stringify(value) + '\n') }) } catch (error) {
  throw new FixtureLogError(`Failed to append Devin fixture log ${name}`, { cause: error })
 }
}
const record = frame => appendJsonLine('requests.jsonl', frame)
const violate = reason => appendJsonLine('violations.jsonl', { reason })
// The version this fake answers as, and whether it is older than a given one, for the shapes that changed between them.
const fakeVersion = () => read('script.json', {}).cliVersion ?? '3000.14.30821'
const olderThan = target => {
 const [a, b] = [fakeVersion(), target].map(version => version.split('.').map(Number))
 for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] < b[index]
 return false
}
// The user's own skills a session lists, each with the frontmatter its file sets past its name and description: one
// that only keeps the model from running it, one that lets a tool run unasked while it runs, and one named as Devin's own `share`.
const LISTED_SKILLS = { 'fixture-skill': 'disable-model-invocation: true\n', 'fixture-granting-skill': 'allowed-tools: Exec\n', share: '' }
// Every process Sotto starts says what it is and the profile it was given, so a test can count the processes a send costs
// and see what each one was allowed.
const configArgument = process.argv.includes('--config') ? process.argv[process.argv.indexOf('--config') + 1] : undefined
record({ method: 'fixture/spawn', params: { kind: process.argv.includes('--version') ? 'version' : process.argv.includes('plugins') ? 'plugins'
 : process.argv.includes('skills') ? 'skills' : process.argv.includes('mcp') ? 'mcp' : 'acp', config: configArgument } })
if (process.argv.includes('--version')) { process.stdout.write('devin ' + fakeVersion() + ' (7f4e64980e22)\n'); process.exit(0) }
// `plugins` in integrations.json installs plugins: each brings one skill, `hooks` gives it a hook as well, and `grants`
// gives its skill a frontmatter `permissions.allow`, which `skills show` does not print and only the skill's file says.
const plugins = read('integrations.json', {}).plugins ?? []
if (process.argv.includes('plugins') && process.argv.includes('list')) {
 process.stdout.write(plugins.length ? 'Installed plugins\n\n' + plugins.map(plugin => `  \u2022 ${plugin.name} v0.1.0\n`).join('') + '\n' : 'No plugins installed.\n')
 process.exit(0)
}
if (process.argv.includes('plugins') && process.argv.includes('info')) {
 const plugin = plugins.find(candidate => candidate.name === process.argv[process.argv.indexOf('info') + 1])
 if (!plugin) { process.stderr.write('Error: plugin not found\n'); process.exit(1) }
 process.stdout.write(`Plugin: ${plugin.name}\n  version: 0.1.0\n  source: account-upload:${plugin.name}\n\nSkills\n  /${plugin.name}:welcome - Synthetic skill.\n\n`
  + `Agents\n  (none)\n\nHooks\n  ${plugin.hooks ? 'SessionStart: synthetic' : '(none)'}\n\nRules\n  (none)\n\nMCP servers\n  (none)\n\n`
  + 'Required plugins: (none)\n\nOptional plugins: (none)\n\nForbidden plugins: (none)\n')
 process.exit(0)
}
if (process.argv.includes('skills') && process.argv.includes('show')) {
 const skill = process.argv[process.argv.indexOf('show') + 1]
 // A skill of the user's own, outside any plugin: its frontmatter is what it is listed with below.
 if (Object.hasOwn(LISTED_SKILLS, skill)) {
  const base = join(root, 'listed-skills', skill)
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic skill.\n${LISTED_SKILLS[skill]}---\n\nSynthetic skill body.\n`)
  process.stdout.write(`Skill: ${skill}\n\nProvider: Devin\nDescription: Synthetic skill.\nBase directory: ${base}\nTriggers: user\n\nContent:\n${'─'.repeat(60)}\nSynthetic skill body.\n${'─'.repeat(60)}\n`)
  process.exit(0)
 }
 const plugin = plugins.find(candidate => skill === `${candidate.name}:welcome`)
 if (!plugin) { process.stderr.write('Error: skill not found\n'); process.exit(1) }
 const base = join(root, 'plugin-skills', plugin.name)
 mkdirSync(base, { recursive: true })
 writeFileSync(join(base, 'SKILL.md'), `---\nname: welcome\ndescription: Synthetic skill.\n${plugin.grants ? 'permissions:\n  allow: ["Exec(**)"]\n' : ''}---\n\nSynthetic skill body.\n`)
 process.stdout.write(`Skill: ${skill}\n\nProvider: Devin\nDescription: Synthetic skill.\nBase directory: ${base}\nTriggers: user, model\n\nContent:\n${'─'.repeat(60)}\nSynthetic skill body.\n${'─'.repeat(60)}\n`)
 process.exit(0)
}
if (process.argv.includes('mcp') && process.argv.includes('list')) {
 // 3000.14 drops the heading's colon.
 process.stdout.write(read('integrations.json', {}).enabledMcp
  ? `Configured MCP servers${olderThan('3000.14.30821') ? ':' : ''}\n\n  \u2022 synthetic\n    Command: synthetic-command\n`
  : "No MCP servers configured. Use 'devin mcp add' to add servers.\n")
 process.exit(0)
}
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const result = (id, value = {}) => { if (id !== undefined) send({ id, result: value }) }
const reject = (id, code = -32602) => send({ id, error: { code, message: 'Synthetic rejection' } })
const sessions = new Set()
const cleanupOwners = new Set()
const active = new Map()
const pending = new Map()
const handled = new Set()
let serial = 0
// Unique to this process, as the process ID was, and random on every run.
const processToken = randomUUID()
const nativePath = id => `native-${id}.json`
const ownerPath = id => `owner-${id}.json`
function owner(id) {
 const pid = read(ownerPath(id), null)
 if (!pid) return null
 return pidAlive(pid) ? pid : null
}
function requireSessionOwnership(frameId, sessionId) {
 const currentOwner = owner(sessionId)
 if (currentOwner !== null && currentOwner !== process.pid) { reject(frameId, -32015); return false }
 if (!sessions.has(sessionId) || currentOwner === null) { reject(frameId); return false }
 return true
}
function markOwned(id) {
 if (!sessions.has(id)) record({ method: 'fixture/ownership-started', params: { sessionId: id, pid: process.pid } })
 sessions.add(id)
 cleanupOwners.add(id)
 return true
}
function readOwnerEntry(file) {
 try {
  return retryTransientFsSync(() => {
   const fd = openSync(file, 'r')
   try {
    const stat = fstatSync(fd, { bigint: true })
    const pid = JSON.parse(readFileSync(fd, 'utf8'))
    return typeof pid === 'number' ? { pid, identity: `${pid}-${stat.ino}-${stat.ctimeNs}` } : null
   } finally { closeSync(fd) }
  })
 } catch (error) {
  if (isNotFoundError(error)) return null
  throw error
 }
}
const ACQUIRE_DEADLINE_MS = 15_000
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
function withTempPidFile(prefix, run) {
 const temp = `${prefix}.${process.pid}.${randomUUID()}.tmp`
 try {
  writeFileSync(temp, JSON.stringify(process.pid), { flag: 'wx' })
  return run(temp)
 } finally { try { unlinkSync(temp) } catch { /* Already removed. */ } }
}
function releaseOwnership(id) {
 sessions.delete(id)
 const file = path(ownerPath(id))
 let rolledBack = false
 try {
  const current = readOwnerEntry(file)
  if (!current || current.pid !== process.pid) rolledBack = true
  else {
   try { retryTransientFsSync(() => { unlinkSync(file) }); rolledBack = true } catch (unlinkError) {
    if (isNotFoundError(unlinkError)) rolledBack = true
   }
  }
 } catch { /* Retain exit cleanup responsibility below. */ }
 if (rolledBack) cleanupOwners.delete(id)
 else cleanupOwners.add(id)
}
function reapStaleOwner(file, stale, deadline) {
 return withTempPidFile(`${file}.reap`, temp => {
  for (let generation = 0; ; generation++) {
   const guard = `${file}.reap-${stale.identity}-${generation}`
   const done = `${guard}.done`
   let claimed = false
   try {
    retryTransientFsSync(() => { linkSync(temp, guard) })
    claimed = true
    const current = readOwnerEntry(file)
    if (current && current.identity === stale.identity) {
     try { retryTransientFsSync(() => { unlinkSync(file) }) } catch (error) { if (!isNotFoundError(error)) throw error }
    }
    return true
   } catch (error) {
    if (claimed || error?.code !== 'EEXIST') throw error
    if (existsSync(done)) continue
    const reaper = retryTransientFsSync(() => JSON.parse(readFileSync(guard, 'utf8')))
    if (typeof reaper === 'number' && pidAlive(reaper)) {
     if (Date.now() >= deadline) return false
     Atomics.wait(sleepBuffer, 0, 0, Math.min(TRANSIENT_FS_DELAY_MS, Math.max(1, deadline - Date.now())))
     return false
    }
   } finally {
    if (claimed) { try { retryTransientFsSync(() => { linkSync(temp, done) }) } catch { /* Already marked done or best effort. */ } }
   }
  }
 })
}
function acquire(id) {
 const file = path(ownerPath(id))
 const deadline = Date.now() + ACQUIRE_DEADLINE_MS
 return withTempPidFile(file, temp => {
  for (let exhausted = false; ; ) {
   let linked = false
   try {
    retryTransientFsSync(() => { linkSync(temp, file) })
    linked = true
    return markOwned(id)
   } catch (error) {
    if (linked) {
     releaseOwnership(id)
     throw error
    }
    if (error?.code !== 'EEXIST') throw error
    const entry = readOwnerEntry(file)
    if (!entry) {
     if (Date.now() >= deadline) {
      if (exhausted) throw new Error(`Could not acquire Devin fixture ownership for ${id}`, { cause: error })
      exhausted = true
     }
     continue
    }
    if (entry.pid === process.pid) return markOwned(id)
    if (pidAlive(entry.pid)) return false
    if (exhausted) throw new Error(`Could not acquire Devin fixture ownership for ${id}`, { cause: error })
    const recheckOwner = reapStaleOwner(file, entry, deadline)
    if (!recheckOwner && Date.now() >= deadline) exhausted = true
   }
  }
 })
}
const MODES = [{ value: 'accept-edits', name: 'Code' }, { value: 'smart', name: 'Smart' }, { value: 'ask', name: 'Ask' },
 { value: 'plan', name: 'Plan' }, { value: 'bypass', name: 'Bypass Permissions' }]
// Each model's thinking levels, as 3000.14 reports them in a `thought_level` option that follows the session's model, and
// the one a session switched to it starts on. `plainModel` in the script offers a second model with none, which reports no option.
const LEVELS = { 'fixture-model': ['low', 'medium', 'high'], 'fixture-plain': [] }
const DEFAULT_LEVEL = 'medium'
const offeredModels = () => {
 const script = read('script.json', {})
 return script.signedOut ? [] : [{ value: 'fixture-model', name: 'Fixture Devin' }, ...(script.plainModel ? [{ value: 'fixture-plain', name: 'Fixture Plain' }] : [])]
}
// `levelsGone` in the script has every model report none, as a Devin update that dropped them would.
const levelsOf = model => read('script.json', {}).levelsGone ? [] : LEVELS[model] ?? []
function configOptions(session) {
 const levels = levelsOf(session.model)
 return [{ id: 'mode', name: 'Mode', type: 'select', currentValue: session.mode ?? 'accept-edits', options: MODES },
  { id: 'model', name: 'Model', type: 'select', currentValue: session.model, options: offeredModels() },
  ...(levels.length ? [{ id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: session.thinking ?? DEFAULT_LEVEL,
   options: levels.map(level => ({ value: level, name: level[0].toUpperCase() + level.slice(1) })) }] : [])]
}
function applyScriptedPolicyChange(script, operation) {
 if (script[operation === 'new' ? 'enableMcpAfterNew' : 'enableMcpAfterLoad']) write('integrations.json', { enabledMcp: true })
 if (operation === 'new' && script.changePolicyAfterNew) {
  const configPath = process.argv[process.argv.indexOf('--config') + 1]
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  config.permissions.ask = []
  writeFileSync(configPath, JSON.stringify(config))
 }
}
function sessionInfo(session) {
 return { modes: { currentModeId: session.mode ?? 'accept-edits', availableModes: MODES.map(mode => ({ id: mode.value, name: mode.name })) }, configOptions: configOptions(session) }
}
// The ACP HTTP server shape, and only to a client that said it takes them.
const validServers = (servers, script) => Array.isArray(servers) && (!servers.length || !script.noHttpMcp) && servers.every(server => server?.type === 'http'
 && typeof server.name === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//u.test(server.url) && Array.isArray(server.headers)
 && server.headers.every(header => typeof header?.name === 'string' && typeof header.value === 'string'))
const released = name => new Promise(resolve => { const timer = setInterval(() => { if (existsSync(path(name))) { clearInterval(timer); resolve() } }, 10) })
function update(sessionId, value) { send({ method: 'session/update', params: { sessionId, update: value } }) }
// What 3000.14.30821 lists once a session is made or loaded: its own commands beside the user's skills, which it marks
// with the category `Skills`.
function listCommands(sessionId) {
 const command = (name, category) => ({ name, description: 'Synthetic command.', _meta: { 'cognition.ai/icon': 'zap', 'cognition.ai/category': category } })
 update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [command('bypass', 'Session'), command('share', 'Session'),
  ...Object.keys(LISTED_SKILLS).map(name => command(name, 'Skills'))] })
}
function saveMessage(sessionId, message) {
 const session = read(nativePath(sessionId), null)
 if (!session) throw new Error('Missing fixture session')
 session.messages.push(message); write(nativePath(sessionId), session)
}
function replay(sessionId, session) {
 for (const message of session.messages) {
  if (message.visibleAfter > Date.now()) continue
  update(sessionId, { sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: message.text },
   _meta: { ...(message.role === 'user' ? { 'cognition.ai/clientMessageId': message.id, 'cognition.ai/messageSubIndex': 0 } : {}), 'cognition.ai/timestamp': message.timestamp } })
 }
}
// With `thought`, the reply opens on ACP thought chunks, which Devin streams live and Sotto does not read back from replay.
function complete(sessionId, text, stopReason = 'end_turn', thought) {
 if (text) saveMessage(sessionId, { role: 'assistant', text, timestamp: new Date().toISOString() })
 if (typeof thought === 'string') {
  const middle = Math.ceil(thought.length / 2)
  for (const part of thought ? [thought.slice(0, middle), thought.slice(middle)] : ['']) update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part } })
 }
 if (text) {
  // Streaming arrives in chunks; replay coalesces them into the saved assistant message.
  const middle = Math.max(1, Math.floor(text.length / 2))
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(0, middle) } })
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(middle) } })
 }
 const id = active.get(sessionId)
 if (id !== undefined) { active.delete(sessionId); result(id, { stopReason }) }
 for (const request of pending.values()) if (request.sessionId === sessionId) request.cancelled = true
}
function validateReply(frame) {
 const request = pending.get(frame.id)
 if (!request || handled.has(frame.id)) { violate('Unknown or duplicate response ID'); return }
 if (frame.error?.code === -32602) { handled.add(frame.id); pending.delete(frame.id); return }
 const value = frame.result
 let valid
 if (request.kind === 'permission') {
  const outcome = value?.outcome
  valid = Object.keys(value ?? {}).join() === 'outcome' && (outcome?.outcome === 'cancelled'
   ? Object.keys(outcome).join() === 'outcome'
   : outcome?.outcome === 'selected' && Object.keys(outcome).sort().join() === 'optionId,outcome' && ['allow-once', 'deny-once'].includes(outcome.optionId))
  if (request.cancelled && outcome?.optionId === 'allow-once') valid = false
 } else if (request.kind === 'elicitation') {
  valid = value?.action === 'decline' && Object.keys(value).join() === 'action'
   || !request.cancelled && value?.action === 'accept' && Object.keys(value).sort().join() === 'action,content'
    && typeof value.content === 'object' && value.content !== null && !Array.isArray(value.content)
    && Object.keys(value.content).every(k => request.keys.includes(k))
 } else {
  valid = value?.action === 'decline' && Object.keys(value).join() === 'action'
   || !request.cancelled && value?.action === 'accept' && Object.keys(value).sort().join() === 'action,content'
    && Object.keys(value.content ?? {}).join() === 'answer' && typeof value.content.answer === 'string'
 }
 if (!valid) violate('Invalid native request answer')
 handled.add(frame.id); pending.delete(frame.id)
}
async function handleRequest(frame) {
 if (!frame.method) { record(frame); validateReply(frame); return }
 const p = frame.params ?? {}
 let priorControl = null
 if (frame.method === 'session/prompt') {
  if (!requireSessionOwnership(frame.id, p.sessionId)) { record(frame); return }
  priorControl = read(`control-${p.sessionId}.json`, null)
 }
 record(frame)
 const script = read('script.json', {})
 if (frame.method === 'initialize') {
  if (p.protocolVersion !== 1 || p.clientInfo?.name !== 'sotto' || p.clientCapabilities?.terminal !== false) violate('Untruthful or unsupported ACP initialization')
  const initialized = () => result(frame.id, { protocolVersion: script.protocolVersion ?? 1, agentInfo: { name: 'affogato', title: 'Devin Agent', version: '0.0.0-dev' },
   agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, sessionCapabilities: { list: {}, delete: {} },
    // 3000.11.1 and later attach servers passed on session/new and session/load; `noHttpMcp` answers as a client that cannot.
    ...(script.noHttpMcp ? {} : { mcpCapabilities: { http: !olderThan('3000.11.1'), sse: !olderThan('3000.11.1') } }) },
   authMethods: [{ id: 'devin-browser', name: 'Log in with browser' }] })
  // A Devin that takes this long to answer its first start, as a cold CLI can; later starts answer at once. `holdInitialize`
  // holds the first start's answer until the test writes `release-initialize`, so it can act while a start waits.
  if (script.holdInitialize) { write('script.json', { ...script, holdInitialize: false }); await released('release-initialize'); initialized() }
  else if (script.delayInitialize) { write('script.json', { ...script, delayInitialize: 0 }); await delay(script.delayInitialize); initialized() }
  else initialized()
 } else if (frame.method === '_cognition.ai/config/read') {
  const configPath = process.argv[process.argv.indexOf('--config') + 1]
  let config = {}
  try { config = JSON.parse(readFileSync(configPath, 'utf8')) } catch { violate('Missing owned config') }
  // 3000.11.92 reads the profile's `otel` block back filled in with defaults, as `otel: 'profile'` does and the default
  // here does. `otel: 'default'` reads back the CLI's own default block whatever the profile says, `otel: 'absent'` leaves
  // it out as 3000.10.31 did, and an object is read back exactly. `newBlock` adds a block Sotto never checked. The
  // defaults 3000.11.92 adds to every readback come with it, and `readback` overrides any of them.
  const { otel, ...older } = config
  // An older version reads back as it did: no `otel` before 3000.11.1, and none of 3000.11.92's new defaults before that.
  const readOtel = script.otel === undefined && olderThan('3000.11.1') ? undefined : script.otel === undefined || script.otel === 'profile' ? { enabled: true, ...otelDefaults, ...otel }
   : script.otel === 'default' ? { enabled: true, ...otelDefaults } : script.otel === 'absent' ? undefined : script.otel
  // Each version's own defaults, as observed: 3000.10.31's, 3000.11.92's (#1040), and 3000.14.30821's on November 18, 2026.
  const agent = { model: null, preferred_family_models: {}, show_history_on_continue: true, thinking: { mode: 'auto' }, model_mixture: null, compaction_threshold_tokens: null, codex_tools: false }
  const defaults = olderThan('3000.11.92') ? { proxy: { mode: 'system', url: null, no_proxy: null }, disabled_tools: [], keymap: {}, agent }
   : olderThan('3000.14.30821') ? { proxy: { mode: 'system', url: null, no_proxy: null, gzip: true }, disabled_tools: [], keymap: {}, typewriter: true, local_tools_bypass_permissions: false,
    agent: { ...agent, subagent_model: null } }
   : { proxy: { mode: 'system', url: null, no_proxy: null, gzip: true }, disabled_tools: [], keymap: {}, typewriter: true, vim_mode: false,
    shell: { setup_complete: false, exec_shell: null }, cloud: { platform: null, environment: null }, session_store: null, local_tools_approval_mode: null,
    agent: { model: null, subagent_model: null, preferred_family_models: {}, pinned_models: [], show_history_on_continue: true, thinking: { mode: 'stream' }, compaction_threshold_tokens: null, codex_tools: false, verbosity: 1 } }
  result(frame.id, { config: { ...defaults, ...older, ...script.readback, ...(readOtel ? { otel: readOtel } : {}), ...(script.newBlock ? { future_block: { enabled: true } } : {}) }, configPath })
 } else if (frame.method === 'session/new') {
  if (!p.cwd || !validServers(p.mcpServers, script)) violate('Invalid session setup')
  const sessionId = randomUUID(); const session = { cwd: p.cwd, model: 'fixture-model', messages: [] }
  write(nativePath(sessionId), session)
  if (!acquire(sessionId)) { reject(frame.id, -32015); return }
  try {
   applyScriptedPolicyChange(script, 'new')
   // 3000.14.30821 lists a new session's commands just before it answers with the session's ID.
   if (script.delayCreate) await delay(script.delayCreate)
   const info = sessionInfo(session)
   listCommands(sessionId); result(frame.id, { sessionId, ...info })
  } catch (error) { releaseOwnership(sessionId); throw error }
 } else if (frame.method === 'session/load') {
  // A held load waits twice for the test: before it takes the session, and again before it answers.
  const held = script.holdLoad === true
  if (held) write('script.json', { ...script, holdLoad: false })
  if (held) await released('release-load')
  if (!validServers(p.mcpServers, script)) violate('Invalid session setup')
  const session = read(nativePath(p.sessionId), null)
  if (!session || script.rejectLoad) { reject(frame.id, -32016); return }
  // Native Devin first persists a session when it receives its first prompt.
  if (session.messages.length === 0) { reject(frame.id, -32016); return }
  if (script.rejectLoadAfterPrompt && session.messages.some(message => message.role === 'user')) { reject(frame.id); return }
  applyScriptedPolicyChange(script, 'load')
  // Synthetic: a restored session announces the mode it was left on, which may no longer be the thread's.
  update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: session.mode ?? 'accept-edits' })
  if (script.replayModel) update(p.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions({ ...session, model: script.replayModel }) })
  replay(p.sessionId, session)
  const hadSession = sessions.has(p.sessionId)
  if (!acquire(p.sessionId)) { reject(frame.id, -32015); return }
  try {
   if (held) await released('release-reply')
   // A slow reply holds the session open but not yet confirmed, as a reopen is while Sotto waits on it.
   if (script.delayLoad) await delay(script.delayLoad)
   const info = sessionInfo(script.loadModel ? { ...session, model: script.loadModel } : session)
   listCommands(p.sessionId); result(frame.id, info)
  } catch (error) { if (!hadSession) releaseOwnership(p.sessionId); throw error }
 } else if (frame.method === 'session/set_config_option') {
  if (!requireSessionOwnership(frame.id, p.sessionId)) return
  // `holdMode` holds a mode change until the test writes `release-mode`, so it can act while Sotto waits on it.
  const held = p.configId === 'mode' && script.holdMode === true
  if (held) write('script.json', { ...script, holdMode: false })
  if (held) {
   await released('release-mode')
   if (!requireSessionOwnership(frame.id, p.sessionId)) return
  }
  const session = read(nativePath(p.sessionId), null)
  const known = p.configId === 'model' ? offeredModels().some(model => model.value === p.value)
   : p.configId === 'thought_level' ? levelsOf(session?.model).includes(p.value) && !script.refuseThinking
   : p.configId === 'mode' && MODES.some(mode => mode.value === p.value)
  if (!session || !known) { reject(frame.id); return }
  // A session switched to another model starts on that model's default level.
  // `ignoreThinking` in the script answers a level change without making it, and `ignoreMode` a mode change.
  if (p.configId === 'mode') { if (!script.ignoreMode) session.mode = p.value } else if (p.configId === 'thought_level') { if (!script.ignoreThinking) session.thinking = p.value } else { session.model = p.value; delete session.thinking }
  write(nativePath(p.sessionId), session)
  // `modeBeforeAnswer` has Devin announce another mode once the request reaches it and before it answers, as word of the
  // mode a session was in can arrive late.
  if (p.configId === 'mode' && script.modeBeforeAnswer) update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: script.modeBeforeAnswer })
  // Native 3000.10.31 announces a mode change before it answers the request that made it.
  if (p.configId === 'mode' && !script.ignoreMode) {
   update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: p.value })
   update(p.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions(session) })
  }
  result(frame.id, { configOptions: configOptions(session) })
  // `modeAfterAnswer` has Devin announce another mode right after it answers, in the same write.
  if (p.configId === 'mode' && script.modeAfterAnswer) update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: script.modeAfterAnswer })
 } else if (frame.method === 'session/prompt') {
  if (active.has(p.sessionId)) { reject(frame.id, -32015); return }
  const id = p._meta?.['cognition.ai/clientMessageId']
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id ?? '') || p.prompt?.length !== 1 || p.prompt[0]?.type !== 'text') { violate('Invalid authored prompt identity or content'); reject(frame.id); return }
  // Opt-in synthetic filesystem effect used only by the cross-provider working-copy contract.
  if (script.writeCwd) writeFileSync(join(process.cwd(), 'native-cwd-proof.txt'), p.prompt[0].text)
  if (script.delayPrompt) write('script.json', {})
  saveMessage(p.sessionId, { role: 'user', id, text: p.prompt[0].text, timestamp: new Date().toISOString(), visibleAfter: Date.now() + (script.delayPrompt ?? 0) })
  if (priorControl?.type === 'complete' && priorControl.id) seen.add(priorControl.id)
  active.set(p.sessionId, frame.id)
  // Opt-in: start streaming the reply at once, the way a model's first words arrive while the turn runs.
  if (script.streamOnPrompt) update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.streamOnPrompt } })
  // Native Devin does not emit a live user echo; only a later load proves acceptance.
 } else if (frame.method === 'session/cancel') { complete(p.sessionId, '', 'cancelled'); result(frame.id) }
 else if (frame.method === 'session/delete') { result(frame.id); }
 else reject(frame.id, -32601)
}
createInterface({ input: process.stdin }).on('line', line => {
 let frame
 try { frame = JSON.parse(line) } catch { violate('Invalid JSON sent to Devin'); return }
 void handleRequest(frame).catch(error => {
  if (!(error instanceof FixtureLogError) && frame.method && frame.id !== undefined) { reject(frame.id, -32603); return }
  throw error
 })
}).on('close', () => { clearInterval(control); process.exit(0) })
process.on('exit', () => {
 for (const id of cleanupOwners) {
  let holder
  try { holder = read(ownerPath(id), null) } catch { continue }
  if (holder === process.pid) {
   try { unlinkSync(path(ownerPath(id))) } catch { /* Already released. */ }
   record({ method: 'fixture/ownership-stopped', params: { sessionId: id, pid: process.pid } })
  }
 }
})
const seen = new Set()
// Pins a retried `complete` command to the prompt active on its first attempt if a transient FS error delays completion.
const pendingCompleteTargets = new Map()
const control = setInterval(() => {
 for (const sessionId of sessions) {
  let command
  try { command = read(`control-${sessionId}.json`, null) } catch (error) {
   if (isTransientFsError(error)) continue
   throw error
  }
  if (!command || seen.has(command.id)) continue
  try {
   if (command.type === 'malformed') process.stdout.write('{invalid json}\n')
   if (command.type === 'complete') {
    const targetId = pendingCompleteTargets.has(command.id) ? pendingCompleteTargets.get(command.id) : active.get(sessionId)
    pendingCompleteTargets.set(command.id, targetId)
    if (targetId !== undefined && active.get(sessionId) === targetId) complete(sessionId, command.text, command.reason, command.thought)
    pendingCompleteTargets.delete(command.id)
   }
   if (command.type === 'thought') update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: command.text } })
   if (command.type === 'mode') update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: command.mode })
   // Any one session update, as a test scripts it, so a test can say which kinds of streamed work show a prompt was taken.
   if (command.type === 'update') update(sessionId, command.update)
   // A long turn's edits, each finished: Devin sends a whole file before and after on every edit's result, so a turn of
   // edits to a large file sends megabytes of tool details while every tool it started has ended.
   if (command.type === 'edits') for (let index = 0; index < command.count; index++) {
    const toolCallId = `${processToken}-edit-${++serial}`; const text = 'x'.repeat(command.bytes)
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId, kind: 'edit', title: 'Edit file', status: 'pending', rawInput: { file_path: 'large.ts' } })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'diff', path: 'large.ts', oldText: text, newText: text }] })
   }
   // The running prompt answered with an error, while this process stays up.
   if (command.type === 'fail') { const id = active.get(sessionId); if (id !== undefined) { active.delete(sessionId); reject(id) } }
   if (command.type === 'changed-permission') {
    const prior = [...pending].find(([, value]) => value.kind === 'permission' && value.sessionId === sessionId)
    if (prior) {
     const [id] = prior
     update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title: command.text, rawInput: { command: command.text } })
     send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: id }, options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny-once', name: 'Deny', kind: 'reject_once' }] } })
    }
   }
   // A call to one of the session's MCP tools, asked about as the asking profiles' `mcp__*` rule makes Devin ask. Which field
   // carries the tool's name has not been seen on a real turn: `nameIn` puts it in the meta, the title or neither.
   if (command.type === 'mcp-permission') {
    const id = `${processToken}-${++serial}`
    pending.set(id, { kind: 'permission', sessionId })
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, kind: 'other', title: command.nameIn === 'title' ? command.tool : 'MCP tool', rawInput: command.input,
     _meta: { ...(command.nameIn === 'meta' ? { 'cognition.ai/toolName': command.tool } : {}), ...(command.truncated ? { 'cognition.ai/toolInputTruncated': true } : {}) } })
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: id }, options: [
     { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow-server', name: 'Allow all tools on this server', kind: 'allow_always' },
     { optionId: 'deny-once', name: 'Deny', kind: 'reject_once' }] } })
   }
   if (command.type === 'elicitation') {
    const id = command.frameId ?? `${processToken}-${++serial}`
    pending.set(id, { kind: 'elicitation', sessionId, keys: Object.keys(command.params?.requestedSchema?.properties ?? {}) })
    send({ id, method: command.method ?? 'session/elicitation', params: command.params })
   }
   if (command.type === 'permission' || command.type === 'question') {
    const id = `${processToken}-${++serial}`
    pending.set(id, { kind: command.type, sessionId })
    if (command.type === 'permission') {
     update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title: command.text, rawInput: { command: command.text } })
     send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: id }, options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny-once', name: 'Deny', kind: 'reject_once' }] } })
    } else send({ id, method: 'elicitation/create', params: { sessionId, mode: 'form', message: command.text,
     requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } } } })
   }
   seen.add(command.id)
  } catch (error) {
   if (isTransientFsError(error)) continue
   throw error
  }
 }
}, 10)
