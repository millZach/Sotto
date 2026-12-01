import { createHash } from 'node:crypto'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { AGENT_MAX_IMAGE_BYTES, type AgentThread } from '../../shared/agents'
import type { AgentActivity } from '../../shared/agentActivity'
import {
  SWARM_BOARD_MAX_CHANNELS,
  SWARM_BOARD_MAX_GROUPS,
  SWARM_BOARD_MAX_MEMBERS,
  SWARM_BOARD_MAX_MESSAGE_CHARS,
  SWARM_BOARD_MAX_MESSAGES,
  SWARM_BOARD_MAX_SCREENSHOTS,
  emptyAntigravitySwarmBoard,
  type AntigravitySwarmBoard,
  type AntigravitySwarmChannel,
  type AntigravitySwarmGroup,
  type AntigravitySwarmGroupStatus,
  type AntigravitySwarmImage,
  type AntigravitySwarmMember,
  type AntigravitySwarmMemberState,
  type AntigravitySwarmMessage,
  type AntigravitySwarmScreenshot,
} from '../../shared/antigravitySwarm'
import { imageDimensions } from '../../shared/imageDimensions'
import { rasterTypeOf } from './threadMedia'

/**
 * Reads an Antigravity thread's native `/swarm` board from Sotto's own Antigravity app-data folder
 * (`brain/<conversationId>/.system_generated/swarm/`), with a live fallback from ACP `swarm` and `post_message`
 * tool activities when disk files have not yet been written (ADR-0223).
 *
 * Security invariants:
 * - Every filesystem read enforces non-symlink plain-file checks, strict `realpath` containment inside
 *   `<appData>/brain/`, and hard byte caps.
 * - Screenshot timeline images must resolve strictly inside `<appData>/brain/<memberOrCoordinatorConversationId>/`,
 *   verify raster magic bytes (PNG/JPEG/GIF/WebP), and respect `AGENT_MAX_IMAGE_BYTES`.
 * - Raw host paths are never exposed in board payloads; screenshots are addressed by opaque SHA-256 IDs.
 */

const SWARM_JSON_MAX_BYTES = 64 * 1024
const PLAN_JSON_MAX_BYTES = 256 * 1024
const MEMBERS_JSON_MAX_BYTES = 512 * 1024
const BOARD_JSONL_TAIL_BYTES = 4 * 1024 * 1024
const BOARD_LINE_MAX_BYTES = 256 * 1024
const IMAGE_HEADER_BYTES = 16

const CONVERSATION_ID_RE = /^[A-Za-z0-9-]{1,64}$/u
const MENTION_RE = /(?:^|[\s([{"'])@(#?[A-Za-z0-9][A-Za-z0-9_-]{0,63})\b/gu
const DONE_MARKER_RE = /(?:^|\s)\[done\](?:\s|$)/iu
const SCREENSHOT_LINE_RE = /^\s*Screenshot:\s*([^\r\n|]+?)\s*\|\s*([^\r\n]+?)\s*$/gmu
const SCREENSHOT_BARE_PATH_RE = /^(\s*Screenshot:\s*)((?:[A-Za-z]:\\|\/)[^\r\n|]+?)\s*$/gmu
const SWARM_TOOL_TITLE_RE = /^(?:run(?:ning)?\s+)?swarm(?:\s*\?|\b)/iu
const POST_MESSAGE_TOOL_TITLE_RE = /^(?:run(?:ning)?\s+)?post_message(?:\s*\?|\b)/iu
const MAX_MEMBER_NAME = 128

// All zod schemas hoisted at module scope (zodSchemaSites.test.ts).
// Disk schemas parse leniently without hard `.max()` rejections so a single oversized field truncates/slices cleanly
// instead of discarding the whole file (`SBB-2955-L2`). Wire bounds are enforced before returning.
const swarmMetaSchema = z.object({
  version: z.number().int().optional(),
  backend: z.string().optional(),
  swarm_id: z.string().optional(),
  created_at: z.string().optional(),
}).passthrough()

const memberEntrySchema = z.object({
  conversation_id: z.string().optional(),
  role: z.string().optional(),
  desired_state: z.string().optional(),
  phase: z.string().optional(),
  wake_mode: z.string().optional(),
  workspace_mode: z.string().optional(),
  killed: z.boolean().optional(),
  model: z.string().optional(),
  desired_model: z.string().optional(),
  applied_model: z.string().optional(),
  last_read_seq: z.number().int().nonnegative().optional(),
  wait_since: z.number().int().nonnegative().optional(),
  channels: z.array(z.string()).optional(),
}).passthrough()

const channelEntrySchema = z.object({
  topic: z.string().optional(),
  archived: z.boolean().optional(),
}).passthrough()

const membersFileSchema = z.object({
  title: z.string().optional(),
  members: z.record(z.string(), memberEntrySchema).optional(),
  channels: z.record(z.string(), channelEntrySchema).optional(),
}).passthrough()

const planGoalSchema = z.object({
  title: z.string(),
  line: z.string().optional(),
}).passthrough()

const planThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  tasks: z.array(z.string()).default([]),
}).passthrough()

const planScreenshotSchema = z.object({
  path: z.string(),
  caption: z.string().optional(),
  agent: z.string().optional(),
  seq: z.number().int().positive().optional(),
  time: z.string().optional(),
}).passthrough()

const planFileSchema = z.object({
  goal: planGoalSchema.optional(),
  tasks: z.record(z.string(), z.string()).optional(),
  threads: z.array(planThreadSchema).optional(),
  screenshots: z.array(planScreenshotSchema).optional(),
}).passthrough()

const boardLineSchema = z.object({
  seq: z.number().int().positive(),
  agent: z.string(),
  text: z.string(),
  time: z.string().optional(),
  kind: z.string().optional(),
  channel: z.string().optional(),
}).passthrough()

const acpSwarmInputSchema = z.object({
  action: z.enum(['add', 'title', 'status', 'kill', 'model', 'models', 'channel']).optional(),
  name: z.string().optional(),
  title: z.string().optional(),
  brief: z.string().optional(),
  model: z.string().optional(),
  workspace: z.string().optional(),
  n: z.number().int().min(1).optional(),
  tasks: z.array(z.string()).optional(),
  channels: z.array(z.string()).optional(),
  op: z.string().optional(),
  channel: z.string().optional(),
  topic: z.string().optional(),
}).passthrough()

const acpPostInputSchema = z.object({
  text: z.string(),
  channel: z.string().optional(),
}).passthrough()

type MemberEntry = z.infer<typeof memberEntrySchema>
type PlanFile = z.infer<typeof planFileSchema>

interface ScreenshotCandidate {
  readonly id: string
  readonly seq: number
  readonly agent: string
  readonly caption: string
  readonly rawPath: string
  readonly fileName: string
  readonly time?: string | undefined
}

const isWithin = (parent: string, child: string): boolean => {
  const within = relative(parent, child)
  return Boolean(within) && !within.startsWith('..') && !isAbsolute(within)
}

function cleanText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

export function extractBoardMentions(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(MENTION_RE)) {
    const token = match[1]?.trim()
    if (!token || seen.has(token)) continue
    seen.add(token)
    found.push(token)
    if (found.length >= 64) break
  }
  return found
}

export function isBoardDoneMessage(text: string): boolean {
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? ''
  return DONE_MARKER_RE.test(firstLine)
}

function normalizeMemberState(entry: MemberEntry): AntigravitySwarmMemberState {
  const phase = entry.phase?.trim().toUpperCase()
  const desired = entry.desired_state?.trim().toUpperCase()
  const wake = entry.wake_mode?.trim().toLowerCase()
  if (entry.killed === true || phase === 'KILLED' || desired === 'KILLED') return 'killed'
  if (phase === 'STOPPED' || desired === 'STOPPED') return 'stopped'
  if (wake === 'working' || phase === 'WORKING') return 'working'
  return 'waiting'
}

function normalizeRole(role: string | undefined, name: string): 'coordinator' | 'worker' {
  if (role?.trim().toLowerCase() === 'coordinator' || name === 'coordinator') return 'coordinator'
  return 'worker'
}

function summarizeActivityLine(text: string): string {
  const cleaned = text
    .replace(SCREENSHOT_LINE_RE, '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(Boolean)
  if (!cleaned) return ''
  return cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned
}

function screenshotIdFor(seq: number, index: number, rawPath: string): string {
  return createHash('sha256').update(`${seq}:${index}:${rawPath}`).digest('hex').slice(0, 24)
}

function safeFileName(rawPath: string): string {
  const normalized = rawPath.replaceAll('\\', '/')
  const base = basename(normalized).trim()
  return (base || 'screenshot.png').slice(0, 256)
}

/**
 * Scrubs raw host paths from `Screenshot: <path> | <caption>` (and captionless `Screenshot: <absPath>`) lines
 * before board message text leaves main (`SBB-2955-B1`), keeping only the safe basename and caption.
 */
export function scrubBoardMessagePaths(text: string): string {
  return text
    .replace(SCREENSHOT_LINE_RE, (full, rawPath: string, caption: string) => {
      const lead = /^\s*/u.exec(full)?.[0] ?? ''
      return `${lead}Screenshot: ${safeFileName(rawPath.trim())} | ${caption.trim()}`
    })
    .replace(SCREENSHOT_BARE_PATH_RE, (_full, prefix: string, rawPath: string) => `${prefix}${safeFileName(rawPath.trim())}`)
}

function boundedMemberName(raw: string): string | undefined {
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, MAX_MEMBER_NAME) : undefined
}

function boundedIndexedMemberName(base: string, index: number): string {
  const suffix = `-${index + 1}`
  return `${base.trim().slice(0, Math.max(1, MAX_MEMBER_NAME - suffix.length))}${suffix}`
}

function cleanChannels(channels: readonly string[] | undefined): string[] | undefined {
  if (!channels?.length) return undefined
  const out: string[] = []
  for (const ch of channels) {
    const cleaned = cleanText(ch, 64)
    if (cleaned) out.push(cleaned)
    if (out.length >= 32) break
  }
  return out.length ? out : undefined
}

function extractScreenshotsFromMessage(seq: number, agent: string, text: string, time: string | undefined): ScreenshotCandidate[] {
  const found: ScreenshotCandidate[] = []
  let index = 0
  for (const match of text.matchAll(SCREENSHOT_LINE_RE)) {
    const rawPath = match[1]?.trim()
    const caption = match[2]?.trim()
    if (!rawPath || !caption || rawPath.includes('\0')) continue
    found.push({
      id: screenshotIdFor(seq, index++, rawPath),
      seq,
      agent,
      caption: caption.slice(0, 512),
      rawPath,
      fileName: safeFileName(rawPath),
      ...(time ? { time } : {}),
    })
  }
  return found
}

async function resolveBrainDir(appData: string): Promise<string | undefined> {
  try {
    const brainPath = join(appData, 'brain')
    const info = await lstat(brainPath)
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    return await realpath(brainPath)
  } catch {
    return undefined
  }
}

async function resolveSwarmDir(brainReal: string, conversationId: string): Promise<string | undefined> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return undefined
  const convDir = join(brainReal, conversationId)
  const sysDir = join(convDir, '.system_generated')
  const swarmDir = join(sysDir, 'swarm')
  try {
    for (const dir of [convDir, sysDir, swarmDir]) {
      const info = await lstat(dir)
      if (!info.isDirectory() || info.isSymbolicLink()) return undefined
    }
    const real = await realpath(swarmDir)
    return isWithin(brainReal, real) ? real : undefined
  } catch {
    return undefined
  }
}

async function readBoundedJson<T>(brainReal: string, dirReal: string, fileName: string, maxBytes: number, schema: z.ZodType<T>): Promise<T | undefined> {
  const filePath = join(dirReal, fileName)
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) return undefined
    const fileReal = await realpath(filePath)
    if (!isWithin(brainReal, fileReal)) return undefined
    const parsed = schema.safeParse(JSON.parse(await readFile(fileReal, 'utf8')))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

async function readBoundedBoardLines(brainReal: string, dirReal: string): Promise<{ lines: z.infer<typeof boardLineSchema>[]; totalLines: number } | undefined> {
  const filePath = join(dirReal, 'board.jsonl')
  let info
  try {
    info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    const fileReal = await realpath(filePath)
    if (!isWithin(brainReal, fileReal)) return undefined
    if (info.size === 0) return { lines: [], totalLines: 0 }
    const handle = await open(fileReal, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size === 0) return { lines: [], totalLines: 0 }
      const readFrom = Math.max(0, stat.size - BOARD_JSONL_TAIL_BYTES)
      const length = stat.size - readFrom
      const buf = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await handle.read(buf, filled, length - filled, readFrom + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      let text = buf.subarray(0, filled).toString('utf8')
      if (readFrom > 0) {
        const firstNewline = text.indexOf('\n')
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
      }
      const rawLines = text.split(/\r?\n/u)
      const parsed: z.infer<typeof boardLineSchema>[] = []
      let totalLines = 0
      for (const rawLine of rawLines) {
        if (!rawLine.trim() || Buffer.byteLength(rawLine, 'utf8') > BOARD_LINE_MAX_BYTES) continue
        try {
          const item = boardLineSchema.safeParse(JSON.parse(rawLine))
          if (item.success) {
            totalLines++
            parsed.push(item.data)
          }
        } catch { /* Skip partial/malformed JSONL lines written mid-flush. */ }
      }
      return { lines: parsed, totalLines }
    } finally {
      await handle.close().catch(() => undefined)
    }
  } catch {
    return undefined
  }
}

async function resolveAllowedScreenshotRoots(brainReal: string, conversationId: string, memberConversations: readonly string[]): Promise<string[]> {
  const ids = new Set<string>()
  if (CONVERSATION_ID_RE.test(conversationId)) ids.add(conversationId)
  for (const id of memberConversations) if (CONVERSATION_ID_RE.test(id)) ids.add(id)
  const roots: string[] = []
  for (const id of ids) {
    const candidate = join(brainReal, id)
    try {
      const info = await lstat(candidate)
      if (!info.isDirectory() || info.isSymbolicLink()) continue
      const real = await realpath(candidate)
      if (isWithin(brainReal, real)) roots.push(real)
    } catch { /* Conversation folder may not exist yet. */ }
  }
  return roots
}

async function resolveSafeScreenshotFile(
  rawPath: string,
  allowedRoots: readonly string[],
): Promise<{ path: string; size: number } | undefined> {
  if (!rawPath || rawPath.includes('\0') || !isAbsolute(rawPath) || !allowedRoots.length) return undefined
  try {
    const info = await lstat(rawPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > AGENT_MAX_IMAGE_BYTES) return undefined
    const fileReal = await realpath(rawPath)
    if (!allowedRoots.some(root => isWithin(root, fileReal))) return undefined
    return { path: fileReal, size: info.size }
  } catch {
    return undefined
  }
}

async function isAvailableScreenshot(rawPath: string, allowedRoots: readonly string[]): Promise<boolean> {
  const safe = await resolveSafeScreenshotFile(rawPath, allowedRoots)
  if (!safe) return false
  const handle = await open(safe.path, 'r').catch(() => undefined)
  if (!handle) return false
  try {
    const head = Buffer.alloc(IMAGE_HEADER_BYTES)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    return bytesRead > 0 && rasterTypeOf(head.subarray(0, bytesRead)) !== undefined
  } catch {
    return false
  } finally {
    await handle.close().catch(() => undefined)
  }
}

interface AcpSwarmFallback {
  readonly detected: boolean
  readonly title?: string | undefined
  readonly members: Map<string, AntigravitySwarmMember>
  readonly channels: Map<string, AntigravitySwarmChannel>
  readonly messages: AntigravitySwarmMessage[]
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function parseStatusFromOutput(output: string | undefined, members: Map<string, AntigravitySwarmMember>): string | undefined {
  const obj = parseJsonObject(output)
  if (!obj) return undefined
  const title = cleanText(typeof obj.title === 'string' ? obj.title : undefined, 256)
  const rawMembers = obj.members
  if (rawMembers && typeof rawMembers === 'object' && !Array.isArray(rawMembers)) {
    for (const [rawName, value] of Object.entries(rawMembers as Record<string, unknown>)) {
      const name = boundedMemberName(rawName)
      if (!name || value === null || typeof value !== 'object') continue
      const rec = value as Record<string, unknown>
      const stateRaw = typeof rec.state === 'string' ? rec.state.toLowerCase() : undefined
      const state: AntigravitySwarmMemberState = stateRaw === 'working' || stateRaw === 'waiting' || stateRaw === 'stopped' || stateRaw === 'killed'
        ? stateRaw
        : 'waiting'
      const prev = members.get(name)
      const model = cleanText(typeof rec.model === 'string' ? rec.model : undefined, 256) ?? prev?.model
      const workspaceMode = cleanText(typeof rec.workspace === 'string' ? rec.workspace : typeof rec.workspace_mode === 'string' ? rec.workspace_mode : undefined, 64) ?? prev?.workspaceMode
      members.set(name, {
        name,
        role: normalizeRole(typeof rec.role === 'string' ? rec.role : prev?.role, name),
        state,
        ...(model ? { model } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
        ...(prev?.task ? { task: prev.task } : {}),
        ...(prev?.channels ? { channels: prev.channels } : {}),
      })
    }
  }
  return title
}

/** Reconstructs live swarm state from ACP `swarm` and `post_message` tool call activities when disk records are absent or incomplete. */
export function extractAcpSwarmFallback(
  activities: readonly AgentActivity[] | undefined,
  options?: { readonly threadStatus?: AgentThread['status'] | undefined },
): AcpSwarmFallback {
  const members = new Map<string, AntigravitySwarmMember>()
  const channels = new Map<string, AntigravitySwarmChannel>()
  const messages: AntigravitySwarmMessage[] = []
  let title: string | undefined
  let detected = false
  let seq = 0

  if (!activities?.length) return { detected, title, members, channels, messages }

  const sorted = [...activities].sort((a, b) => a.sequence - b.sequence)
  for (const activity of sorted) {
    if (activity.kind !== 'tool' && activity.kind !== 'subagent') continue
    const activityTitle = activity.title.trim()
    const isSwarm = SWARM_TOOL_TITLE_RE.test(activityTitle)
    const isPost = POST_MESSAGE_TOOL_TITLE_RE.test(activityTitle)
    if (!isSwarm && !isPost) continue

    const rawObj = parseJsonObject(activity.text)
    if (isSwarm) {
      const parsed = rawObj ? acpSwarmInputSchema.safeParse(rawObj) : undefined
      if (!parsed?.success) continue
      const input = parsed.data
      if (!input.action) continue
      detected = true
      if (!members.has('coordinator')) {
        members.set('coordinator', { name: 'coordinator', role: 'coordinator', state: 'working' })
      }
      if (input.action === 'title') {
        const nextTitle = cleanText(input.title, 256)
        if (nextTitle) title = nextTitle
      } else if (input.action === 'add' && input.name) {
        const baseName = boundedMemberName(input.name)
        if (!baseName) continue
        const boundedTasks = input.tasks?.slice(0, 32)
        const count = input.n ? Math.min(input.n, 32) : undefined
        const names = boundedTasks?.length
          ? boundedTasks.map((_, index) => boundedIndexedMemberName(baseName, index))
          : count && count > 1
            ? Array.from({ length: count }, (_, index) => boundedIndexedMemberName(baseName, index))
            : [baseName]
        const model = cleanText(input.model, 256)
        const workspaceMode = cleanText(input.workspace, 64)
        const brief = cleanText(input.brief ? scrubBoardMessagePaths(input.brief) : undefined, SWARM_BOARD_MAX_MESSAGE_CHARS)
        const memberChannels = cleanChannels(input.channels)
        for (let i = 0; i < names.length; i++) {
          const memberName = names[i]!
          const slice = boundedTasks?.[i] ? scrubBoardMessagePaths(boundedTasks[i]!) : undefined
          const taskSummary = cleanText(slice ?? brief, 1_024)
          members.set(memberName, {
            name: memberName,
            role: 'worker',
            state: 'working',
            ...(model ? { model } : {}),
            ...(workspaceMode ? { workspaceMode } : {}),
            ...(taskSummary ? { task: taskSummary.split(/\r?\n/u, 1)[0]!.slice(0, 240) } : {}),
            ...(memberChannels ? { channels: memberChannels } : {}),
          })
          if (brief) {
            const fullText = `@${memberName} ${slice ? `${slice}\n\n${brief}` : brief}`
            const truncated = fullText.length > SWARM_BOARD_MAX_MESSAGE_CHARS
            const text = truncated ? fullText.slice(0, SWARM_BOARD_MAX_MESSAGE_CHARS) : fullText
            const startedAt = cleanText(activity.startedAt, 64)
            messages.push({
              seq: ++seq,
              agent: 'coordinator',
              text,
              ...(startedAt ? { time: startedAt } : {}),
              kind: 'brief',
              ...(memberChannels?.[0] ? { channel: memberChannels[0] } : {}),
              mentions: extractBoardMentions(text),
              ...(truncated ? { truncated: true } : {}),
            })
          }
        }
      } else if (input.action === 'kill' && input.name) {
        const target = boundedMemberName(input.name)
        const existing = target ? members.get(target) : undefined
        if (target && existing) members.set(target, { ...existing, state: 'killed' })
      } else if (input.action === 'model' && input.model) {
        const target = (input.name ? boundedMemberName(input.name) : undefined) ?? 'coordinator'
        const model = cleanText(input.model, 256)
        const existing = members.get(target)
        if (existing && model) members.set(target, { ...existing, model })
      } else if (input.action === 'channel' && input.channel) {
        const channelName = cleanText(input.channel, 64)
        if (channelName) {
          const existing = channels.get(channelName)
          const topic = cleanText(input.topic, 512)
          channels.set(channelName, {
            name: channelName,
            ...(topic ? { topic } : existing?.topic ? { topic: existing.topic } : {}),
            ...(input.op === 'archive' ? { archived: true } : existing?.archived ? { archived: true } : {}),
          })
        }
      } else if (input.action === 'status') {
        const outputTitle = parseStatusFromOutput(activity.output, members)
        if (outputTitle) title = outputTitle
      }
    } else if (isPost && detected) {
      const parsed = rawObj ? acpPostInputSchema.safeParse(rawObj) : undefined
      if (!parsed?.success) continue
      const scrubbed = scrubBoardMessagePaths(parsed.data.text)
      if (!scrubbed.trim()) continue
      const truncated = scrubbed.length > SWARM_BOARD_MAX_MESSAGE_CHARS
      const text = truncated ? scrubbed.slice(0, SWARM_BOARD_MAX_MESSAGE_CHARS) : scrubbed
      const startedAt = cleanText(activity.startedAt, 64)
      const channel = cleanText(parsed.data.channel, 64)
      const isDone = isBoardDoneMessage(text)
      messages.push({
        seq: ++seq,
        agent: 'coordinator',
        text,
        ...(startedAt ? { time: startedAt } : {}),
        ...(channel ? { channel } : {}),
        mentions: extractBoardMentions(text),
        ...(isDone ? { isDone: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      })
    }
  }

  // Live-only ACP fallback has no authoritative disk state: once the thread is no longer running (or the board
  // explicitly marked completion), transition synthetic `working` members to `waiting` so they don't stick forever (`SBB-2955-L3`).
  const threadNotRunning = options?.threadStatus !== undefined && options.threadStatus !== 'running'
  const anyDonePost = messages.some(message => message.isDone)
  if (threadNotRunning || anyDonePost) {
    for (const [name, member] of members) {
      if (member.state === 'working' && (threadNotRunning || messages.some(message => message.isDone && message.agent === name))) {
        members.set(name, { ...member, state: 'waiting' })
      }
    }
  }

  return { detected, title, members, channels, messages }
}

function computeGroupStatus(
  tasks: readonly string[],
  membersByName: ReadonlyMap<string, AntigravitySwarmMember>,
  doneAgents: ReadonlySet<string>,
): AntigravitySwarmGroupStatus {
  if (!tasks.length) return 'waiting'
  const matched = tasks.map(name => membersByName.get(name)).filter((member): member is AntigravitySwarmMember => member !== undefined)
  if (!matched.length) return 'waiting'
  if (matched.some(member => member.state === 'working')) return 'working'
  const hasDone = matched.some(member => doneAgents.has(member.name))
  if (hasDone && matched.every(member => doneAgents.has(member.name) || member.state === 'killed')) return 'done'
  if (matched.every(member => member.state === 'stopped' || member.state === 'killed')) return 'stopped'
  return 'waiting'
}

const MEMBER_STATE_ORDER: Record<AntigravitySwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
}

function sortMembers(members: AntigravitySwarmMember[]): AntigravitySwarmMember[] {
  return members.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1
    if (a.state !== b.state) return MEMBER_STATE_ORDER[a.state] - MEMBER_STATE_ORDER[b.state]
    return a.name.localeCompare(b.name)
  })
}

function countMembers(members: readonly AntigravitySwarmMember[]) {
  let workers = 0, working = 0, waiting = 0, stopped = 0, killed = 0
  for (const member of members) {
    if (member.role === 'worker') workers++
    if (member.state === 'working') working++
    else if (member.state === 'waiting') waiting++
    else if (member.state === 'stopped') stopped++
    else if (member.state === 'killed') killed++
  }
  return { total: members.length, workers, working, waiting, stopped, killed }
}

function collectPlanScreenshots(plan: PlanFile | undefined): ScreenshotCandidate[] {
  if (!plan?.screenshots?.length) return []
  const items: ScreenshotCandidate[] = []
  for (let i = 0; i < plan.screenshots.length && items.length < SWARM_BOARD_MAX_SCREENSHOTS; i++) {
    const entry = plan.screenshots[i]!
    const rawPath = entry.path.trim()
    if (!rawPath || rawPath.length > 4096 || rawPath.includes('\0')) continue
    const seq = entry.seq ?? (i + 1)
    const time = cleanText(entry.time, 64)
    items.push({
      id: screenshotIdFor(seq, i, rawPath),
      seq,
      agent: cleanText(entry.agent, MAX_MEMBER_NAME) ?? 'coordinator',
      caption: cleanText(entry.caption, 512) ?? safeFileName(rawPath),
      rawPath,
      fileName: safeFileName(rawPath),
      ...(time ? { time } : {}),
    })
  }
  return items
}

export interface ReadAntigravitySwarmOptions {
  readonly threadId: string
  readonly appData?: string | undefined
  readonly conversationId?: string | undefined
  readonly activities?: readonly AgentActivity[] | undefined
  readonly threadStatus?: AgentThread['status'] | undefined
  readonly now?: () => string
}

/**
 * Reads a thread's Antigravity swarm board from disk (`.system_generated/swarm/`) and/or ACP tool activity fallback.
 * Missing or malformed files degrade cleanly rather than throwing.
 */
export async function readAntigravitySwarmBoard(options: ReadAntigravitySwarmOptions): Promise<AntigravitySwarmBoard> {
  const updatedAt = options.now ? options.now() : new Date().toISOString()
  const acp = extractAcpSwarmFallback(options.activities, { threadStatus: options.threadStatus })

  let brainReal: string | undefined
  let swarmDirReal: string | undefined
  if (options.appData && options.conversationId) {
    brainReal = await resolveBrainDir(options.appData)
    if (brainReal) swarmDirReal = await resolveSwarmDir(brainReal, options.conversationId)
  }

  const [swarmMeta, membersFile, planFile, boardData] = swarmDirReal && brainReal
    ? await Promise.all([
      readBoundedJson(brainReal, swarmDirReal, 'swarm.json', SWARM_JSON_MAX_BYTES, swarmMetaSchema),
      readBoundedJson(brainReal, swarmDirReal, 'members.json', MEMBERS_JSON_MAX_BYTES, membersFileSchema),
      readBoundedJson(brainReal, swarmDirReal, 'plan.json', PLAN_JSON_MAX_BYTES, planFileSchema),
      readBoundedBoardLines(brainReal, swarmDirReal),
    ])
    : [undefined, undefined, undefined, undefined]

  const hasDisk = Boolean(swarmMeta || membersFile || planFile || (boardData && boardData.lines.length > 0))
  if (!hasDisk && !acp.detected) return emptyAntigravitySwarmBoard(options.threadId, updatedAt)

  const planTasks = planFile?.tasks ?? {}
  const doneAgents = new Set<string>()
  const latestByAgent = new Map<string, { text: string; time?: string | undefined; seq: number }>()
  const screenshotCandidates: ScreenshotCandidate[] = []

  const allMessages: AntigravitySwarmMessage[] = []
  let totalMessages = 0

  if (boardData && boardData.lines.length > 0) {
    totalMessages = boardData.totalLines
    for (const line of boardData.lines) {
      const agent = boundedMemberName(line.agent)
      if (!agent) continue
      const time = cleanText(line.time, 64)
      const kind = cleanText(line.kind, 64)
      const channel = cleanText(line.channel, 64)
      const done = isBoardDoneMessage(line.text)
      if (done) doneAgents.add(agent)
      const shots = extractScreenshotsFromMessage(line.seq, agent, line.text, time)
      for (const shot of shots) screenshotCandidates.push(shot)
      const scrubbed = scrubBoardMessagePaths(line.text)
      const summary = summarizeActivityLine(scrubbed)
      if (summary) latestByAgent.set(agent, { text: summary, time, seq: line.seq })
      const truncated = scrubbed.length > SWARM_BOARD_MAX_MESSAGE_CHARS
      const text = truncated ? scrubbed.slice(0, SWARM_BOARD_MAX_MESSAGE_CHARS) : scrubbed
      allMessages.push({
        seq: line.seq,
        agent,
        text,
        ...(time ? { time } : {}),
        ...(kind ? { kind } : {}),
        ...(channel ? { channel } : {}),
        mentions: extractBoardMentions(text),
        ...(done ? { isDone: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      })
    }
  } else if (acp.messages.length > 0) {
    totalMessages = acp.messages.length
    for (const msg of acp.messages) {
      if (msg.isDone) doneAgents.add(msg.agent)
      const summary = summarizeActivityLine(msg.text)
      if (summary) latestByAgent.set(msg.agent, { text: summary, time: msg.time, seq: msg.seq })
      allMessages.push(msg)
    }
  }

  for (const planShot of collectPlanScreenshots(planFile)) {
    if (!screenshotCandidates.some(existing => existing.id === planShot.id)) {
      screenshotCandidates.push(planShot)
    }
  }

  const membersByName = new Map<string, AntigravitySwarmMember>()
  const memberConversationIds: string[] = []
  const threadNotRunning = options.threadStatus !== undefined && options.threadStatus !== 'running'

  if (membersFile?.members) {
    for (const [rawName, entry] of Object.entries(membersFile.members)) {
      const name = boundedMemberName(rawName)
      if (!name || membersByName.size >= SWARM_BOARD_MAX_MEMBERS) break
      if (entry.conversation_id && CONVERSATION_ID_RE.test(entry.conversation_id)) {
        memberConversationIds.push(entry.conversation_id)
      }
      const model = cleanText(entry.applied_model ?? entry.model ?? entry.desired_model, 256)
      const workspaceMode = cleanText(entry.workspace_mode, 64)
      const task = cleanText(planTasks[rawName] ?? planTasks[name], 1_024)
      const latest = latestByAgent.get(name)
      const memberChannels = cleanChannels(entry.channels)
      membersByName.set(name, {
        name,
        role: normalizeRole(entry.role, name),
        state: normalizeMemberState(entry),
        ...(model ? { model } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
        ...(task ? { task } : {}),
        ...(memberChannels ? { channels: memberChannels } : {}),
        ...(entry.last_read_seq !== undefined ? { lastReadSeq: entry.last_read_seq } : {}),
        ...(entry.wait_since !== undefined ? { waitSince: entry.wait_since } : {}),
        ...(latest?.text ? { latestActivity: latest.text.slice(0, 512) } : {}),
        ...(latest?.time ? { latestActivityAt: latest.time } : {}),
        ...(latest?.seq ? { latestActivitySeq: latest.seq } : {}),
      })
    }
  }

  // Merge ACP fallback members when disk members.json is absent or missing a newly added worker.
  for (const [name, acpMember] of acp.members) {
    if (membersByName.has(name) || membersByName.size >= SWARM_BOARD_MAX_MEMBERS) continue
    const task = cleanText(planTasks[name], 1_024) ?? acpMember.task
    const latest = latestByAgent.get(name)
    const fallbackState = acpMember.state === 'working' && (doneAgents.has(name) || threadNotRunning) ? 'waiting' : acpMember.state
    membersByName.set(name, {
      ...acpMember,
      state: fallbackState,
      ...(task ? { task } : {}),
      ...(latest?.text ? { latestActivity: latest.text.slice(0, 512) } : {}),
      ...(latest?.time ? { latestActivityAt: latest.time } : {}),
      ...(latest?.seq ? { latestActivitySeq: latest.seq } : {}),
    })
  }

  // Ensure any task named in plan.json has a member entry even before members.json flushes.
  for (const [rawName, taskDesc] of Object.entries(planTasks)) {
    const name = boundedMemberName(rawName)
    if (!name || membersByName.has(name) || membersByName.size >= SWARM_BOARD_MAX_MEMBERS) continue
    const latest = latestByAgent.get(name)
    const task = cleanText(taskDesc, 1_024)
    membersByName.set(name, {
      name,
      role: normalizeRole(undefined, name),
      state: doneAgents.has(name) || threadNotRunning ? 'waiting' : 'working',
      ...(task ? { task } : {}),
      ...(latest?.text ? { latestActivity: latest.text.slice(0, 512) } : {}),
      ...(latest?.time ? { latestActivityAt: latest.time } : {}),
      ...(latest?.seq ? { latestActivitySeq: latest.seq } : {}),
    })
  }

  const members = sortMembers([...membersByName.values()])

  const groups: AntigravitySwarmGroup[] = []
  for (const group of planFile?.threads ?? []) {
    if (groups.length >= SWARM_BOARD_MAX_GROUPS) break
    const id = cleanText(group.id, 128)
    const groupTitle = cleanText(group.title, 256)
    if (!id || !groupTitle) continue
    const groupGoal = cleanText(group.goal, 512)
    const groupTasks = group.tasks.map(t => boundedMemberName(t)).filter((t): t is string => t !== undefined).slice(0, 64)
    groups.push({
      id,
      title: groupTitle,
      ...(groupGoal ? { goal: groupGoal } : {}),
      tasks: groupTasks,
      status: computeGroupStatus(groupTasks, membersByName, doneAgents),
    })
  }

  const channelMap = new Map<string, AntigravitySwarmChannel>()
  if (membersFile?.channels) {
    for (const [rawName, info] of Object.entries(membersFile.channels)) {
      const name = cleanText(rawName, 64)
      if (!name || channelMap.size >= SWARM_BOARD_MAX_CHANNELS) break
      const topic = cleanText(info.topic, 512)
      channelMap.set(name, {
        name,
        ...(topic ? { topic } : {}),
        ...(info.archived ? { archived: true } : {}),
      })
    }
  }
  for (const [name, ch] of acp.channels) {
    if (!channelMap.has(name) && channelMap.size < SWARM_BOARD_MAX_CHANNELS) channelMap.set(name, ch)
  }
  for (const msg of allMessages) {
    if (msg.channel && !channelMap.has(msg.channel) && channelMap.size < SWARM_BOARD_MAX_CHANNELS) {
      channelMap.set(msg.channel, { name: msg.channel })
    }
  }

  const boundedCandidates = screenshotCandidates.slice(-SWARM_BOARD_MAX_SCREENSHOTS)
  const allowedRoots = brainReal && options.conversationId
    ? await resolveAllowedScreenshotRoots(brainReal, options.conversationId, memberConversationIds)
    : []

  const screenshots: AntigravitySwarmScreenshot[] = await Promise.all(
    boundedCandidates.map(async candidate => ({
      id: candidate.id,
      seq: candidate.seq,
      agent: candidate.agent,
      caption: candidate.caption,
      fileName: candidate.fileName,
      ...(candidate.time ? { time: candidate.time } : {}),
      available: allowedRoots.length > 0 ? await isAvailableScreenshot(candidate.rawPath, allowedRoots) : false,
    })),
  )

  const planGoalTitle = cleanText(planFile?.goal?.title, 256)
  const planGoalLine = cleanText(planFile?.goal?.line, 512)
  const goal = planGoalTitle ? { title: planGoalTitle, ...(planGoalLine ? { line: planGoalLine } : {}) } : undefined
  const swarmId = cleanText(swarmMeta?.swarm_id, 128)
  const createdAt = cleanText(swarmMeta?.created_at, 64)
  const title = cleanText(membersFile?.title, 256) ?? acp.title ?? planGoalTitle
  const source: AntigravitySwarmBoard['source'] = hasDisk && acp.detected ? 'merged' : hasDisk ? 'disk' : 'acp'

  return {
    threadId: options.threadId,
    source,
    ...(swarmId ? { swarmId } : {}),
    ...(title ? { title } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(goal ? { goal } : {}),
    groups,
    members,
    channels: [...channelMap.values()],
    messages: allMessages.slice(-SWARM_BOARD_MAX_MESSAGES),
    totalMessages,
    screenshots,
    counts: countMembers(members),
    updatedAt,
  }
}

/**
 * Safely reads one swarm timeline screenshot by opaque `screenshotId`.
 * Re-resolves the candidate from the thread's own swarm files, enforces `realpath` containment inside the swarm's
 * own member/coordinator `brain/<conversationId>/` folders, rejects symlinks and non-raster files, and returns a data URL.
 */
export async function readAntigravitySwarmImage(
  appData: string | undefined,
  conversationId: string | undefined,
  screenshotId: string,
): Promise<AntigravitySwarmImage> {
  if (!appData || !conversationId || !/^[a-f0-9]{16,64}$/u.test(screenshotId)) return null
  const brainReal = await resolveBrainDir(appData)
  if (!brainReal) return null
  const swarmDirReal = await resolveSwarmDir(brainReal, conversationId)
  if (!swarmDirReal) return null

  const [membersFile, planFile, boardData] = await Promise.all([
    readBoundedJson(brainReal, swarmDirReal, 'members.json', MEMBERS_JSON_MAX_BYTES, membersFileSchema),
    readBoundedJson(brainReal, swarmDirReal, 'plan.json', PLAN_JSON_MAX_BYTES, planFileSchema),
    readBoundedBoardLines(brainReal, swarmDirReal),
  ])

  const candidates: ScreenshotCandidate[] = []
  if (boardData) {
    for (const line of boardData.lines) {
      candidates.push(...extractScreenshotsFromMessage(line.seq, line.agent, line.text, line.time))
    }
  }
  candidates.push(...collectPlanScreenshots(planFile))

  const matched = candidates.find(item => item.id === screenshotId)
  if (!matched) return null

  const memberConversationIds: string[] = []
  if (membersFile?.members) {
    for (const entry of Object.values(membersFile.members)) {
      if (entry.conversation_id && CONVERSATION_ID_RE.test(entry.conversation_id)) {
        memberConversationIds.push(entry.conversation_id)
      }
    }
  }

  const allowedRoots = await resolveAllowedScreenshotRoots(brainReal, conversationId, memberConversationIds)
  const safe = await resolveSafeScreenshotFile(matched.rawPath, allowedRoots)
  if (!safe) return null

  const handle = await open(safe.path, 'r').catch(() => undefined)
  if (!handle) return null
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > AGENT_MAX_IMAGE_BYTES) return null
    const bytes = Buffer.alloc(stat.size + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
      if (length > stat.size) return null
    }
    if (length === 0) return null
    const slice = bytes.subarray(0, length)
    const mimeType = rasterTypeOf(slice)
    if (!mimeType) return null
    const dims = imageDimensions(slice)
    return {
      screenshotId,
      mimeType: mimeType as NonNullable<AntigravitySwarmImage>['mimeType'],
      dataUrl: `data:${mimeType};base64,${slice.toString('base64')}`,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}
