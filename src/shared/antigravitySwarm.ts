import { z } from 'zod'
import { AGENT_IMAGE_MIME_TYPES } from './agents'

/**
 * Antigravity native `/swarm` board contract (ADR-0223): read-only view of an Antigravity thread's swarm
 * (`brain/<sessionId>/.system_generated/swarm/`) merged with live ACP `swarm` / `post_message` tool calls when
 * disk records have not yet been written. Never exposes raw host filesystem paths or credentials.
 */

export const ANTIGRAVITY_SWARM_READ = 'sotto:antigravity-swarm:read' as const
export const ANTIGRAVITY_SWARM_IMAGE = 'sotto:antigravity-swarm:image' as const
export const ANTIGRAVITY_SWARM_RENDERER_ARGUMENT = '--sotto-antigravity-swarm-board-enabled' as const

export const SWARM_BOARD_MAX_MESSAGES = 200
export const SWARM_BOARD_MAX_MESSAGE_CHARS = 16_384
export const SWARM_BOARD_MAX_MEMBERS = 128
export const SWARM_BOARD_MAX_GROUPS = 32
export const SWARM_BOARD_MAX_CHANNELS = 64
export const SWARM_BOARD_MAX_SCREENSHOTS = 128

const threadIdSchema = z.string().min(1).max(512)
const screenshotIdSchema = z.string().regex(/^[a-f0-9]{16,64}$/u)

export const antigravitySwarmReadRequestSchema = z.object({
  threadId: threadIdSchema,
}).strict()
export type AntigravitySwarmReadRequest = z.infer<typeof antigravitySwarmReadRequestSchema>

export const antigravitySwarmImageRequestSchema = z.object({
  threadId: threadIdSchema,
  screenshotId: screenshotIdSchema,
}).strict()
export type AntigravitySwarmImageRequest = z.infer<typeof antigravitySwarmImageRequestSchema>

export const antigravitySwarmMemberStateSchema = z.enum(['working', 'waiting', 'stopped', 'killed'])
export type AntigravitySwarmMemberState = z.infer<typeof antigravitySwarmMemberStateSchema>

export const antigravitySwarmMemberSchema = z.object({
  name: z.string().min(1).max(128),
  role: z.enum(['coordinator', 'worker']),
  state: antigravitySwarmMemberStateSchema,
  model: z.string().max(256).optional(),
  workspaceMode: z.string().max(64).optional(),
  task: z.string().max(1_024).optional(),
  channels: z.array(z.string().min(1).max(64)).max(32).optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  waitSince: z.number().int().nonnegative().optional(),
  latestActivity: z.string().max(512).optional(),
  latestActivityAt: z.string().max(64).optional(),
  latestActivitySeq: z.number().int().positive().optional(),
}).strict()
export type AntigravitySwarmMember = z.infer<typeof antigravitySwarmMemberSchema>

export const antigravitySwarmGroupStatusSchema = z.enum(['working', 'waiting', 'done', 'stopped'])
export type AntigravitySwarmGroupStatus = z.infer<typeof antigravitySwarmGroupStatusSchema>

export const antigravitySwarmGroupSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  goal: z.string().max(512).optional(),
  tasks: z.array(z.string().min(1).max(128)).max(64),
  status: antigravitySwarmGroupStatusSchema,
}).strict()
export type AntigravitySwarmGroup = z.infer<typeof antigravitySwarmGroupSchema>

export const antigravitySwarmChannelSchema = z.object({
  name: z.string().min(1).max(64),
  topic: z.string().max(512).optional(),
  archived: z.boolean().optional(),
}).strict()
export type AntigravitySwarmChannel = z.infer<typeof antigravitySwarmChannelSchema>

export const antigravitySwarmMessageSchema = z.object({
  seq: z.number().int().positive(),
  agent: z.string().min(1).max(128),
  text: z.string().max(SWARM_BOARD_MAX_MESSAGE_CHARS),
  time: z.string().max(64).optional(),
  kind: z.string().max(64).optional(),
  channel: z.string().max(64).optional(),
  mentions: z.array(z.string().min(1).max(128)).max(64),
  isDone: z.boolean().optional(),
  truncated: z.boolean().optional(),
}).strict()
export type AntigravitySwarmMessage = z.infer<typeof antigravitySwarmMessageSchema>

export const antigravitySwarmScreenshotSchema = z.object({
  id: screenshotIdSchema,
  seq: z.number().int().positive(),
  agent: z.string().min(1).max(128),
  caption: z.string().max(512),
  fileName: z.string().min(1).max(256),
  time: z.string().max(64).optional(),
  available: z.boolean(),
}).strict()
export type AntigravitySwarmScreenshot = z.infer<typeof antigravitySwarmScreenshotSchema>

export const antigravitySwarmCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  workers: z.number().int().nonnegative(),
  working: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
  killed: z.number().int().nonnegative(),
}).strict()
export type AntigravitySwarmCounts = z.infer<typeof antigravitySwarmCountsSchema>

export const antigravitySwarmBoardSchema = z.object({
  threadId: threadIdSchema,
  source: z.enum(['disk', 'acp', 'merged', 'none']),
  swarmId: z.string().max(128).optional(),
  title: z.string().max(256).optional(),
  createdAt: z.string().max(64).optional(),
  goal: z.object({
    title: z.string().min(1).max(256),
    line: z.string().max(512).optional(),
  }).strict().optional(),
  groups: z.array(antigravitySwarmGroupSchema).max(SWARM_BOARD_MAX_GROUPS),
  members: z.array(antigravitySwarmMemberSchema).max(SWARM_BOARD_MAX_MEMBERS),
  channels: z.array(antigravitySwarmChannelSchema).max(SWARM_BOARD_MAX_CHANNELS),
  messages: z.array(antigravitySwarmMessageSchema).max(SWARM_BOARD_MAX_MESSAGES),
  totalMessages: z.number().int().nonnegative(),
  screenshots: z.array(antigravitySwarmScreenshotSchema).max(SWARM_BOARD_MAX_SCREENSHOTS),
  counts: antigravitySwarmCountsSchema,
  updatedAt: z.string().max(64),
}).strict()
export type AntigravitySwarmBoard = z.infer<typeof antigravitySwarmBoardSchema>

export const antigravitySwarmImageSchema = z.object({
  screenshotId: screenshotIdSchema,
  mimeType: z.enum(AGENT_IMAGE_MIME_TYPES),
  dataUrl: z.string().min(1).max(16 * 1024 * 1024),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}).strict().nullable()
export type AntigravitySwarmImage = z.infer<typeof antigravitySwarmImageSchema>

export function emptyAntigravitySwarmBoard(threadId: string, updatedAt = new Date().toISOString()): AntigravitySwarmBoard {
  return {
    threadId,
    source: 'none',
    groups: [],
    members: [],
    channels: [],
    messages: [],
    totalMessages: 0,
    screenshots: [],
    counts: { total: 0, workers: 0, working: 0, waiting: 0, stopped: 0, killed: 0 },
    updatedAt,
  }
}

export interface AntigravitySwarmBridge {
  read(request: AntigravitySwarmReadRequest): Promise<AntigravitySwarmBoard>
  image(request: AntigravitySwarmImageRequest): Promise<AntigravitySwarmImage>
}
