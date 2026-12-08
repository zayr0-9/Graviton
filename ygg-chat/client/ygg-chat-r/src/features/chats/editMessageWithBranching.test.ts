import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
  })
})
vi.mock('./mainChatClient', async importOriginal => ({
  ...await importOriginal<typeof import('./mainChatClient')>(),
  runServerChatLoop: vi.fn(),
}))
vi.mock('./streamRunTracking', () => ({
  createStreamingRun: vi.fn().mockResolvedValue(undefined),
  finishStreamingRun: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../helpers/longTermMemorySettingsStorage', () => ({ loadLongTermMemoryContextEnabled: () => false }))

import type { RootState } from '../../store/store'
import type { Message } from './chatTypes'
import chatReducer, { chatSliceActions } from './chatSlice'
import { resolveBranchToolApproval } from './branchToolApproval'
import { branchModelKey } from './branchModelSelection'
import { editMessageWithBranching, readServerLoopRejection, respondToOperationModeUpgrade, respondToToolPermission, respondToToolPermissionAndEnableAll, sendMessage, sendMessageToBranch } from './chatActions'
import { prepareImageFiles } from './imagePreparation'
import { runServerChatLoop } from './mainChatClient'
import { createStreamingRun, finishStreamingRun } from './streamRunTracking'
import { localApi } from '../../utils/api'
import { chatSelectionRequested } from './chatSelection'
import * as inflightStreams from './inflightStreams'
import { projectServerEvent, type ServerStreamEvent } from './sseProjection'

const message = (id: string | number, parent: string | number | null = null): Message => ({
  id,
  conversation_id: 'c1',
  role: 'user',
  content: 'Original prompt',
  parent_id: parent,
  children_ids: [],
  created_at: '2026-09-18T00:00:00Z',
  partial: false,
  artifacts: [],
} as Message)

const setup = (live: Message[], cached: Message[]) => {
  const initial = chatReducer(undefined, { type: '@@init' })
  let chat = chatReducer({
    ...initial,
    conversation: { ...initial.conversation, currentConversationId: 'c1', messages: live, currentPath: live.map(m => m.id) },
    providerState: { ...initial.providerState, currentProvider: 'lmstudio' },
  }, chatSliceActions.sendingStarted({ streamId: 'branch-A', conversationId: 'c1' }))
  chat = chatReducer(chat, chatSliceActions.streamChunkReceived({
    streamId: 'branch-A',
    chunk: { type: 'chunk', part: 'tool_call', toolCall: { id: 'tool-1', name: 'read_file', input: { path: 'file.ts' } } },
  }))
  const state = {
    chat,
    ideContext: { selectedFilesForChat: [], workspace: null },
    projects: { selectedProject: null },
    conversations: { items: [{ id: 'c1' }], systemPrompt: null, convContext: null },
  } as unknown as RootState
  const queryClient = new QueryClient()
  queryClient.setQueryData(['conversations', 'c1', 'messages'], { messages: cached, tree: null })
  const actions: any[] = []
  const dispatch: any = (action: any) => {
    if (typeof action === 'function') return action(dispatch, () => ({ ...state }), { queryClient, auth: { userId: 'user' } })
    actions.push(action)
    state.chat = chatReducer(state.chat, action)
    return action
  }
  const fork = (id: string = 'u1') => editMessageWithBranching({
    conversationId: 'c1', originalMessageId: id, newContent: 'Forked prompt', modelOverride: 'test-model', streamId: 'branch-B', think: false,
  })(dispatch, () => ({ ...state }), { queryClient, auth: { userId: 'user' } })
  return { state, actions, fork, queryClient, dispatch }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(runServerChatLoop).mockResolvedValue({ messageId: null, userMessage: null, providerError: false })
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('editMessageWithBranching live source resolution', () => {
  it.each(['send', 'branch', 'edit'] as const)('%s waits for new image preparation before snapshotting and preserves it until accepted', async operation => {
    vi.useRealTimers()
    const { dispatch, state } = setup([message('u1')], [])
    let reader: any
    vi.stubGlobal('FileReader', class {
      result = 'data:image/png;base64,aQ=='
      onload?: () => void
      readAsDataURL() { reader = this }
    })
    let save!: (value: any) => void
    const saved = { attachments: [{ id: 'prepared', file_path: '/image.png', sha256: 'hash' }] }
    vi.spyOn(localApi, 'post').mockImplementationOnce(() => new Promise(resolve => { save = resolve }))
      .mockResolvedValue(saved)
    const target = operation === 'send' ? { kind: 'composer' as const } : { kind: 'branch' as const, messageId: 'u1' }
    const preparing = dispatch(prepareImageFiles([{ name: 'a.png', type: 'image/png', size: 1 } as File], target))
    const common = { conversationId: 'c1', think: false, streamId: `image-${operation}` }
    const running = dispatch(operation === 'send'
      ? sendMessage({ ...common, parent: 'u1', repeatNum: 1, input: { content: 'inspect', modelOverride: 'test' } })
      : operation === 'branch'
        ? sendMessageToBranch({ ...common, parentId: 'u1', content: 'inspect', modelOverride: 'test' })
        : editMessageWithBranching({ ...common, originalMessageId: 'u1', newContent: 'inspect', modelOverride: 'test' }))
    expect(runServerChatLoop).not.toHaveBeenCalled()
    reader.onload()
    await vi.waitFor(() => expect(save).toBeTypeOf('function'))
    expect(runServerChatLoop).not.toHaveBeenCalled()
    vi.mocked(runServerChatLoop).mockImplementation(async (params, deps) => {
      expect(params.request.attachmentsBase64).toEqual([expect.objectContaining({ attachmentId: 'prepared', dataUrl: reader.result })])
      expect(state.chat.composition.imageDrafts).toHaveLength(1)
      deps.onUserMessagePersisted?.()
      expect(state.chat.composition.imageDrafts).toEqual([])
      return { messageId: null, userMessage: null, providerError: false }
    })
    save(saved)
    await preparing
    expect((await running).meta.requestStatus).toBe('fulfilled')
  })
  it.each([null, 'older'])('forks a persisted live message with parent %s while A runs tools and the nonempty cache is stale', async parent => {
    const older = message('older')
    const source = message('u1', parent)
    const { fork, state, queryClient } = setup([older, source], [older])
    const branchABefore = state.chat.streaming.byId['branch-A']
    const result = await fork()

    expect(result.type).toBe(editMessageWithBranching.fulfilled.type)
    expect(runServerChatLoop).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'edit', streamId: 'branch-B', path: '/conversations/c1/messages/u1/edit-branch',
      request: expect.objectContaining({ parentId: parent }),
    }), expect.anything())
    expect(state.chat.streaming.byId['branch-A']).toEqual(branchABefore)
    expect(state.chat.streaming.byId['branch-A'].active).toBe(true)
    expect(state.chat.conversation.messages).toContainEqual(source)
    expect(queryClient.getQueryData(['conversations', 'c1', 'messages'])).toEqual({ messages: [older], tree: null })
  })

  it('uses the live parent rather than a stale cached source and matches mixed ID representations', async () => {
    const { fork } = setup([message(42, 'live-parent')], [message('42', 'stale-parent')])
    expect((await fork('42')).type).toBe(editMessageWithBranching.fulfilled.type)
    expect(runServerChatLoop).toHaveBeenCalledWith(expect.objectContaining({
      path: '/conversations/c1/messages/42/edit-branch',
      request: expect.objectContaining({ parentId: 'live-parent' }),
    }), expect.anything())
  })

  it('preserves cache-hydrated image attachments while resolving the source from Redux', async () => {
    const source = message('u1')
    const dataUrl = 'data:image/png;base64,aW1hZ2U='
    const post = vi.spyOn(localApi, 'post').mockResolvedValue({
      attachments: [{ id: 'attachment', file_path: '/image.png', sha256: 'hash', mime_type: 'image/png', size_bytes: 5 }],
    })
    const { fork } = setup([source], [{ ...source, artifacts: [dataUrl] }])
    expect((await fork()).type).toBe(editMessageWithBranching.fulfilled.type)
    expect(post).toHaveBeenCalled()
    expect(runServerChatLoop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userMessageArtifacts: [dataUrl] }))
  })

  it('sends new branch images and consumes only the original draft on acknowledgement', async () => {
    const { fork, dispatch, state } = setup([message('u1')], [])
    const draft = { dataUrl: 'data:image/png;base64,aQ==', name: 'a.png', type: 'image/png', size: 1 }
    const target = { kind: 'branch', messageId: 'u1' } as const
    dispatch(chatSliceActions.imageDraftsAppended({ target, drafts: [draft] }))
    vi.spyOn(localApi, 'post').mockResolvedValue({ attachments: [{ id: 'a', file_path: '/a.png', sha256: 'hash' }] })
    vi.mocked(runServerChatLoop).mockImplementation(async (params, deps) => {
      expect(params.request.attachmentsBase64).toEqual([expect.objectContaining({ attachmentId: 'a', dataUrl: draft.dataUrl })])
      expect(state.chat.composition.imageDrafts).toHaveLength(1)
      dispatch(chatSliceActions.imageDraftRemoved({ target, index: 0 }))
      dispatch(chatSliceActions.imageDraftsAppended({ target, drafts: [{ ...draft }] }))
      deps.onUserMessagePersisted?.()
      expect(state.chat.composition.imageDrafts).toHaveLength(1)
      return { messageId: null, userMessage: null, providerError: false }
    })
    expect((await fork()).type).toBe(editMessageWithBranching.fulfilled.type)
  })

  it('does not consume a newer conversation draft when an old branch is acknowledged', async () => {
    const { fork, dispatch, state } = setup([message('u1')], [])
    const draft = { dataUrl: 'data:image/png;base64,aQ==', name: 'a.png', type: 'image/png', size: 1 }
    const target = { kind: 'branch', messageId: 'u1' } as const
    dispatch(chatSliceActions.imageDraftsAppended({ target, drafts: [draft] }))
    vi.spyOn(localApi, 'post').mockResolvedValue({ attachments: [{ id: 'a', file_path: '/a.png', sha256: 'hash' }] })
    vi.mocked(runServerChatLoop).mockImplementation(async (_params, deps) => {
      dispatch(chatSliceActions.conversationSet('c2'))
      dispatch(chatSliceActions.imageDraftsAppended({ target, drafts: [draft] }))
      deps.onUserMessagePersisted?.()
      expect(state.chat.composition.imageDrafts).toHaveLength(1)
      return { messageId: null, userMessage: null, providerError: false }
    })
    expect((await fork()).type).toBe(editMessageWithBranching.fulfilled.type)
  })

  it('does not resurrect a deleted source from a stale cache or start a stream for a missing message', async () => {
    const { fork, actions, state } = setup([message('older')], [message('older'), message('u1')])
    const result = await fork()
    const failure = readServerLoopRejection(result.payload)
    expect(result.type).toBe(editMessageWithBranching.rejected.type)
    expect(failure?.envelope?.code).toBe('internal_error')
    expect(failure?.envelope?.detail).toContain('Message not found for branch/edit: u1')
    expect(failure?.surfaced).toBe(true)
    expect(createStreamingRun).not.toHaveBeenCalled()
    expect(finishStreamingRun).not.toHaveBeenCalled()
    expect(runServerChatLoop).not.toHaveBeenCalled()
    expect(actions.some(a => a.type === chatSliceActions.sendingStarted.type)).toBe(false)
    expect(state.chat.streaming.byId['branch-A'].active).toBe(true)
  })

  it('rejects source rows belonging to another conversation', async () => {
    const wrongConversation = { ...message('u1'), conversation_id: 'c2' }
    const { fork } = setup([wrongConversation], [wrongConversation])
    expect((await fork()).type).toBe(editMessageWithBranching.rejected.type)
    expect(runServerChatLoop).not.toHaveBeenCalled()
  })

  it('classifies branch setup errors as preflight failures, not interrupted replies', async () => {
    const { fork, queryClient } = setup([message('u1')], [])
    vi.spyOn(queryClient, 'getQueryData').mockImplementation(key => {
      if (key[0] === 'models') throw new TypeError('Invalid model configuration')
      return undefined
    })
    const result = await fork()
    expect(readServerLoopRejection(result.payload)?.envelope?.code).toBe('internal_error')
    expect(runServerChatLoop).not.toHaveBeenCalled()
  })

  it('still classifies untagged failures after starting the server reader as stream interruptions', async () => {
    vi.mocked(runServerChatLoop).mockRejectedValue(new Error('reader closed'))
    const { fork } = setup([message('u1')], [])
    const result = await fork()
    expect(readServerLoopRejection(result.payload)?.envelope?.code).toBe('stream_interrupted')
  })
})

describe('branch-scoped Full Access and Ultracode requests', () => {
  it('sends Full Access only on the selected lineage, not on a parallel sibling or an explicit historical fork', async () => {
    const { dispatch, state } = setup([message('root'), { ...message('a', 'root'), lineage_id: 'a' }, { ...message('b', 'root'), lineage_id: 'b' }], [])
    dispatch(chatSliceActions.lineageSelected({ conversationId: 'c1', lineageId: 'a', path: ['root', 'a'], focus: 'a' }))
    dispatch(chatSliceActions.branchFullAccessSelected(true))
    const send = (parent: string, branchPath: string[], lineageId?: string, isBranch = false) => dispatch(sendMessage({
      conversationId: 'c1', parent, branchPath, lineageId, isBranch, repeatNum: 1, think: false,
      input: { content: 'inspect', modelOverride: 'test' },
    }))
    await send('a', ['root', 'a'], 'a')
    await send('b', ['root', 'b'], 'b')
    await send('root', ['root', 'a'], 'a', true)
    await send('b', ['root', 'b'])
    await send('b', ['root', 'b'], 'a')
    const requests = vi.mocked(runServerChatLoop).mock.calls.map(([params]) => params.request)
    expect(requests[0]).toMatchObject({ lineageId: 'a', fullAccess: true, fullAccessNotificationId: expect.any(String) })
    expect(requests[1]).toMatchObject({ lineageId: 'b', fullAccess: false })
    expect(requests[2]).toMatchObject({ parentId: 'root', isBranch: true, fullAccess: false })
    expect(requests[3]).toMatchObject({ parentId: 'b', fullAccess: false })
    expect(requests[4]).toMatchObject({ parentId: 'b', fullAccess: false })
    expect(state.chat.conversation.currentLineageId).toBe('a')
  })

  it.each(['lmstudio', 'Claude Code'])('captures %s editor choices before closing the editor', async provider => {
    const { dispatch, state, fork } = setup([message('u1')], [])
    state.chat = { ...state.chat, providerState: { ...state.chat.providerState, currentProvider: provider } }
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchEditMessageSelected('u1'))
    if (provider === 'Claude Code') dispatch(chatSliceActions.claudeUltracodeSet(true))
    else dispatch(chatSliceActions.branchFullAccessSelected(true))
    const pending = fork()
    dispatch(chatSliceActions.editingBranchSet(false))
    expect((await pending).meta.requestStatus).toBe('fulfilled')
    const { request, fullAccessSourceKey } = vi.mocked(runServerChatLoop).mock.calls[0][0]
    if (provider === 'Claude Code') expect(request).toMatchObject({ claudeUltracode: true, fullAccess: false })
    else {
      expect(request).toMatchObject({ fullAccess: true, fullAccessNotificationId: expect.any(String) })
      expect(fullAccessSourceKey).toBeNull()
    }
    expect(state.chat.composition.branchEditModes).toBeUndefined()
    expect(state.chat.branchFullAccessChoices).toEqual({})
  })
})

describe('branch-scoped Fast mode requests', () => {
  it.each([true, false])('captures isolated edit mode choices (Fast: %s) before the editor closes', async enabled => {
    const { dispatch, state } = setup([{ ...message('u1'), meta: { fastMode: !enabled } }], [])
    state.chat = { ...state.chat, providerState: { ...state.chat.providerState, currentProvider: 'OpenAI (ChatGPT)' } }
    const sourceDrafts = state.chat.branchFastModeDrafts
    const sourceModeDrafts = state.chat.operationModeDrafts
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchFastModeSelected(enabled))
    dispatch(chatSliceActions.branchEditOperationModeSelected('execute'))
    expect(state.chat.branchFastModeDrafts).toEqual(sourceDrafts)
    expect(state.chat.operationModeDrafts).toEqual(sourceModeDrafts)
    const pending = dispatch(editMessageWithBranching({
      conversationId: 'c1', originalMessageId: 'u1', newContent: 'hello',
      modelOverride: 'test', think: false, streamId: 'edit-modes',
    }))
    dispatch(chatSliceActions.editingBranchSet(false))
    expect(state.chat.composition.branchEditModes).toBeUndefined()
    expect((await pending).meta.requestStatus).toBe('fulfilled')
    const request = vi.mocked(runServerChatLoop).mock.calls[0][0].request
    expect(request.serviceTier).toBe(enabled ? 'priority' : undefined)
    expect(request.operationMode).toBe('execute')
    expect(state.chat.branchFastModeDrafts).toEqual(sourceDrafts)
    expect(state.chat.operationModeDrafts).toEqual(sourceModeDrafts)
  })

  it('discards cancelled edit choices without persisting them or reusing them on reopen', () => {
    const { dispatch, state } = setup([message('u1')], [])
    const sourceDrafts = state.chat.branchFastModeDrafts
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchFastModeSelected(true))
    dispatch(chatSliceActions.branchEditOperationModeSelected('execute'))
    dispatch(chatSliceActions.editingBranchSet(false))
    expect(state.chat.branchFastModeDrafts).toEqual(sourceDrafts)
    expect(state.chat.composition.branchEditModes).toBeUndefined()
    dispatch(chatSliceActions.editingBranchSet(true))
    expect(state.chat.composition.branchEditModes).toBeUndefined()
  })
  it.each(['send', 'branch', 'edit'] as const)('%s uses the branch choice for priority and standard requests', async operation => {
    for (const enabled of [true, false]) {
      vi.mocked(runServerChatLoop).mockClear()
      const source = { ...message('u1'), meta: { fastMode: enabled } }
      const { dispatch, state } = setup([source], [])
      state.chat = { ...state.chat, providerState: { ...state.chat.providerState, currentProvider: 'OpenAI (ChatGPT)' } }
      const common = { conversationId: 'c1', think: false, streamId: `fast-${operation}-${enabled}`, serviceTier: 'priority' as const }
      const result = await dispatch(operation === 'send'
        ? sendMessage({ ...common, parent: 'u1', repeatNum: 1, input: { content: 'hello', modelOverride: 'test' } })
        : operation === 'branch'
          ? sendMessageToBranch({ ...common, parentId: 'u1', content: 'hello', modelOverride: 'test' })
          : editMessageWithBranching({ ...common, originalMessageId: 'u1', newContent: 'hello', modelOverride: 'test' }))
      expect(result.meta.requestStatus).toBe('fulfilled')
      const request = vi.mocked(runServerChatLoop).mock.calls[0][0].request
      expect(request.serviceTier).toBe(enabled ? 'priority' : undefined)
    }
  })

  it.each(['send', 'branch', 'edit'] as const)('%s uses explicit pane path and lineage rather than the primary draft', async operation => {
    const { dispatch, state } = setup([
      { ...message('u1'), meta: { fastMode: true } },
      { ...message('parallel', 'u1'), meta: { fastMode: false } },
    ], [])
    state.chat = { ...state.chat, providerState: { ...state.chat.providerState, currentProvider: 'OpenAI (ChatGPT)' } }
    state.chat = { ...state.chat, conversation: { ...state.chat.conversation, currentLineageId: 'primary' } }
    state.chat = { ...state.chat, branchFastModeDrafts: { '["c1","lineage:primary"]': true } }
    const common = {
      conversationId: 'c1', think: false, streamId: 'parallel-run', lineageId: null,
      branchPath: ['u1', 'parallel'],
    }
    const result = await dispatch(operation === 'send'
      ? sendMessage({ ...common, parent: 'parallel', input: { content: 'hello', modelOverride: 'test' },
        repeatNum: 1, streamType: 'branch', updatePath: false })
      : operation === 'branch'
        ? sendMessageToBranch({ ...common, parentId: 'parallel', content: 'hello', modelOverride: 'test' })
        : editMessageWithBranching({ ...common, originalMessageId: 'parallel', newContent: 'hello', modelOverride: 'test' }))
    expect(result.meta.requestStatus).toBe('fulfilled')
    expect(vi.mocked(runServerChatLoop).mock.calls[0][0].request.serviceTier).toBeUndefined()
  })

  it('persists a reducer toggle under the stable lineage and restores an explicit off choice', () => {
    const { dispatch, state } = setup([message('u1')], [])
    state.chat = { ...state.chat, conversation: { ...state.chat.conversation, currentLineageId: 'primary' } }
    dispatch(chatSliceActions.branchFastModeSelected(true))
    dispatch(chatSliceActions.branchFastModeSelected(false))
    expect(state.chat.branchFastModeDrafts).toEqual({ '["c1","lineage:primary"]': false })
  })
})

describe('branch-scoped reasoning requests', () => {
  it.each(['send', 'edit'] as const)('%s forwards the caller-chosen level and falls back to the branch level', async operation => {
    for (const [requested, expected] of [['low', 'low'], [undefined, 'xhigh']] as const) {
      vi.mocked(runServerChatLoop).mockClear()
      const { dispatch } = setup([{ ...message('u1'), meta: { reasoningLevel: 'xhigh' } }], [])
      const common = { conversationId: 'c1', think: true, reasoningConfig: { effort: 'low' as const },
        reasoningLevel: requested, streamId: `reasoning-${operation}-${expected}` }
      const result = await dispatch(operation === 'send'
        ? sendMessage({ ...common, parent: 'u1', repeatNum: 1, input: { content: 'hello', modelOverride: 'test' } })
        : editMessageWithBranching({ ...common, originalMessageId: 'u1', newContent: 'hello', modelOverride: 'test' }))
      expect(result.meta.requestStatus).toBe('fulfilled')
      const request = vi.mocked(runServerChatLoop).mock.calls[0][0].request
      expect(request.reasoningLevel).toBe(expected)
      // Edit-branch used to drop the effort entirely, running at the provider default.
      expect(request).toMatchObject({ think: true, reasoningConfig: { effort: 'low' } })
    }
  })

  it('edit omits the effort when thinking is off', async () => {
    const { dispatch } = setup([message('u1')], [])
    await dispatch(editMessageWithBranching({ conversationId: 'c1', originalMessageId: 'u1', newContent: 'hello',
      modelOverride: 'test', think: false, reasoningConfig: { effort: 'high' }, reasoningLevel: 'off', streamId: 'edit-off' }))
    const request = vi.mocked(runServerChatLoop).mock.calls[0][0].request
    expect(request.think).toBe(false)
    expect(request.reasoningConfig).toBeUndefined()
    expect(request.reasoningLevel).toBe('off')
  })

  it('captures an isolated edit-session choice without changing the source branch drafts', async () => {
    const { dispatch, state } = setup([{ ...message('u1'), meta: { reasoningLevel: 'xhigh' } }], [])
    const sourceDrafts = state.chat.branchReasoningDrafts
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchReasoningSelected('low'))
    expect(state.chat.branchReasoningDrafts).toEqual(sourceDrafts)
    const pending = dispatch(editMessageWithBranching({ conversationId: 'c1', originalMessageId: 'u1', newContent: 'hello',
      modelOverride: 'test', think: true, streamId: 'edit-reasoning' }))
    dispatch(chatSliceActions.editingBranchSet(false))
    expect(state.chat.composition.branchEditModes).toBeUndefined()
    expect((await pending).meta.requestStatus).toBe('fulfilled')
    expect(vi.mocked(runServerChatLoop).mock.calls[0][0].request.reasoningLevel).toBe('low')
    expect(state.chat.branchReasoningDrafts).toEqual(sourceDrafts)
  })

  it('persists a reducer choice under the stable lineage and keeps an explicit off', () => {
    const { dispatch, state } = setup([message('u1')], [])
    state.chat = { ...state.chat, conversation: { ...state.chat.conversation, currentLineageId: 'primary' } }
    dispatch(chatSliceActions.branchReasoningSelected('high'))
    dispatch(chatSliceActions.branchReasoningSelected('off'))
    expect(state.chat.branchReasoningDrafts).toEqual({ '["c1","lineage:primary"]': 'off' })
  })
})

it('forwards explicit Explain child intent through sendMessage without reparenting the selected message', async () => {
  const h = setup([message('old'), message('head', 'old')], [])
  await sendMessage({ conversationId: 'c1', input: { content: 'Explain selected text' }, parent: 'old',
    isBranch: true, repeatNum: 1, think: false, streamId: 'explain' })(h.dispatch, () => h.state,
    { queryClient: h.queryClient, auth: { userId: 'user' } })
  expect(vi.mocked(runServerChatLoop)).toHaveBeenCalledWith(expect.objectContaining({
    operation: 'send', request: expect.objectContaining({ parentId: 'old', isBranch: true, content: 'Explain selected text' }),
  }), expect.anything())
})

it.each([true, false])('rebases a stale parent only for ordinary continuation (isBranch=%s)', async isBranch => {
  const before = { ...message('before'), role: 'assistant' as const }
  const instruction = { ...message('instruction', before.id), meta: { kind: 'compaction_instruction' } }
  const summary = { ...message('summary', instruction.id), role: 'assistant' as const,
    meta: { kind: 'compaction_summary', state: 'committed' } }
  const restored = { ...message('restored', summary.id), meta: { kind: 'context_injection' } }
  const h = setup([before, instruction, summary, restored], [])
  const result = await h.dispatch(sendMessage({ conversationId: 'c1', input: { content: 'continue' }, parent: before.id,
    isBranch, repeatNum: 1, think: false, streamId: 'summary-fork' }))

  expect(result.meta.requestStatus).toBe('fulfilled')
  const { operation, request } = vi.mocked(runServerChatLoop).mock.calls[0][0]
  expect(operation).toBe('send')
  expect(request.parentId).toBe(isBranch ? before.id : summary.id)
  if (isBranch) expect(request.isBranch).toBe(true)
  else expect(request).not.toHaveProperty('isBranch')
})

it('uses the pre-summary provider for Explain selection after a Claude handoff', async () => {
  const source = { ...message('source'), meta: { modelSelection: { provider: 'OpenAI (ChatGPT)', model: 'gpt-test' } } }
  const selected = { ...message('selected', source.id), role: 'assistant' as const }
  const summary = { ...message('summary', selected.id), role: 'assistant' as const,
    meta: { kind: 'compaction_summary', state: 'committed' } }
  const handoff = { ...message('handoff', summary.id), meta: { executionHandoff: { summaryMessageId: summary.id },
    modelSelection: { provider: 'Claude Code', model: 'claude-sonnet-5-5' } } }
  const h = setup([source, selected, summary, handoff], [])
  h.state.chat = { ...h.state.chat,
    conversation: { ...h.state.chat.conversation, currentLineageId: 'post-summary' },
    providerState: { ...h.state.chat.providerState, currentProvider: 'Claude Code',
      providers: [{ name: 'Claude Code' }, { name: 'OpenAI (ChatGPT)' }] as any },
    branchModelDrafts: { [branchModelKey('c1', 'lineage:post-summary')]: { provider: 'Claude Code', model: 'claude-sonnet-5-5' } },
  }
  await h.dispatch(sendMessage({ conversationId: 'c1', input: { content: 'Explain selected text' }, parent: selected.id,
    isBranch: true, repeatNum: 1, think: false, streamId: 'explain-before-handoff' }))

  expect(vi.mocked(runServerChatLoop).mock.calls[0][0].request).toMatchObject({
    parentId: selected.id, lineageId: 'post-summary', isBranch: true, provider: 'openai(chatgpt)', modelName: 'gpt-test',
  })
})

describe('first-prompt provider edit isolation', () => {
  it.each([
    ['claudecode', 'claude-sonnet-5-5', 'OpenRouter', 'other-model', 'openrouter'],
    ['openrouter', 'other-model', 'Claude Code', 'claude-sonnet-5-5', 'claudecode'],
  ])('captures %s → %s in the edit request without changing source drafts', async (sourceProvider, sourceModel, provider, model, wireProvider) => {
    const source = { ...message('u1'), meta: { modelSelection: { provider: sourceProvider, model: sourceModel } } }
    const { dispatch, state } = setup([source], [])
    state.chat = { ...state.chat, providerState: { ...state.chat.providerState,
      currentProvider: sourceProvider === 'claudecode' ? 'Claude Code' : 'OpenRouter',
      providers: [{ name: 'Claude Code' }, { name: 'OpenRouter' }] as any } }
    const sourceDrafts = state.chat.branchModelDrafts
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchEditMessageSelected('u1'))
    dispatch(chatSliceActions.branchModelSelected({ provider, model }))
    expect(state.chat.branchModelDrafts).toEqual(sourceDrafts)
    const pending = dispatch(editMessageWithBranching({ conversationId: 'c1', originalMessageId: 'u1',
      newContent: 'fresh prompt', think: false, streamId: 'fresh-branch' }))
    dispatch(chatSliceActions.editingBranchSet(false))
    expect((await pending).meta.requestStatus).toBe('fulfilled')
    expect(vi.mocked(runServerChatLoop).mock.calls[0][0].request).toMatchObject({ provider: wireProvider, modelName: model })
    expect(state.chat.branchModelDrafts).toEqual(sourceDrafts)
    expect(state.chat.composition.branchEditModelSelection).toBeUndefined()
    expect(state.chat.providerState.currentProvider).not.toBe(provider)
  })
  it('discards a cancelled provider choice and does not reuse it on reopen', () => {
    const { dispatch, state } = setup([message('u1')], [])
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchEditMessageSelected('u1'))
    dispatch(chatSliceActions.branchModelSelected({ provider: 'Claude Code', model: 'claude-sonnet-5-5' }))
    dispatch(chatSliceActions.editingBranchSet(false))
    dispatch(chatSliceActions.editingBranchSet(true))
    dispatch(chatSliceActions.branchEditMessageSelected('u1'))
    expect(state.chat.composition.branchEditModelSelection).toBeUndefined()
    expect(state.chat.branchModelDrafts).toEqual({})
  })
})

it.each(['conversation', 'selection', 'clear'] as const)('drops an unsent provider edit on %s navigation', kind => {
  const { dispatch, state } = setup([message('u1')], [])
  dispatch(chatSliceActions.editingBranchSet(true))
  dispatch(chatSliceActions.branchEditMessageSelected('u1'))
  dispatch(chatSliceActions.branchModelSelected({ provider: 'Claude Code', model: 'claude-sonnet-5-5' }))
  if (kind === 'conversation') dispatch(chatSliceActions.conversationSet('c2'))
  else if (kind === 'clear') dispatch(chatSliceActions.conversationCleared())
  else dispatch(chatSelectionRequested({ requestId: 'nav', target: { kind: 'message', conversationId: 'c1', messageId: 'u1' }, source: 'heimdall' }))
  expect(state.chat.composition.editingBranch).toBe(false)
  expect(state.chat.composition.branchEditMessageId).toBeUndefined()
  expect(state.chat.composition.branchEditModelSelection).toBeUndefined()
  expect(state.chat.branchModelDrafts).toEqual({})
})

it.each(['Claude Code', 'OpenRouter'])('uses clean root optimistic/reconnect anchors when switching to %s from launch scaffolding', async provider => {
  const context = { ...message('context'), meta: { kind: 'context_injection' } }
  const source = { ...message('u1', 'context'), meta: { modelSelection: {
    provider: provider === 'Claude Code' ? 'openrouter' : 'claudecode', model: 'old-model',
  } } }
  const { dispatch, state, actions } = setup([context, source], [])
  state.chat = { ...state.chat, providerState: { ...state.chat.providerState,
    providers: [{ name: 'Claude Code' }, { name: 'OpenRouter' }] as any } }
  const inflight = vi.spyOn(inflightStreams, 'addInflightStream')
  dispatch(chatSliceActions.editingBranchSet(true))
  dispatch(chatSliceActions.branchEditMessageSelected('u1'))
  dispatch(chatSliceActions.branchModelSelected({ provider, model: 'new-model' }))
  const result = await dispatch(editMessageWithBranching({ conversationId: 'c1', originalMessageId: 'u1',
    newContent: 'clean fork', think: false, streamId: 'clean-fork' }))
  expect(result.meta.requestStatus).toBe('fulfilled')
  expect(actions.find(action => action.type === chatSliceActions.sendingStarted.type && action.payload.streamId === 'clean-fork')?.payload.lineage.rootMessageId).toBeNull()
  expect(inflight).toHaveBeenCalledWith(expect.objectContaining({ streamId: 'clean-fork', parentMessageId: null }))
  expect(vi.mocked(runServerChatLoop).mock.calls[0][0].request.parentId).toBeNull()
})

it('branches after a committed summary instead of editing it or importing the source identity', async () => {
  const summary = { ...message('summary', 'u1'), role: 'assistant', content: 'Portable state', meta: { kind: 'compaction_summary', state: 'committed' } } as Message
  const source = { ...message('u1'), meta: { modelSelection: { provider: 'claudecode', model: 'claude-opus-5-5' } } }
  const f = setup([source, summary], [])
  f.dispatch(chatSliceActions.editingBranchSet(true))
  f.dispatch(chatSliceActions.branchEditMessageSelected('summary'))
  f.dispatch(chatSliceActions.branchModelSelected({ provider: 'lmstudio', model: 'test-model' }))
  await f.fork('summary')
  expect(vi.mocked(runServerChatLoop).mock.calls[0][0]).toMatchObject({ operation: 'branch',
    path: expect.stringContaining('/summary/branch'), request: { parentId: 'summary', provider: 'lmstudio' } })
})

it.each([false, true])('normal composer hands off to Claude after summary with restored tail=%s', async restoredTail => {
  const source = { ...message('u1'), meta: { modelSelection: { provider: 'openrouter', model: 'old-model' } } }
  const summary = { ...message('summary', 'u1'), role: 'assistant', content: 'Portable state',
    meta: { kind: 'compaction_summary', state: 'committed' } } as Message
  const tail = [
    { ...message('context', 'summary'), meta: { kind: 'context_injection' } },
    { ...message('mode', 'context'), meta: { kind: 'operation_mode_change' } },
  ]
  const h = setup([source, summary, ...(restoredTail ? tail : [])], [])
  h.state.chat = { ...h.state.chat, conversation: { ...h.state.chat.conversation, currentLineageId: 'source' },
    providerState: { ...h.state.chat.providerState, providers: [{ name: 'Claude Code' }, { name: 'OpenRouter' }] as any } }
  h.dispatch(chatSliceActions.branchModelSelected({ provider: 'Claude Code', model: 'claude-sonnet-5-5' }))
  vi.mocked(runServerChatLoop).mockImplementationOnce(async (params, deps) => {
    const user = { ...message('handoff', 'summary'), lineage_id: 'fresh-native',
      meta: { executionHandoff: { summaryMessageId: 'summary' }, modelSelection: { provider: 'claudecode', model: 'claude-sonnet-5-5' } } }
    const answer = { ...message('native-answer', 'handoff'), role: 'assistant', lineage_id: 'fresh-native' }
    const events = [
      { type: 'started', parentId: user.id, lineageId: 'fresh-native' },
      { type: 'user_message_persisted', message: user, lineageId: 'fresh-native' },
      { type: 'complete', message: answer, lineageId: 'fresh-native' },
    ]
    for (const event of events) for (const action of projectServerEvent(event as unknown as ServerStreamEvent,
      { streamId: params.streamId, conversationId: params.conversationId })) deps.dispatch(action)
    return { messageId: null, userMessage: user as Message, providerError: false }
  })
  const result = await h.dispatch(sendMessage({ conversationId: 'c1', parent: restoredTail ? 'mode' : 'summary',
    input: { content: 'continue with Claude' }, repeatNum: 1, think: false, streamId: 'summary-composer' }))
  expect(result.meta.requestStatus).toBe('fulfilled')
  expect(vi.mocked(runServerChatLoop).mock.calls[0][0]).toMatchObject({ operation: 'branch',
    path: '/conversations/c1/messages/summary/branch', request: { parentId: 'summary', lineageId: 'source',
      provider: 'claudecode', modelName: 'claude-sonnet-5-5', content: 'continue with Claude' } })
  expect(h.state.chat.conversation.currentLineageId).toBe('fresh-native')
  expect(h.state.chat.conversation.currentPath).toEqual(['u1', 'summary', 'handoff', 'native-answer'])
})

it('keeps a same-provider post-summary send as an ordinary continuation', async () => {
  const summary = { ...message('summary'), role: 'assistant', content: 'Portable state',
    meta: { kind: 'compaction_summary', state: 'committed', modelSelection: { provider: 'claudecode', model: 'claude-sonnet-5-5' } } } as Message
  const h = setup([summary], [])
  h.state.chat = { ...h.state.chat, providerState: { ...h.state.chat.providerState, providers: [{ name: 'Claude Code' }] as any } }
  const result = await h.dispatch(sendMessage({ conversationId: 'c1', parent: 'summary',
    input: { content: 'continue' }, repeatNum: 1, think: false, streamId: 'native-continue' }))
  expect(result.meta.requestStatus).toBe('fulfilled')
  expect(vi.mocked(runServerChatLoop).mock.calls[0][0]).toMatchObject({ operation: 'send',
    path: '/conversations/c1/messages', request: { parentId: 'summary', provider: 'claudecode' } })
})

describe('branch-scoped permission carryover', () => {
  it.each(['send', 'branch', 'edit'] as const)('%s scopes approval to its continuation or historical cut, not a global/latest-source flag', async operation => {
    const { dispatch, state } = setup([message('u1')], [])
    state.chat = { ...state.chat, toolAutoApprove: false,
      branchToolApprovalDrafts: { [branchModelKey('c1', 'lineage:owner')]: true } }
    const common = { conversationId: 'c1', think: false, streamId: `approval-${operation}`, lineageId: 'owner', branchPath: ['u1'] }
    await dispatch(operation === 'send'
      ? sendMessage({ ...common, parent: 'u1', repeatNum: 1, input: { content: 'next', modelOverride: 'test' } })
      : operation === 'branch'
        ? sendMessageToBranch({ ...common, parentId: 'u1', content: 'next', modelOverride: 'test' })
        : editMessageWithBranching({ ...common, originalMessageId: 'u1', newContent: 'next', modelOverride: 'test' }))
    expect(vi.mocked(runServerChatLoop).mock.calls.at(-1)?.[0].request.toolAutoApprove).toBe(operation === 'send')
    expect(state.chat.toolAutoApprove).toBe(false)
  })

  it.each([true, false])('Allow all ack success=%s changes only the original stream branch after navigation', async ok => {
    vi.useRealTimers()
    const { dispatch, state } = setup([message('u1')], [])
    state.chat = chatReducer(state.chat, chatSliceActions.streamLineageUpdated({ streamId: 'branch-A', lineageId: 'owner' }))
    state.chat = chatReducer(state.chat, chatSliceActions.toolPermissionRequested({ streamId: 'branch-A', toolCallId: 'native', toolCall: { id: 'native', name: 'Write', arguments: {}, status: 'pending' } as any }))
    state.chat = { ...state.chat, toolAutoApprove: false, branchToolApprovalDrafts: {} }
    let acknowledge!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve })))
    const pending = dispatch(respondToToolPermissionAndEnableAll({ streamId: 'branch-A', toolCallId: 'native' }))
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'))
    state.chat = { ...state.chat, conversation: { ...state.chat.conversation, currentLineageId: 'other', currentPath: [] } }
    acknowledge(new Response(JSON.stringify(ok ? { success: true } : { error: 'temporarily unavailable' }), { status: ok ? 200 : 503, headers: { 'Content-Type': 'application/json' } }))
    await pending
    expect(resolveBranchToolApproval(state.chat, ['u1'], 'c1', 'owner')).toBe(ok)
    expect(resolveBranchToolApproval(state.chat)).toBe(false)
    expect(state.chat.toolAutoApprove).toBe(false)
    if (ok) {
      // Return to the answering branch and send again without refreshing its tree.
      state.chat = { ...state.chat, conversation: { ...state.chat.conversation, currentLineageId: 'owner', currentPath: ['u1'] } }
      await dispatch(sendMessage({ conversationId: 'c1', parent: 'u1', repeatNum: 1, think: false,
        input: { content: 'message 2', modelOverride: 'test' }, streamId: 'second-run' }))
      expect(vi.mocked(runServerChatLoop).mock.calls.at(-1)?.[0].request.toolAutoApprove).toBe(true)
    }
  })
})

it('fences stale approval buttons by exact stream, tool call and phase', async () => {
  const { dispatch, state } = setup([message('u1')], [])
  const toolCall = { id: 't2', name: 'edit_file', arguments: {}, status: 'pending' as const }
  state.chat = chatReducer(state.chat, chatSliceActions.toolPermissionRequested({ streamId: 'branch-A', toolCallId: toolCall.id, toolCall }))
  const fetch = vi.fn(() => Promise.resolve(new Response('{"success":true}', { status: 200 })))
  vi.stubGlobal('fetch', fetch)
  const stale = { streamId: 'branch-A', toolCallId: 't1' }
  await dispatch(respondToToolPermission({ ...stale, kind: 'permission', allowed: true, auto: true }))
  await dispatch(respondToToolPermissionAndEnableAll(stale))
  await dispatch(respondToOperationModeUpgrade({ ...stale, toolCallId: toolCall.id, approved: false }))
  expect(fetch).not.toHaveBeenCalled()
  expect(state.chat.toolPermissionRequestsByStream['branch-A'].map(request => request.toolCallId)).toEqual(['t2'])
})

it('keeps a permission that follows a same-ID background mode upgrade before HTTP acknowledgement', async () => {
  vi.useRealTimers()
  const { dispatch, state } = setup([message('u1')], [])
  const target = { streamId: 'branch-A', toolCallId: 'same' }
  const request = { ...target, toolCall: { id: 'same', name: 'edit_file', arguments: {}, status: 'pending' as const } }
  state.chat = { ...state.chat, operationMode: 'plan' }
  state.chat = chatReducer(state.chat, chatSliceActions.operationModeUpgradeRequested(request))
  let acknowledge!: (response: Response) => void
  const fetch = vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve }))
  vi.stubGlobal('fetch', fetch)
  const result = dispatch(respondToOperationModeUpgrade({ ...target, approved: true }))
  await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'))
  state.chat = chatReducer(state.chat, chatSliceActions.decisionSettled(target))
  state.chat = chatReducer(state.chat, chatSliceActions.toolPermissionRequested(request))
  acknowledge(new Response('{"success":true}', { status: 200 }))
  await result
  expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    body: expect.stringContaining('"decision":"switch_to_execute"'),
  }))
  expect(state.chat.operationMode).toBe('plan')
  expect(state.chat.streaming.byId['branch-A'].operationMode).toBe('execute')
  expect(state.chat.toolPermissionRequestsByStream['branch-A'][0]?.toolCallId).toBe('same')
})

it('keeps a prompt open and returns a retry message if the answer did not reach the host', async () => {
  const { dispatch, state } = setup([message('u1')], [])
  const target = { streamId: 'branch-A', toolCallId: 'tc' }
  state.chat = chatReducer(state.chat, chatSliceActions.toolPermissionRequested({ ...target,
    toolCall: { id: 'tc', name: 'read_file', arguments: {}, status: 'pending' } }))
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 503 }))))
  await expect(dispatch(respondToToolPermission({ ...target, kind: 'permission', allowed: true })).then(result => result.payload))
    .resolves.toBe('Could not send your answer. Try again.')
  expect(state.chat.toolPermissionRequestsByStream['branch-A'][0]?.toolCallId).toBe('tc')
})
