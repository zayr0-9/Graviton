import { useState, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubagentRunRow } from '../../../../../shared/types'
import { createDefaultCustomChatTheme } from '../ThemeManager/themeConfig'
import { SubagentTimeline } from './SubagentTimeline'

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return { ...actual, useState: vi.fn(actual.useState) }
})

const origin = Date.parse('2026-12-12T10:00:00Z')
const at = (seconds: number) => new Date(origin + seconds * 1000).toISOString()
const run = (id: string, start: number, end: number, changes: Partial<SubagentRunRow> = {}): SubagentRunRow => ({
  id, conversation_id: 'conversation', lineage_id: 'branch', parent_message_id: 'message',
  tool_call_id: `tool-${id}`, prompt: `Assignment ${id}`, provider: 'anthropic', model_name: 'Claude Sonnet',
  system_prompt: null, status: 'completed', final_response: null, error: null, turns_used: 1,
  tool_calls_used: 0, handle: null, attempt: 1, last_turn_at: null, created_at: at(start), updated_at: at(end), ...changes,
})
const props = { isDarkMode: false, onOpenTranscript: vi.fn() }
const open = (runs: readonly SubagentRunRow[]) => {
  vi.mocked(useState).mockReturnValueOnce([true, vi.fn()])
  return renderToStaticMarkup(<SubagentTimeline {...props} runs={runs} />)
}

afterEach(() => {
  vi.mocked(useState).mockReset()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it('hides the empty panel and shows the latest counts without mounting collapsed details', () => {
  expect(renderToStaticMarkup(<SubagentTimeline {...props} runs={[]} />)).toBe('')
  const runs = [run('active', 3, 4, { status: 'running' }), run('done', 1, 2),
    run('error', 5, 6, { status: 'error' }), run('aborted', 6, 7, { status: 'aborted' })]
  const html = renderToStaticMarkup(<SubagentTimeline {...props} runs={runs} />)
  const controlsId = html.match(/aria-controls="([^"]+)"/)?.[1]
  expect(controlsId).toBeTruthy()
  expect(html).toContain(`id="${controlsId}" class="pt-1" hidden`)
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('1 running')
  expect(html).toContain('2 to check')
  expect(html).toContain('1 completed')
  expect(html).not.toContain('Assignment active')
  const after = renderToStaticMarkup(<SubagentTimeline {...props} runs={runs.slice(1)} />)
  expect(after).not.toContain('running')
})

it('puts running rows first and draws true offset and duration on the common time axis', () => {
  vi.spyOn(Date, 'now').mockReturnValue(origin + 40_000)
  const html = open([run('first', 0, 10), run('active', 20, 25, { status: 'running' })])
  expect(html).toContain('aria-expanded="true"')
  expect(html).toContain('aria-label="Subagent runs"')
  expect(html.indexOf('Assignment active')).toBeLessThan(html.indexOf('Assignment first'))
  expect(html).toContain('Claude Sonnet')
  expect(html).toContain('--sat-start:50%;width:50%')
  expect(html).toContain('--sat-start:0%;width:25%')
  expect(html).toContain('20s<span class="sr-only"> elapsed, started 20s from axis start')
  expect(html).toContain('10s<span class="sr-only"> elapsed, started 0s from axis start')
  expect(html).toContain('>Now<')
  expect(html).not.toMatch(/progressbar|aria-valuenow/)
})

it('handles missing metadata and bad timestamps without fabricating a bar or transcript button', () => {
  const html = open([run('missing', 0, 0, { prompt: '', model_name: null, status: 'unknown',
    created_at: 'invalid', tool_call_id: null })])
  expect(html).toContain('Untitled assignment')
  expect(html).toContain('Model not recorded')
  expect(html).toContain('Unknown status')
  expect(html).toContain('aria-label="Elapsed time unavailable"')
  expect(html).not.toContain('subagent-timeline-bar')
  expect(html).not.toContain('Open transcript for')
  expect(html.match(/<button/g)).toHaveLength(1)
})

it('toggles the disclosure and forwards only a transcript row’s tool call ID', () => {
  const setExpanded = vi.fn()
  vi.mocked(useState).mockReturnValueOnce([true, setExpanded])
  const rows = [run('transcript', 0, 2), run('no-transcript', 0, 3, { tool_call_id: null })]
  // Run the native button handlers from the element tree; the renderer suite has no DOM.
  function TestProbe() {
    const [trigger, panel] = SubagentTimeline({ ...props, runs: rows })!.props.children.filter(Boolean)
    trigger.props.onClick()
    const details = panel.props.children
    const region = details.type(details.props).props.children[1]
    const list = region.props.children[1]
    const [available, unavailable] = list.props.children.map((entry: ReactElement<{ children: ReactElement }>) => entry.props.children)
    expect(available.type).toBe('button')
    expect(unavailable.type).toBe('div')
    available.props.onClick()
    return null
  }
  renderToStaticMarkup(<TestProbe />)
  expect(setExpanded.mock.calls[0][0](false)).toBe(true)
  expect(setExpanded.mock.calls[0][0](true)).toBe(false)
  expect(props.onOpenTranscript).toHaveBeenCalledTimes(1)
  expect(props.onOpenTranscript).toHaveBeenCalledWith('tool-transcript')
})

it('limits initial history without hiding active work, and can show the rest', () => {
  const runs = [run('live', 25, 26, { status: 'running' }),
    ...Array.from({ length: 24 }, (_, i) => run(`past-${i}`, i, i + 1))]
  const html = open(runs)
  expect(html).toContain('Assignment live')
  expect(html).toContain('Assignment past-4')
  expect(html).not.toContain('Assignment past-3')
  expect(html).toContain('20 of 24 past runs shown')
  expect(html).toContain('Show 4 older runs')
  vi.mocked(useState).mockReturnValueOnce([true, vi.fn()]).mockReturnValueOnce([40, vi.fn()])
  const all = renderToStaticMarkup(<SubagentTimeline {...props} runs={runs} />)
  expect(all).toContain('Assignment past-3')
  expect(all).toContain('24 of 24 past runs shown')
  expect(all).toContain('aria-disabled="true"')
})

it.each([false, true])('reads semantic theme colors in the requested mode (dark=%s)', isDarkMode => {
  const theme = createDefaultCustomChatTheme()
  const mode = isDarkMode ? 'dark' : 'light'
  const html = renderToStaticMarkup(<SubagentTimeline {...props} runs={[run('test', 0, 1)]} theme={theme} isDarkMode={isDarkMode} />)
  expect(html).toContain(`--sat-surface:${theme.colors.toolJobsPanelBg[mode]}`)
  expect(html).toContain(`--sat-text:${theme.colors.toolJobsPrimaryText[mode]}`)
  expect(html).toContain(`--sat-muted:${theme.colors.toolJobsSecondaryText[mode]}`)
  const accent = theme.colors.composerToggleActiveText[mode]
  expect(html).toContain(`--sat-active:${isDarkMode ? accent : `color-mix(in srgb, ${accent}, ${theme.colors.toolJobsPrimaryText[mode]} 15%)`}`)
  expect(html).toContain(`--sat-issue:${theme.colors.toolJobsErrorText[mode]}`)
})

it('keeps a voice orchestrator reachable without inventing a child run or tool ID', () => {
  const open = vi.fn()
  const html = renderToStaticMarkup(<SubagentTimeline {...props} runs={[]} orchestrator={{ label: 'Orchestrator · selected', open }} />)
  expect(html).toContain('Orchestrator · selected')
  expect(html).not.toContain('aria-expanded')
  expect(props.onOpenTranscript).not.toHaveBeenCalled()
})
