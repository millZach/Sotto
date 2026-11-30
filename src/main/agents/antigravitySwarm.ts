import { createHash } from 'node:crypto'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { AGENT_MAX_IMAGE_BYTES } from '../../shared/agents'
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
const SWARM_TOOL_TITLE_RE = /^(?:run(?:ning)?\s+)?swarm(?:\s*\?|\b)/iu
const POST_MESSAGE_TOOL_TITLE_RE = /^(?:run(?:ning)?\s+)?post_message(?:\s*\?|\b)/iu

// All zod schemas hoisted at module scope (zodSchemaSites.test.ts).
const swarmMetaSchema = z.object({
  version: z.number().int().optional(),
  backend: z.string().max(64).optional(),
  swarm_id: z.string().max(128).optional(),
  created_at: z.string().max(64).optional(),
}).passthrough()

const memberEntrySchema = z.object({
  conversation_id: z.string().max(128).optional(),
  role: z.string().max(64).optional(),
  desired_state: z.string().max(64).optional(),
  phase: z.string().max(64).optional(),
  wake_mode: z.string().max(64).optional(),
  workspace_mode: z.string().max(64).optional(),
  killed: z.boolean().optional(),
  model: z.string().max(256).optional(),
  desired_model: z.string().max(256).optional(),
  applied_model: z.string().max(256).optional(),
  last_read_seq: z.number().int().nonnegative().optional(),
  wait_since: z.number().int().nonnegative().optional(),
  channels: z.array(z.string().max(64)).max(32).optional(),
}).passthrough()

const channelEntrySchema = z.object({
  topic: z.string().max(512).optional(),
  archived: z.boolean().optional(),
}).passthrough()

const membersFileSchema = z.object({
  title: z.string().max(256).optional(),
  members: z.record(z.string(), memberEntrySchema).optional(),
  channels: z.record(z.string(), channelEntrySchema).optional(),
}).passthrough()

const planGoalSchema = z.object({
  title: z.string().min(1).max(256),
  line: z.string().max(512).optional(),
}).passthrough()

const planThreadSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  goal: z.string().max(512).optional(),
  tasks: z.array(z.string().min(1).max(128)).max(64).default([]),
}).passthrough()

const planScreenshotSchema = z.object({
  path: z.string().min(1).max(4096),
  caption: z.string().max(512).optional(),
  agent: z.string().max(128).optional(),
  seq: z.number().int().positive().optional(),
  time: z.string().max(64).optional(),
}).passthrough()

const planFileSchema = z.object({
  goal: planGoalSchema.optional(),
  tasks: z.record(z.string(), z.string().max(1_024)).optional(),
  threads: z.array(planThreadSchema).max(SWARM_BOARD_MAX_GROUPS).optional(),
  screenshots: z.array(planScreenshotSchema).max(SWARM_BOARD_MAX_SCREENSHOTS).optional(),
}).passthrough()

const boardLineSchema = z.object({
  seq: z.number().int().positive(),
  agent: z.string().min(1).max(128),
  text: z.string(),
  time: z.string().max(64).optional(),
  kind: z.string().max(64).optional(),
  channel: z.string().max(64).optional(),
}).passthrough()

const acpSwarmInputSchema = z.object({
  action: z.enum(['add', 'title', 'status', 'kill', 'model', 'models', 'channel']).optional(),
  name: z.string().min(1).max(128).optional(),
  title: z.string().max(256).optional(),
  brief: z.string().optional(),
  model: z.string().max(256).optional(),
  workspace: z.string().max(64).optional(),
  n: z.number().int().min(1).max(32).optional(),
  tasks: z.array(z.string()).max(32).optional(),
  channels: z.array(z.string().max(64)).max(32).optional(),
  op: z.string().max(64).optional(),
  channel: z.string().max(64).optional(),
  topic: z.string().max(512).optional(),
}).passthrough()

const acpPostInputSchema = z.object({
  text: z.string().min(1),
  channel: z.string().max(64).optional(),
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
    for (const [name, value] of Object.entries(rawMembers as Record<string, unknown>)) {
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
export function extractAcpSwarmFallback(activities: readonly AgentActivity[] | undefined): AcpSwarmFallback {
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
        const names = input.tasks?.length
          ? input.tasks.map((_, index) => `${input.name}-${index + 1}`)
          : input.n && input.n > 1
            ? Array.from({ length: input.n }, (_, index) => `${input.name}-${index + 1}`)
            : [input.name]
        const model = cleanText(input.model, 256)
        const workspaceMode = cleanText(input.workspace, 64)
        const brief = cleanText(input.brief, SWARM_BOARD_MAX_MESSAGE_CHARS)
        const memberChannels = input.channels?.length ? input.channels.filter(Boolean) : undefined
        for (let i = 0; i < names.length; i++) {
          const memberName = names[i]!
          const slice = input.tasks?.[i]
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
            messages.push({
              seq: ++seq,
              agent: 'coordinator',
              text,
              ...(activity.startedAt ? { time: activity.startedAt } : {}),
              kind: 'brief',
              ...(memberChannels?.[0] ? { channel: memberChannels[0] } : {}),
              mentions: extractBoardMentions(text),
              ...(truncated ? { truncated: true } : {}),
            })
          }
        }
      } else if (input.action === 'kill' && input.name) {
        const existing = members.get(input.name)
        if (existing) members.set(input.name, { ...existing, state: 'killed' })
      } else if (input.action === 'model' && input.model) {
        const target = input.name ?? 'coordinator'
        const existing = members.get(target)
        if (existing) members.set(target, { ...existing, model: input.model })
      } else if (input.action === 'channel' && input.channel) {
        const channelName = input.channel.trim()
        if (channelName) {
          const existing = channels.get(channelName)
          channels.set(channelName, {
            name: channelName,
            ...(input.topic ? { topic: input.topic } : existing?.topic ? { topic: existing.topic } : {}),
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
      const truncated = parsed.data.text.length > SWARM_BOARD_MAX_MESSAGE_CHARS
      const text = truncated ? parsed.data.text.slice(0, SWARM_BOARD_MAX_MESSAGE_CHARS) : parsed.data.text
      messages.push({
        seq: ++seq,
        agent: 'coordinator',
        text,
        ...(activity.startedAt ? { time: activity.startedAt } : {}),
        ...(parsed.data.channel ? { channel: parsed.data.channel } : {}),
        mentions: extractBoardMentions(text),
        ...(isBoardDoneMessage(text) ? { isDone: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      })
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
  if (matched.every(member => doneAgents.has(member.name) || member.state === 'killed')) return 'done'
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
  for (let i = 0; i < plan.screenshots.length; i++) {
    const entry = plan.screenshots[i]!
    if (!entry.path || entry.path.includes('\0')) continue
    const seq = entry.seq ?? (i + 1)
    items.push({
      id: screenshotIdFor(seq, i, entry.path),
      seq,
      agent: cleanText(entry.agent, 128) ?? 'coordinator',
      caption: cleanText(entry.caption, 512) ?? safeFileName(entry.path),
      rawPath: entry.path,
      fileName: safeFileName(entry.path),
      ...(entry.time ? { time: entry.time } : {}),
    })
  }
  return items
}

export interface ReadAntigravitySwarmOptions {
  readonly threadId: string
  readonly appData?: string | undefined
  readonly conversationId?: string | undefined
  readonly activities?: readonly AgentActivity[] | undefined
  readonly now?: () => string
}

/**
 * Reads a thread's Antigravity swarm board from disk (`.system_generated/swarm/`) and/or ACP tool activity fallback.
 * Missing or malformed files degrade cleanly rather than throwing.
 */
export async function readAntigravitySwarmBoard(options: ReadAntigravitySwarmOptions): Promise<AntigravitySwarmBoard> {
  const updatedAt = options.now ? options.now() : new Date().toISOString()
  const acp = extractAcpSwarmFallback(options.activities)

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
      const done = isBoardDoneMessage(line.text)
      if (done) doneAgents.add(line.agent)
      const summary = summarizeActivityLine(line.text)
      if (summary) latestByAgent.set(line.agent, { text: summary, time: line.time, seq: line.seq })
      const shots = extractScreenshotsFromMessage(line.seq, line.agent, line.text, line.time)
      for (const shot of shots) screenshotCandidates.push(shot)
      const truncated = line.text.length > SWARM_BOARD_MAX_MESSAGE_CHARS
      const text = truncated ? line.text.slice(0, SWARM_BOARD_MAX_MESSAGE_CHARS) : line.text
      allMessages.push({
        seq: line.seq,
        agent: line.agent,
        text,
        ...(line.time ? { time: line.time } : {}),
        ...(line.kind ? { kind: line.kind } : {}),
        ...(line.channel ? { channel: line.channel } : {}),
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

  if (membersFile?.members) {
    for (const [name, entry] of Object.entries(membersFile.members)) {
      if (!name || membersByName.size >= SWARM_BOARD_MAX_MEMBERS) break
      if (entry.conversation_id && CONVERSATION_ID_RE.test(entry.conversation_id)) {
        memberConversationIds.push(entry.conversation_id)
      }
      const model = cleanText(entry.applied_model ?? entry.model ?? entry.desired_model, 256)
      const workspaceMode = cleanText(entry.workspace_mode, 64)
      const task = cleanText(planTasks[name], 1_024)
      const latest = latestByAgent.get(name)
      membersByName.set(name, {
        name: name.slice(0, 128),
        role: normalizeRole(entry.role, name),
        state: normalizeMemberState(entry),
        ...(model ? { model } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
        ...(task ? { task } : {}),
        ...(entry.channels?.length ? { channels: entry.channels.filter(Boolean).slice(0, 32) } : {}),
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
    membersByName.set(name, {
      ...acpMember,
      ...(task ? { task } : {}),
      ...(latest?.text ? { latestActivity: latest.text.slice(0, 512) } : {}),
      ...(latest?.time ? { latestActivityAt: latest.time } : {}),
      ...(latest?.seq ? { latestActivitySeq: latest.seq } : {}),
    })
  }

  // Ensure any task named in plan.json has a member entry even before members.json flushes.
  for (const [name, taskDesc] of Object.entries(planTasks)) {
    if (!name || membersByName.has(name) || membersByName.size >= SWARM_BOARD_MAX_MEMBERS) continue
    const latest = latestByAgent.get(name)
    membersByName.set(name, {
      name: name.slice(0, 128),
      role: normalizeRole(undefined, name),
      state: doneAgents.has(name) ? 'waiting' : 'working',
      ...(cleanText(taskDesc, 1_024) ? { task: cleanText(taskDesc, 1_024) } : {}),
      ...(latest?.text ? { latestActivity: latest.text.slice(0, 512) } : {}),
      ...(latest?.time ? { latestActivityAt: latest.time } : {}),
      ...(latest?.seq ? { latestActivitySeq: latest.seq } : {}),
    })
  }

  const members = sortMembers([...membersByName.values()])

  const groups: AntigravitySwarmGroup[] = (planFile?.threads ?? []).slice(0, SWARM_BOARD_MAX_GROUPS).map(group => ({
    id: group.id,
    title: group.title,
    ...(group.goal ? { goal: group.goal } : {}),
    tasks: group.tasks.slice(0, 64),
    status: computeGroupStatus(group.tasks, membersByName, doneAgents),
  }))

  const channelMap = new Map<string, AntigravitySwarmChannel>()
  if (membersFile?.channels) {
    for (const [name, info] of Object.entries(membersFile.channels)) {
      if (!name || channelMap.size >= SWARM_BOARD_MAX_CHANNELS) break
      channelMap.set(name.slice(0, 64), {
        name: name.slice(0, 64),
        ...(info.topic ? { topic: info.topic } : {}),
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

  const title = cleanText(membersFile?.title, 256) ?? acp.title ?? cleanText(planFile?.goal?.title, 256)
  const source: AntigravitySwarmBoard['source'] = hasDisk && acp.detected ? 'merged' : hasDisk ? 'disk' : 'acp'

  return {
    threadId: options.threadId,
    source,
    ...(swarmMeta?.swarm_id ? { swarmId: swarmMeta.swarm_id } : {}),
    ...(title ? { title } : {}),
    ...(swarmMeta?.created_at ? { createdAt: swarmMeta.created_at } : {}),
    ...(planFile?.goal ? { goal: { title: planFile.goal.title, ...(planFile.goal.line ? { line: planFile.goal.line } : {}) } } : {}),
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
