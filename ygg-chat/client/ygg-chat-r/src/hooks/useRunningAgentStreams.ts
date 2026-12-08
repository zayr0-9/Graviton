import { buildLocalApiUrl } from '../utils/api'
import { isHostClient } from '../platform/clientCapabilities'
import { createEmptyStreamState } from '../features/chats/streamHelpers'
import { MAX_FINISHED_AGENT_FORKS, type AgentRunPreview } from '../features/chats/agentRunPreviewSlice'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message, OperationMode, StreamEvent, StreamLifecycleStatus, StreamState } from '../features/chats/chatTypes'
import type { Conversation } from '../features/conversations/conversationTypes'
import { useAppSelector } from './redux'
import { useHostAgentRunSync } from './useHostAgentRunSync'
import type { ResearchNoteItem } from './useQueries'
import { isHeimdallScaffoldingMessage } from '../components/Heimdall/heimdallNodeVisibility'

export type AgentStreamActivityKind = StreamEvent['type'] | 'idle'

export type AgentParentPreview = {
  messageId: string | null
  text: string | null
}

export type AgentStreamListItem = {
  streamId: string
  streamType: string
  lineageId: string | null
  lineageIdConfirmed: boolean
  conversationId: string | null
  projectId: string | null
  conversationTitle: string | null
  anchorMessageId: string | null
  hasError: boolean
  createdAt: string
  status: StreamLifecycleStatus
  triggerUserMessageId: string | null
  currentBranchAnchorMessageId: string | null
  branchAnchorMessageId: string | null
  liveMessageId: string | null
  streamingMessageId: string | null
  lastCompletedMessageId: string | null
  finalMessageId: string | null
  messageId: string | null
  originMessageId: string | null
  rootMessageId: string | null
  parentMessageId: string | null
  parentMessageText: string | null
  activityKind: AgentStreamActivityKind
  activityLabel: string
  completedAt: string | null
  displayName: string
  /** Chat/Agent mode the run executes in; unknown for runs that predate the `started` field. */
  operationMode?: OperationMode | null
}

export type AgentForkGroup = {
  key: string
  displayName: string
  lineageId: string | null
  activeStreams: AgentStreamListItem[]
  completedStreams: AgentStreamListItem[]
  representative: AgentStreamListItem
  hasError: boolean
}

/** Fork key for a confirmed conversation lineage; matches getAgentForkKey for its runs. */
export const getLineageForkKey = (conversationId: string, lineageId: string): string =>
  JSON.stringify(['fork', conversationId, lineageId])

export const getAgentForkKey = (stream: AgentStreamListItem): string =>
  stream.conversationId && stream.lineageId && stream.lineageIdConfirmed
    ? getLineageForkKey(stream.conversationId, stream.lineageId)
    : JSON.stringify(['run', stream.streamId])

type ViewedAgentTranscript = {
  conversationId: string
  path: readonly string[]
  previews: Readonly<Record<string, Pick<AgentRunPreview, 'entries'>>>
}

/**
 * Hide the fork currently open in Chat by confirmed identity (or by its live run).
 * Also hide finished fork cards whose retained runs are already on Chat's path,
 * even if they were created on another lineage. A shared fork point is not enough.
 */
export const excludeViewedAgentFork = (
  activeStreams: AgentStreamListItem[],
  streamHistory: AgentStreamListItem[],
  viewedStreamId: string | null,
  viewedForkKey: string | null = null,
  viewedTranscript: ViewedAgentTranscript | null = null
): { activeStreams: AgentStreamListItem[]; streamHistory: AgentStreamListItem[] } => {
  const hiddenKeys = new Set<string>()
  if (viewedForkKey) hiddenKeys.add(viewedForkKey)
  const viewed = viewedStreamId == null ? undefined : activeStreams.find(stream => stream.streamId === viewedStreamId)
  if (viewed) hiddenKeys.add(getAgentForkKey(viewed))
  const path = viewedTranscript?.path.length ? new Set(viewedTranscript.path) : null
  if (hiddenKeys.size === 0 && !path) return { activeStreams, streamHistory }
  const activeKeys = path ? new Set(activeStreams.map(getAgentForkKey)) : null
  const keep = (stream: AgentStreamListItem) => !hiddenKeys.has(getAgentForkKey(stream))
  const alreadyShown = (stream: AgentStreamListItem) => {
    if (!viewedTranscript || !path || stream.conversationId !== viewedTranscript.conversationId ||
      stream.status !== 'completed' || stream.hasError || (stream.streamType !== 'primary' && stream.streamType !== 'branch')) return false
    if ((stream.finalMessageId && !path.has(stream.finalMessageId)) ||
      (stream.triggerUserMessageId && !path.has(stream.triggerUserMessageId))) return false
    const entries = viewedTranscript.previews[stream.streamId]?.entries
    if (!entries) return false
    let hasPrompt = false
    let hasResponse = false
    for (const { message, stream: tail } of entries) {
      if (!message) {
        if (tail && (tail.buffer || tail.thinkingBuffer || tail.events.length)) return false
        continue
      }
      if (!path.has(String(message.id))) return false
      if (message.role === 'user' && !isHeimdallScaffoldingMessage(message)) hasPrompt = true
      if (message.role === 'assistant') hasResponse = true
    }
    return hasPrompt && hasResponse
  }
  // Keep the whole card if it represents live work or any run not shown in Chat.
  const coveredByKey = new Map<string, boolean>()
  if (path) {
    for (const stream of streamHistory) {
      const key = getAgentForkKey(stream)
      if (hiddenKeys.has(key) || activeKeys?.has(key) || coveredByKey.get(key) === false) continue
      coveredByKey.set(key, alreadyShown(stream))
    }
  }
  const nextActive = activeStreams.filter(keep)
  const nextHistory = streamHistory.filter(stream => {
    const key = getAgentForkKey(stream)
    return !hiddenKeys.has(key) && coveredByKey.get(key) !== true
  })
  return {
    activeStreams: nextActive.length === activeStreams.length ? activeStreams : nextActive,
    streamHistory: nextHistory.length === streamHistory.length ? streamHistory : nextHistory,
  }
}

/** Reconcile late terminal metadata without losing snapshots of pruned runs. */
export const refreshAgentStreamHistory = (
  history: AgentStreamListItem[],
  streamsById: Record<string, StreamState>,
  buildItem: (streamId: string, stream: StreamState, completedAt: string | null, index: number) => AgentStreamListItem
): AgentStreamListItem[] => {
  let changed = false
  const next = history.map((item, index) => {
    const stream = streamsById[item.streamId]
    if (!stream || stream.active) return item
    const refreshed = buildItem(item.streamId, stream, item.completedAt, index)
    if ((Object.keys(item) as Array<keyof AgentStreamListItem>).every(key => item[key] === refreshed[key])) return item
    changed = true
    return refreshed
  })
  return changed ? next : history
}

/**
 * Keep completed runs of active forks, plus every run of the newest `maxFinishedForks`
 * finished forks. Finished forks are ordered by their newest-started run, matching
 * buildAgentForkGroups. `history` must be sorted newest-started first.
 */
export const limitFinishedAgentHistory = (
  history: readonly AgentStreamListItem[],
  activeStreams: readonly AgentStreamListItem[],
  maxFinishedForks: number
): AgentStreamListItem[] => {
  const activeForks = new Set(activeStreams.map(getAgentForkKey))
  const keptFinished = new Set<string>()
  return history.filter(stream => {
    const key = getAgentForkKey(stream)
    if (activeForks.has(key) || keptFinished.has(key)) return true
    if (keptFinished.size >= maxFinishedForks) return false
    keptFinished.add(key)
    return true
  })
}

/** Presentation only: execution, cancellation and replay remain stream-scoped. */
export const buildAgentForkGroups = (
  activeStreams: readonly AgentStreamListItem[],
  streamHistory: readonly AgentStreamListItem[]
): { activeForks: AgentForkGroup[]; historyForks: AgentForkGroup[] } => {
  const groups = new Map<string, AgentForkGroup>()
  const activeIds = new Set(activeStreams.map(stream => stream.streamId))
  const add = (stream: AgentStreamListItem, active: boolean) => {
    const key = getAgentForkKey(stream)
    let group = groups.get(key)
    if (!group) {
      const lineageId = stream.lineageIdConfirmed && stream.conversationId ? stream.lineageId : null
      group = {
        key,
        displayName: lineageId ? `fork ${lineageId.slice(0, 3)}` : 'run · fork unresolved',
        lineageId,
        activeStreams: [],
        completedStreams: [],
        representative: stream,
        hasError: false,
      }
      groups.set(key, group)
    }
    ;(active ? group.activeStreams : group.completedStreams).push(stream)
  }
  activeStreams.forEach(stream => add(stream, true))
  streamHistory.forEach(stream => {
    if (!activeIds.has(stream.streamId)) add(stream, false)
  })

  const newestFirst = (a: AgentStreamListItem, b: AgentStreamListItem) =>
    b.createdAt.localeCompare(a.createdAt) || a.streamId.localeCompare(b.streamId)
  for (const group of groups.values()) {
    group.activeStreams.sort(newestFirst)
    group.completedStreams.sort(newestFirst)
    // Navigation/preview/status must describe live work, not an older completed run.
    group.representative = group.activeStreams[0] ?? group.completedStreams[0]
    group.hasError = group.activeStreams.length > 0
      ? group.activeStreams.some(stream => stream.hasError)
      : group.representative.hasError
  }
  const ordered = [...groups.values()].sort((a, b) => newestFirst(a.representative, b.representative))
  return {
    activeForks: ordered.filter(group => group.activeStreams.length > 0),
    historyForks: ordered.filter(group => group.activeStreams.length === 0),
  }
}

export const summarizeAgentStreamId = (value: string | null | undefined): string => {
  if (!value) return '—'
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value
}

export const buildAgentConversationLookup = (
  allConversations: readonly Conversation[],
  scopedConversations: readonly Conversation[]
): Map<string, Conversation> => {
  const map = new Map<string, Conversation>()

  for (const conversation of allConversations) {
    map.set(String(conversation.id), conversation)
  }

  // Current route data can contain a title edit that has not reached the global
  // query cache yet, so it deliberately wins over the all-conversations list.
  for (const conversation of scopedConversations) {
    map.set(String(conversation.id), conversation)
  }

  return map
}

export const getAgentActivityBadgeClasses = (kind: AgentStreamActivityKind): string => {
  const baseClasses = 'rounded-full px-2 py-0.5 font-medium'
  if (kind === 'tool_call' || kind === 'tool_result') {
    return `${baseClasses} bg-violet-100/80 dark:bg-violet-500/15 text-violet-700 dark:text-violet-200`
  }
  if (kind === 'reasoning') {
    return `${baseClasses} bg-sky-100/80 dark:bg-sky-500/15 text-sky-700 dark:text-sky-200`
  }
  if (kind === 'text') {
    return `${baseClasses} bg-emerald-100/80 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-200`
  }
  if (kind === 'image') {
    return `${baseClasses} bg-fuchsia-100/80 dark:bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-200`
  }
  return `${baseClasses} bg-neutral-100 dark:bg-neutral-800/70 text-neutral-600 dark:text-neutral-300`
}

const getStreamActivity = (stream: StreamState): { activityKind: AgentStreamActivityKind; activityLabel: string } => {
  if (Array.isArray(stream.events) && stream.events.length > 0) {
    for (let index = stream.events.length - 1; index >= 0; index -= 1) {
      const event = stream.events[index]
      if (!event) continue

      if (event.type === 'tool_call') {
        const toolName = event.toolCall?.name || stream.toolCalls[stream.toolCalls.length - 1]?.name || 'tool'
        return {
          activityKind: 'tool_call',
          activityLabel: `tool: ${toolName}`,
        }
      }

      if (event.type === 'tool_result') {
        const matchingTool = stream.toolCalls.find(toolCall => toolCall.id === event.toolResult?.tool_use_id)
        return {
          activityKind: 'tool_result',
          activityLabel: matchingTool?.name ? `result: ${matchingTool.name}` : 'tool result',
        }
      }

      if (event.type === 'reasoning') return { activityKind: 'reasoning', activityLabel: 'reasoning' }
      if (event.type === 'text') return { activityKind: 'text', activityLabel: 'text' }
      if (event.type === 'image') return { activityKind: 'image', activityLabel: 'image' }
    }
  }

  if (stream.toolCalls.length > 0) {
    const latestTool = stream.toolCalls[stream.toolCalls.length - 1]
    return {
      activityKind: 'tool_call',
      activityLabel: `tool: ${latestTool?.name || 'tool'}`,
    }
  }

  if (stream.thinkingBuffer.trim().length > 0) return { activityKind: 'reasoning', activityLabel: 'reasoning' }
  if (stream.buffer.trim().length > 0) return { activityKind: 'text', activityLabel: 'text' }

  return { activityKind: 'idle', activityLabel: 'starting' }
}

const normalizeMessagePreview = (message: Message | null | undefined): string | null => {
  if (!message) return null
  const rawContent =
    message.content ||
    message.content_plain_text ||
    (message as any).plain_text_content ||
    (Array.isArray(message.content_blocks)
      ? message.content_blocks
          .map(block => ('content' in block && typeof block.content === 'string' ? block.content : ''))
          .filter(Boolean)
          .join(' ')
      : '')
  const preview = String(rawContent || '').trim()
  return preview.length > 0 ? preview : null
}

export const retainAgentParentPreview = (
  current: AgentParentPreview,
  cached: AgentParentPreview | undefined
): AgentParentPreview => (current.text ? current : cached ?? current)

const resolveParentMessage = (messagesById: Map<string, Message>, stream: StreamState): Message | null => {
  const explicitTriggerMessage = stream.triggerUserMessageId
    ? messagesById.get(String(stream.triggerUserMessageId))
    : null
  if (explicitTriggerMessage?.role === 'user' && !isHeimdallScaffoldingMessage(explicitTriggerMessage)) return explicitTriggerMessage

  const candidateIds = [
    stream.triggerUserMessageId,
    stream.lineage.originMessageId,
    stream.currentBranchAnchorMessageId,
    stream.branchAnchorMessageId,
    stream.liveMessageId,
    stream.streamingMessageId,
    stream.lastCompletedMessageId,
    stream.finalMessageId,
    stream.messageId,
    stream.lineage.rootMessageId,
  ]

  const visitedIds = new Set<string>()

  for (const candidateId of candidateIds) {
    if (!candidateId) continue
    let current: Message | null | undefined = messagesById.get(String(candidateId))

    while (current) {
      const currentId = String(current.id)
      if (visitedIds.has(currentId)) break
      visitedIds.add(currentId)

      if (current.role === 'user' && !isHeimdallScaffoldingMessage(current)) return current
      current = current.parent_id ? messagesById.get(String(current.parent_id)) : null
    }
  }

  return null
}

export function useRunningAgentStreams(notes: ResearchNoteItem[] = [], allConversations: Conversation[] = [], showFinished = true) {
  const scopedConversations = useAppSelector(state => state.conversations.items)
  const streamingRoot = useAppSelector(state => state.chat.streaming)
  const messages = useAppSelector(state => state.chat.conversation.messages)
  const retainedPreviews = useAppSelector(state => state.agentRunPreviews.byStreamId)
  const [streamHistory, setStreamHistory] = useState<AgentStreamListItem[]>([])
  const [hostRuns, setHostRuns] = useState<Array<{ streamId: string; conversationId: string; lineageId: string | null; parentId: string | null; createdAt: string }>>([])
  useEffect(() => {
    if (!isHostClient) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const response = await fetch(await buildLocalApiUrl('/host/runs'), { signal: controller.signal, cache: 'no-store' })
        if (response.ok) { const data = await response.json(); if (!controller.signal.aborted) setHostRuns(data.runs ?? []) }
      } catch { /* Retain last summaries while disconnected; no execution side effects. */ }
      finally { if (!controller.signal.aborted) timer = setTimeout(poll, 2000) }
    }
    void poll()
    return () => { controller.abort(); if (timer) clearTimeout(timer) }
  }, [])
  const previousActiveStreamIdsRef = useRef<Set<string>>(new Set())
  const parentPreviewByStreamIdRef = useRef<Map<string, AgentParentPreview>>(new Map())

  const notesByConversationId = useMemo(() => {
    const map = new Map<string, ResearchNoteItem>()
    for (const note of notes) {
      map.set(String(note.id), note)
    }
    return map
  }, [notes])

  const conversationsById = useMemo(
    () => buildAgentConversationLookup(allConversations, scopedConversations),
    [allConversations, scopedConversations]
  )

  const messagesById = useMemo(() => {
    const map = new Map<string, Message>()
    for (const message of messages) {
      map.set(String(message.id), message)
    }
    return map
  }, [messages])

  const buildAgentStreamListItem = useCallback(
    (streamId: string, stream: StreamState, completedAt: string | null = null, displayIndex = 0): AgentStreamListItem => {
      const streamConversationId = stream.conversationId ? String(stream.conversationId) : null
      const convo = streamConversationId ? conversationsById.get(streamConversationId) : null
      const note = streamConversationId ? notesByConversationId.get(streamConversationId) : null
      const anchorMessageId =
        stream.liveMessageId ||
        stream.streamingMessageId ||
        stream.currentBranchAnchorMessageId ||
        stream.lastCompletedMessageId ||
        stream.finalMessageId ||
        stream.messageId ||
        stream.triggerUserMessageId ||
        stream.lineage.originMessageId ||
        stream.lineage.rootMessageId ||
        null
      const { activityKind, activityLabel } = getStreamActivity(stream)
      const preview = retainedPreviews[streamId]
      const triggerId = stream.triggerUserMessageId
      const retainedTrigger = triggerId ? preview?.entries.find(({ message }) =>
        message?.role === 'user' && String(message.id) === String(triggerId) && !isHeimdallScaffoldingMessage(message))?.message : null
      const parentMessage = retainedTrigger ?? resolveParentMessage(messagesById, stream) ??
        preview?.entries.find(entry => entry.message?.role === 'user' && !isHeimdallScaffoldingMessage(entry.message))?.message ?? null
      const parentPreview = retainAgentParentPreview(
        {
          messageId: parentMessage?.id ? String(parentMessage.id) : null,
          text: normalizeMessagePreview(parentMessage),
        },
        parentPreviewByStreamIdRef.current.get(streamId)
      )

      return {
        streamId,
        streamType: stream.streamType,
        lineageId: stream.lineage.lineageId ? String(stream.lineage.lineageId) : null,
        lineageIdConfirmed: stream.lineage.lineageIdConfirmed === true,
        conversationId: streamConversationId,
        projectId: convo?.project_id ? String(convo.project_id) : note?.project_id ? String(note.project_id) : preview?.projectId ?? null,
        conversationTitle: convo?.title || note?.title || preview?.conversationTitle || (streamConversationId ? `Conversation ${streamConversationId}` : null),
        anchorMessageId: anchorMessageId ? String(anchorMessageId) : null,
        hasError: Boolean(stream.error),
        createdAt: stream.createdAt,
        status: stream.status,
        triggerUserMessageId: stream.triggerUserMessageId ? String(stream.triggerUserMessageId) : null,
        currentBranchAnchorMessageId: stream.currentBranchAnchorMessageId ? String(stream.currentBranchAnchorMessageId) : null,
        branchAnchorMessageId: stream.branchAnchorMessageId ? String(stream.branchAnchorMessageId) : null,
        liveMessageId: stream.liveMessageId ? String(stream.liveMessageId) : null,
        streamingMessageId: stream.streamingMessageId ? String(stream.streamingMessageId) : null,
        lastCompletedMessageId: stream.lastCompletedMessageId ? String(stream.lastCompletedMessageId) : null,
        finalMessageId: stream.finalMessageId ? String(stream.finalMessageId) : null,
        messageId: stream.messageId ? String(stream.messageId) : null,
        originMessageId: stream.lineage.originMessageId ? String(stream.lineage.originMessageId) : null,
        rootMessageId: stream.lineage.rootMessageId ? String(stream.lineage.rootMessageId) : null,
        parentMessageId: parentPreview.messageId,
        parentMessageText: parentPreview.text,
        operationMode: stream.operationMode ?? null,
        activityKind,
        activityLabel,
        completedAt,
        displayName: `agent-${displayIndex + 1}`,
      }
    },
    [conversationsById, messagesById, notesByConversationId, retainedPreviews]
  )

  const activeStreams = useMemo(() => {
    const streams: Array<{ streamId: string; stream: StreamState }> = []

    for (const streamId of streamingRoot.activeIds) {
      const stream = streamingRoot.byId[streamId]
      if (!stream || !stream.active) continue
      streams.push({ streamId, stream })
    }

    for (const run of hostRuns) {
      if (streams.some(entry => entry.streamId === run.streamId)) continue
      streams.push({ streamId: run.streamId, stream: { ...createEmptyStreamState('branch', {
        lineageId: run.lineageId ?? undefined, lineageIdConfirmed: Boolean(run.lineageId), rootMessageId: run.parentId ?? undefined,
      }), conversationId: run.conversationId, active: true, status: 'active', createdAt: run.createdAt } })
    }
    return streams
      .sort((a, b) => b.stream.createdAt.localeCompare(a.stream.createdAt))
      .map((entry, index) => buildAgentStreamListItem(entry.streamId, entry.stream, null, index))
  }, [buildAgentStreamListItem, streamingRoot.activeIds, streamingRoot.byId, hostRuns])

  const liveForkKeys = useMemo(() => new Set(activeStreams.map(getAgentForkKey)), [activeStreams])
  useHostAgentRunSync(hostRuns, liveForkKeys, showFinished)

  useEffect(() => {
    for (const stream of activeStreams) {
      if (!stream.parentMessageText) continue
      parentPreviewByStreamIdRef.current.set(stream.streamId, {
        messageId: stream.parentMessageId,
        text: stream.parentMessageText,
      })
    }
  }, [activeStreams])

  useEffect(() => {
    const currentActiveIds = new Set<string>()

    for (const streamId of streamingRoot.activeIds) {
      const stream = streamingRoot.byId[streamId]
      if (stream?.active) {
        currentActiveIds.add(streamId)
      }
    }

    const completedItems: AgentStreamListItem[] = []

    previousActiveStreamIdsRef.current.forEach(streamId => {
      if (currentActiveIds.has(streamId)) return
      const stream = streamingRoot.byId[streamId]
      if (!stream) return
      completedItems.push(buildAgentStreamListItem(streamId, stream, new Date().toISOString(), completedItems.length))
    })

    setStreamHistory(previous => {
      const incomingById = new Map(completedItems.map(item => [item.streamId, item]))
      const merged = [...previous.filter(item => !incomingById.has(item.streamId)), ...completedItems]
      const retained = completedItems.length > 0
        ? merged
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 40)
            .map((item, index) => ({ ...item, displayName: `agent-${index + 1}` }))
        : previous
      return refreshAgentStreamHistory(retained, streamingRoot.byId, buildAgentStreamListItem)
    })

    previousActiveStreamIdsRef.current = currentActiveIds
  }, [buildAgentStreamListItem, streamingRoot.activeIds, streamingRoot.byId, hostRuns])

  const visibleHistory = useMemo(() => {
    const byId = new Map(streamHistory.map(item => [item.streamId, item]))
    for (const run of Object.values(retainedPreviews)) {
      if (!run.stream.active) byId.set(run.streamId, buildAgentStreamListItem(run.streamId, run.stream, run.completedAt))
    }
    const sorted = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.streamId.localeCompare(b.streamId))
    return limitFinishedAgentHistory(sorted, activeStreams, MAX_FINISHED_AGENT_FORKS)
  }, [streamHistory, retainedPreviews, buildAgentStreamListItem, activeStreams])

  return {
    activeStreams,
    streamHistory: visibleHistory,
    buildAgentStreamListItem,
    streamingRoot,
  }
}
