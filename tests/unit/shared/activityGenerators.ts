/**
 * Deterministic generators for `AgentActivity` and `SubagentStep` records
 * shared across the shared-layer property suites.
 */
import {
  isTerminalActivity,
  type AgentActivity,
  type SubagentStep,
  type SubagentStepKind,
  type SubagentStepStatus,
} from '../../../src/shared/agentActivity'
import type { SeededRng } from './seededProperty'

export const ACTIVITY_KINDS: readonly AgentActivity['kind'][] = [
  'turn', 'command', 'file-change', 'tool', 'reasoning', 'plan', 'subagent', 'status', 'compaction',
]
export const ACTIVITY_STATUSES: readonly AgentActivity['status'][] = [
  'running', 'unknown', 'completed', 'failed', 'interrupted',
]
export const SUBAGENT_STEP_KINDS: readonly SubagentStepKind[] = [
  'command', 'file-change', 'read', 'search', 'tool', 'reasoning', 'plan',
]
export const SUBAGENT_STEP_STATUSES: readonly SubagentStepStatus[] = [
  'running', 'completed', 'failed', 'interrupted', 'unknown',
]
export const AGENT_STATUSES = [
  'running', 'queued', 'completed', 'failed', 'errored', 'interrupted', 'shutdown', 'notFound',
] as const
export const TERMINAL_ACTIVITY_STATUSES = new Set<string>(['completed', 'failed', 'interrupted'])
export const TERMINAL_AGENT_STATUSES = new Set<string>([
  'completed', 'failed', 'errored', 'interrupted', 'shutdown', 'notFound',
])
export const UNICODE_TOKENS = ['a', 'z', '0', ' ', '\n', '\t', '"', '\\', 'é', 'Ω', '€', '中', '😀', '🚀', '🧪'] as const
export const BROKEN_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u

export function isoAt(secondOffset: number): string {
  return new Date(Date.UTC(2026, 10, 1, 0, 0, secondOffset)).toISOString()
}

export function makeSubagentStep(rng: SeededRng, id: string): SubagentStep {
  const status = rng.pick(SUBAGENT_STEP_STATUSES)
  const startedAt = rng.bool(0.7) ? isoAt(rng.int(10, 500)) : undefined
  const completedAt = isTerminalActivity(status) && rng.bool(0.6) ? isoAt(rng.int(5, 600)) : undefined
  return {
    id,
    kind: rng.pick(SUBAGENT_STEP_KINDS),
    status,
    title: `task ${id}`,
    ...(rng.bool(0.5) ? { detail: rng.stringFrom(UNICODE_TOKENS, 0, 20) } : {}),
    ...(rng.bool(0.4) ? { mono: rng.bool() } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  }
}

export function makeActivity(rng: SeededRng, id: string, sequence: number): AgentActivity {
  const kind = rng.pick(ACTIVITY_KINDS)
  const status = rng.pick(ACTIVITY_STATUSES)
  const record: AgentActivity = {
    id,
    turnId: `turn-${rng.int(1, 3)}`,
    sequence,
    kind,
    status,
    title: `step ${id}`,
  }
  if (rng.bool(0.4)) record.afterMessageId = `msg-${rng.int(0, 3)}`
  if (rng.bool(0.5)) record.output = rng.stringFrom(UNICODE_TOKENS, 0, 24)
  if (rng.bool(0.5)) record.text = rng.stringFrom(UNICODE_TOKENS, 0, 24)
  if (rng.bool(0.35)) {
    record.startedAt = isoAt(rng.int(1, 500))
    record.timingSource = rng.bool() ? 'provider' : 'observed'
  }
  if (isTerminalActivity(status) && rng.bool(0.5)) {
    record.completedAt = isoAt(rng.int(501, 900))
  }
  if (kind === 'file-change' && status === 'failed' && rng.bool(0.4)) {
    record.denied = true
  }
  if (kind === 'file-change' && rng.bool(0.5)) {
    record.changes = [{
      path: `src/f${rng.int(0, 4)}.ts`,
      kind: 'edit',
      diff: `${rng.pick(['---', '@@ ', '+++'])}${rng.stringFrom(['a', 'b', '\n'], 2, 12)}`,
    }]
  }
  if (kind === 'subagent' && rng.bool(0.5)) {
    const agentStatus = rng.pick(AGENT_STATUSES)
    record.agents = [{
      id: `sub-${rng.int(0, 2)}`,
      status: agentStatus,
      assignmentId: `assign-${rng.int(0, 2)}`,
      ...(rng.bool(0.5) ? { message: rng.stringFrom(['ok', ' ', 'work'], 1, 6) } : {}),
      ...(TERMINAL_AGENT_STATUSES.has(agentStatus) && rng.bool(0.5) ? { completedAt: isoAt(rng.int(501, 900)) } : {}),
      ...(rng.bool(0.4) ? { steps: [makeSubagentStep(rng, `s-${rng.int(0, 3)}`)], stepsTotal: 1 } : {}),
    }]
  }
  if (kind === 'turn' && rng.bool(0.35)) {
    record.ownServer = {
      name: 'Sparks',
      model: 'local-model',
      host: 'spark:8888',
      attempt: rng.int(1, 5),
      attempts: 5,
      ...(status === 'failed' ? { failure: rng.pick(['unreachable', 'timeout', 'key-refused', 'model-gone', 'too-long'] as const) } : {}),
    }
  }
  return record
}
