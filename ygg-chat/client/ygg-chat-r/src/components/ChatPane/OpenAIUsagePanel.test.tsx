import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { OpenAIUsageSnapshot } from '../../features/chats/chatgptAccount'
import { createDefaultCustomChatTheme } from '../ThemeManager/themeConfig'
import { OpenAIUsagePanel } from './OpenAIUsagePanel'

const emptyWindow = { usedPercent: null, resetAtIso: null, limitWindowSeconds: null }
const data: OpenAIUsageSnapshot = {
  planType: 'self_serve_business_prolite',
  session: { ...emptyWindow, usedPercent: 1, resetAtIso: '2026-12-19T07:18:24Z' },
  weekly: emptyWindow,
  reviews: emptyWindow,
  credits: null,
  fetchedAtIso: '2026-12-19T07:15:00Z',
}
const props = { data, loading: false, error: null, isDarkMode: false, onClose: () => {} }

it('renders a proportional fill and distinguishes missing usage from zero', () => {
  const html = renderToStaticMarkup(<OpenAIUsagePanel {...props} />)
  expect(html).toContain('self serve business prolite plan')
  expect(html).toContain('Resets')
  expect(html.match(/role="meter"/g)).toHaveLength(1)
  expect(html).toContain('aria-valuenow="1"')
  expect(html).toContain('width:1%')
  expect(html).toContain('Unavailable')
  expect(html).not.toContain('Code reviews')
})

it('clamps usage and preserves optional review and credit values', () => {
  const snapshot = {
    ...data,
    session: { ...emptyWindow, usedPercent: -1 },
    weekly: { ...emptyWindow, usedPercent: 80.5 },
    reviews: { ...emptyWindow, usedPercent: 105 },
    credits: { hasCredits: false, unlimited: false, balance: 0 },
  }
  const html = renderToStaticMarkup(<OpenAIUsagePanel {...props} data={snapshot} />)
  expect(html.match(/width:[\d.]+%/g)).toEqual(['width:0%', 'width:80.5%', 'width:100%'])
  expect(html).toContain('background-color:var(--usage-warning)')
  expect(html).toContain('background-color:var(--usage-critical)')
  expect(html).toContain('0.00')
})

it('replaces stale results while loading or showing an error', () => {
  const loading = renderToStaticMarkup(<OpenAIUsagePanel {...props} loading />)
  expect(loading).toContain('Loading Codex usage')
  expect(loading).not.toContain('role="meter"')
  const error = renderToStaticMarkup(<OpenAIUsagePanel {...props} error='Reconnect ChatGPT' />)
  expect(error).toContain('Reconnect ChatGPT')
  expect(error).not.toContain('Updated')
})

it.each([false, true])('uses the active theme for the shell and meters (dark=%s)', isDarkMode => {
  const theme = createDefaultCustomChatTheme()
  const mode = isDarkMode ? 'dark' : 'light'
  const html = renderToStaticMarkup(<OpenAIUsagePanel {...props} theme={theme} isDarkMode={isDarkMode} />)
  expect(html).toContain(`--cloud-text:${theme.colors.toolJobsPrimaryText[mode]}`)
  expect(html).toContain(`--cloud-active-text:${theme.colors.composerToggleActiveText[mode]}`)
  expect(html).toContain(`--usage-track:${theme.colors.toolJobsProgressTrack[mode]}`)
})
