import { X } from 'lucide-react'
import type { CSSProperties } from 'react'
import type { OpenAIUsageSnapshot } from '../../features/chats/chatgptAccount'
import { getActionPopoverThemeStyle } from '../ActionPopover/actionPopoverTheme'
import '../ActionPopover/actionPopover.css'
import { getThemeModeColor, type CustomChatTheme } from '../ThemeManager/themeConfig'

type OpenAIUsagePanelProps = {
  data: OpenAIUsageSnapshot | null
  loading: boolean
  error: string | null
  theme?: CustomChatTheme
  isDarkMode: boolean
  onClose: () => void
}

const muted = 'text-xs text-[color:color-mix(in_srgb,var(--cloud-muted)_75%,currentColor)]'
const track = 'h-1.5 overflow-hidden rounded-full bg-[var(--usage-track)]'

function UsageMeter({ label, usage }: { label: string; usage: OpenAIUsageSnapshot['session'] }) {
  const { usedPercent, resetAtIso } = usage
  const percent = usedPercent != null && Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : null
  const fill =
    percent != null && percent >= 95
      ? 'var(--usage-critical)'
      : percent != null && percent >= 80
        ? 'var(--usage-warning)'
        : 'var(--cloud-active-text)'

  return (
    <div className='space-y-2'>
      <div className='flex items-baseline justify-between gap-3'>
        <div className='flex flex-wrap items-baseline gap-x-3 gap-y-0.5'>
          <span className='font-medium'>{label}</span>
          {resetAtIso && (
            <time className={muted} dateTime={resetAtIso}>
              Resets {new Date(resetAtIso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          )}
        </div>
        {percent == null ? (
          <span className={muted}>Unavailable</span>
        ) : (
          <span className='shrink-0 font-semibold tabular-nums' aria-hidden='true'>{Math.round(percent)}%</span>
        )}
      </div>
      {percent != null && (
        <div
          className={track}
          role='meter'
          aria-label={`${label} usage`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className='h-full rounded-full' style={{ width: `${percent}%`, backgroundColor: fill }} />
        </div>
      )}
    </div>
  )
}

export function OpenAIUsagePanel({ data, loading, error, theme, isDarkMode, onClose }: OpenAIUsagePanelProps) {
  const style = {
    ...(theme && getActionPopoverThemeStyle(theme, isDarkMode)),
    '--usage-track': theme
      ? getThemeModeColor(theme.colors.toolJobsProgressTrack, isDarkMode)
      : 'color-mix(in srgb, currentColor 12%, transparent)',
    '--usage-warning': theme
      ? getThemeModeColor(theme.colors.toolJobsStatusPendingText, isDarkMode)
      : isDarkMode ? '#fbbf24' : '#b45309',
    '--usage-critical': theme
      ? getThemeModeColor(theme.colors.toolJobsErrorText, isDarkMode)
      : isDarkMode ? '#fda4af' : '#be123c',
  } as CSSProperties
  const plan = data?.planType?.replace(/_/g, ' ').trim()

  return (
    <section
      aria-label='Codex usage'
      className='slash-cloud thin-scrollbar mx-2 mb-1 mt-2 max-h-[45dvh] p-2 text-sm'
      style={style}
    >
      <div className='flex items-center justify-between gap-3 pb-2 pl-3'>
        <div className='min-w-0'>
          <h3 className='font-semibold'>Codex usage</h3>
          {plan && !loading && !error && (
            <div className={`${muted} truncate first-letter:capitalize`} title={plan}>{plan} plan</div>
          )}
        </div>
        <button
          type='button'
          className='inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--cloud-button)] text-[color:var(--cloud-button-text,inherit)] transition-[background-color,scale] duration-150 hover:bg-[color-mix(in_srgb,var(--cloud-button)_90%,currentColor)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current motion-safe:active:scale-95'
          aria-label='Close OpenAI usage panel'
          title='Close OpenAI usage panel'
          onClick={onClose}
        >
          <X size={18} strokeWidth={2.25} aria-hidden='true' />
        </button>
      </div>
      <div className='space-y-4 rounded-[18px] bg-[var(--cloud-field)] p-3'>
        {loading ? (
          <div role='status' className='space-y-4 motion-safe:animate-pulse'>
            <span className='sr-only'>Loading Codex usage…</span>
            {['Session', 'Weekly'].map(label => (
              <div key={label} className='space-y-2' aria-hidden='true'>
                <div className='h-4 w-20 rounded-full bg-[var(--usage-track)]' />
                <div className={track} />
              </div>
            ))}
          </div>
        ) : error ? (
          <div role='alert' className='break-words text-[color:var(--usage-critical)]'>{error}</div>
        ) : data ? (
          <>
            <UsageMeter label='Session' usage={data.session} />
            <UsageMeter label='Weekly' usage={data.weekly} />
            {data.reviews.usedPercent != null && <UsageMeter label='Code reviews' usage={data.reviews} />}
            {data.credits?.balance != null && (
              <div className='flex items-center justify-between gap-3'>
                <span className='font-medium'>Credits</span>
                <span className='font-semibold tabular-nums'>{data.credits.balance.toFixed(2)}</span>
              </div>
            )}
          </>
        ) : (
          <div className={muted}>No usage data available.</div>
        )}
      </div>
      {data && !loading && !error && (
        <time className={`${muted} block px-3 pb-1 pt-2`} dateTime={data.fetchedAtIso}>
          Updated {new Date(data.fetchedAtIso).toLocaleTimeString()}
        </time>
      )}
    </section>
  )
}
