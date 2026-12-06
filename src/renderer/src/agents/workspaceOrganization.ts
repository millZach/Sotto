import { useMemo, useRef } from 'react'
import type { AgentState, AgentThread } from '../../../shared/agents'
import { useShared } from './stateSharing'
import { EMPTY_NEEDS_YOU, organizeWorkspace, type ThreadRow, type WorkspaceOrganization } from './threadFacts'

function sameThreadList(previous: readonly AgentThread[] | undefined, next: readonly AgentThread[] | undefined): boolean {
  if (previous === next) return true
  if (previous === undefined || next === undefined || previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

/**
 * Organises the sidebar's threads into open, snoozed and settled folders without re-running on same-project
 * selection changes — even when Watcher/owlet filtering creates a fresh wrapper array around the same thread records.
 */
export function useWorkspaceOrganization(
  state: AgentState | null,
  sidebarRows: readonly ThreadRow[],
  query: string,
  delegation: boolean,
  now: number,
  swarms: boolean,
  snoozes: ReadonlyMap<string, number>,
  words: number,
  threadWords: { readonly matches: ReadonlyMap<string, unknown> } | null | undefined,
): WorkspaceOrganization {
  const threadsRef = useRef<readonly AgentThread[] | undefined>(undefined)
  const nextThreads = state?.host.threads
  if (!sameThreadList(threadsRef.current, nextThreads)) threadsRef.current = nextThreads
  const hostThreads = threadsRef.current
  const hostProjects = state?.host.projects
  const activeProjectId = state?.activeProjectId ?? null
  return useShared(useMemo(() => hostThreads === undefined || hostProjects === undefined
    ? { open: [], settled: [], needsYou: EMPTY_NEEDS_YOU, matching: 0 }
    : organizeWorkspace({ host: { threads: hostThreads, projects: hostProjects } }, sidebarRows, query, activeProjectId, delegation, now, swarms, snoozes, threadWords?.matches),
    [hostThreads, hostProjects, activeProjectId, sidebarRows, query, delegation, now, swarms, snoozes, words, threadWords]))
}
