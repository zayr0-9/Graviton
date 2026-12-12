import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAgentsHeader, usePermissionPanes } from '../ChatPane/QuietComposerLayout'
import { AgentPermissionPanel } from './AgentPermissionPanel'
import { useAgentPermissions } from './useAgentPermissions'
import { toolPermissionDecisionKey } from '../../features/chats/toolPermissionSelection'
import { useLocation } from 'react-router-dom'
import { useChatNavigate as useNavigate } from '../ChatSelection/ChatSelectionProvider'
import { getChatSelectionHref } from '../../features/chats/chatSelection'
import { selectCurrentConversationId, selectCurrentPath, selectCurrentViewStream } from '../../features/chats'
import type { Conversation } from '../../features/conversations/conversationTypes'
import type { BranchDebugData, BranchDebugRow } from '../../features/chats/branchDebug'
import { uiActions, type UiNotification } from '../../features/ui'
import { runningAgentsUiActions } from '../../features/ui/runningAgentsUiSlice'
import { useAppDispatch, useAppSelector } from '../../hooks/redux'
import {
  buildAgentForkGroups,
  excludeViewedAgentFork,
  getAgentActivityBadgeClasses,
  getAgentForkKey,
  getLineageForkKey,
  summarizeAgentStreamId,
  useRunningAgentStreams,
  type AgentStreamListItem,
} from '../../hooks/useRunningAgentStreams'
import { useConversationBranchDebugData, type ResearchNoteItem } from '../../hooks/useQueries'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'
import './agentsPillMotion.css'
import type { AgentPreviewScrollState } from './AgentRunPreview'
import { AgentForkCard, cardIconButtonClass, resolvePreviewFork } from './AgentForkCard'
import { ArrowLeft, Bot, X, Expand, ExternalLink, EyeOff, Layers } from 'lucide-react'
import { AgentsGridSettings, readAgentGridOrderMode, writeAgentGridOrderMode } from './AgentsGridSettings'
import { AgentsMonitorGrid, useAgentGridForks } from './AgentsMonitorGrid'
import { useAgentsPillResize } from './useAgentsPillResize'
import { getAgentNotificationPreview } from './agentNotificationTarget'
import { createEmptyStreamState } from '../../features/chats/streamHelpers'
import { canOpenAgentsWindow, openAgentsWindow, openInMainWindow } from '../../platform/agentsWindow'

interface RunningAgentsFloatingButtonProps {
  notes?: ResearchNoteItem[]
  allConversations?: Conversation[]
  className?: string
  onOpenApps?: () => void
  appsOpen?: boolean
  /**
   * `window`: the detached agents window. Always expanded and fills the viewport; no
   * resize handle, apps or pop-out button; Open chat goes to the main window.
   */
  presentation?: 'pill' | 'window'
}

const codexDevLogsEnabled =
  (typeof __YGG_CODEX_DEV_LOGS__ !== 'undefined' && __YGG_CODEX_DEV_LOGS__) ||
  (typeof window !== 'undefined' && Boolean(window.electronAPI?.dev?.codexDevLogsEnabled))

const getStreamHref = (stream: AgentStreamListItem): string | null => {
  if (!stream.conversationId) return null
  const destination = { conversationId: String(stream.conversationId), projectId: stream.projectId == null ? null : String(stream.projectId) }
  if (stream.lineageIdConfirmed && stream.lineageId) {
    return getChatSelectionHref({ ...destination, kind: 'lineage', lineageId: stream.lineageId, messageId: stream.anchorMessageId })
  }
  return getChatSelectionHref(stream.anchorMessageId
    ? { ...destination, kind: 'message', messageId: stream.anchorMessageId }
    : { ...destination, kind: 'conversation' })
}

const getNotificationHref = (notification: UiNotification): string => {
  const projectSegment = notification.projectId != null ? String(notification.projectId) : 'unknown'
  return `/chat/${projectSegment}/${notification.conversationId}#${notification.messageId}`
}

const getTranslucentCssColor = (color: string, alpha: number) => {
  const clampedAlpha = Math.max(0, Math.min(1, alpha))
  const hexMatch = color.match(/^#([0-9a-fA-F]{6})$/)

  if (hexMatch) {
    const hex = hexMatch[1]
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`
  }

  return `color-mix(in srgb, ${color} ${Math.round(clampedAlpha * 100)}%, transparent)`
}

interface BranchDebugStreamMatch {
  stream: AgentStreamListItem
  matchedMessageId: string
}

const getBranchStreamMatches = (
  branch: BranchDebugRow,
  activeStreams: AgentStreamListItem[],
  conversationId: string | number | null
): BranchDebugStreamMatch[] => {
  const branchMessageIds = new Set(branch.messages.map(message => String(message.id)))
  const conversationKey = conversationId == null ? null : String(conversationId)

  return activeStreams
    .filter(stream => {
      if (!stream.conversationId) return false
      return conversationKey == null || String(stream.conversationId) === conversationKey
    })
    .map(stream => {
      const candidateIds = [
        stream.triggerUserMessageId,
        stream.currentBranchAnchorMessageId,
        stream.liveMessageId,
        stream.streamingMessageId,
        stream.lastCompletedMessageId,
        stream.finalMessageId,
        stream.messageId,
        stream.branchAnchorMessageId,
        stream.originMessageId,
        stream.rootMessageId,
        stream.anchorMessageId,
      ]

      const matchedMessageId = candidateIds.find(candidate => candidate != null && branchMessageIds.has(String(candidate)))
      return matchedMessageId ? { stream, matchedMessageId: String(matchedMessageId) } : null
    })
    .filter((match): match is BranchDebugStreamMatch => match != null)
}

const messageRoleTone = (role: string): string => {
  switch (role) {
    case 'user':
      return 'bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-200'
    case 'assistant':
      return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200'
    case 'system':
      return 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-200'
    case 'ex_agent':
      return 'bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-200'
    case 'tool':
      return 'bg-cyan-100 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-200'
    default:
      return 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300'
  }
}

const BranchDebugModal = ({
  open,
  data,
  conversationId,
  currentPath,
  activeStreams,
  onClose,
}: {
  open: boolean
  data: BranchDebugData | undefined
  conversationId: string | number | null
  currentPath: Array<string | number>
  activeStreams: AgentStreamListItem[]
  onClose: () => void
}) => {
  if (!open) return null

  const branches = data?.branches ?? []
  const maxDepth = data?.maxDepth ?? 0
  const columnIndexes = Array.from({ length: maxDepth }, (_, index) => index)
  const currentPathKey = currentPath.map(id => String(id)).join('>')
  const conversationKey = conversationId == null ? null : String(conversationId)
  const conversationActiveStreams = activeStreams.filter(
    stream => stream.conversationId && (conversationKey == null || String(stream.conversationId) === conversationKey)
  )

  const isCurrentBranch = (branch: BranchDebugRow) => {
    if (!currentPathKey) return false
    return branch.messages.map(message => String(message.id)).join('>') === currentPathKey
  }

  return (
    <div className='fixed inset-0 z-[1700] flex items-end justify-center bg-black/35 p-4 backdrop-blur-sm sm:items-center'>
      <div className='flex max-h-[82vh] w-[min(92rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-3xl border border-neutral-200/80 bg-white text-neutral-900 shadow-2xl dark:border-neutral-700/80 dark:bg-yBlack-900 dark:text-neutral-100'>
        <div className='flex items-start justify-between gap-4 border-b border-neutral-200/80 px-5 py-4 dark:border-neutral-800'>
          <div className='min-w-0'>
            <div className='flex flex-wrap items-center gap-2'>
              <div className='text-sm font-bold uppercase tracking-[0.18em] text-neutral-500 dark:text-neutral-400'>
                Branch diagnostics
              </div>
              <span className='rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-700 dark:bg-amber-500/15 dark:text-amber-200'>
                YGG_CODEX_DEV_LOGS
              </span>
            </div>
            <div className='mt-1 truncate text-xs text-neutral-500 dark:text-neutral-400'>
              Conversation: {conversationId == null ? 'none selected' : String(conversationId)} · Messages:{' '}
              {data?.messageCount ?? 0} · Branches: {data?.leafCount ?? branches.length} · Active streams:{' '}
              {conversationActiveStreams.length}
            </div>
          </div>
          <button
            type='button'
            onClick={onClose}
            className='flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-neutral-600 transition hover:bg-neutral-200 hover:text-neutral-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700'
            aria-label='Close branch diagnostics'
          >
            <i className='bx bx-x text-xl' aria-hidden='true' />
          </button>
        </div>

        <div className='min-h-0 flex-1 overflow-auto p-4 thin-scrollbar'>
          {branches.length === 0 ? (
            <div className='rounded-2xl bg-neutral-50 px-4 py-8 text-center text-sm text-neutral-500 dark:bg-neutral-900/60 dark:text-neutral-400'>
              No cached branches for the current conversation. Open a chat with loaded messages first.
            </div>
          ) : (
            <table className='min-w-full border-separate border-spacing-0 text-left text-xs'>
              <thead className='sticky top-0 z-10 bg-white dark:bg-yBlack-900'>
                <tr>
                  <th className='sticky left-0 z-20 min-w-36 border-b border-neutral-200 bg-white px-3 py-2 text-[11px] font-bold uppercase tracking-[0.14em] text-neutral-500 dark:border-neutral-800 dark:bg-yBlack-900 dark:text-neutral-400'>
                    Branch
                  </th>
                  {columnIndexes.map(index => (
                    <th
                      key={index}
                      className='min-w-56 border-b border-neutral-200 px-3 py-2 text-[11px] font-bold uppercase tracking-[0.14em] text-neutral-500 dark:border-neutral-800 dark:text-neutral-400'
                    >
                      Message {index + 1}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {branches.map(branch => {
                  const current = isCurrentBranch(branch)
                  const streamMatches = getBranchStreamMatches(branch, conversationActiveStreams, conversationId)
                  const streaming = streamMatches.length > 0
                  return (
                    <tr
                      key={String(branch.leafMessageId)}
                      className={
                        streaming
                          ? 'bg-emerald-50/75 dark:bg-emerald-500/10'
                          : current
                            ? 'bg-amber-50/70 dark:bg-amber-500/5'
                            : ''
                      }
                    >
                      <td className='sticky left-0 z-10 border-b border-neutral-200 bg-inherit px-3 py-3 align-top dark:border-neutral-800'>
                        <div className='flex items-center gap-2'>
                          <span className='font-bold text-neutral-900 dark:text-neutral-100'>#{branch.branchIndex}</span>
                          {current ? (
                            <span className='rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-white'>
                              current
                            </span>
                          ) : null}
                          {streaming ? (
                            <span className='rounded-full bg-emerald-500 px-1.5 py-0.5 text-[10px] font-bold text-white'>
                              streaming
                            </span>
                          ) : null}
                        </div>
                        <div className='mt-1 text-[11px] text-neutral-500 dark:text-neutral-400'>depth {branch.depth}</div>
                        <div className='mt-1 max-w-32 truncate font-mono text-[10px] text-neutral-400' title={String(branch.leafMessageId)}>
                          leaf {String(branch.leafMessageId)}
                        </div>
                        {streamMatches.length > 0 ? (
                          <div className='mt-2 space-y-1'>
                            {streamMatches.map(match => (
                              <div
                                key={match.stream.streamId}
                                className='rounded-xl border border-emerald-200/70 bg-emerald-50/80 px-2 py-1 dark:border-emerald-500/25 dark:bg-emerald-500/10'
                                title={`stream ${match.stream.streamId} matched ${match.matchedMessageId}`}
                              >
                                <div className='flex flex-wrap items-center gap-1.5'>
                                  <span className='rounded-full bg-emerald-500 px-1.5 py-0.5 text-[10px] font-bold text-white'>
                                    {match.stream.status === 'waiting_for_tool' ? 'tool loop' : match.stream.status}
                                  </span>
                                  <span className={getAgentActivityBadgeClasses(match.stream.activityKind)}>
                                    {match.stream.activityLabel}
                                  </span>
                                </div>
                                <div className='mt-1 truncate font-mono text-[10px] text-emerald-700 dark:text-emerald-200'>
                                  {summarizeAgentStreamId(match.stream.streamId)} · anchor {summarizeAgentStreamId(match.matchedMessageId)}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </td>
                      {columnIndexes.map(index => {
                        const message = branch.messages[index]
                        return (
                          <td key={index} className='border-b border-neutral-200 px-3 py-3 align-top dark:border-neutral-800'>
                            {message ? (
                              <div className='rounded-2xl border border-neutral-200/80 bg-neutral-50/80 p-2 dark:border-neutral-800 dark:bg-neutral-950/35'>
                                <div className='flex items-center gap-2'>
                                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${messageRoleTone(message.role)}`}>
                                    {message.role}
                                  </span>
                                  <span className='truncate font-mono text-[10px] text-neutral-500 dark:text-neutral-400' title={String(message.id)}>
                                    {String(message.id)}
                                  </span>
                                </div>
                                <div className='mt-1 line-clamp-3 text-[11px] leading-4 text-neutral-700 dark:text-neutral-300' title={message.contentPreview}>
                                  {message.contentPreview}
                                </div>
                                <div className='mt-2 grid gap-1 text-[10px] text-neutral-400'>
                                  <span className='truncate' title={message.parentId == null ? 'root' : String(message.parentId)}>
                                    parent: {message.parentId == null ? 'root' : String(message.parentId)}
                                  </span>
                                  <span>children: {message.childrenIds.length}</span>
                                </div>
                              </div>
                            ) : (
                              <div className='text-center text-neutral-300 dark:text-neutral-700'>—</div>
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}

export const RunningAgentsFloatingButton: React.FC<RunningAgentsFloatingButtonProps> = ({
  notes = [],
  allConversations = [],
  className = '',
  onOpenApps,
  appsOpen = false,
  presentation = 'pill',
}) => {
  const windowMode = presentation === 'window'
  const [expandedState, setExpanded] = useState(false)
  const expanded = windowMode || expandedState
  const chatNavigate = useNavigate()
  // The agents window has no Chat: hand the route to the main window instead.
  const navigate = (href: string) => {
    if (!windowMode) { chatNavigate(href); return }
    void openInMainWindow(href).then(opened => { if (!opened) chatNavigate(href) })
  }
  const dispatch = useAppDispatch()
  const {
    activeStreams: allActiveStreams,
    streamHistory: allStreamHistory,
    buildAgentStreamListItem,
    streamingRoot,
  } = useRunningAgentStreams(notes, allConversations, expanded)
  // The run open in Chat is already on screen there. Only while a chat route is showing it:
  // the selection outlives Chat (e.g. on Settings), where the pill should list it again.
  const location = useLocation()
  const onChatRoute = location.pathname.startsWith('/chat/')
  const permissionPanes = usePermissionPanes()
  const viewedPermissionStreams = useMemo(() => new Set(onChatRoute
    ? [...permissionPanes.values()].filter(pane => pane.visitKey === location.key).map(pane => pane.streamId)
    : []), [location.key, onChatRoute, permissionPanes])
  const chatViewSettled = useAppSelector(state =>
    onChatRoute && state.chat.selection.status !== 'pending' && state.chat.selection.status !== 'error'
  )
  const viewedStreamId = useAppSelector(state => chatViewSettled ? selectCurrentViewStream(state)?.id ?? null : null)
  // The branch open in Chat, live or finished, so its completed runs are hidden too.
  const viewedForkKey = useAppSelector(state => {
    if (!chatViewSettled) return null
    const { currentConversationId, currentLineageId } = state.chat.conversation
    return currentConversationId != null && currentLineageId != null
      ? getLineageForkKey(String(currentConversationId), String(currentLineageId))
      : null
  })
  const currentConversationId = useAppSelector(selectCurrentConversationId)
  const currentPath = useAppSelector(selectCurrentPath)
  const viewedPreviews = useAppSelector(state => chatViewSettled ? state.agentRunPreviews.byStreamId : null)
  const { activeStreams, streamHistory } = useMemo(
    () => excludeViewedAgentFork(allActiveStreams, allStreamHistory, viewedStreamId, viewedForkKey,
      currentConversationId != null && viewedPreviews
        ? { conversationId: String(currentConversationId), path: currentPath, previews: viewedPreviews }
        : null),
    [allActiveStreams, allStreamHistory, viewedStreamId, viewedForkKey, currentConversationId, currentPath, viewedPreviews]
  )
  // Permission ownership is more precise than grid visibility: if Chat shows one run of
  // a fork, another waiting run of that fork still needs somewhere to be answered.
  const { pending: pendingPermissions, byFork: permissionsByFork } = useAgentPermissions(allActiveStreams, viewedPermissionStreams, !windowMode)
  const gridActiveStreams = useMemo(() => {
    if (!pendingPermissions.length) return activeStreams
    const shown = new Set(activeStreams)
    const waiting = new Set(pendingPermissions.map(item => item.stream.streamId))
    return allActiveStreams.filter(stream => shown.has(stream) || waiting.has(stream.streamId))
  }, [activeStreams, allActiveStreams, pendingPermissions])
  const { activeForks, historyForks } = useMemo(
    () => buildAgentForkGroups(gridActiveStreams, streamHistory),
    [gridActiveStreams, streamHistory]
  )
  const notifications = useAppSelector(state => state.ui.notifications)
  const hiddenForks = useAppSelector(state => state.runningAgentsUi.hiddenForks)
  const collapsedForks = useAppSelector(state => state.runningAgentsUi.collapsedForks)
  const branchDebugQuery = useConversationBranchDebugData(codexDevLogsEnabled ? currentConversationId : null)
  const headerTargets = useAgentsHeader()
  const titleBar = windowMode ? null : headerTargets.titleBar
  const headerMode = !windowMode && !titleBar && Boolean(onChatRoute && headerTargets.launcher?.isConnected)
  const compactTriggerRef = useRef<HTMLButtonElement>(null)
  const [gridOrderMode, setGridOrderMode] = useState(readAgentGridOrderMode)
  const pillResize = useAgentsPillResize(expanded, className, !headerMode && !windowMode, Boolean(titleBar))
  const [selectedRun, setSelectedRun] = useState<AgentStreamListItem | null>(null)
  const [previewWholeFork, setPreviewWholeFork] = useState(false)
  const [groupPreviewSteps, setGroupPreviewSteps] = useState(() => {
    try { return localStorage.getItem('chat:groupToolReasoningRuns') === 'true' } catch { return false }
  })
  const selectedItem = selectedRun
    ? [...allActiveStreams, ...allStreamHistory].find(item => item.streamId === selectedRun.streamId) ?? selectedRun
    : null
  // Same fork group as the grid card (from the unfiltered lists, like the other preview lookups).
  const previewFork = useMemo(
    () => selectedItem ? resolvePreviewFork(selectedItem, allActiveStreams, allStreamHistory) : null,
    [selectedItem, allActiveStreams, allStreamHistory]
  )
  // Grid reading positions outlive the grid, which unmounts while a preview is open.
  const gridScrollStates = useRef(new Map<string, AgentPreviewScrollState>())
  const previewTriggerRef = useRef<HTMLElement | null>(null)
  const openPreview = (stream: AgentStreamListItem, wholeFork = false) => {
    setPreviewWholeFork(wholeFork)
    previewTriggerRef.current = document.activeElement as HTMLElement | null
    setSelectedRun(stream)
    setExpanded(true)
  }
  const closePreview = () => {
    setSelectedRun(null)
    requestAnimationFrame(() => previewTriggerRef.current?.focus())
  }
  const [branchDebugOpen, setBranchDebugOpen] = useState(false)
  const [inlineNotification, setInlineNotification] = useState<UiNotification | null>(null)
  const gridBody = !selectedItem
  const [compactPermissionKey, setCompactPermissionKey] = useState<string | null>(null)
  const compactIndex = Math.max(0, pendingPermissions.findIndex(item => toolPermissionDecisionKey(item.decision) === compactPermissionKey))
  const compactPermission = !expanded && !headerMode ? pendingPermissions[compactIndex] : undefined
  const compactApprovalRef = useRef<HTMLDivElement>(null)
  // Only restore focus if the departing approval owned it; background requests never steal focus.
  useLayoutEffect(() => {
    const panel = compactApprovalRef.current
    return () => {
      if (!panel?.contains(document.activeElement)) return
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) compactTriggerRef.current?.focus({ preventScroll: true })
      })
    }
  }, [compactPermission?.decision.streamId, compactPermission?.decision.toolCallId, compactPermission?.decision.kind])
  const hasCompactPermission = Boolean(compactPermission)
  const panelClosed = Boolean(titleBar && !expanded && !compactPermission)
  const reviewPendingPermissions = () => {
    setSelectedRun(null)
    setExpanded(true)
  }
  const permissionLabel = pendingPermissions.length === 1 ? '1 pending permission' : `${pendingPermissions.length} pending permissions`
  const shownNotification = pendingPermissions.length ? null : inlineNotification
  const previewPermissions = selectedItem ? permissionsByFork.get(getAgentForkKey(selectedItem))
    ?.filter(item => previewWholeFork || item.stream.streamId === selectedItem.streamId) : undefined
  const hasPermissionsOutsidePreview = !gridBody && pendingPermissions.length > (previewPermissions?.length ?? 0)
  const { hiddenList: hiddenGridForks } = useAgentGridForks(gridActiveStreams, streamHistory, hiddenForks, permissionsByFork)
  const [hiddenListOpen, setHiddenListOpen] = useState(false)
  const hiddenListId = useId()
  const hiddenToggleRef = useRef<HTMLButtonElement>(null)
  const showHiddenToggle = expanded && gridBody && hiddenGridForks.length > 0
  const contentRef = useRef<HTMLDivElement>(null)
  const [shellSize, setShellSize] = useState<{ width: number; height: number } | null>(null)

  // Measure natural content, not the transitioning shell. One CSS transition owns
  // both dimensions, including a saved user size, without layout transforms.
  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content || headerMode || windowMode || panelClosed) return
    const measure = () => {
      const rect = content.getBoundingClientRect()
      const width = rect.width + 2
      const height = rect.height + 2
      setShellSize(current => current?.width === width && current.height === height ? current : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [expanded, gridBody, shownNotification, hasCompactPermission, pillResize.size?.width, pillResize.size?.height, headerMode, windowMode, panelClosed])

  const seenNotificationIdsRef = useRef<Set<string>>(new Set())
  const notificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hasActiveStreams = activeStreams.length > 0
  const hasErroredStream = activeStreams.some(stream => stream.hasError)
  const compactLabel = 'agents'
  const activeCountLabel = activeForks.length > 1 ? `+${activeForks.length - 1}` : null
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()

  const floatingSurfaceBaseBg = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesCardBg, isDarkMode)
    : undefined
  const floatingSurfaceBorder = customThemeEnabled
    ? getTranslucentCssColor(getThemeModeColor(customTheme.colors.settingsCustomThemesCardBorder, isDarkMode), 0.5)
    : undefined
  const floatingSurfaceText = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode)
    : undefined
  const floatingSurfaceMutedText = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolJobsMutedText, isDarkMode)
    : undefined
  const floatingAccentBg = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesAccentBg, isDarkMode)
    : undefined
  const floatingAccentText = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesAccentText, isDarkMode)
    : undefined
  const floatingBadgeBg = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesBadgeBg, isDarkMode)
    : undefined
  const floatingBadgeText = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesBadgeText, isDarkMode)
    : undefined
  const floatingHoverBg = customThemeEnabled
    ? getTranslucentCssColor(getThemeModeColor(customTheme.colors.settingsCustomThemesInnerCardBg, isDarkMode), 0.62)
    : undefined
  const floatingTintColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.streamingAnimationColor, isDarkMode)
    : undefined
  const floatingActiveDotColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolJobsProgressRunning, isDarkMode)
    : undefined
  const floatingIdleDotColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolJobsProgressPending, isDarkMode)
    : undefined
  const floatingErrorDotColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolJobsProgressFailed, isDarkMode)
    : undefined
  const floatingButtonBg = customThemeEnabled
    ? getTranslucentCssColor(getThemeModeColor(customTheme.colors.settingsCustomThemesButtonBg, isDarkMode), 0.82)
    : undefined
  const floatingButtonBorder = customThemeEnabled
    ? getTranslucentCssColor(getThemeModeColor(customTheme.colors.settingsCustomThemesButtonBorder, isDarkMode), 0.56)
    : undefined
  const floatingButtonText = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.settingsCustomThemesButtonText, isDarkMode)
    : undefined
  const currentStatusDotColor = hasErroredStream
    ? floatingErrorDotColor
    : hasActiveStreams
      ? floatingActiveDotColor
      : floatingIdleDotColor
  const floatingShellStyle: React.CSSProperties | undefined = customThemeEnabled
    ? {
        background: [
          floatingTintColor ? `radial-gradient(circle at 16% 0%, ${getTranslucentCssColor(floatingTintColor, 0.18)}, transparent 42%)` : null,
          floatingTintColor ? `linear-gradient(135deg, ${getTranslucentCssColor(floatingTintColor, 0.22)}, transparent 56%)` : null,
          floatingSurfaceBaseBg ? getTranslucentCssColor(floatingSurfaceBaseBg, 0.78) : null,
        ]
          .filter(Boolean)
          .join(', '),
        borderColor: floatingSurfaceBorder,
        color: floatingSurfaceText,
      }
    : undefined
  const floatingTopRowStyle: React.CSSProperties | undefined = customThemeEnabled
    ? ({ '--running-agents-floating-hover-bg': floatingHoverBg } as React.CSSProperties)
    : undefined
  const floatingDividerStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { borderColor: floatingSurfaceBorder }
    : undefined
  const floatingMutedTextStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { color: floatingSurfaceMutedText }
    : undefined
  const floatingPrimaryTextStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { color: floatingSurfaceText }
    : undefined
  const floatingStatusDotStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { backgroundColor: currentStatusDotColor }
    : undefined
  const floatingBadgeStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { backgroundColor: floatingBadgeBg, color: floatingBadgeText }
    : undefined
  const floatingAccentBadgeStyle: React.CSSProperties | undefined = customThemeEnabled
    ? { backgroundColor: floatingAccentBg, color: floatingAccentText }
    : undefined
  const floatingControlButtonStyle: React.CSSProperties | undefined = customThemeEnabled
    ? {
        backgroundColor: floatingButtonBg,
        borderColor: floatingButtonBorder,
        color: floatingButtonText,
      }
    : undefined

  const statusTone = hasErroredStream
    ? 'bg-rose-500'
    : hasActiveStreams
      ? 'bg-emerald-500'
      : 'bg-neutral-400 dark:bg-neutral-500'

  const ariaLabel = useMemo(() => {
    if (pendingPermissions.length) return `Agents: ${permissionLabel}`
    if (shownNotification) return shownNotification.title
    if (gridActiveStreams.length === 0) return 'Running agents: none active'
    return `Running agents: ${activeForks.length} active forks, ${gridActiveStreams.length} running executions`
  }, [activeForks.length, gridActiveStreams.length, shownNotification, pendingPermissions.length, permissionLabel])

  useEffect(() => {
    const activeIds = new Set(notifications.map(notification => notification.id))
    seenNotificationIdsRef.current.forEach(id => {
      if (!activeIds.has(id)) seenNotificationIdsRef.current.delete(id)
    })

    // Permission wins without consuming a completion that is still current when it clears.
    if (pendingPermissions.length) return
    // Suppress the whole batch while monitoring; closing the preview must not replay
    // a pending completion and immediately collapse the grid.
    if (expanded && !selectedRun) {
      notifications.forEach(notification => seenNotificationIdsRef.current.add(notification.id))
      return
    }

    const nextNotification = notifications
      .filter(notification => !seenNotificationIdsRef.current.has(notification.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]

    if (!nextNotification) return

    seenNotificationIdsRef.current.add(nextNotification.id)
    // Completion must not steal the transcript the user is currently reading.
    if (expanded && selectedRun) return
    setExpanded(false)
    setInlineNotification(nextNotification)

    if (notificationTimerRef.current) {
      clearTimeout(notificationTimerRef.current)
    }

    notificationTimerRef.current = setTimeout(() => {
      setInlineNotification(current => (current?.id === nextNotification.id ? null : current))
      notificationTimerRef.current = null
    }, 4200)
  }, [notifications, expanded, pendingPermissions.length, selectedRun])

  useEffect(() => {
    return () => {
      if (notificationTimerRef.current) {
        clearTimeout(notificationTimerRef.current)
      }
    }
  }, [])

  const openNotification = (notification: UiNotification) => {
    if (notificationTimerRef.current) {
      clearTimeout(notificationTimerRef.current)
      notificationTimerRef.current = null
    }
    setInlineNotification(null)
    dispatch(uiActions.notificationDismissed(notification.id))
    const preview = getAgentNotificationPreview(notification, [...allActiveStreams, ...allStreamHistory], streamId => {
      const stream = streamingRoot.byId[streamId] ?? {
        ...createEmptyStreamState('branch'),
        conversationId: notification.conversationId,
        createdAt: notification.createdAt,
        status: 'completed' as const,
        finalMessageId: notification.messageId,
      }
      return buildAgentStreamListItem(streamId, stream, notification.createdAt)
    })
    if (preview) {
      openPreview(preview)
      return
    }
    navigate(getNotificationHref(notification))
  }

  const navigateToStream = (stream: AgentStreamListItem) => {
    const href = getStreamHref(stream)
    if (!href) return
    navigate(href)
    setSelectedRun(null)
    setExpanded(false)
  }

  const toggleExpanded = () => {
    if (shownNotification || windowMode) return
    setExpanded(value => !value)
  }

  useEffect(() => {
    if (!headerMode || !expanded) return
    const shell = pillResize.shellRef.current
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[data-ygg-overlay="select-dropdown"]')) return
      if (event.key === 'Escape') { event.preventDefault(); setExpanded(false) }
      if (event.key === 'Tab') {
        const nodes = [...(shell?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], textarea, input, [tabindex="0"]') ?? [])].filter(node => node.getClientRects().length && !node.closest('[inert]'))
        if (event.shiftKey && document.activeElement === nodes[0]) { event.preventDefault(); nodes.at(-1)?.focus() }
        else if (!event.shiftKey && document.activeElement === nodes.at(-1)) { event.preventDefault(); nodes[0]?.focus() }
      }
    }
    const viewport = () => {
      if (!shell) return
      shell.style.setProperty('max-height', `${(window.visualViewport?.height ?? window.innerHeight) - 16}px`)
      shell.style.setProperty('top', `${(window.visualViewport?.offsetTop ?? 0) + 8}px`, 'important')
    }
    viewport()
    shell?.querySelector<HTMLButtonElement>('.quiet-agent-close')?.focus({ preventScroll: true })
    document.addEventListener('keydown', key)
    window.visualViewport?.addEventListener('resize', viewport)
    window.visualViewport?.addEventListener('scroll', viewport)
    return () => {
      document.removeEventListener('keydown', key)
      window.visualViewport?.removeEventListener('resize', viewport)
      window.visualViewport?.removeEventListener('scroll', viewport)
      shell?.style.removeProperty('top'); shell?.style.removeProperty('max-height')
      requestAnimationFrame(() => {
        const target = compactTriggerRef.current ?? document.querySelector<HTMLButtonElement>('[data-quiet-add]')
        target?.focus({ preventScroll: true })
      })
    }
  }, [headerMode, expanded, pillResize.shellRef])

  const openBranchDebug = (event: React.MouseEvent) => {
    event.stopPropagation()
    setBranchDebugOpen(true)
  }

  return (
    <>
      {titleBar && createPortal(
        <button
          ref={compactTriggerRef}
          type='button'
          aria-label={ariaLabel}
          aria-expanded={expanded}
          title={shownNotification ? [shownNotification.title, shownNotification.description].filter(Boolean).join(' — ') : ariaLabel}
          data-notice={Boolean(shownNotification) || undefined}
          data-count={Boolean(pendingPermissions.length || activeCountLabel) || undefined}
          onClick={() => shownNotification ? openNotification(shownNotification) : !expanded && pendingPermissions.length ? reviewPendingPermissions() : toggleExpanded()}
          className='t-resize flex cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-full border border-neutral-200/60 bg-white/75 px-2 text-xs font-medium text-neutral-800 backdrop-blur-2xl hover:brightness-95 focus-visible:outline-2 focus-visible:outline-current dark:border-neutral-700/55 dark:bg-yBlack-900/75 dark:text-neutral-100 dark:hover:brightness-110'
          style={floatingShellStyle}
        >
          {shownNotification ? <>
            <span aria-hidden='true' className='flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200' style={floatingAccentBadgeStyle}>
              <i className='bx bx-check text-sm' />
            </span>
            <span role='status' className='min-w-0 flex-1 text-left'>
              <span className='block truncate font-semibold leading-[15px]'>{shownNotification.title}</span>
              {shownNotification.description && <span className='block truncate text-[11px] leading-[13px]'>{shownNotification.description}</span>}
            </span>
          </> : <>
            <span aria-hidden='true' className={`h-2 w-2 shrink-0 rounded-full ${statusTone}`} style={floatingStatusDotStyle} />
            <span className='truncate'>{compactLabel}</span>
            {(pendingPermissions.length > 0 || activeCountLabel) && <span className='rounded-full bg-neutral-900 px-1.5 text-[10px] text-white dark:bg-neutral-100 dark:text-neutral-900' style={pendingPermissions.length ? floatingAccentBadgeStyle : floatingBadgeStyle}>
              {pendingPermissions.length || activeCountLabel}
            </span>}
          </>}
        </button>, titleBar)}
      {headerMode && headerTargets.launcher && createPortal(<button ref={compactTriggerRef} type='button' className='quiet-icon relative' style={floatingControlButtonStyle}
        title={ariaLabel} aria-label={ariaLabel} aria-expanded={expanded} onClick={() => shownNotification ? openNotification(shownNotification) : !expanded && pendingPermissions.length ? reviewPendingPermissions() : toggleExpanded()}>
        <Bot size={20} /><span className={`absolute right-1 top-1 h-2 w-2 rounded-full ${statusTone}`} style={floatingStatusDotStyle} />
        {(pendingPermissions.length || activeForks.length) > 0 && <span className='absolute bottom-0 right-0 rounded-full bg-neutral-100 px-1 text-[10px] text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100' style={pendingPermissions.length ? floatingAccentBadgeStyle : floatingControlButtonStyle}>{pendingPermissions.length || activeForks.length}</span>}
      </button>, headerTargets.launcher)}
      {headerMode && headerTargets.notice && createPortal(<>
        <span className='sr-only' role='status' aria-atomic='true'>{pendingPermissions.length ? permissionLabel : shownNotification?.title ?? ''}</span>
        {!expanded && pendingPermissions.length > 0 && <button type='button' className='quiet-agent-notice bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100' style={floatingShellStyle} onClick={reviewPendingPermissions}>{permissionLabel}</button>}
        {shownNotification && <button type='button' className='quiet-agent-notice' style={floatingShellStyle} onClick={() => openNotification(shownNotification)}>{shownNotification.title}</button>}
      </>, headerTargets.notice)}
      {headerMode && expanded && <div className='quiet-agents-backdrop' onClick={() => setExpanded(false)} />}
      <BranchDebugModal
        open={branchDebugOpen}
        data={branchDebugQuery.data}
        conversationId={currentConversationId}
        currentPath={currentPath}
        activeStreams={allActiveStreams}
        onClose={() => setBranchDebugOpen(false)}
      />
      <div
      ref={pillResize.shellRef}
      hidden={headerMode && !expanded}
      data-quiet-panel={headerMode || undefined}
      data-titlebar-panel={Boolean(titleBar) || undefined}
      inert={panelClosed}
      role={headerMode ? 'dialog' : undefined}
      aria-label={headerMode ? 'Running agents' : undefined}
      className={windowMode ? 'agents-window fixed inset-0' : `t-resize agents-pill fixed z-[1500] ${titleBar ? '' : className}`}
      data-dragging={pillResize.dragging}
      style={windowMode ? undefined : {
        width: panelClosed ? 0 : shellSize?.width,
        height: panelClosed ? 0 : shellSize?.height,
        maxHeight: expanded && !headerMode ? pillResize.limits.height : undefined,
      }}
      >
      {headerMode && expanded && <button type='button' className='quiet-icon quiet-agent-close' style={floatingControlButtonStyle} title='Close agents' aria-label='Close agents' onClick={() => setExpanded(false)}><X size={18} /></button>}
      {expanded && !headerMode && !windowMode && <button type='button' {...pillResize.handleProps}
        onClick={event => event.stopPropagation()}
        aria-label='Resize agents panel. Arrow keys resize; Shift resizes faster; Home resets.'
        title='Drag to resize · Double-click to reset'
        className={`absolute -left-1 ${titleBar ? '-bottom-1 cursor-nesw-resize' : '-top-1 cursor-nwse-resize'} z-20 flex h-8 w-8 touch-none select-none items-center justify-center rounded-full bg-white/90 text-neutral-500 backdrop-blur hover:text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 dark:bg-neutral-800/90 dark:text-neutral-400 dark:hover:text-white`}
        style={floatingControlButtonStyle}>
        <Expand size={14} strokeWidth={2.25} aria-hidden='true' />
      </button>}
      <div
        className={windowMode
          ? 'h-full overflow-hidden bg-white/75 text-neutral-800 dark:bg-yBlack-900/75 dark:text-neutral-100'
          : 'h-full overflow-hidden rounded-[28px] border border-neutral-200/60 bg-white/75 text-neutral-800 shadow-[0_18px_55px_rgba(15,23,42,0.18)] backdrop-blur-2xl dark:border-neutral-700/55 dark:bg-yBlack-900/75 dark:text-neutral-100'}
        style={floatingShellStyle}
      >
        <div ref={contentRef} className={windowMode ? 'relative flex h-full w-full flex-col' : 'relative'}
          style={windowMode ? undefined : {
            width: compactPermission ? 'min(24rem, calc(100vw - 4.5rem))' : expanded && pillResize.size ? pillResize.size.width - 2 : expanded && gridBody ? Math.min(1000, pillResize.limits.width - 2) : 'max-content',
            maxWidth: titleBar && expanded ? pillResize.limits.width - 2 : undefined,
          }}>
          <div
            ref={pillResize.headerRef}
            onClick={toggleExpanded}
            className={`relative flex w-full ${windowMode ? '' : 'cursor-pointer'} ${titleBar ? 'flex-wrap' : ''} items-center justify-between gap-1.5 p-1.5 outline-none transition-colors ${
              customThemeEnabled
                ? 'hover:bg-[var(--running-agents-floating-hover-bg)] dark:hover:bg-[var(--running-agents-floating-hover-bg)]'
                : 'hover:bg-neutral-100/45 dark:hover:bg-neutral-800/35'
            }`}
            style={floatingTopRowStyle}
          >
            <>
              {compactPermission ? (
                <div className='flex w-full min-w-0 items-center justify-between gap-2 px-2'>
                  <span role='status' className='min-w-0 flex-1 text-sm font-medium'>{permissionLabel}</span>
                  {pendingPermissions.length > 1 && <button type='button' onClick={event => {
                    event.stopPropagation()
                    const next = pendingPermissions[(compactIndex + 1) % pendingPermissions.length]
                    setCompactPermissionKey(toolPermissionDecisionKey(next.decision))
                  }} className='shrink-0 rounded-full px-2 py-1 text-xs hover:bg-current/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400'
                    style={floatingControlButtonStyle} aria-label={`Next permission, ${compactIndex + 1} of ${pendingPermissions.length}`}>
                    {compactIndex + 1}/{pendingPermissions.length} · Next
                  </button>}
                  <button ref={titleBar ? undefined : compactTriggerRef} type='button' aria-expanded={false} aria-label='Expand agents'
                    onClick={event => { event.stopPropagation(); reviewPendingPermissions() }}
                    className={`${cardIconButtonClass} h-9 w-9`} style={floatingControlButtonStyle} title='Expand agents'>
                    <Expand size={16} aria-hidden='true' />
                  </button>
                </div>
              ) : !titleBar && shownNotification ? (
                <button
                  key={`notification-${shownNotification.id}`}
                  type='button'
                  onClick={event => {
                    event.stopPropagation()
                    openNotification(shownNotification)
                  }}
                  className={`group flex min-h-11 max-w-[min(19rem,calc(100vw-6rem))] items-center gap-2 rounded-full px-3 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                    customThemeEnabled
                      ? 'hover:bg-[var(--running-agents-floating-hover-bg)] dark:hover:bg-[var(--running-agents-floating-hover-bg)]'
                      : 'hover:bg-neutral-100/75 dark:hover:bg-neutral-800/70'
                  }`}
                  style={floatingTopRowStyle}
                  aria-label={shownNotification.title}
                >
                  <span
                    className='relative flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200'
                    style={floatingAccentBadgeStyle}
                  >
                    <i className='bx bx-check text-sm lg:text-base' aria-hidden='true' />
                  </span>
                  <span className='min-w-0'>
                    <span
                      className='block truncate text-xs lg:text-sm font-semibold text-neutral-900 dark:text-neutral-100'
                      style={floatingPrimaryTextStyle}
                    >
                      {shownNotification.title}
                    </span>
                    {shownNotification.description ? (
                      <span
                        className='block truncate text-[10px] lg:text-[11px] font-medium text-neutral-500 dark:text-neutral-400'
                        style={floatingMutedTextStyle}
                      >
                        {shownNotification.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              ) : (
                <button
                  key='agent-compact'
                  ref={!headerMode && !titleBar ? compactTriggerRef : undefined}
                  type='button'
                  onClick={event => {
                    event.stopPropagation()
                    toggleExpanded()
                  }}
                  className={`group flex min-h-11 items-center gap-2 rounded-full px-3 py-2 text-sm lg:text-base font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                    customThemeEnabled
                      ? 'hover:bg-[var(--running-agents-floating-hover-bg)] dark:hover:bg-[var(--running-agents-floating-hover-bg)]'
                      : 'hover:bg-neutral-100/75 dark:hover:bg-neutral-800/70'
                  }`}
                  style={floatingTopRowStyle}
                  aria-label={ariaLabel}
                  aria-expanded={expanded}
                >
                  <span className='relative flex h-3.5 w-3.5 items-center justify-center' aria-hidden='true'>
                    <span
                      className={`relative h-2.5 w-2.5 rounded-full ${customThemeEnabled ? '' : statusTone}`}
                      style={floatingStatusDotStyle}
                    />
                  </span>

                  <span className='min-w-0 text-left'>
                    <span className='block whitespace-nowrap' style={floatingPrimaryTextStyle}>
                      {compactLabel}
                    </span>
                    {expanded && (
                      <span className='block text-[10px] font-medium text-neutral-500 dark:text-neutral-400 lg:text-xs' style={floatingMutedTextStyle}>
                        {pendingPermissions.length ? permissionLabel : `${activeForks.length} active · ${historyForks.length} completed`}
                      </span>
                    )}
                  </span>

                  <>
                    {!expanded && activeCountLabel ? (
                      <span
                        key='count'
                        className='rounded-full bg-neutral-900/90 px-1.5 py-0.5 text-[10px] lg:text-[11px] font-bold leading-none text-white dark:bg-neutral-100 dark:text-neutral-900'
                        style={floatingBadgeStyle}
                      >
                        {activeCountLabel}
                      </span>
                    ) : null}
                  </>
                </button>
              )}
            </>

            <>
              {expanded ? (
                <div
                  key='expanded-actions'
                  className={`flex items-center gap-1.5 ${titleBar ? 'ml-auto flex-wrap justify-end' : 'shrink-0'}`}
                >
                  {hasPermissionsOutsidePreview && <button type='button' aria-label='Review other pending permissions' title='Review other pending permissions'
                    onClick={event => { event.stopPropagation(); reviewPendingPermissions() }}
                    className='rounded-full px-2 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400' style={floatingControlButtonStyle}>Review</button>}
                  {showHiddenToggle && <button ref={hiddenToggleRef} type='button' aria-expanded={hiddenListOpen} aria-controls={hiddenListId}
                    title='Hidden from grid'
                    onClick={event => {
                      event.stopPropagation()
                      setHiddenListOpen(open => !open)
                    }}
                    className={`flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm font-semibold transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${hiddenListOpen
                      ? 'bg-blue-50 text-blue-700 dark:bg-orange-500/15 dark:text-orange-100'
                      : 'text-neutral-500 hover:bg-white/70 dark:text-neutral-400 dark:hover:bg-white/10'}`}
                    style={customThemeEnabled ? hiddenListOpen ? {
                      backgroundColor: getThemeModeColor(customTheme.colors.composerToggleActiveBg, isDarkMode),
                      color: getThemeModeColor(customTheme.colors.composerToggleActiveText, isDarkMode),
                    } : { color: floatingButtonText } : undefined}>
                    <EyeOff size={18} strokeWidth={2.25} aria-hidden='true' />
                    {hiddenGridForks.length} hidden
                  </button>}
                  <AgentsGridSettings orderMode={gridOrderMode}
                    onOrderModeChange={mode => { setGridOrderMode(mode); writeAgentGridOrderMode(mode) }}
                    buttonClassName={open => `flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${open
                      ? 'bg-blue-50 text-blue-700 dark:bg-orange-500/15 dark:text-orange-100'
                      : 'text-neutral-500 hover:bg-white/70 dark:text-neutral-400 dark:hover:bg-white/10'}`}
                    buttonStyle={customThemeEnabled ? { color: floatingButtonText } : undefined}
                    activeButtonStyle={customThemeEnabled ? {
                      backgroundColor: getThemeModeColor(customTheme.colors.composerToggleActiveBg, isDarkMode),
                      color: getThemeModeColor(customTheme.colors.composerToggleActiveText, isDarkMode),
                    } : undefined} />
                  <button type='button' aria-label='Group steps' title='Group steps' aria-pressed={groupPreviewSteps}
                    onClick={event => {
                      event.stopPropagation()
                      setGroupPreviewSteps(value => !value)
                    }}
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${groupPreviewSteps
                      ? 'bg-blue-50 text-blue-700 dark:bg-orange-500/15 dark:text-orange-100'
                      : 'text-neutral-500 hover:bg-white/70 dark:text-neutral-400 dark:hover:bg-white/10'}`}
                    style={customThemeEnabled ? groupPreviewSteps ? {
                      backgroundColor: getThemeModeColor(customTheme.colors.composerToggleActiveBg, isDarkMode),
                      color: getThemeModeColor(customTheme.colors.composerToggleActiveText, isDarkMode),
                    } : { color: floatingButtonText } : undefined}>
                    <Layers size={18} strokeWidth={2.25} aria-hidden='true' />
                  </button>
                  {codexDevLogsEnabled ? (
                    <button
                      key='branch-debug-button'
                      type='button'
                      onClick={openBranchDebug}
                      className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-amber-200/80 bg-amber-50/90 text-amber-700 shadow-sm transition-colors duration-150 hover:bg-amber-100 hover:text-amber-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200 dark:hover:bg-amber-500/20'
                      aria-label='Open branch diagnostics'
                      title='Open branch diagnostics'
                    >
                      <i
                        className='bx bx-git-branch text-lg'
                        aria-hidden='true'
                      />
                    </button>
                  ) : null}
                  {!windowMode && canOpenAgentsWindow() && <button type='button' aria-label='Open agents in a new window' title='Open in new window'
                    onClick={event => {
                      event.stopPropagation()
                      void openAgentsWindow().then(opened => { if (opened) { setSelectedRun(null); setExpanded(false) } })
                    }}
                    className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-neutral-500 transition-[background-color,color] duration-150 hover:bg-white/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 dark:text-neutral-400 dark:hover:bg-white/10'
                    style={customThemeEnabled ? { color: floatingButtonText } : undefined}>
                    <ExternalLink size={18} strokeWidth={2.25} aria-hidden='true' />
                  </button>}
                  {onOpenApps && !windowMode && <button
                    key='apps-expand-button'
                  type='button'
                  onClick={event => {
                    event.stopPropagation()
                    onOpenApps?.()
                  }}
                  className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-neutral-200/70 bg-neutral-50/85 text-neutral-700 shadow-sm transition-colors duration-150 hover:bg-white hover:text-neutral-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/70 dark:border-neutral-700/70 dark:bg-neutral-900/80 dark:text-neutral-200 dark:hover:bg-neutral-800'
                  style={floatingControlButtonStyle}
                  aria-label={appsOpen ? 'Close apps modal' : 'Open apps modal'}
                  title={appsOpen ? 'Close apps' : 'Open apps'}
                >
                  <i
                    key={appsOpen ? 'apps-close' : 'apps-expand'}
                    className={`bx ${appsOpen ? 'bx-x' : 'bx-expand-alt'} text-lg`}
                    aria-hidden='true'
                  />
                  </button>}
                </div>
              ) : null}
            </>
          </div>

          {compactPermission && <div ref={compactApprovalRef} className='max-h-[max(8rem,calc(100dvh-12rem))] min-w-0 overflow-y-auto overscroll-contain border-t border-neutral-200/70 px-1 pb-2 pt-1 dark:border-neutral-700/70' style={floatingDividerStyle}>
            <div className='flex min-w-0 items-center justify-between gap-1 px-3 pb-1'>
              <span className='min-w-0 truncate text-xs font-medium' title={compactPermission.stream.conversationTitle ?? undefined}>
                {compactPermission.stream.conversationTitle ?? 'Agent run'}
              </span>
              <button type='button' onClick={() => navigateToStream(compactPermission.stream)} disabled={!getStreamHref(compactPermission.stream)}
                className='shrink-0 rounded-full px-2 py-1 text-xs hover:bg-current/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:opacity-50' style={floatingControlButtonStyle}>Open chat ↗</button>
            </div>
            <AgentPermissionPanel permission={compactPermission} promptStyle={floatingPrimaryTextStyle} />
          </div>}
          <>
            {expanded && (
              <div
                key='details-shell'
                className={`overflow-hidden border-t border-neutral-200/70 dark:border-neutral-800/80 ${windowMode ? 'min-h-0 w-full flex-1' : ''}`}
                style={windowMode ? floatingDividerStyle : { ...floatingDividerStyle,
                  height: pillResize.size ? Math.max(0, pillResize.size.height - pillResize.headerHeight - 2) : gridBody ? Math.min(600, Math.max(0, pillResize.limits.height - pillResize.headerHeight - 2)) : undefined,
                  width: pillResize.size || gridBody ? '100%' : `min(22rem,${pillResize.limits.width - 2}px)`,
                  maxHeight: Math.max(0, pillResize.limits.height - pillResize.headerHeight - 2),
                }}
              >
                <div
                  className={gridBody || windowMode ? 'flex h-full min-h-0 flex-col overflow-hidden px-2 pb-2 pt-1' : pillResize.size ? `h-full min-h-0 px-2 pb-2 pt-1 ${selectedItem ? 'flex flex-col overflow-hidden' : 'overflow-y-auto thin-scrollbar'}` : 'overflow-y-auto px-2 pb-2 pt-1 thin-scrollbar'}
                  style={windowMode ? undefined : { maxHeight: Math.max(0, pillResize.limits.height - pillResize.headerHeight - 2) }}
                >
                {gridBody ? (
                  <AgentsMonitorGrid
                    activeStreams={gridActiveStreams}
                    streamHistory={streamHistory}
                    permissionsByFork={permissionsByFork}
                    resizing={pillResize.dragging}
                    grouped={groupPreviewSteps}
                    onOpenFork={stream => openPreview(stream, true)}
                    onOpenChat={navigateToStream}
                    hiddenForks={hiddenForks}
                    onHideFork={fork => dispatch(runningAgentsUiActions.forkHidden({ key: fork.key,
                      streamIds: [...fork.activeStreams, ...fork.completedStreams].map(stream => stream.streamId) }))}
                    onShowFork={key => dispatch(runningAgentsUiActions.forkShown(key))}
                    onShowAllForks={() => dispatch(runningAgentsUiActions.allForksShown())}
                    hiddenListOpen={hiddenListOpen}
                    hiddenListId={hiddenListId}
                    onHiddenListOpenChange={setHiddenListOpen}
                    hiddenToggleRef={hiddenToggleRef}
                    collapsedForks={collapsedForks}
                    onToggleForkCollapsed={(key, collapsed) => dispatch(collapsed
                      ? runningAgentsUiActions.forkCollapsed(key) : runningAgentsUiActions.forkExpanded(key))}
                    scrollStates={gridScrollStates.current}
                    orderMode={gridOrderMode}
                  />
                ) : selectedItem && previewFork ? (
                  // The same card as the grid cell, so status, request text and the working indicator match.
                  <div className={pillResize.size || windowMode ? 'flex min-h-0 flex-1 flex-col' : undefined} onKeyDown={event => {
                    if (event.key === 'Escape') { event.stopPropagation(); closePreview() }
                  }}>
                    <AgentForkCard key={`${previewFork.key}:${previewWholeFork ? 'fork' : selectedItem.streamId}`}
                      fork={previewFork} run={previewWholeFork ? undefined : selectedItem} permissions={previewPermissions}
                      grouped={groupPreviewSteps} onOpenChat={navigateToStream}
                      fillHeight={Boolean(pillResize.size) || windowMode} className={pillResize.size || windowMode ? 'min-h-0 flex-1' : ''}
                      leading={<button autoFocus type='button' onClick={closePreview} aria-label='Back to agents' title='Back'
                        className={`${cardIconButtonClass} -ml-1 h-8 w-8`} style={floatingMutedTextStyle}>
                        <ArrowLeft size={18} strokeWidth={2.25} aria-hidden='true' />
                      </button>} />
                  </div>
                ) : null}
                </div>
              </div>
            )}
          </>
        </div>
      </div>
    </div>
    </>
  )
}
