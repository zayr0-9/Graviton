import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { ChartGantt, ChevronDown, ChevronRight } from 'lucide-react'
import type { SubagentRunRow } from '../../../../../shared/types'
import { getThemeModeColor, type CustomChatTheme } from '../ThemeManager/themeConfig'
import './subagentTimeline.css'

interface SubagentTimelineProps {
  runs: readonly SubagentRunRow[]
  orchestrator?: { label: string; open: () => void }
  onOpenTranscript: (toolCallId: string) => void
  theme?: CustomChatTheme
  isDarkMode: boolean
}

const HISTORY_PAGE_SIZE = 20

function runStatus(status: string) {
  switch (status) {
    case 'running': return { label: 'Running', tone: 'active' }
    case 'completed': return { label: 'Completed', tone: 'neutral' }
    case 'error': return { label: 'Error', tone: 'issue' }
    case 'aborted': return { label: 'Aborted', tone: 'issue' }
    default: return { label: 'Unknown status', tone: 'neutral' }
  }
}

function elapsedLabel(ms: number) {
  const seconds = Math.floor(ms / 1000)
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`
  if (ms > 0 && seconds === 0) return '<1s'
  return `${seconds}s`
}

function timelineTheme(theme: CustomChatTheme, dark: boolean): CSSProperties {
  const { colors } = theme
  const text = getThemeModeColor(colors.toolJobsPrimaryText, dark)
  const active = getThemeModeColor(colors.composerToggleActiveText, dark)
  return {
    '--sat-surface': getThemeModeColor(colors.toolJobsPanelBg, dark),
    '--sat-text': text,
    '--sat-muted': getThemeModeColor(colors.toolJobsSecondaryText, dark),
    // The light accent can lose contrast over a tinted hover fill.
    '--sat-active': dark ? active : `color-mix(in srgb, ${active}, ${text} 15%)`,
    '--sat-active-bg': getThemeModeColor(colors.composerToggleActiveBg, dark),
    '--sat-issue': getThemeModeColor(colors.toolJobsErrorText, dark),
  } as CSSProperties
}

function TimelineDetails({ runs, onOpenTranscript }: Pick<SubagentTimelineProps, 'runs' | 'onOpenTranscript'>) {
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE)
  const [now, setNow] = useState(Date.now)
  const timeDescriptionId = useId()
  const { active, history } = useMemo(() => {
    const entries = runs.map(run => ({ run, started: Date.parse(run.created_at), updated: Date.parse(run.updated_at) }))
    const sortableTime = (time: number) => Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER
    entries.sort((a, b) => sortableTime(b.started) - sortableTime(a.started))
    return {
      active: entries.filter(({ run }) => run.status === 'running'),
      history: entries.filter(({ run }) => run.status !== 'running'),
    }
  }, [runs])
  const hasActive = active.length > 0

  useEffect(() => {
    if (!hasActive) return
    const tick = () => setNow(Date.now())
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [hasActive])

  // Use a single axis for the displayed rows. Unrevealed history doesn't compress the active bars.
  const visible = [...active, ...history.slice(0, historyLimit)].map(({ run, started, updated }) => {
    // A terminal status update stamps updated_at; don't age a finished run with the clock.
    const end = run.status === 'running' ? now : updated
    const ended = Number.isFinite(started) && Number.isFinite(end) ? Math.max(started, end) : null
    return { run, started, ended }
  })
  let origin = Infinity
  let end = -Infinity
  for (const entry of visible) {
    if (entry.ended === null) continue
    origin = Math.min(origin, entry.started)
    end = Math.max(end, entry.ended)
  }
  const hasAxis = Number.isFinite(origin) && Number.isFinite(end)
  const span = hasAxis ? end - origin : 0
  // A future/skewed timestamp must not be labeled as "Now" on the axis.
  const endsNow = hasActive && end === now
  const shownCount = Math.min(historyLimit, history.length)
  const moreCount = Math.min(HISTORY_PAGE_SIZE, history.length - shownCount)

  return (
    <>
      <p id={timeDescriptionId} className='sr-only'>Bars show start and elapsed time relative to the earliest shown run.</p>
      <div
        role='region'
        aria-label='Subagent runs'
        aria-describedby={timeDescriptionId}
        tabIndex={0}
        className='subagent-timeline-scroll thin-scrollbar'
      >
        {hasAxis && (
          <div className='subagent-timeline-grid subagent-timeline-axis' aria-hidden='true'>
            <span>Assignment</span>
            <span className='grid min-w-0 grid-cols-[1fr_auto_1fr] items-center gap-1 tabular-nums'>
              <span>0s</span>
              <span>{span >= 2000 ? elapsedLabel(span / 2) : ''}</span>
              <span className='text-right'>{endsNow ? 'Now' : span > 0 ? elapsedLabel(span) : ''}</span>
            </span>
            <span>Elapsed</span>
          </div>
        )}
        <ul className='m-0 list-none p-0'>
          {visible.map(({ run, started, ended }) => {
            const assignment = run.prompt.trim() || 'Untitled assignment'
            const model = run.model_name?.trim() || 'Model not recorded'
            const status = runStatus(run.status)
            const toolCallId = run.tool_call_id
            const offset = ended === null ? 0 : started - origin
            const duration = ended === null ? null : ended - started
            const content = (
              <>
                <span className='min-w-0'>
                  <span title={assignment} className='block truncate font-medium'>{assignment}</span>
                  <span title={model} className='subagent-timeline-muted block truncate text-[11px]'>{model}</span>
                </span>
                <span className='subagent-timeline-lane' aria-hidden='true'>
                  {duration !== null && (
                    <span className='subagent-timeline-bar' style={{
                      '--sat-start': `${span ? offset / span * 100 : 0}%`,
                      width: `${span ? duration / span * 100 : 0}%`,
                    } as CSSProperties} />
                  )}
                </span>
                <span className='flex min-w-0 items-center justify-end gap-1.5 text-right text-[11px]'>
                  <span className='min-w-0'>
                    <span className='subagent-timeline-status block font-medium'>{status.label}</span>
                    {duration === null
                      ? <span className='subagent-timeline-muted' aria-label='Elapsed time unavailable'>—</span>
                      : <span className='subagent-timeline-muted whitespace-nowrap tabular-nums'>
                          {elapsedLabel(duration)}<span className='sr-only'> elapsed, started {elapsedLabel(offset)} from axis start</span>
                        </span>}
                  </span>
                  {toolCallId && <ChevronRight size={13} className='subagent-timeline-muted shrink-0' aria-hidden='true' />}
                </span>
              </>
            )
            return (
              <li key={run.id} data-tone={status.tone}>
                {toolCallId ? (
                  <button
                    type='button'
                    className='subagent-timeline-control subagent-timeline-grid subagent-timeline-run'
                    onClick={() => onOpenTranscript(toolCallId)}
                  >
                    <span className='sr-only'>Open transcript for </span>{content}
                  </button>
                ) : <div className='subagent-timeline-grid subagent-timeline-run'>{content}</div>}
              </li>
            )
          })}
        </ul>
      </div>
      {history.length > HISTORY_PAGE_SIZE && (
        <div className='subagent-timeline-muted flex flex-wrap items-center justify-between gap-x-2 px-2 pt-1 text-[11px]'>
          <span aria-live='polite'>{shownCount} of {history.length} past runs shown</span>
          <button
            type='button'
            className='subagent-timeline-control rounded-md px-1.5 py-1 font-medium'
            aria-disabled={moreCount === 0}
            onClick={moreCount > 0 ? () => setHistoryLimit(limit => limit + HISTORY_PAGE_SIZE) : undefined}
          >{moreCount > 0 ? `Show ${moreCount} older ${moreCount === 1 ? 'run' : 'runs'}` : 'No older runs'}</button>
        </div>
      )}
    </>
  )
}

export function SubagentTimeline({ runs, orchestrator, onOpenTranscript, theme, isDarkMode }: SubagentTimelineProps) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  if (!runs.length && !orchestrator) return null

  let active = 0, completed = 0, issues = 0, unknown = 0
  for (const run of runs) {
    if (run.status === 'running') active++
    else if (run.status === 'completed') completed++
    else if (run.status === 'error' || run.status === 'aborted') issues++
    else unknown++
  }

  return (
    <div className='subagent-timeline w-full min-w-0 rounded-[16px] px-2 py-1' data-dark={isDarkMode} style={theme ? timelineTheme(theme, isDarkMode) : undefined}>
      {orchestrator && <button type='button' onClick={orchestrator.open}
        className='subagent-timeline-control flex min-h-7 w-full items-center gap-2 rounded-lg px-1 text-left text-xs font-medium'>
        <ChartGantt size={15} aria-hidden='true' /><span className='min-w-0 truncate'>{orchestrator.label}</span>
        <ChevronRight size={15} className='ml-auto' aria-hidden='true' />
      </button>}
      {runs.length > 0 && <button
        type='button'
        aria-expanded={expanded}
        aria-controls={panelId}
        className='subagent-timeline-control flex min-h-6 w-full items-center gap-1.5 rounded-lg px-1 text-left text-xs font-medium'
        onClick={() => setExpanded(open => !open)}
      >
        <ChartGantt size={15} className='shrink-0' aria-hidden='true' />
        <span>Subagents</span>
        <span className='subagent-timeline-muted flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-[11px] tabular-nums'>
          {active > 0 && <span className='subagent-timeline-status whitespace-nowrap font-semibold' data-tone='active'>{active} running</span>}
          {issues > 0 && <span className='subagent-timeline-status whitespace-nowrap' data-tone='issue'>{issues} to check</span>}
          {completed > 0 && <span className='whitespace-nowrap'>{completed} completed</span>}
          {unknown > 0 && <span className='whitespace-nowrap'>{unknown} unknown</span>}
        </span>
        <ChevronDown size={14} className='subagent-timeline-chevron ml-auto shrink-0' aria-hidden='true' />
      </button>}
      <div id={panelId} className='pt-1' hidden={!expanded}>
        {expanded && <TimelineDetails runs={runs} onOpenTranscript={onOpenTranscript} />}
      </div>
    </div>
  )
}
