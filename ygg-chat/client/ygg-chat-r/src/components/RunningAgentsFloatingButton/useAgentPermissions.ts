import { useMemo } from 'react'
import { useAppSelector } from '../../hooks/redux'
import { getAgentForkKey, type AgentStreamListItem } from '../../hooks/useRunningAgentStreams'
import { selectToolPermissionDecisions } from '../../features/chats/toolPermissionSelection'
import type { AgentPermission } from './AgentPermissionPanel'

const EMPTY = { pending: [] as AgentPermission[], byFork: new Map<string, AgentPermission[]>() }

export function useAgentPermissions(activeStreams: readonly AgentStreamListItem[], viewedStreamIds: ReadonlySet<string>, enabled: boolean) {
  const upgrades = useAppSelector(state => enabled ? state.chat.operationModeUpgradeRequestsByStream : undefined)
  const revisions = useAppSelector(state => enabled ? state.chat.transcriptRevisionRequestsByStream : undefined)
  const permissions = useAppSelector(state => enabled ? state.chat.toolPermissionRequestsByStream : undefined)
  return useMemo(() => {
    if (!upgrades && !revisions && !permissions) return EMPTY
    const pending: AgentPermission[] = []
    const byFork = new Map<string, AgentPermission[]>()
    const requests = {
      operationModeUpgradeRequestsByStream: upgrades ?? {},
      transcriptRevisionRequestsByStream: revisions,
      toolPermissionRequestsByStream: permissions ?? {},
    }
    // Keep the compact prompt stable when a newer run starts. Within a run, mode upgrades
    // and transcript revisions keep the same priority as Chat.
    for (const stream of [...activeStreams].reverse()) {
      if (viewedStreamIds.has(stream.streamId) || (stream.streamType !== 'primary' && stream.streamType !== 'branch')) continue
      const items = selectToolPermissionDecisions(requests, stream.streamId).map(decision => ({ stream, decision }))
      if (!items.length) continue
      pending.push(...items)
      const key = getAgentForkKey(stream)
      const forkItems = byFork.get(key)
      if (forkItems) forkItems.push(...items)
      else byFork.set(key, items)
    }
    return pending.length ? { pending, byFork } : EMPTY
  }, [activeStreams, viewedStreamIds, upgrades, revisions, permissions])
}
