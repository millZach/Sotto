import type { WorkspaceHost } from '../../src/main/agents/workspace'

const realHrtimeNs = process.hrtime.bigint.bind(process.hrtime)
const realSetImmediate = globalThis.setImmediate
const realSetTimeout = globalThis.setTimeout

interface WorkspaceDrainInternals {
  publishPending: boolean
  observedReads: number
  activityReads: { size: number }
}

function internalsOf(host: WorkspaceHost): WorkspaceDrainInternals {
  const candidate = host as unknown as Record<string, unknown>
  if (typeof candidate.publishPending !== 'boolean' || typeof candidate.observedReads !== 'number'
    || typeof (candidate.activityReads as { size?: unknown } | undefined)?.size !== 'number') {
    throw new Error('drainWorkspace expected WorkspaceHost internal publishPending, observedReads, and activityReads fields.')
  }
  return candidate as unknown as WorkspaceDrainInternals
}

/**
 * Waits until every given WorkspaceHost has finished in-flight store reads and any pending coalesced publish window.
 * Uses a monotonic clock so frozen fake `Date` timers never disable the timeout, and throws naming outstanding work.
 */
export async function drainWorkspace(hosts: readonly WorkspaceHost[], timeoutMs = 5_000): Promise<void> {
  const inspected = hosts.map(internalsOf)
  await new Promise(resolve => realSetImmediate(resolve))
  const deadlineNs = realHrtimeNs() + BigInt(timeoutMs) * 1_000_000n
  for (;;) {
    const busy = inspected.flatMap((inside, index) => {
      const reasons: string[] = []
      if (inside.observedReads > 0) reasons.push(`observedReads=${inside.observedReads}`)
      if (inside.activityReads.size > 0) reasons.push(`activityReads=${inside.activityReads.size}`)
      if (inside.publishPending) reasons.push('publishPending=true')
      return reasons.length ? [`host[${index}](${reasons.join(', ')})`] : []
    })
    if (!busy.length) return
    if (realHrtimeNs() >= deadlineNs) {
      throw new Error(`drainWorkspace timed out after ${timeoutMs}ms with pending work: ${busy.join('; ')}`)
    }
    await new Promise(resolve => realSetTimeout(resolve, 5))
  }
}
