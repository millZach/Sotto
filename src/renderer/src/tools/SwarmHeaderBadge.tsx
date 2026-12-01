import React, { useEffect, useRef, type ReactNode } from 'react'
import { Network } from 'lucide-react'
import { plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import type { AgentThread } from '../../../shared/agents'
import type { AntigravitySwarmBridge } from '../../../shared/antigravitySwarm'
import { useOwlFeature } from '../state/owlFeature'
import { SwarmBoardStore, effectiveSwarmWorkingCount, swarmBoardStore, useSwarmBoard, windowAntigravitySwarmBridge } from './swarmBoardStore'
import { useToolsPanelStore, type ToolsPanelStore } from './toolsPanelStore'

const BADGE_POLL_MS = 4_000

/**
 * Quiet thread-header button shown ONLY on an Antigravity thread that has an active or recorded `/swarm` (ADR-0223).
 * Mirrors `PeerCoordinationHeaderBadge`: clicking it opens Tools › Swarm for that thread.
 */
export function SwarmHeaderBadge({
  thread,
  store,
  panelStore: panelStoreOverride,
  bridge: providedBridge,
}: {
  readonly thread: Pick<AgentThread, 'id' | 'providerId' | 'status' | 'lastTurn'> & { readonly activityCount?: number }
  readonly store?: SwarmBoardStore
  readonly panelStore?: ToolsPanelStore
  readonly bridge?: AntigravitySwarmBridge | undefined
}): ReactNode {
  const { t } = useLingui()
  const panelStore = useToolsPanelStore(panelStoreOverride)
  const resolvedStore = store ?? panelStore.swarm ?? swarmBoardStore
  const enabled = useOwlFeature('antigravity-swarm-board')
  const bridge = providedBridge ?? windowAntigravitySwarmBridge()
  const eligible = enabled && thread.providerId === 'antigravity' && bridge !== undefined
  const state = useSwarmBoard(resolvedStore, eligible ? thread.id : null)
  const signal = `${thread.status}:${thread.lastTurn?.id ?? ''}:${thread.activityCount ?? 0}`
  const prevSignal = useRef<string | null>(null)

  useEffect(() => {
    if (!eligible) return
    if (prevSignal.current === signal) return
    prevSignal.current = signal
    void resolvedStore.refresh(thread.id, bridge, { silent: true })
  }, [eligible, thread.id, signal, bridge, resolvedStore])

  const working = effectiveSwarmWorkingCount(state)
  const shouldPoll = eligible && working > 0 && state.error === null && (state.board?.source !== 'acp' || thread.status === 'running')
  useEffect(() => {
    if (!shouldPoll) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void resolvedStore.refresh(thread.id, bridge, { silent: true })
    }, BADGE_POLL_MS)
    return () => clearInterval(timer)
  }, [shouldPoll, thread.id, bridge, resolvedStore])

  if (!eligible || !state.board || state.board.source === 'none') return null

  const { total } = state.board.counts
  const label = working > 0
    ? plural(working, { one: 'Swarm · # working', other: 'Swarm · # working' })
    : plural(total, { one: 'Swarm · # member', other: 'Swarm · # members' })
  const title = state.board.title ?? state.board.goal?.title ?? t`Open Swarm board`

  const openSwarm = (): void => {
    panelStore.showSwarm(thread.id)
    requestAnimationFrame(() => document.getElementById('tools-tab-swarm')?.focus())
  }

  return <button type="button" className="swarm-header-chip tt-focusable" aria-label={t`Open Swarm board: ${label}`} title={title} onClick={openSwarm}>
    <span className="swarm-dot" data-state={working > 0 ? 'working' : 'waiting'} aria-hidden="true" />
    <Network size={13} aria-hidden="true" />
    <span>{label}</span>
  </button>
}
