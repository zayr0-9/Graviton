import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppSelector } from '../../hooks/redux'
import { AgentTranscriptRows } from './AgentTranscriptRows'
import { StreamingThinkingIndicator } from '../StreamingThinkingIndicator'
import { BackgroundTasksIndicator } from '../StreamingThinkingIndicator/BackgroundTasksIndicator'
import { buildAgentPreviewRows, type PreviewRow } from './agentPreviewContent'
import { buildForkPreviewRows, createAgentPreviewRunsSelector } from './agentForkPreview'
import { ConversationLinkRootProvider } from '../MarkdownLink/markdownLinkRoot'

export interface AgentPreviewScrollState { top: number; following: boolean }
const none: PreviewRow[] = []

export const AgentRunPreview = memo(function AgentRunPreview({ streamId, grouped, fillHeight = false, transcriptLabel = 'Run transcript', wholeFork = false, isStreaming = false, scrollState, leading = none }: { streamId: string; grouped: boolean; fillHeight?: boolean; transcriptLabel?: string; wholeFork?: boolean; isStreaming?: boolean; scrollState?: AgentPreviewScrollState; leading?: PreviewRow[] }) {
  const selectRuns = useMemo(() => createAgentPreviewRunsSelector(streamId, wholeFork), [streamId, wholeFork])
  const runs = useAppSelector(selectRuns)
  const run = runs.find(preview => preview.streamId === streamId)
  const rows = useMemo(() => wholeFork ? buildForkPreviewRows(runs) : run ? buildAgentPreviewRows(run).map(row => ({ ...row, streamId, firstInRun: false, runStartedAt: run.stream.createdAt })) : [], [runs, run, wholeFork, streamId])
  // Read run-scoped state, not Chat's currently selected branch. A whole-fork
  // preview may include a compacting run other than its representative.
  const activeRuns = runs.filter(preview => preview.stream.active)
  const compacting = activeRuns.some(preview => preview.stream.compactionStatus === 'started')
  const backgroundRuns = activeRuns.filter(preview => preview.stream.conversationId && preview.stream.backgroundTasks?.length)
  // Suppress thinking only when every live run is waiting on background work.
  // Another same-fork run may still be composing, and compaction takes precedence.
  const backgroundOnly = activeRuns.length > 0 && activeRuns.every(preview =>
    preview.stream.conversationId && preview.stream.backgroundTasks?.length && preview.stream.backgroundTurnIdle)
  const showThinking = compacting || (isStreaming && !backgroundOnly)
  const showActivity = showThinking || backgroundRuns.length > 0
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(scrollState?.following ?? true)
  const [following, setFollowing] = useState(followRef.current)

  useLayoutEffect(() => {
    if (scrollRef.current && scrollState && !scrollState.following) scrollRef.current.scrollTop = scrollState.top
  }, [scrollState])

  useEffect(() => {
    const element = scrollRef.current
    if (element && followRef.current) element.scrollTop = element.scrollHeight
  }, [rows, leading, grouped, showActivity, compacting])

  if (!run) return <p className='p-4 text-sm text-neutral-500'>No captured transcript is available for this run. Use Open chat to view saved messages.</p>

  return (
    // Relative file links in this run resolve against its conversation's working directory.
    <ConversationLinkRootProvider conversationId={run.stream.conversationId}>
    <div className={fillHeight ? 'relative flex min-h-0 flex-1 flex-col' : 'relative min-h-0'}>
      <div ref={scrollRef} className={`${fillHeight ? 'min-h-0 flex-1' : 'h-[min(52vh,34rem)]'} overflow-y-auto overscroll-contain px-1 pb-3 thin-scrollbar`}
        aria-label={transcriptLabel} tabIndex={0}
        onScroll={() => {
          const element = scrollRef.current
          if (!element) return
          followRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48
          setFollowing(followRef.current)
          if (scrollState) { scrollState.top = element.scrollTop; scrollState.following = followRef.current }
        }}>
        {leading.length > 0 && <AgentTranscriptRows rows={leading} idPrefix='agent-preview-earlier' grouped={grouped} />}
        {rows.length === 0 ? !showActivity && !leading.length && <p className='p-3 text-sm text-neutral-500'>Waiting for run output…</p> :
          <AgentTranscriptRows rows={rows} idPrefix='agent-preview' grouped={grouped} />}
        {showActivity && (
          <div className={`${rows.length > 0 ? 'pt-2' : 'pt-1'} px-0 sm:px-2`}>
            {showThinking && <StreamingThinkingIndicator compacting={compacting} />}
            {backgroundRuns.map(preview => <BackgroundTasksIndicator key={preview.streamId}
              conversationId={String(preview.stream.conversationId)} streamId={preview.streamId}
              tasks={preview.stream.backgroundTasks!} idle={Boolean(preview.stream.backgroundTurnIdle) && !compacting} />)}
          </div>
        )}
      </div>
      {!following && <button type='button' className='absolute bottom-3 right-3 rounded-full bg-neutral-800 px-3 py-1.5 text-xs text-white shadow'
        onClick={() => {
          followRef.current = true
          if (scrollState) scrollState.following = true
          setFollowing(true)
          const element = scrollRef.current
          if (element) element.scrollTop = element.scrollHeight
        }}>Jump to latest</button>}
    </div>
    </ConversationLinkRootProvider>
  )
})
