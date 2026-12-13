import { hydrateSnapshotEvent } from '../../services/snapshotPayloadClient'
import React, { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { motion, useReducedMotion } from 'framer-motion'
import { X } from 'lucide-react'
import { AgentRunCard, useAgentCardTheme } from '../RunningAgentsFloatingButton/AgentRunCard'
import { AgentTranscriptRows } from '../RunningAgentsFloatingButton/AgentTranscriptRows'
import type { PreviewRow } from '../RunningAgentsFloatingButton/agentPreviewContent'
import { subagentPreviewRows } from './subagentPreviewRows'
import { StreamingThinkingIndicator } from '../StreamingThinkingIndicator'
import { ConversationLinkRootProvider } from '../MarkdownLink/markdownLinkRoot'
import type { SubagentRunRow } from '../../../../../shared/types'
import { useSubagentByToolCall } from '../../hooks/useQueries'
import { isHostClient } from '../../platform/clientCapabilities'
import { buildLocalApiUrl } from '../../utils/api'
import { motionState, useMotionPreferences } from '../motion'
import { useHtmlDarkMode } from '../ThemeManager/themeConfig'
import {
  TOOL_NAME_ERROR_CLASS,
  TOOL_NAME_RUNNING_CLASS,
  TOOL_NAME_SUCCESS_CLASS,
} from '../ChatMessage/chatMessageShared'

// ── Status presentation ─────────────────────────────────────────────────────

type KnownStatus = 'running' | 'completed' | 'error' | 'aborted'

const STATUS_LABEL: Record<KnownStatus, string> = {
  running: 'Running',
  completed: 'Completed',
  error: 'Error',
  aborted: 'Aborted',
}

function asKnownStatus(status: string | null | undefined): KnownStatus {
  return status === 'running' || status === 'completed' || status === 'error' || status === 'aborted'
    ? status
    : 'running'
}

/**
 * Tool-name class for a subagent tool card, derived from the *run status* rather
 * than the card's result-derived class. An async spawn's tool result is just a
 * handle, so the generic card would show "success" while the run is still going —
 * this keeps the running shimmer until the run actually terminates.
 */
export function subagentStatusToolNameClass(status: string | null | undefined): string {
  switch (asKnownStatus(status)) {
    case 'running':
      return TOOL_NAME_RUNNING_CLASS
    case 'error':
      return TOOL_NAME_ERROR_CLASS
    case 'aborted':
    case 'completed':
    default:
      return TOOL_NAME_SUCCESS_CLASS
  }
}

/**
 * The tool-name span for a subagent tool card, with its class driven by the live
 * run status (fetched here so ChatMessage's renderToolCallGroupCard — which runs
 * inside a map — never calls a hook itself). Falls back to the card's own class
 * until the run resolves (or when not on electron, where the query is disabled).
 */
export const SubagentToolName: React.FC<{
  toolCallId: string
  name: string
  fallbackClass: string
}> = ({ toolCallId, name, fallbackClass }) => {
  const { data } = useSubagentByToolCall(toolCallId)
  const run = data?.runs?.[0]
  const className = run ? subagentStatusToolNameClass(run.status) : fallbackClass
  return <span className={className}>{name || 'tool'}</span>
}

export function SubagentRunView({ run, index = 0, total = 1, live, mutedTextColor }: {
  run: SubagentRunRow; index?: number; total?: number; live?: SubagentLiveState; mutedTextColor?: string
}) {
  const status = asKnownStatus(run.status)
  const active = status === 'running'
  const rows = useMemo(() => subagentPreviewRows(run), [run])
  const idPrefix = `subagent-preview:${run.id}`
  const tail: PreviewRow = { key: 'tail', role: 'assistant', content: live?.text ?? '', blocks: [] }
  if (live?.reasoning) tail.blocks.push({ type: 'thinking', index: 0, content: live.reasoning })
  if (live?.text) tail.blocks.push({ type: 'text', index: tail.blocks.length, content: live.text })
  return <AgentRunCard name={total > 1 ? `Subagent run ${index + 1}` : 'Subagent run'}
    identifier={run.handle ? `#${run.handle}` : undefined} detail={run.model_name} prompt={run.prompt}
    status={{ active, hasError: status === 'error', label: STATUS_LABEL[status] }} mutedTextColor={mutedTextColor}>
    <ConversationLinkRootProvider conversationId={run.conversation_id}>
      <div className='min-w-0 px-1 pb-3'>
        <AgentTranscriptRows rows={rows} idPrefix={idPrefix} grouped />
        {active && !live?.done && <>
          {tail.blocks.length > 0 && <AgentTranscriptRows rows={[tail]} idPrefix={`${idPrefix}:live`} grouped />}
          <StreamingThinkingIndicator />
        </>}
      </div>
    </ConversationLinkRootProvider>
  </AgentRunCard>
}

export function SubagentTranscript({ runs, live, mutedTextColor }: {
  runs: SubagentRunRow[]; live?: SubagentLiveState; mutedTextColor?: string
}) {
  return <div className='space-y-3'>
    {runs.map((run, i) => <SubagentRunView key={run.id} run={run} index={i} total={runs.length}
      live={run.id === live?.runId ? live : undefined} mutedTextColor={mutedTextColor} />)}
  </div>
}

// ── Live streaming (Phase 6) ──────────────────────────────────────────────────

interface SubagentLiveState {
  /** Owner reported by the child bootstrap (a tool call may have multiple runs). */
  runId?: string
  /** Streamed text for the in-progress (not-yet-persisted) turn. */
  text: string
  /** Streamed reasoning for the in-progress turn. */
  reasoning: string
  /** Terminal reached (complete/error) or the stream was already gone (410). */
  done: boolean
}

const EMPTY_LIVE: SubagentLiveState = { text: '', reasoning: '', done: false }

/**
 * Subscribe to a running subagent's child stream (GET /api/streams/:streamId) and
 * expose the in-progress turn's streamed text/reasoning. On each turn boundary
 * (assistant_message_persisted) and on the terminal complete/error it invalidates
 * the persisted transcript query so the modal folds finished turns into the clean
 * transcript. Enabled only while a run is actually running (and on electron); a
 * 410 (session already reaped) just resolves `done` and the persisted view stands.
 * Re-runs when `streamId` changes — which is exactly how a resume re-targets.
 */
export function useSubagentLiveStream(
  toolCallId: string | null,
  streamId: string | null | undefined,
  active: boolean
): SubagentLiveState {
  const queryClient = useQueryClient()
  const [state, setState] = useState<SubagentLiveState>(EMPTY_LIVE)
  const textRef = useRef('')
  const reasoningRef = useRef('')

  useEffect(() => {
    if (!active || !streamId || !isHostClient) {
      setState(EMPTY_LIVE)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    textRef.current = ''
    reasoningRef.current = ''
    setState(EMPTY_LIVE)

    const invalidatePersisted = () => {
      void queryClient.invalidateQueries({ queryKey: ['subagents', 'by-tool-call', toolCallId] })
    }

    let runId: string | undefined
    let lastSeq = 0
    let terminalSeen = false
    let needsBootstrap = true
    let retryAttempt = 0
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const applyEvent = async (event: any) => {
      if (cancelled || !event || typeof event.type !== 'string') return
      if (event.type === 'child_bootstrap') {
        const snapshot = event.snapshot
        if (snapshot?.kind !== 'child' || snapshot.schema !== 1 || snapshot.streamId !== streamId || !Number.isSafeInteger(snapshot.stateSeq)) throw new Error('Invalid child snapshot')
        if (snapshot.persistedRun) {
          if (snapshot.persistedRun.id !== snapshot.subagentRunId) throw new Error('Invalid child transcript boundary')
          await queryClient.cancelQueries({ queryKey: ['subagents', 'by-tool-call', toolCallId] })
          queryClient.setQueryData(['subagents', 'by-tool-call', toolCallId], (previous: any) => ({
            ...previous, streamId, runs: [...(previous?.runs ?? []).filter((run: any) => run.id !== snapshot.subagentRunId), snapshot.persistedRun],
          }))
        }
        textRef.current = snapshot.text; reasoningRef.current = snapshot.reasoning
        runId = snapshot.subagentRunId
        setState({ runId, text: snapshot.text, reasoning: snapshot.reasoning, done: snapshot.terminal })
        lastSeq = snapshot.stateSeq
        terminalSeen = snapshot.terminal
        needsBootstrap = false; retryAttempt = 0
        if (!snapshot.persistedRun) invalidatePersisted()
        return
      }
      if (event.type === 'observer_resync_required') { needsBootstrap = true; throw new Error('Child observer recovery required') }
      if (typeof event.seq === 'number') {
        if (event.seq <= lastSeq) return
        if (lastSeq && event.seq !== lastSeq + 1) throw new Error('Child stream sequence gap')
        lastSeq = event.seq
      }
      if (event.type === 'chunk' && typeof event.delta === 'string') {
        if (event.part === 'text') {
          textRef.current += event.delta
          setState({ runId, text: textRef.current, reasoning: reasoningRef.current, done: false })
        } else if (event.part === 'reasoning') {
          reasoningRef.current += event.delta
          setState({ runId, text: textRef.current, reasoning: reasoningRef.current, done: false })
        }
      } else if (event.type === 'assistant_message_persisted') {
        // A turn just landed in the transcript — fold it in and reset the live tail.
        textRef.current = ''
        reasoningRef.current = ''
        setState({ runId, text: '', reasoning: '', done: false })
        invalidatePersisted()
      } else if (event.type === 'queued_user_message_persisted') {
        // Steering landed in this child's transcript, never in the parent chat tree.
        // Do not clear a new assistant tail if this persisted row is replayed.
        invalidatePersisted()
      } else if (event.type === 'error' && event.envelope?.code === 'history_truncated') {
        throw new Error('Child snapshot temporarily unavailable')
      } else if (event.type === 'complete' || (event.type === 'error' && event.terminal !== false)) {
        terminalSeen = true
        setState(s => ({ ...s, done: true }))
        invalidatePersisted()
      }
    }

    const run = async () => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const url = await buildLocalApiUrl(`/streams/${encodeURIComponent(streamId)}?fromSeq=${lastSeq}${needsBootstrap ? '&bootstrap=1' : ''}`)
        const res = await fetch(url, { signal: controller.signal })
        if (res.status === 410) {
          terminalSeen = true
          invalidatePersisted()
          if (!cancelled) setState(s => ({ ...s, done: true }))
          return
        }
        if (!res.ok || !res.body) throw new Error('Child stream unavailable')
        reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await reader.read()
          if (done || cancelled) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const data = line.slice('data:'.length).trim()
            if (!data || data === '[DONE]') continue
            const event = JSON.parse(data)
            const referenced = event.type === 'snapshot_reference' || event.type === 'event_reference' || event.snapshot?.eventsReference
            if (referenced) await reader.cancel()
            await applyEvent(await hydrateSnapshotEvent(event, controller.signal))
            if (referenced) return
          }
        }
      } catch {
        needsBootstrap = true
        // A gap or network loss rebuilds the live tail from a new boundary;
        // never silently append an unverifiable suffix to resident output.
      } finally {
        await reader?.cancel().catch(() => {})
        if (!cancelled && !terminalSeen) retryTimer = setTimeout(() => { void run() }, Math.min(15000, 500 * 2 ** Math.min(retryAttempt++, 5)))
      }
    }
    void run()

    return () => {
      cancelled = true
      clearTimeout(retryTimer)
      controller.abort()
    }
  }, [toolCallId, streamId, active, queryClient])

  return state
}

// ── Modal ───────────────────────────────────────────────────────────────────

interface SubagentTranscriptModalProps {
  orchestrator?: { content: React.ReactNode; active: boolean }
  /** The provider tool_call id whose run(s) to show; null closes the modal. */
  toolCallId: string | null
  onClose: () => void
}

/**
 * Chat-scoped modal that fetches and shows a subagent's persisted transcript when
 * a tool card's "View transcript" button is clicked. Portals to <body> so it
 * escapes any transform/overflow container (mirrors ImageModal).
 */
export const SubagentTranscriptModal: React.FC<SubagentTranscriptModalProps> = ({ toolCallId, orchestrator, onClose }) => {
  const { data, isLoading, isError, error } = useSubagentByToolCall(toolCallId)
  const runs = data?.runs ?? []
  const streamId = data?.streamId ?? null
  const anyRunning = orchestrator?.active ?? runs.some(run => run.status === 'running')
  const isOpen = Boolean(toolCallId || orchestrator)
  // Subscribe to the child stream only while a run is actually running (the hook
  // no-ops otherwise). Re-targets automatically when streamId changes on resume.
  const live = useSubagentLiveStream(toolCallId, streamId, anyRunning && isOpen)
  const { color } = useAgentCardTheme()
  const isDarkMode = useHtmlDarkMode()
  const { reducedMotion, shellTransition } = useMotionPreferences(useReducedMotion())
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!isOpen) return
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus({ preventScroll: true })
    return () => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [isOpen])

  if (!isOpen) return null

  const surface = color('settingsCustomThemesCardBg')
  const closeBg = color('settingsCustomThemesButtonBg')
  const primaryText = color('toolJobsPrimaryText')
  const muted = color('toolJobsMutedText')
  // The default light muted token is tuned for white; darken it slightly on tinted surfaces.
  const mutedText = muted
    ? isDarkMode ? muted : `color-mix(in srgb, ${muted}, ${primaryText} 15%)`
    : isDarkMode ? 'var(--color-neutral-400)' : 'var(--color-neutral-600)'
  const { initial, animate } = motionState(reducedMotion)

  return createPortal(
    <div
      className='fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm sm:p-6'
      style={{ backgroundColor: color('authModalBackdrop') }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <motion.div
        role='dialog'
        aria-modal='true'
        aria-labelledby={titleId}
        className='flex max-h-[85dvh] w-full max-w-2xl flex-col overflow-hidden rounded-[26px] bg-white/95 p-2 text-neutral-900 backdrop-blur-xl dark:bg-neutral-900/95 dark:text-neutral-50'
        style={{
          // Floor shell opacity so even very translucent theme cards stay legible over chat.
          backgroundColor: surface ? `rgb(from ${surface} r g b / max(alpha, 0.94))` : undefined,
          color: primaryText,
          // Match the agents grid's fallback palette without overriding a saved run-card color.
          '--agents-grid-idle-bg': color('settingsCustomThemesInnerCardBg'),
          '--agents-grid-streaming-bg': color('composerToggleActiveBg'),
        } as CSSProperties}
        initial={initial}
        animate={animate}
        transition={shellTransition}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          const dialog = event.currentTarget
          // Portal children such as image previews own their keyboard interactions.
          if (!dialog.contains(event.target as Node) || event.defaultPrevented) return
          if (event.key === 'Escape') {
            const describedBy = (event.target as HTMLElement).getAttribute('aria-describedby')
            if (describedBy && document.getElementById(describedBy)?.role === 'tooltip') return
            event.preventDefault()
            event.stopPropagation()
            onClose()
          } else if (event.key === 'Tab') {
            const controls = [...dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, iframe, [tabindex]')]
              .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && !control.closest('[inert]') && control.getClientRects().length > 0)
            const first = controls[0]
            const last = controls.at(-1)
            if (event.shiftKey && event.target === first && last) { event.preventDefault(); last.focus() }
            else if (!event.shiftKey && event.target === last && first) { event.preventDefault(); first.focus() }
          }
        }}
      >
        <header className='flex shrink-0 items-center justify-between gap-3 px-3 pb-2 pt-1'>
          <div className='flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1'>
            <h2 id={titleId} className='text-base font-semibold sm:text-lg'>
              {orchestrator ? 'Orchestrator transcript' : 'Subagent transcript'}{runs.length > 1 ? ` (${runs.length})` : ''}
            </h2>
            {anyRunning && (
              <span
                className='inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                style={{ backgroundColor: color('toolJobsLiveBadgeBg'), color: color('toolJobsLiveBadgeText') }}
              >
                <span className='h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse' aria-hidden='true' />
                Live
              </span>
            )}
          </div>
          <button
            ref={closeRef}
            type='button'
            onClick={onClose}
            aria-label='Close subagent transcript'
            title='Close subagent transcript'
            className={`flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center rounded-full text-stone-700 transition-[background-color,scale] duration-[var(--ygg-motion-duration-fast)] motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current dark:text-neutral-200 ${closeBg
              ? 'bg-[var(--subagent-close-bg)] hover:bg-[color-mix(in_srgb,var(--subagent-close-bg)_90%,currentColor)]'
              : 'bg-stone-100 hover:bg-stone-200 dark:bg-neutral-800 dark:hover:bg-neutral-700'}`}
            style={{ '--subagent-close-bg': closeBg, color: color('settingsCustomThemesButtonText') } as CSSProperties}
          >
            <X size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
        </header>

        <div role='region' aria-label='Transcript messages' tabIndex={0}
          className='thin-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-2xl px-1 pb-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-current'
          style={{ '--thin-scrollbar-thumb': mutedText, '--thin-scrollbar-thumb-hover': primaryText ?? 'currentColor' } as CSSProperties}>
          {orchestrator ? orchestrator.content : <>
          {isLoading && (
            <div role='status' className='px-3 py-4 text-sm' style={{ color: mutedText }}>
              Loading transcript…
            </div>
          )}
          {!isLoading && isError && (
            <div role='alert' className='rounded-2xl bg-rose-50 px-3 py-4 text-sm break-words text-rose-800 dark:bg-rose-950/50 dark:text-rose-200'
              style={{ backgroundColor: color('toolJobsErrorBg'), color: color('toolJobsErrorText') }}>
              Failed to load transcript{error instanceof Error ? `: ${error.message}` : ''}
            </div>
          )}
          {!isLoading && !isError && runs.length === 0 && (
            <div className='px-3 py-4 text-sm' style={{ color: mutedText }}>
              No subagent transcript found for this tool call.
            </div>
          )}
          {!isLoading && !isError && runs.length > 0 && <SubagentTranscript runs={runs} live={live} mutedTextColor={mutedText} />}
          </>}
        </div>
      </motion.div>
    </div>,
    document.body
  )
}

export default SubagentTranscriptModal
