import { useLayoutEffect, useMemo, useRef } from 'react'
import { useAppSelector } from '../../hooks/redux'
import type { useVoiceSession } from '../../hooks/useVoiceSession'
import type { Message } from '../../features/chats/chatTypes'
import { orchestratorRows } from '../../features/chats/voiceRows'
import { AgentRunPreview } from '../RunningAgentsFloatingButton/AgentRunPreview'
import { AgentTranscriptRows } from '../RunningAgentsFloatingButton/AgentTranscriptRows'

export function VoiceAgentPreview({ voice, messages, grouped }: {
  voice: ReturnType<typeof useVoiceSession>; messages: Message[]; grouped: boolean
}) {
  const liveId = useAppSelector(state => {
    const lineage = state.chat.conversation.currentLineageId
    return voice.runs.find(run => {
      const preview = run.streamId ? state.agentRunPreviews.byStreamId[run.streamId] : undefined
      return preview?.stream.active && !!lineage && preview.stream.lineage.lineageId === lineage
    })?.streamId ?? ''
  })
  // A resumed live view can already hold a row saved by an earlier run. Draw it once.
  const liveRows = useAppSelector(state => (liveId && state.agentRunPreviews.byStreamId[liveId]?.entries.map(entry => entry.message?.id ?? '').join('\n')) || '')
  const earlier = useMemo(() => {
    const shown = new Set(liveRows.split('\n'))
    return orchestratorRows(voice.hidden, voice.runs, messages, liveId).filter(row => !shown.has(row.key))
  }, [voice.hidden, voice.runs, messages, liveId, liveRows])
  const end = useRef<HTMLDivElement>(null)
  // A long history opens at its newest turn, like the live view.
  useLayoutEffect(() => {
    const scroller = end.current?.closest('[role="region"]')
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [earlier.length, liveId])
  if (liveId) return <AgentRunPreview streamId={liveId} grouped={grouped} isStreaming leading={earlier} />
  if (!earlier.length) return <p className='p-3 text-sm'>Waiting for agent output…</p>
  return <>
    <AgentTranscriptRows grouped={grouped} idPrefix='voice-orchestrator' rows={earlier} />
    <div ref={end} />
  </>
}
