import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { AgentsMonitorGrid } from '../src/components/RunningAgentsFloatingButton/AgentsMonitorGrid'
import { createEmptyStreamState } from '../src/features/chats/streamHelpers'
import type { AgentRunPreviewState } from '../src/features/chats/agentRunPreviewSlice'
import { getAgentForkKey, type AgentStreamListItem } from '../src/hooks/useRunningAgentStreams'
import type { AgentPermission } from '../src/components/RunningAgentsFloatingButton/AgentPermissionPanel'

import runningAgentsUiReducer from '../src/features/ui/runningAgentsUiSlice'

const previews: AgentRunPreviewState = { byStreamId: {}, latestByFork: {} }
const streams = Array.from({ length: 120 }, (_, index): AgentStreamListItem => {
  const streamId = `run-${index}`
  const stream = { ...createEmptyStreamState('branch'), active: true, conversationId: 'chat',
    createdAt: new Date(Date.UTC(2026, 9, 10, 0, 0, 120 - index)).toISOString(),
    lineage: { lineageId: `fork-${index}`, lineageIdConfirmed: true }, buffer: `Transcript ${streamId}` }
  previews.byStreamId[streamId] = { streamId, stream, entries: [{ key: streamId, stream }],
    turn: 0, liveKey: streamId, partial: false, completedAt: null, projectId: null, conversationTitle: 'Fixture' }
  return { streamId, streamType: 'branch', conversationId: 'chat', projectId: null, conversationTitle: `Chat ${index}`,
    lineageId: `fork-${index}`, lineageIdConfirmed: true, anchorMessageId: null, hasError: false,
    createdAt: stream.createdAt, status: 'active', triggerUserMessageId: null, currentBranchAnchorMessageId: null,
    branchAnchorMessageId: null, liveMessageId: null, streamingMessageId: null, lastCompletedMessageId: null,
    finalMessageId: null, messageId: null, originMessageId: null, rootMessageId: null, parentMessageId: null,
    parentMessageText: null, activityKind: 'text', activityLabel: 'Writing', completedAt: null, displayName: streamId }
})
const foreground = { composition: { input: { content: 'Foreground draft' }, imageDrafts: ['foreground-image'] },
  conversation: { currentConversationId: 'foreground', currentPath: ['foreground-head'] }, messageQueues: {}, streaming: { byId: {} } }
const store = configureStore({ reducer: (state = { agentRunPreviews: previews,
  runningAgentsUi: runningAgentsUiReducer(undefined, { type: 'init' }), chat: foreground }, action) => {
  state = { ...state, runningAgentsUi: runningAgentsUiReducer(state.runningAgentsUi, action) }
  if (action.type !== 'fixture/update') return state
  const streamId = action.payload as string
  const run = state.agentRunPreviews.byStreamId[streamId]
  const stream = { ...run.stream, buffer: `${run.stream.buffer}!` }
  return { ...state, agentRunPreviews: { ...state.agentRunPreviews, byStreamId: { ...state.agentRunPreviews.byStreamId,
    [streamId]: { ...run, stream, entries: [{ key: streamId, stream }] } } } }
} })
const history: AgentStreamListItem[] = []
let toggle: () => void
let refresh: () => void
let showPermission: (open: boolean) => void
const waiting = streams[0]
const permissionsByFork = new Map<string, AgentPermission[]>([[getAgentForkKey(waiting), [{
  stream: { ...waiting, triggerUserMessageId: 'prompt', parentMessageId: 'prompt', parentMessageText: 'Fixture start prompt' },
  decision: { kind: 'permission', streamId: waiting.streamId, toolCallId: 'fixture-call', request: {
    toolCall: { id: 'fixture-call', name: 'read_file', arguments: { path: 'example.txt' }, status: 'pending' },
  } },
}]]])
function Fixture() {
  const [open, setOpen] = useState(true)
  const [items, setItems] = useState(streams)
  const [permission, setPermission] = useState(false)
  showPermission = setPermission
  toggle = () => setOpen(value => !value)
  refresh = () => setItems(previous => [...previous])
  return <Provider store={store}><div style={{ width: 1100, height: 600, display: 'flex', flexDirection: 'column' }}>
    {open && <AgentsMonitorGrid activeStreams={items} streamHistory={history} grouped={false}
      permissionsByFork={permission ? permissionsByFork : undefined} onOpenFork={() => {}} onOpenChat={() => {}} />}
  </div></Provider>
}
const root = createRoot(document.getElementById('root')!)
flushSync(() => root.render(<StrictMode><Fixture /></StrictMode>))
const wait = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms))
const check = (condition: unknown, message: string) => { if (!condition) throw new Error(message) }
const transcripts = () => document.querySelectorAll('[data-fixture-message]')
const scroller = () => document.querySelector('[aria-label="Agent forks"] > div') as HTMLElement

;(window as any).__runAgentsGridSmoke = async () => {
  const results: string[] = []
  await wait(250)
  check(document.querySelectorAll('[aria-label^="Preview Chat"]').length === 120, 'All card headers must remain accessible')
  check(transcripts().length > 0 && transcripts().length <= 9, `Expected bounded initial transcript mounts, got ${transcripts().length}`)
  check(document.body.textContent?.includes('Transcript run-0'), 'First transcript must load')
  check(!document.body.textContent?.includes('Transcript run-119'), 'Offscreen transcript mounted eagerly')
  results.push(`120 forks: only ${transcripts().length} initial transcripts mounted`)

  const first = document.querySelector('[data-fixture-message]')
  const initialRenders = (window as any).__messageRenders
  flushSync(() => refresh())
  await wait()
  check((window as any).__messageRenders === initialRenders, 'Parent metadata rerender rebuilt unchanged transcripts')
  flushSync(() => store.dispatch({ type: 'fixture/update', payload: 'run-119' }))
  await wait()
  check((window as any).__messageRenders === initialRenders, 'Unrelated update rerendered visible transcripts')
  check(document.querySelector('[data-fixture-message]') === first, 'Unrelated update remounted the first transcript')
  flushSync(() => store.dispatch({ type: 'fixture/update', payload: 'run-0' }))
  await wait()
  check(document.body.textContent?.includes('Transcript run-0!'), 'Visible stream update was lost')
  results.push('Offscreen stream updates do not rerender visible transcripts; visible updates still render')

  const transcript = document.querySelector('[aria-label$="transcript"]') as HTMLElement
  transcript.scrollTop = 150
  transcript.dispatchEvent(new Event('scroll'))
  transcript.focus()
  await wait()
  check(document.activeElement === transcript, `Fixture failed to focus transcript: ${document.activeElement?.outerHTML.slice(0, 200)}`)
  scroller().scrollTop = scroller().scrollHeight
  await wait(250)
  check(document.activeElement === transcript, `Focused transcript was unmounted when scrolled away: connected=${transcript.isConnected}, active=${document.activeElement?.outerHTML.slice(0, 180)}`)
  transcript.blur()
  await wait(250)
  check(document.body.textContent?.includes('Transcript run-119!'), 'Scrolling did not mount the updated last transcript')
  check(!document.body.textContent?.includes('Transcript run-0!'), 'Scrolled-away transcript stayed mounted')
  check(transcripts().length <= 9, 'Mounted transcripts grew with visited rows')
  scroller().scrollTop = 0
  await wait(250)
  check(document.body.textContent?.includes('Transcript run-0!'), 'Scrolling back did not restore retained transcript')
  check((document.querySelector('[aria-label$="transcript"]') as HTMLElement).scrollTop === 150, 'Reading position was lost on remount')
  check(document.body.textContent?.includes('Jump to latest'), 'Paused auto-follow was lost on remount')
  results.push('Focused offscreen transcript stays mounted; paused reading position survives unmount/remount')
  results.push('Scroll to the end and back keeps transcript mounts bounded and retained output intact')

  const shell = scroller().parentElement!.parentElement!
  shell.style.width = '500px'
  await wait(250)
  check(document.querySelectorAll('[role="separator"]').length === 0, 'Narrow grid must become single-column')
  check(document.body.textContent?.includes('Transcript run-0!'), 'Responsive resize lost visible transcript')
  results.push('Responsive column change remeasures visibility')

  flushSync(() => toggle())
  check(transcripts().length === 0, 'Collapse did not release transcript mounts')
  flushSync(() => toggle())
  await wait(250)
  check(document.body.textContent?.includes('Transcript run-0!'), 'Reopen lost retained output')
  check(transcripts().length <= 9, 'Reopen eagerly mounted all transcripts')
  results.push('StrictMode collapse/reopen defers transcripts again')

  const input = () => document.querySelector('textarea') as HTMLTextAreaElement
  const type = (value: string) => {
    const textarea = input()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }
  type('Card follow-up')
  await wait()
  input().focus()
  await wait()
  const queueButton = () => Array.from(input().parentElement!.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Queue')!
  check(!input().className.includes('ring-'), 'Textarea still draws a focus ring')
  check(queueButton().classList.contains('bg-black/10'), 'Focused input did not highlight Queue')
  input().blur()
  await wait()
  check(!queueButton().classList.contains('bg-black/10'), 'Queue highlight remained after input blur')
  input().focus()
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
  await wait()
  check(!(window as any).__followUpSubmissions?.length, 'IME Enter submitted the draft')
  flushSync(() => toggle())
  flushSync(() => toggle())
  await wait()
  check(input().value === 'Card follow-up', 'Pill remount lost card draft')
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await wait()
  check((window as any).__followUpSubmissions?.length === 1, 'Enter did not submit exactly once')
  check(input().value === '', 'Acknowledged card draft was not cleared')
  check(store.getState().chat === foreground, 'Card submission changed the foreground composer or path')
  const submitted = (window as any).__followUpSubmissions[0]
  check(submitted.conversationId === 'chat' && submitted.streamId === 'run-0' && submitted.updatePath === false &&
    submitted.includeGlobalComposerContext === false, 'Card targeted foreground/global context')
  type('Preserve on rejection')
  await wait()
  ;(window as any).__followUpFailure = true
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await wait()
  check(input().value === 'Preserve on rejection', 'Rejection discarded text')
  check(document.body.textContent?.includes('Run unavailable'), 'Rejection was not surfaced')
  results.push('Card draft survives remount; IME is safe; accepted/rejected follow-ups preserve foreground state')

  flushSync(() => showPermission(true))
  const panel = document.querySelector('[data-agent-permission="run-0"]')!
  const button = Array.from(panel.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Allow Once')!
  check(panel.textContent?.includes('Fixture start prompt') && Boolean(button), 'Expanded card lost the run prompt or approval action')
  check(getComputedStyle(button).color === 'rgb(38, 38, 38)', 'Light theme approval foreground is incorrect')
  document.documentElement.classList.add('dark')
  flushSync(() => refresh())
  check(getComputedStyle(button).color === 'rgb(245, 245, 245)', 'Dark theme approval foreground is incorrect')
  button.click()
  await wait()
  const answers = (window as any).__permissionAnswers
  check(answers?.length === 1 && answers[0].streamId === 'run-0' && answers[0].toolCallId === 'fixture-call' &&
    answers[0].kind === 'permission' && answers[0].allowed === true, 'Card did not send the exact displayed approval')
  flushSync(() => showPermission(false))
  check(!document.querySelector('[data-agent-permission]') && input().value === 'Preserve on rejection', 'Permission handoff lost the card draft')
  results.push('Expanded approval shows its initiating prompt, uses light/dark text, and answers the exact run/call without losing a draft')
  return results
}
