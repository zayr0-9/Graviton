import type { CSSProperties } from 'react'
import { summarizeAgentStreamId, type AgentStreamListItem } from '../../hooks/useRunningAgentStreams'
import type { ToolPermissionDecision } from '../../features/chats/toolPermissionSelection'
import { RunToolPermission } from '../ToolPermissionDialog/RunToolPermission'
import { AgentMessageTooltip } from './AgentMessageTooltip'

export type AgentPermission = { stream: AgentStreamListItem; decision: ToolPermissionDecision }

export function AgentPermissionPanel({ permission, promptStyle }: { permission: AgentPermission; promptStyle?: CSSProperties }) {
  const { stream, decision } = permission
  const initiatingText = stream.triggerUserMessageId && stream.triggerUserMessageId === stream.parentMessageId
    ? stream.parentMessageText : null
  return <section aria-label={`Permission for ${stream.conversationTitle ?? 'agent run'}`} data-agent-permission={stream.streamId}>
    {initiatingText && <div className='px-2 pb-1'>
      <AgentMessageTooltip text={initiatingText}>
        <span className='line-clamp-2 break-words rounded-lg bg-black/5 px-2 py-1 text-xs dark:bg-white/10' style={promptStyle}>{initiatingText}</span>
      </AgentMessageTooltip>
    </div>}
    {!initiatingText && <p className='px-4 text-xs' style={promptStyle}>
      {stream.lineageIdConfirmed && stream.lineageId ? `Fork ${stream.lineageId.slice(0, 3)} · ` : ''}Run {summarizeAgentStreamId(stream.streamId)}
    </p>}
    <RunToolPermission decision={decision} compact />
  </section>
}
