import '../../features/chats/__testSupport__/localStorageShim'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentStreamListItem } from '../../hooks/useRunningAgentStreams'
import type { ToolCallPermissionRequest } from '../../features/chats/chatTypes'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RunningAgentsFloatingButton } from './RunningAgentsFloatingButton'

vi.mock('./AgentFollowUpComposer', () => ({ AgentFollowUpComposer: () => null }))
const themeState = vi.hoisted(() => ({ enabled: true, dark: false, tint: { light: '#aabbcc', dark: '#112233' } }))
vi.mock('../ThemeManager/themeConfig', async importOriginal => {
  const actual = await importOriginal<typeof import('../ThemeManager/themeConfig')>()
  return {
    ...actual,
    useCustomChatTheme: () => {
      const theme = actual.createDefaultCustomChatTheme()
      return { enabled: themeState.enabled, theme: {
        ...theme,
        colors: { ...theme.colors, streamingAnimationColor: themeState.tint },
      } }
    },
    useHtmlDarkMode: () => themeState.dark,
  }
})
const fixture = vi.hoisted(() => ({
  pathname: '/homepage', visitKey: 'current',
  panes: new Map<symbol, { visitKey: string; streamId: string }>(),
  activeStreams: [] as AgentStreamListItem[],
  chat: { selection: { status: 'settled' }, conversation: {}, streaming: { byId: {} as Record<string, { provider: string }> },
    toolPermissionRequestsByStream: {} as Record<string, ToolCallPermissionRequest[]>, operationModeUpgradeRequestsByStream: {} },
}))
vi.mock('../ChatSelection/ChatSelectionProvider', () => ({ useChatNavigate: () => vi.fn() }))
vi.mock('../ChatPane/QuietComposerLayout', () => ({ useAgentsHeader: () => ({}), usePermissionPanes: () => fixture.panes }))
vi.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: fixture.pathname, key: fixture.visitKey }) }))
vi.mock('../../features/chats', () => ({
  selectCurrentConversationId: () => null,
  selectCurrentPath: () => [],
  selectCurrentViewStream: () => null,
}))
vi.mock('../../hooks/redux', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: any) => unknown) => selector({ chat: fixture.chat, agentRunPreviews: { byStreamId: {} }, ui: { notifications: [] }, runningAgentsUi: { expandedSize: null, hiddenForks: {}, collapsedForks: [] } }),
}))
vi.mock('../../hooks/useRunningAgentStreams', () => ({
  useRunningAgentStreams: () => ({ activeStreams: fixture.activeStreams, streamHistory: [], streamingRoot: { byId: {} } }),
  getAgentForkKey: (stream: AgentStreamListItem) => JSON.stringify(['fork', stream.conversationId, stream.lineageId]),
  summarizeAgentStreamId: (id: string) => id,
  buildAgentForkGroups: () => ({ activeForks: [], historyForks: [] }),
  excludeViewedAgentFork: (activeStreams: unknown[], streamHistory: unknown[]) => ({ activeStreams, streamHistory }),
  getLineageForkKey: (conversationId: string, lineageId: string) => JSON.stringify(['fork', conversationId, lineageId]),
}))
vi.mock('../../hooks/useQueries', () => ({ useConversationBranchDebugData: () => ({}) }))
vi.mock('./useAgentsPillResize', () => ({
  useAgentsPillResize: () => ({ size: null, limits: { width: 1000 }, dragging: false }),
}))
vi.mock('./AgentRunPreview', () => ({ AgentRunPreview: () => null }))
vi.mock('./AgentsMonitorGrid', () => ({ AgentsMonitorGrid: () => null, useAgentGridForks: () => ({ forks: [], hiddenList: [] }) }))

const render = () => renderToStaticMarkup(<RunningAgentsFloatingButton onOpenApps={() => {}} />)

describe('agents pill theme tint', () => {
  beforeEach(() => {
    themeState.enabled = true
    themeState.dark = false
    themeState.tint = { light: '#aabbcc', dark: '#112233' }
  })

  it.each([false, true])('borrows streamingAnimationColor for both gradient layers (dark=%s)', dark => {
    themeState.dark = dark
    const html = render()
    const rgb = dark ? '17, 34, 51' : '170, 187, 204'
    expect(html).toContain(`radial-gradient(circle at 16% 0%, rgba(${rgb}, 0.18), transparent 42%)`)
    expect(html).toContain(`linear-gradient(135deg, rgba(${rgb}, 0.22), transparent 56%)`)
    // Settings primary-button blue and accent purple must not tint the shell.
    expect(html).not.toContain(`rgba(${dark ? '37, 99, 235' : '59, 130, 246'}, 0.18)`)
    expect(html).not.toContain('rgba(139, 92, 246, 0.15) 22%')
  })

  it('accepts CSS color expressions from custom themes', () => {
    themeState.tint.light = 'var(--brand-color)'
    const html = render()
    expect(html).toContain('color-mix(in srgb, var(--brand-color) 18%, transparent)')
    expect(html).toContain('color-mix(in srgb, var(--brand-color) 22%, transparent)')
  })

  it('uses the existing neutral fallback when the custom theme is disabled', () => {
    themeState.enabled = false
    const html = render()
    expect(html).not.toContain('radial-gradient')
    expect(html).not.toContain('linear-gradient')
    expect(html).toContain('bg-white/75')
    expect(html).toContain('dark:bg-yBlack-900/75')
  })
})

describe('agents window presentation', () => {
  it('renders the expanded view full-window without pill-only controls', () => {
    const html = renderToStaticMarkup(<RunningAgentsFloatingButton presentation='window' />)
    expect(html).toContain('agents-window fixed inset-0')
    expect(html).toContain('Group steps')
    expect(html).not.toContain('rounded-[28px]')
    expect(html).not.toContain('Resize agents panel')
    expect(html).not.toContain('Open apps modal')
    expect(html).not.toContain('Open agents in a new window')
  })

  it('collapsed pill stays a pill with no window controls', () => {
    const html = render()
    expect(html).toContain('agents-pill fixed')
    expect(html).not.toContain('Group steps')
  })
})

describe('background permission in the compact pill', () => {
  const run = (streamId: string, text: string, overrides: Partial<AgentStreamListItem> = {}): AgentStreamListItem => ({
    streamId, streamType: 'branch', lineageId: 'same-fork', lineageIdConfirmed: true, conversationId: 'c', projectId: 'p',
    conversationTitle: 'Example chat', anchorMessageId: `${streamId}-user`, hasError: false, createdAt: '2026-10-10', status: 'active',
    triggerUserMessageId: `${streamId}-user`, parentMessageId: `${streamId}-user`, parentMessageText: text,
    currentBranchAnchorMessageId: null, branchAnchorMessageId: null, liveMessageId: null, streamingMessageId: null,
    lastCompletedMessageId: null, finalMessageId: null, messageId: null, originMessageId: null, rootMessageId: null,
    activityKind: 'idle', activityLabel: '', completedAt: null, displayName: streamId, ...overrides,
  })
  const request = (streamId: string, toolName = 'read_file'): ToolCallPermissionRequest => ({
    streamId, toolCallId: `${streamId}-tool`, toolCall: { id: `${streamId}-tool`, name: toolName, arguments: {}, status: 'pending' },
  })
  beforeEach(() => {
    fixture.pathname = '/chat/p/c'
    fixture.panes.clear()
    fixture.activeStreams = [run('new', 'Foreground prompt'), run('old', 'Original background prompt')]
    fixture.chat.streaming.byId = { new: { provider: 'openaichatgpt' }, old: { provider: 'claudecode' } }
    fixture.chat.toolPermissionRequestsByStream = { new: [request('new')], old: [request('old', 'Edit')] }
  })

  it('morphs for a waiting run, even when a different execution of its fork belongs to Chat', () => {
    fixture.panes.set(Symbol(), { visitKey: fixture.visitKey, streamId: 'new' })
    const html = render()
    expect(html).toContain('data-agent-permission="old"')
    expect(html).not.toContain('Foreground prompt')
    expect(html.indexOf('Original background prompt')).toBeLessThan(html.indexOf('Permission requested'))
    expect(html).toContain('1 pending permission')
    expect(html).toContain('>Auto<')
  })

  it('defers to both mounted panes and ignores registrations from an exiting route', () => {
    fixture.panes.set(Symbol(), { visitKey: fixture.visitKey, streamId: 'new' })
    fixture.panes.set(Symbol(), { visitKey: fixture.visitKey, streamId: 'old' })
    expect(render()).not.toContain('data-agent-permission')
    fixture.visitKey = 'new visit'
    const html = render()
    expect(html).toContain('data-agent-permission="old"')
    expect(html).toContain('2 pending permissions')
    expect(html).toContain('Next permission, 1 of 2')
  })

  it('leaves out an unverified parent and does not infer Claude from another run', () => {
    fixture.panes.set(Symbol(), { visitKey: fixture.visitKey, streamId: 'old' })
    fixture.activeStreams = [run('new', 'A nearby but unrelated message', { parentMessageId: 'other-user' }), fixture.activeStreams[1]]
    const html = render()
    expect(html).toContain('Example chat')
    expect(html).not.toContain('A nearby but unrelated message')
    expect(html).not.toContain('>Auto<')
  })

  it('returns to the idle pill after the requests are removed', () => {
    fixture.chat.toolPermissionRequestsByStream = {}
    const html = render()
    expect(html).not.toContain('data-agent-permission')
    expect(html).toContain('>agents<')
  })

  it('does not duplicate approval controls in the detached window', () => {
    expect(renderToStaticMarkup(<RunningAgentsFloatingButton presentation='window' />)).not.toContain('pending permission')
  })
})
