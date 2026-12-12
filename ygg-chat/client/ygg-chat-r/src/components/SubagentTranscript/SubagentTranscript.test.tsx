import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SubagentRunView, SubagentTranscript, SubagentTranscriptModal } from './SubagentTranscript'
import { subagentPreviewRows } from './subagentPreviewRows'

const state = vi.hoisted(() => ({
  enabled: false, dark: false,
  query: {} as { data?: { runs: unknown[] }; isLoading?: boolean; isError?: boolean; error?: Error },
}))
vi.mock('react-dom', async importOriginal => ({ ...await importOriginal<typeof import('react-dom')>(), createPortal: (content: ReactNode) => content }))
vi.mock('../../hooks/useQueries', () => ({ useSubagentByToolCall: () => state.query }))
vi.mock('../../utils/api', () => ({ buildLocalApiUrl: vi.fn() }))
vi.mock('../../hooks/redux', () => ({ useAppSelector: (select: (state: object) => unknown) => select({}) }))
vi.mock('../ChatMessage/ChatMessage', () => ({ ChatMessage: ({ role, content, contentBlocks, readOnly, groupToolReasoningRuns }: any) =>
  <p data-role={role} data-preview={readOnly && groupToolReasoningRuns}>{contentBlocks.length ? contentBlocks.map((b: any) => b.content ?? b.name).join(' ') : content}</p> }))
vi.mock('../ThemeManager/themeConfig', async importOriginal => {
  const actual = await importOriginal<typeof import('../ThemeManager/themeConfig')>()
  return { ...actual, useCustomChatTheme: () => ({ enabled: state.enabled, theme: actual.createDefaultCustomChatTheme() }), useHtmlDarkMode: () => state.dark }
})

describe('subagent steering transcript', () => {
  it('keeps later instructions even when they repeat the original task', () => {
    const run: any = {
      id: 'run-1', prompt: 'Repeat task', status: 'completed', turns_used: 2, tool_calls_used: 0,
      messages: [
        { id: 'initial', role: 'user', content: 'Repeat task' },
        { id: 'answer', role: 'assistant', content: 'First answer' },
        { id: 'steering', role: 'user', content: 'Repeat task' },
        { id: 'resume', role: 'user', content: 'New direction' },
      ],
    }
    const html = renderToStaticMarkup(<SubagentRunView run={run} />)
    expect(html.match(/Repeat task/g)).toHaveLength(2)
    expect(html).toContain('New direction')
  })
})

describe('subagent run cards', () => {
  it('keeps reasoning, paired tools and subsequent prose together with ordered indexes', () => {
    const run: any = { messages: [
      { id: 'a', role: 'assistant', thinking_block: 'Checking', content_blocks: JSON.stringify([{ type: 'tool_use', id: 'x', name: 'repl', input: { action: 'show' } }]) },
      { id: 'b', role: 'tool', content: 'Failed', content_blocks: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: 'Failed' }] },
      { id: 'c', role: 'assistant', content: 'Done', content_blocks: [{ type: 'text', text: 'Done' }] },
    ] }
    const rows = subagentPreviewRows(run)
    expect(rows).toHaveLength(1)
    expect(rows[0].blocks).toEqual([
      { type: 'thinking', index: 0, content: 'Checking' },
      { type: 'tool_use', index: 1, id: 'x', name: 'repl', input: { action: 'show' } },
      { type: 'tool_result', index: 2, tool_use_id: 'x', is_error: true, content: 'Failed' },
      { type: 'text', index: 3, content: 'Done', text: 'Done' },
    ])
  })

  it('puts the live tail in its own run card only, without fork actions', () => {
    const runs: any[] = [{ id: 'a', status: 'running', handle: '1' }, { id: 'b', status: 'running', handle: '2', model_name: 'Model B' }]
    const html = renderToStaticMarkup(<SubagentTranscript runs={runs} live={{ runId: 'b', text: 'Live reply', reasoning: 'Checking', done: false }} />)
    const [a, b] = html.split('</section>')
    expect(a).not.toContain('Live reply')
    expect(b).toContain('Model B')
    expect(b).toContain('Checking Live reply')
    expect(b).toContain('data-preview="true"')
    expect(html).not.toContain('Open chat')
    const done = renderToStaticMarkup(<SubagentTranscript runs={runs} live={{ runId: 'b', text: 'Live reply', reasoning: '', done: true }} />)
    expect(done).not.toContain('Live reply')
  })
})


describe('subagent transcript modal', () => {
  const queryClient = new QueryClient()
  function renderModal(query: typeof state.query, { dark = false, enabled = false, open = true } = {}) {
    Object.assign(state, { query, dark, enabled })
    vi.stubGlobal('document', { body: {} })
    try {
      return renderToStaticMarkup(<QueryClientProvider client={queryClient}>
        <SubagentTranscriptModal toolCallId={open ? 'tool-call' : null} onClose={() => {}} />
      </QueryClientProvider>)
    } finally {
      vi.unstubAllGlobals()
      Object.assign(state, { query: {}, dark: false, enabled: false })
    }
  }

  it('renders a named dialog with an accessible close control and a scrollable transcript only while open', () => {
    const html = renderModal({ isLoading: true })
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-labelledby="([^"]+)".*<h2 id="\1"[^>]*>Subagent transcript<\/h2>/)
    expect(html).toContain('aria-label="Close subagent transcript" title="Close subagent transcript"')
    expect(html).toContain('rounded-full')
    expect(html).toContain('role="region" aria-label="Transcript messages" tabindex="0"')
    expect(html).toMatch(/class="thin-scrollbar [^"]+overflow-y-auto/)
    expect(html).toContain('Loading transcript…')
    expect(renderModal({}, { open: false })).toBe('')
  })

  it.each([false, true])('uses the themed shell, cards and controls (dark mode: %s)', dark => {
    const html = renderModal({ data: { runs: [{ id: 'a', status: 'running' }, { id: 'b', status: 'completed' }] } }, { dark, enabled: true })
    expect(html).toContain('background-color:rgba(0, 0, 0, 0.5)')
    expect(html).toContain(`background-color:rgb(from ${dark ? 'rgba(23, 23, 23, 0.2)' : 'rgba(255, 255, 255, 0.7)'} r g b / max(alpha, 0.94))`)
    expect(html).toContain(`--agents-grid-idle-bg:${dark ? 'rgba(23, 23, 23, 0.3)' : 'rgba(250, 250, 250, 0.8)'}`)
    expect(html).toContain('background-color:var(--agents-grid-streaming-bg)')
    expect(html).toContain('background-color:var(--agents-grid-idle-bg)')
    expect(html).toContain(`color:${dark ? '#e5e5e5' : '#404040'}`)
    expect(html).toContain(`color:${dark ? '#a7f3d0' : '#047857'}`)
    expect(html).toContain('Subagent transcript (2)')
    expect(html).toContain('motion-safe:animate-pulse')
    expect(html).toContain('Live</span>')
  })

  it('keeps empty and error states distinct', () => {
    expect(renderModal({})).toContain('No subagent transcript found for this tool call.')
    const failed = renderModal({ isError: true, error: new Error('Request failed') })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Failed to load transcript: Request failed')
    expect(failed).not.toContain('No subagent transcript found')
  })
})
