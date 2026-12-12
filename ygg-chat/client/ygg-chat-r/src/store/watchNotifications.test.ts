import '../features/chats/__testSupport__/localStorageShim'
import { expect, it, vi } from 'vitest'
import type { WatchCompletionEvent } from '../../../../shared/watchEvents'
import { store } from './store'

const jobs = vi.hoisted(() => ({
  onWatchCompletion: vi.fn<(listener: (event: WatchCompletionEvent) => void) => void>(),
}))
vi.mock('../services/ToolJobManager', () => ({ toolJobManager: jobs }))

const event: WatchCompletionEvent = {
  handle: 'watch', state: 'triggered', kind: 'file_changed', conversationId: 'chat',
  lineageId: 'branch', messageId: 'origin', projectId: null, completedAt: '2026-10-01T12:00:00Z',
}

it('only notifies for ordinary watchers, not subagent or bridge results and failures', () => {
  const deliver = jobs.onWatchCompletion.mock.calls[0][0]
  for (const kind of ['subagent', 'claude_bridge'] as const) {
    deliver({ ...event, handle: kind, kind })
    deliver({ ...event, handle: `${kind}-error`, kind, state: 'error', delivery: 'failed' })
  }
  expect(store.getState().ui.notifications).toEqual([])
  deliver(event)
  expect(store.getState().ui.notifications).toMatchObject([{ kind: 'watch_completed', title: 'Watch triggered' }])
})
