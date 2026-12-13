import { useAppSelector } from '../../hooks/redux'
import type { useVoiceSession } from '../../hooks/useVoiceSession'
import type { Message } from '../../features/chats/chatTypes'
import { messageRunAttribution } from '../../features/chats/runStatistics'
import { AgentRunPreview } from '../RunningAgentsFloatingButton/AgentRunPreview'
import { AgentTranscriptRows } from '../RunningAgentsFloatingButton/AgentTranscriptRows'

export function VoiceAgentPreview({ voice, messages, grouped }: {
  voice: ReturnType<typeof useVoiceSession>; messages: Message[]; grouped: boolean
}) {
  const streamId = voice.preview?.streamId ?? ''
  const preview = useAppSelector(state => state.agentRunPreviews.byStreamId[streamId])
  const currentLineage = useAppSelector(state => state.chat.conversation.currentLineageId)
  const owned = preview && currentLineage && currentLineage === preview.stream.lineage.lineageId
  const persisted = messages.filter(row => row && (voice.hidden.get(String(row.id))?.streamId === streamId || messageRunAttribution(row)?.streamId === streamId))
  return <>
    {voice.runs.length > 1 && <select className='mb-3 w-full rounded-lg bg-transparent p-2' aria-label='Orchestrator run' value={streamId}
      onChange={e => voice.setPreview(voice.runs.find(run => run.streamId === e.target.value) ?? null)}>
      {voice.runs.map((run, i) => <option key={run.id} value={run.streamId}>{run.text} · Run {voice.runs.length - i}</option>)}
    </select>}
    {owned ? <AgentRunPreview streamId={streamId} grouped={grouped} isStreaming={preview.stream.active} /> :
      persisted.length ? <AgentTranscriptRows grouped={grouped} idPrefix={`voice-${streamId}`} rows={persisted.map(row => ({
        key: row.id, role: row.role, content: row.content ?? '', blocks: Array.isArray(row.content_blocks) ? row.content_blocks : [],
      }))} /> : <p className='p-3 text-sm'>Waiting for agent output…</p>}
  </>
}
