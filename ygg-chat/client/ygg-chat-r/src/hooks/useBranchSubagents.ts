import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SubagentRunRow } from '../../../../shared/types'
import { isLocalServerRuntime, localApi } from '../utils/api'

const EMPTY_RUNS: SubagentRunRow[] = []
const ACTIVE_REFRESH_MS = 2000

export const branchSubagentsKey = (conversationId: string, lineageId: string) =>
  ['subagents', 'by-lineage', conversationId, lineageId] as const

/** Refresh from a committed lifecycle signal, even if the parent was never seen active. */
export async function refreshBranchSubagents(queryClient: QueryClient, conversationId: string, lineageId: string) {
  const filters = { queryKey: branchSubagentsKey(conversationId, lineageId), exact: true }
  // Invalidation alone reuses the first in-flight fetch when there is no cached data.
  // That request may have taken its snapshot before the parent's tool persisted the new run.
  await queryClient.cancelQueries({ ...filters, type: 'active' })
  await queryClient.invalidateQueries(filters)
}

export function useBranchSubagents(
  conversationId: string, lineageId: string, parentActive: boolean, tipId?: string,
): SubagentRunRow[] {
  const queryClient = useQueryClient()
  const enabled = Boolean(conversationId.trim() && lineageId.trim()) && isLocalServerRuntime()
  const query = useQuery({
    queryKey: branchSubagentsKey(conversationId, lineageId),
    queryFn: async ({ signal }) => {
      const result = await localApi.get<{ runs: SubagentRunRow[] }>(
        `/conversations/${encodeURIComponent(conversationId)}/subagents?lineageId=${encodeURIComponent(lineageId)}`,
        { signal, cache: 'no-store' },
      )
      return result.runs.filter(row => row.conversation_id === conversationId && row.lineage_id === lineageId)
    },
    enabled,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: ({ state }) =>
      parentActive || state.data?.some(row => row.status === 'running') ? ACTIVE_REFRESH_MS : false,
    refetchIntervalInBackground: false,
  })

  const previous = useRef<{ conversationId: string; lineageId: string; parentActive: boolean; tipId?: string } | null>(null)
  useEffect(() => {
    const last = previous.current
    previous.current = enabled ? { conversationId, lineageId, parentActive, tipId } : null
    // A short turn or passive observer can advance the tip without ever rendering an active parent.
    if (enabled && !parentActive && last?.conversationId === conversationId && last.lineageId === lineageId &&
        (last.parentActive || last.tipId !== tipId)) {
      void refreshBranchSubagents(queryClient, conversationId, lineageId)
    }
  }, [conversationId, lineageId, parentActive, tipId, enabled, queryClient])

  return enabled ? query.data ?? EMPTY_RUNS : EMPTY_RUNS
}
