import { useQueryClient } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'framer-motion'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  CalendarPlus,
  Check,
  ChevronDown,
  Clock3,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Sun,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { useChatNavigate as useNavigate } from '../components/ChatSelection/ChatSelectionProvider'
import { ConversationId, Project } from '../../../../shared/types'
import type { ChatSearchHit, ChatSearchRole } from '../../shared/chatSearch'
import { Button } from '../components'
import { MarkdownContent } from '../components/MarkdownContent/MarkdownContent'
import SearchList, { type SearchResultItem } from '../components/SearchList/SearchList'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../components/ThemeManager/themeConfig'
import { contentSpringTransition, shellSpringTransition, softTransition } from '../components/motion'
import { chatSliceActions } from '../features/chats'
import {
  Conversation,
  createConversation,
  deleteConversation,
} from '../features/conversations'
import { deleteProject } from '../features/projects'
import { type ConversationTab } from '../helpers/sidebarPreferences'
import { getSearchResultHref } from '../helpers/searchResultNavigation'
import { readThemePreference, setThemePreference } from '../helpers/themePreference'
import EditProject from './EditProject'
// import { searchActions, selectSearchLoading, selectSearchQuery, selectSearchResults } from '../features/search'
import { useAppDispatch } from '../hooks/redux'
import { useHoverIntent } from '../hooks/useHoverIntent'
import { useIsMobile, useIsTouchPrimary } from '../hooks/useMediaQuery'
import { isHostClient, isNativeShell } from '../platform/clientCapabilities'
import { useAuth } from '../hooks/useAuth'
import { useIntersectionObserver } from '../hooks/useIntersectionObserver'
import {
  useConversationsByProjectInfinite,
  useFavoritedConversations,
  useLocalTopLevelUserMessages,
  useMoveConversationToProject,
  useProjects,
  useRecentConversations,
  useChatSearch,
} from '../hooks/useQueries'
import { cloneConversation, localApi } from '../utils/api'

type SidebarProject = Project & {
  latest_conversation_updated_at?: string | null
  description?: string
}

interface SideBarProps {
  limit?: number
  className?: string
  projects?: SidebarProject[]
  activeConversationId?: ConversationId | null
}

const LOCAL_MODE_RECENT_PROJECTS_LIMIT = 100
const SIDEBAR_RAIL_WIDTH_PX = 60
const SIDEBAR_PORTAL_GAP_PX = 10
const SIDEBAR_PORTAL_MAX_WIDTH_PX = 420
const SIDEBAR_PREVIEW_PORTAL_GAP_PX = 12
const SIDEBAR_PREVIEW_PORTAL_MAX_WIDTH_PX = 440
const SIDEBAR_PREVIEW_PORTAL_MIN_WIDTH_PX = 260
const SIDEBAR_PREVIEW_CLOSE_DELAY_MS = 120
const PROJECT_CONVERSATIONS_EXPANSION_DEFER_MS = 180
const CONVERSATION_SORT_POPOVER_WIDTH_PX = 360
const CONVERSATION_SORT_POPOVER_GAP_PX = 8
const PROJECT_CONVERSATIONS_EXPANSION_TRANSITION = {
  duration: PROJECT_CONVERSATIONS_EXPANSION_DEFER_MS / 1000,
  ease: [0.22, 1, 0.36, 1] as const,
}

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const CONVERSATION_SECTION_DATE_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
})

const formatDate = (value?: string | null, includeTime = false) => {
  if (!value) return null
  const parsedDate = new Date(value)
  if (Number.isNaN(parsedDate.getTime())) return null
  return (includeTime ? DATE_TIME_FORMATTER : DATE_FORMATTER).format(parsedDate)
}

const formatConversationSectionDate = (date: Date) => {
  return CONVERSATION_SECTION_DATE_FORMATTER.format(date)
}

type SidebarConversationSortField = 'updated_at' | 'created_at'
type SidebarConversationSortOrder = 'desc' | 'asc'

interface SidebarConversationSortOptions {
  field: SidebarConversationSortField
  order: SidebarConversationSortOrder
}

interface ConversationDateGroup {
  key: string
  label: string
  conversations: Conversation[]
}

const DEFAULT_CONVERSATION_SORT_OPTIONS: SidebarConversationSortOptions = {
  field: 'updated_at',
  order: 'desc',
}
const CONVERSATION_SORT_STORAGE_KEY = 'sidebar:conversationSortOptions'

const readStoredConversationSortOptions = (): SidebarConversationSortOptions => {
  if (typeof window === 'undefined') return DEFAULT_CONVERSATION_SORT_OPTIONS

  try {
    const storedValue = window.localStorage.getItem(CONVERSATION_SORT_STORAGE_KEY)
    if (!storedValue) return DEFAULT_CONVERSATION_SORT_OPTIONS

    const parsedValue = JSON.parse(storedValue) as Partial<SidebarConversationSortOptions>
    const field =
      parsedValue.field === 'created_at' ? 'created_at' : parsedValue.field === 'updated_at' ? 'updated_at' : null
    const order = parsedValue.order === 'asc' ? 'asc' : parsedValue.order === 'desc' ? 'desc' : null

    return field && order ? { field, order } : DEFAULT_CONVERSATION_SORT_OPTIONS
  } catch {
    return DEFAULT_CONVERSATION_SORT_OPTIONS
  }
}

const getConversationDateGroupKey = (date: Date) => {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

const getConversationSortTimestamp = (conversation: Conversation, field: SidebarConversationSortField) => {
  const value = conversation[field]
  if (!value) return 0
  const timestamp = new Date(value).getTime()
  return Number.isNaN(timestamp) ? 0 : timestamp
}

const sortSidebarConversations = (
  conversations: Conversation[],
  sortOptions: SidebarConversationSortOptions
): Conversation[] => {
  const direction = sortOptions.order === 'asc' ? 1 : -1

  return [...conversations].sort((a, b) => {
    const aTimestamp = getConversationSortTimestamp(a, sortOptions.field)
    const bTimestamp = getConversationSortTimestamp(b, sortOptions.field)
    const timestampDiff = aTimestamp - bTimestamp

    if (timestampDiff !== 0) return timestampDiff * direction

    const titleDiff = (a.title || '').localeCompare(b.title || '')
    if (titleDiff !== 0) return titleDiff

    return String(a.id).localeCompare(String(b.id))
  })
}

const groupConversationsByDate = (
  conversations: Conversation[],
  field: SidebarConversationSortField
): ConversationDateGroup[] => {
  const groups: ConversationDateGroup[] = []
  const groupByKey = new Map<string, ConversationDateGroup>()

  conversations.forEach(conversation => {
    const timestamp = getConversationSortTimestamp(conversation, field)
    const parsedDate = timestamp > 0 ? new Date(timestamp) : null
    const hasValidDate = parsedDate != null && !Number.isNaN(parsedDate.getTime())
    const key = hasValidDate ? getConversationDateGroupKey(parsedDate) : 'unknown-date'
    const label = hasValidDate ? formatConversationSectionDate(parsedDate) : 'Unknown date'
    const existingGroup = groupByKey.get(key)

    if (existingGroup) {
      existingGroup.conversations.push(conversation)
      return
    }

    const nextGroup = { key, label, conversations: [conversation] }
    groupByKey.set(key, nextGroup)
    groups.push(nextGroup)
  })

  return groups
}

interface SidebarSortDropdownOption<T extends string> {
  value: T
  label: string
}

interface SidebarSortDropdownProps<T extends string> {
  value: T
  options: SidebarSortDropdownOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
}

const SidebarSortDropdown = <T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: SidebarSortDropdownProps<T>) => {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const selectedOption = options.find(option => option.value === value) ?? options[0]
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()
  const controlStyle: React.CSSProperties | undefined = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.settingsCustomThemesInnerCardBg, isDarkMode),
        color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode),
      }
    : undefined
  const menuStyle: React.CSSProperties | undefined = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.settingsCustomThemesCardBg, isDarkMode),
        color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode),
      }
    : undefined

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const selectOption = (nextValue: T) => {
    setOpen(false)
    onChange(nextValue)
  }

  return (
    <div ref={rootRef} className='relative'>
      <button
        type='button'
        className='flex w-full items-center justify-between gap-3 rounded-2xl bg-white/65 px-4 py-3 text-left text-sm font-medium text-neutral-800 outline-none backdrop-blur-xl transition-[background-color,color] duration-150 hover:bg-white/90 focus-visible:ring-2 focus-visible:ring-blue-400/60 dark:bg-black/20 dark:text-neutral-100 dark:hover:bg-black/30 dark:focus-visible:ring-orange-400/60'
        style={controlStyle}
        onClick={() => setOpen(previous => !previous)}
        aria-haspopup='listbox'
        aria-expanded={open}
        aria-label={ariaLabel}
      >
        <span>{selectedOption?.label}</span>
        <ChevronDown
          size={18}
          strokeWidth={2.25}
          className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          aria-hidden='true'
        />
      </button>

      {open && (
        <div
          role='listbox'
          className='absolute left-0 right-0 top-full z-[1410] mt-2 overflow-hidden rounded-2xl bg-white/95 p-1.5 backdrop-blur-xl dark:bg-neutral-950/95'
          style={menuStyle}
        >
          {options.map(option => {
            const isSelected = option.value === value
            const optionStyle: React.CSSProperties | undefined = customThemeEnabled
              ? isSelected
                ? {
                    backgroundColor: getThemeModeColor(customTheme.colors.composerToggleActiveBg, isDarkMode),
                    color: getThemeModeColor(customTheme.colors.composerToggleActiveText, isDarkMode),
                  }
                : { color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode) }
              : undefined

            return (
              <button
                key={option.value}
                type='button'
                role='option'
                aria-selected={isSelected}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-sm transition-[background-color,color] duration-150 ${
                  isSelected
                    ? 'bg-blue-100 text-blue-800 dark:bg-orange-500/20 dark:text-orange-100'
                    : 'text-neutral-800 hover:bg-black/5 dark:text-neutral-100 dark:hover:bg-white/10'
                }`}
                style={optionStyle}
                onClick={() => selectOption(option.value)}
              >
                <span>{option.label}</span>
                {isSelected && <Check size={17} strokeWidth={2.5} aria-hidden='true' />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

const PROJECT_ROW_VISIBILITY_STYLE: React.CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: '52px',
}

const CONVERSATION_ROW_VISIBILITY_STYLE: React.CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: '44px',
}

const SIDEBAR_ROW_ACTIONS_OVERLAY_BASE_CLASS =
  'pointer-events-none absolute right-1 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 rounded-full bg-white/85 p-1 opacity-0 backdrop-blur-xl transition-opacity dark:bg-neutral-950/85'
const SIDEBAR_ROW_ACTION_BUTTON_CLASS =
  'pointer-events-auto mt-0 flex h-7 w-7 shrink-0 items-center justify-center p-0'

interface SidebarConversationPage {
  conversations: Conversation[]
  nextCursor: string | null
  hasMore: boolean
}

interface SidebarInfiniteConversationData {
  pages: SidebarConversationPage[]
  pageParams: unknown[]
}

interface ProjectAccordionItemProps {
  project: SidebarProject
  isExpanded: boolean
  isCollapsed: boolean
  isTouchPrimary: boolean
  activeConversationId: ConversationId | null
  favoriteConversationIds: Set<ConversationId>
  hoveredPreviewConversationId?: ConversationId | null
  isElectronMode: boolean
  conversationSortOptions: SidebarConversationSortOptions
  onToggle: (projectId: string) => void
  onSelectConversation: (conversation: Conversation) => void
  onCreateConversation: (project: SidebarProject) => void
  onEditProject: (project: SidebarProject) => void
  onDeleteProject: (project: SidebarProject) => void
  onToggleFavorite: (conversation: Conversation) => void
  onMoveConversation: (conversation: Conversation) => void
  onDeleteConversation: (conversation: Conversation) => void
  enableConversationHoverPreview?: boolean
  onConversationHoverStart?: (conversation: Conversation) => void
  onConversationHoverEnd?: () => void
}

interface ProjectConversationsPanelProps {
  projectId: Project['id']
  activeConversationId: ConversationId | null
  favoriteConversationIds: Set<ConversationId>
  hoveredPreviewConversationId?: ConversationId | null
  isElectronMode: boolean
  conversationSortOptions: SidebarConversationSortOptions
  shouldLoadConversations: boolean
  onSelectConversation: (conversation: Conversation) => void
  onToggleFavorite: (conversation: Conversation) => void
  onMoveConversation: (conversation: Conversation) => void
  onDeleteConversation: (conversation: Conversation) => void
  enableConversationHoverPreview?: boolean
  onConversationHoverStart?: (conversation: Conversation) => void
  onConversationHoverEnd?: () => void
}

const ProjectConversationsPanel: React.FC<ProjectConversationsPanelProps> = memo(
  ({
    projectId,
    activeConversationId,
    favoriteConversationIds,
    hoveredPreviewConversationId = null,
    isElectronMode,
    conversationSortOptions,
    shouldLoadConversations,
    onSelectConversation,
    onToggleFavorite,
    onMoveConversation,
    onDeleteConversation,
    enableConversationHoverPreview = false,
    onConversationHoverStart,
    onConversationHoverEnd,
  }) => {
    const isDarkMode = useHtmlDarkMode()
    const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
    const {
      data: projectConversationsData,
      isLoading: projectConversationsLoading,
      error: projectConversationsError,
      fetchNextPage,
      hasNextPage,
      isFetchingNextPage,
    } = useConversationsByProjectInfinite(projectId, { enabled: shouldLoadConversations })

    const projectConversations = useMemo(
      () => projectConversationsData?.pages.flatMap(page => page.conversations) ?? [],
      [projectConversationsData]
    )

    const sortedConversations = useMemo(() => {
      return sortSidebarConversations(projectConversations, conversationSortOptions)
    }, [conversationSortOptions, projectConversations])

    const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null)
    const { ref: loadMoreRef, isIntersecting } = useIntersectionObserver<HTMLDivElement>({
      root: scrollContainer,
      rootMargin: '0px 0px 120px 0px',
      enabled: shouldLoadConversations && scrollContainer !== null && Boolean(hasNextPage) && !isFetchingNextPage,
    })

    useEffect(() => {
      if (shouldLoadConversations && isIntersecting && hasNextPage && !isFetchingNextPage) {
        fetchNextPage()
      }
    }, [fetchNextPage, hasNextPage, isFetchingNextPage, isIntersecting, shouldLoadConversations])

    const conversationDateGroups = useMemo(
      () => groupConversationsByDate(sortedConversations, conversationSortOptions.field),
      [conversationSortOptions.field, sortedConversations]
    )

    const conversationDateHeaderStyle = useMemo<React.CSSProperties | undefined>(() => {
      if (!customThemeEnabled) return undefined

      return {
        color: getThemeModeColor(customTheme.colors.streamingAnimationColor, isDarkMode),
      }
    }, [customTheme.colors.streamingAnimationColor, customThemeEnabled, isDarkMode])

    if (!shouldLoadConversations) {
      return <div className='pb-2 pr-2 pl-8' aria-hidden='true' />
    }

    return (
      <div ref={setScrollContainer} className='max-h-[min(20rem,40dvh)] overflow-y-auto thin-scrollbar pb-2 pr-2 pl-8'>
        {projectConversationsLoading && (
          <div className='text-xs text-neutral-500 dark:text-neutral-400 py-1'>Loading chats...</div>
        )}
        {projectConversationsError && (
          <div className='text-xs text-red-500 dark:text-red-400 py-1'>Failed to load chats</div>
        )}
        {!projectConversationsLoading && !projectConversationsError && sortedConversations.length === 0 && (
          <div className='text-xs text-neutral-500 dark:text-neutral-400 py-1'>No chats yet</div>
        )}
        {!projectConversationsLoading &&
          !projectConversationsError &&
          conversationDateGroups.map(group => (
            <div key={group.key}>
              <div
                className='px-2 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-blue-600 dark:text-orange-400'
                style={conversationDateHeaderStyle}
              >
                {group.label}
              </div>
              {group.conversations.map(conversation => {
                const isActive = String(activeConversationId) === String(conversation.id)
                const isFavorite = favoriteConversationIds.has(conversation.id)
                const updatedDateLabel = formatDate(conversation.updated_at, true)
                const isPreviewHighlighted =
                  enableConversationHoverPreview &&
                  hoveredPreviewConversationId != null &&
                  String(hoveredPreviewConversationId) === String(conversation.id)

                return (
                  <div
                    key={conversation.id}
                    className='group/conv relative mb-1 min-w-0 overflow-visible rounded-md'
                    style={CONVERSATION_ROW_VISIBILITY_STYLE}
                    onMouseEnter={() => {
                      if (!enableConversationHoverPreview) return
                      onConversationHoverStart?.(conversation)
                    }}
                    onMouseLeave={() => {
                      if (!enableConversationHoverPreview) return
                      onConversationHoverEnd?.()
                    }}
                  >
                    <button
                      type='button'
                      onClick={() => onSelectConversation(conversation)}
                      className={`w-full min-w-0 overflow-hidden text-left rounded-md px-2 py-1.5 text-xs md:text-[11px] lg:text-[12px] transition-colors ${
                        isActive
                          ? 'bg-blue-100 dark:bg-neutral-500/40 text-blue-700 dark:text-orange-300'
                          : isPreviewHighlighted
                            ? 'text-neutral-700 dark:text-neutral-300 bg-neutral-200/60 dark:bg-neutral-800/70'
                            : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-neutral-800/70'
                      }`}
                    >
                      <div className='min-w-0'>
                        <div className='truncate'>{conversation.title || 'Untitled conversation'}</div>
                      </div>
                    </button>
                    <div
                      className={`${SIDEBAR_ROW_ACTIONS_OVERLAY_BASE_CLASS} group-hover/conv:pointer-events-auto group-hover/conv:opacity-100`}
                    >
                      {updatedDateLabel && (
                        <span
                          className='px-2 text-[10px] whitespace-nowrap text-neutral-500 dark:text-neutral-400'
                          style={customThemeEnabled ? { color: getThemeModeColor(customTheme.colors.toolJobsMutedText, isDarkMode) } : undefined}
                        >
                          Updated {updatedDateLabel}
                        </span>
                      )}
                      {isElectronMode && (
                        <Button
                          variant='outline2'
                          size='smaller'
                          rounded='full'
                          className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                          onClick={() => onToggleFavorite(conversation)}
                          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                          aria-label={`${isFavorite ? 'Remove' : 'Add'} ${conversation.title || conversation.id} ${isFavorite ? 'from' : 'to'} favorites`}
                        >
                          <i
                            className={`bx ${isFavorite ? 'bxs-star text-yellow-500' : 'bx-star'} text-[16px] pointer-events-none`}
                            aria-hidden='true'
                          ></i>
                        </Button>
                      )}
                      <Button
                        variant='outline2'
                        size='smaller'
                        rounded='full'
                        className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                        onClick={() => onMoveConversation(conversation)}
                        title='Conversation actions'
                        aria-label={`Conversation actions for ${conversation.title || conversation.id}`}
                      >
                        <i className='bx bx-dots-horizontal-rounded text-lg' aria-hidden='true'></i>
                      </Button>
                      <Button
                        variant='outline2'
                        size='smaller'
                        rounded='full'
                        className={`${SIDEBAR_ROW_ACTION_BUTTON_CLASS} text-red-500 dark:text-red-400`}
                        onClick={() => onDeleteConversation(conversation)}
                        title='Delete conversation'
                        aria-label={`Delete conversation ${conversation.title || conversation.id}`}
                      >
                        <i className='bx bx-trash text-lg' aria-hidden='true'></i>
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        {!projectConversationsLoading && !projectConversationsError && hasNextPage && (
          <div ref={loadMoreRef} className='py-2 text-center text-[10px] text-neutral-500 dark:text-neutral-400'>
            {isFetchingNextPage ? 'Loading more chats...' : 'Load more chats'}
          </div>
        )}
        {!projectConversationsLoading && !projectConversationsError && isFetchingNextPage && !hasNextPage && (
          <div className='py-2 text-center text-[10px] text-neutral-500 dark:text-neutral-400'>Loading more chats...</div>
        )}
      </div>
    )
  }
)

ProjectConversationsPanel.displayName = 'ProjectConversationsPanel'

const ProjectAccordionItem: React.FC<ProjectAccordionItemProps> = memo(
  ({
    project,
    isExpanded,
    isCollapsed,
    isTouchPrimary,
    activeConversationId,
    favoriteConversationIds,
    hoveredPreviewConversationId = null,
    isElectronMode,
    conversationSortOptions,
    onToggle,
    onSelectConversation,
    onCreateConversation,
    onEditProject,
    onDeleteProject,
    onToggleFavorite,
    onMoveConversation,
    onDeleteConversation,
    enableConversationHoverPreview = false,
    onConversationHoverStart,
    onConversationHoverEnd,
  }) => {
    const projectLastActivityDate =
      project.latest_conversation_updated_at || project.updated_at || project.created_at || null
    const projectLastActivityDateLabel = formatDate(projectLastActivityDate)
    const [isConversationPanelReady, setIsConversationPanelReady] = useState(() => isExpanded)
    const [showTouchActions, setShowTouchActions] = useState(false)
    const touchActionsId = React.useId()
    const touchActionsButtonRef = useRef<HTMLButtonElement>(null)

    useEffect(() => {
      if (!isExpanded) {
        setIsConversationPanelReady(false)
        return
      }

      setIsConversationPanelReady(false)
      const timeoutId = window.setTimeout(() => {
        setIsConversationPanelReady(true)
      }, PROJECT_CONVERSATIONS_EXPANSION_DEFER_MS)

      return () => {
        window.clearTimeout(timeoutId)
      }
    }, [isExpanded])

    return (
      <div
        className='sm:mb-1 md:mb-1 lg:mb-1.5 2xl:mb-2 group relative overflow-visible'
        style={PROJECT_ROW_VISIBILITY_STYLE}
      >
        {isCollapsed ? (
          <div
            role='button'
            tabIndex={0}
            onClick={() => onToggle(project.id)}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onToggle(project.id)
              }
            }}
            className='flex w-full cursor-pointer items-center justify-center rounded-lg py-2 text-left transition-transform duration-150 hover:scale-[1.02] active:scale-[0.98]'
            title={project.name}
          >
            <Button
              variant='outline2'
              size='circle'
              rounded='full'
              className='h-10 w-10 text-md font-semibold text-lg md:text-base lg:text-sm xl:text-sm 2xl:text-lg'
            >
              {project.name ? project.name.charAt(0).toUpperCase() : '#'}
            </Button>
          </div>
        ) : (
          <div className='relative overflow-visible rounded-lg transition-colors duration-150'>
            <div className={`group/projectHeader relative min-w-0 rounded-lg px-2 py-2 hover:bg-stone-100/30 dark:hover:bg-yBlack-900/10 ${isTouchPrimary ? 'flex items-center gap-1' : ''}`}>
              <button
                type='button'
                onClick={() => onToggle(project.id)}
                className='flex w-full min-w-0 flex-1 items-start gap-2 text-left'
                aria-expanded={isExpanded}
              >
                <motion.i
                  className='bx bx-chevron-right mt-0.5 inline-flex h-5 w-5 items-center justify-center text-lg leading-none text-neutral-500'
                  animate={{ rotate: isExpanded ? 90 : 0 }}
                  transition={contentSpringTransition}
                  aria-hidden='true'
                />
                <div className='min-w-0 flex-1'>
                  <div className='flex items-center gap-1 min-w-0'>
                    <div className='text-[13px] md:text-[13px] lg:text-[14px] xl:text-[14px] 2xl:text-[15px] font-medium text-neutral-900 dark:text-stone-200 truncate min-w-0 flex-1'>
                      {project.name}
                    </div>
                  </div>
                  {projectLastActivityDateLabel && (
                    <div className='mt-1 text-[11px] text-neutral-500 dark:text-neutral-400'>
                      {projectLastActivityDateLabel}
                    </div>
                  )}
                </div>
              </button>
              {isTouchPrimary ? (
                <div className='flex shrink-0 items-center gap-1'>
                  <button
                    type='button'
                    className='flex size-11 items-center justify-center rounded-full hover:bg-black/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:hover:bg-white/10 dark:focus-visible:ring-orange-400'
                    onClick={() => onCreateConversation(project)}
                    aria-label={`Create new chat in ${project.name}`}
                  >
                    <Plus size={18} aria-hidden='true' />
                  </button>
                  <button
                    ref={touchActionsButtonRef}
                    type='button'
                    className='flex size-11 items-center justify-center rounded-full hover:bg-black/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:hover:bg-white/10 dark:focus-visible:ring-orange-400'
                    onClick={() => setShowTouchActions(open => !open)}
                    onKeyDown={event => {
                      if (event.key !== 'Escape' || !showTouchActions) return
                      event.stopPropagation()
                      setShowTouchActions(false)
                    }}
                    aria-label={`More actions for ${project.name}`}
                    aria-expanded={showTouchActions}
                    aria-controls={touchActionsId}
                  >
                    <MoreHorizontal size={18} aria-hidden='true' />
                  </button>
                </div>
              ) : (
                <div className={`${SIDEBAR_ROW_ACTIONS_OVERLAY_BASE_CLASS} group-hover/projectHeader:pointer-events-auto group-hover/projectHeader:opacity-100 group-focus-within/projectHeader:pointer-events-auto group-focus-within/projectHeader:opacity-100`}>
                  <Button
                    variant='outline2'
                    size='smaller'
                    rounded='full'
                    className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                    onClick={() => onCreateConversation(project)}
                    title='New chat in project'
                    aria-label={`Create new chat in ${project.name}`}
                  >
                    <i className='bx bx-plus text-lg' aria-hidden='true'></i>
                  </Button>
                  <Button
                    variant='outline2'
                    size='smaller'
                    rounded='full'
                    className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                    onClick={() => onEditProject(project)}
                    title='Edit project'
                    aria-label={`Edit project ${project.name}`}
                  >
                    <i className='bx bx-edit text-lg' aria-hidden='true'></i>
                  </Button>
                  <Button
                    variant='outline2'
                    size='smaller'
                    rounded='full'
                    className={`${SIDEBAR_ROW_ACTION_BUTTON_CLASS} text-red-500 dark:text-red-400`}
                    onClick={() => onDeleteProject(project)}
                    title='Delete project'
                    aria-label={`Delete project ${project.name}`}
                  >
                    <i className='bx bx-trash text-lg' aria-hidden='true'></i>
                  </Button>
                </div>
              )}
            </div>

            {isTouchPrimary && (
              <div id={touchActionsId} hidden={!showTouchActions}>
                <div
                  className='mx-2 mb-1 flex gap-1 rounded-lg bg-black/5 p-1 dark:bg-white/10'
                  onKeyDown={event => {
                    if (event.key !== 'Escape') return
                    event.stopPropagation()
                    setShowTouchActions(false)
                    touchActionsButtonRef.current?.focus()
                  }}
                >
                  <button
                    type='button'
                    className='min-h-11 flex-1 rounded-md px-2 text-xs hover:bg-black/5 dark:hover:bg-white/10'
                    onClick={() => {
                      setShowTouchActions(false)
                      onEditProject(project)
                    }}
                  >
                    Edit project
                  </button>
                  <button
                    type='button'
                    className='min-h-11 flex-1 rounded-md px-2 text-xs text-red-600 hover:bg-black/5 dark:text-red-400 dark:hover:bg-white/10'
                    onClick={() => {
                      setShowTouchActions(false)
                      onDeleteProject(project)
                    }}
                  >
                    Delete project
                  </button>
                </div>
              </div>
            )}

            <AnimatePresence initial={false}>
              {isExpanded && (
                <motion.div
                  key='project-conversations'
                  className='overflow-hidden'
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={PROJECT_CONVERSATIONS_EXPANSION_TRANSITION}
                  layout
                >
                  <ProjectConversationsPanel
                    projectId={project.id}
                    activeConversationId={activeConversationId}
                    favoriteConversationIds={favoriteConversationIds}
                    hoveredPreviewConversationId={hoveredPreviewConversationId}
                    isElectronMode={isElectronMode}
                    conversationSortOptions={conversationSortOptions}
                    shouldLoadConversations={isConversationPanelReady}
                    onSelectConversation={onSelectConversation}
                    onToggleFavorite={onToggleFavorite}
                    onMoveConversation={onMoveConversation}
                    onDeleteConversation={onDeleteConversation}
                    enableConversationHoverPreview={enableConversationHoverPreview}
                    onConversationHoverStart={onConversationHoverStart}
                    onConversationHoverEnd={onConversationHoverEnd}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {isCollapsed && (
          <div className='absolute left-full ml-2 top-1/2 -translate-y-1/2 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-200 z-50'>
            <div className='bg-neutral-900 dark:bg-neutral-700 text-white dark:text-neutral-100 px-3 py-2 rounded-lg shadow-lg text-sm whitespace-nowrap max-w-xs'>
              <div className='font-medium flex items-center gap-1'>
                <span>{project.name}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }
)

ProjectAccordionItem.displayName = 'ProjectAccordionItem'

const SideBar: React.FC<SideBarProps> = ({
  limit = 100,
  className = '',
  projects = [],
  activeConversationId = null,
}) => {
  const dispatch = useAppDispatch()
  const { userId } = useAuth()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()
  const isElectronMode = isNativeShell
  const isTouchPrimary = useIsTouchPrimary()

  const [conversationTab, setConversationTab] = useState<ConversationTab>('recent')
  const [showEditProjectModal, setShowEditProjectModal] = useState(false)
  const [editingProject, setEditingProject] = useState<SidebarProject | null>(null)
  const [showMoveModal, setShowMoveModal] = useState(false)
  const [conversationAction, setConversationAction] = useState<'move' | 'copy' | null>(null)
  const [copyingConversation, setCopyingConversation] = useState(false)
  const copyingConversationRef = useRef(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const [showMoveConfirm, setShowMoveConfirm] = useState(false)
  const [conversationToMove, setConversationToMove] = useState<Conversation | null>(null)
  const [destinationProject, setDestinationProject] = useState<{ id: string; name: string } | null>(null)
  const [conversationSortOptions, setConversationSortOptions] = useState<SidebarConversationSortOptions>(
    readStoredConversationSortOptions
  )
  const [draftConversationSortOptions, setDraftConversationSortOptions] = useState<SidebarConversationSortOptions>(
    readStoredConversationSortOptions
  )
  const [showConversationSortModal, setShowConversationSortModal] = useState(false)
  const [conversationSortModalPosition, setConversationSortModalPosition] = useState({ top: 96, left: 16 })
  const moveConversationMutation = useMoveConversationToProject()
  // NOTE: 'recent' tab is repurposed as the Projects tab across the app.
  const isProjectsTab = conversationTab !== 'favorites'

  // Track expanded projects in chat sidebar (lazy-load conversations per project)
  const [expandedProjectIds, setExpandedProjectIds] = useState<string[]>([])
  const expandedProjectIdSet = useMemo(() => new Set(expandedProjectIds), [expandedProjectIds])

  // Fetch projects using React Query
  const { data: fetchedProjects = [], isLoading: projectsLoading, error: projectsError } = useProjects()
  const projectData = projects.length > 0 ? projects : fetchedProjects

  const visibleProjects = useMemo(() => projectData.slice(0, LOCAL_MODE_RECENT_PROJECTS_LIMIT), [projectData])

  // Default expand only the latest visible project. Keep user-expanded projects if still visible.
  useEffect(() => {
    setExpandedProjectIds(prevExpanded => {
      const visibleIds = new Set(visibleProjects.map(project => String(project.id)))
      const preserved = prevExpanded.filter(id => visibleIds.has(String(id)))
      if (preserved.length > 0) return preserved
      if (visibleProjects.length === 0) return []
      return [String(visibleProjects[0].id)]
    })
  }, [visibleProjects])

  // Keep favorites tab available across all routes
  const {
    data: favoriteConversations = [],
    isLoading: favoritesLoading,
    error: favoritesError,
  } = useFavoritedConversations(null)

  const displayedFavoriteConversations = useMemo(() => {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return favoriteConversations
    return favoriteConversations.slice(0, limit)
  }, [favoriteConversations, limit])

  const favoriteConversationDateGroups = useMemo(
    () => groupConversationsByDate(displayedFavoriteConversations, 'updated_at'),
    [displayedFavoriteConversations]
  )

  const favoriteConversationIds = useMemo(
    () => new Set(favoriteConversations.map(conversation => conversation.id)),
    [favoriteConversations]
  )

  const loading = isProjectsTab ? projectsLoading : favoritesLoading
  const error = isProjectsTab
    ? projectsError
      ? String(projectsError)
      : null
    : favoritesError
      ? String(favoritesError)
      : null

  const [searchQuery, setSearchQuery] = useState('')
  const [submittedSearch, setSubmittedSearch] = useState('')
  const [searchRole, setSearchRole] = useState<ChatSearchRole>('all')
  const chatSearch = useChatSearch(isProjectsTab ? submittedSearch : '', searchRole)

  const projectNameById = useMemo(() => {
    return new Map<string, string>(
      projectData.map((project): [string, string] => [String(project.id), String(project.name ?? '')])
    )
  }, [projectData])

  const searchHits = useMemo(() => {
    const hits = new Map<string, ChatSearchHit>()
    for (const page of chatSearch.data?.pages ?? []) {
      for (const hit of page.results) hits.set(hit.message_id, hit)
    }
    return hits
  }, [chatSearch.data])
  const sidebarSearchResults = useMemo<SearchResultItem[]>(() => Array.from(searchHits.values(), result => ({
    conversationId: result.conversation_id,
    messageId: result.message_id,
    role: result.role,
    content: result.content,
    conversationTitle: result.conversation_title || 'Untitled conversation',
    createdAt: result.message_created_at,
  })), [searchHits])

  // Floating-only sidebar: keep the rail mounted and use the portal as the only full sidebar UI.
  const [isExpandPortalOpen, setIsExpandPortalOpen] = useState(false)
  const [portalLeftOffset, setPortalLeftOffset] = useState(SIDEBAR_RAIL_WIDTH_PX + SIDEBAR_PORTAL_GAP_PX)
  const [expandPortalWidth, setExpandPortalWidth] = useState(SIDEBAR_PORTAL_MAX_WIDTH_PX)
  // Top offset (px) for the panels; null keeps the desktop `top-3` inset.
  const [portalTopOffset, setPortalTopOffset] = useState<number | null>(null)
  const [previewPortalLeftOffset, setPreviewPortalLeftOffset] = useState(
    SIDEBAR_RAIL_WIDTH_PX + SIDEBAR_PORTAL_GAP_PX + SIDEBAR_PORTAL_MAX_WIDTH_PX + SIDEBAR_PREVIEW_PORTAL_GAP_PX
  )
  const [previewPortalWidth, setPreviewPortalWidth] = useState(SIDEBAR_PREVIEW_PORTAL_MIN_WIDTH_PX)
  const [hoveredPreviewConversation, setHoveredPreviewConversation] = useState<Conversation | null>(null)
  const [hoverPreviewSearchQuery, setHoverPreviewSearchQuery] = useState('')
  const hoverPreviewCloseTimeoutRef = useRef<number | null>(null)
  // Diagonal moves from a row to the preview panel cross neighbouring rows; hover
  // intent holds those swaps (and the close) while the pointer heads to the panel.
  const hoverPreviewPanelRef = useRef<HTMLElement | null>(null)
  const conversationPreviewIntent = useHoverIntent({
    enabled: hoveredPreviewConversation !== null,
    getTargetRect: () => hoverPreviewPanelRef.current?.getBoundingClientRect() ?? null,
  })
  const sidebarRef = useRef<HTMLElement | null>(null)
  const expandButtonRef = useRef<HTMLButtonElement | null>(null)
  const conversationSortButtonRef = useRef<HTMLButtonElement | null>(null)
  const { data: recentConversations = [] } = useRecentConversations(limit)

  const [themePreference, setSelectedThemePreference] = useState(readThemePreference)
  const themeMode = themePreference === 'system' ? 'System' : themePreference === 'dark' ? 'Dark' : 'Light'

  const cycleTheme = useCallback(() => {
    const next = themePreference === 'light' ? 'dark' : themePreference === 'dark' ? 'system' : 'light'
    setThemePreference(next)
    setSelectedThemePreference(next)
  }, [themePreference])

  const clearHoverPreviewCloseTimeout = useCallback(() => {
    if (hoverPreviewCloseTimeoutRef.current !== null) {
      window.clearTimeout(hoverPreviewCloseTimeoutRef.current)
      hoverPreviewCloseTimeoutRef.current = null
    }
  }, [])

  const scheduleHoverPreviewClose = useCallback(() => {
    clearHoverPreviewCloseTimeout()
    hoverPreviewCloseTimeoutRef.current = window.setTimeout(() => {
      hoverPreviewCloseTimeoutRef.current = null
      conversationPreviewIntent.run(() => setHoveredPreviewConversation(null))
    }, SIDEBAR_PREVIEW_CLOSE_DELAY_MS)
  }, [clearHoverPreviewCloseTimeout, conversationPreviewIntent])

  const closeExpandPortal = useCallback(
    (restoreFocus = true) => {
      setIsExpandPortalOpen(false)
      setHoveredPreviewConversation(null)
      clearHoverPreviewCloseTimeout()
      conversationPreviewIntent.cancel()

      if (restoreFocus && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          expandButtonRef.current?.focus()
        })
      }
    },
    [clearHoverPreviewCloseTimeout, conversationPreviewIntent]
  )

  const openExpandPortal = useCallback(() => {
    setIsExpandPortalOpen(true)
  }, [])

  // Phone-width browser clients show the rail as a full-width top bar; desktop uses a thin left rail.
  const isMobile = useIsMobile()
  const horizontalRail = !isNativeShell && isMobile

  useEffect(() => {
    if (!isExpandPortalOpen) return

    const updatePortalAnchor = () => {
      const railRect = sidebarRef.current?.getBoundingClientRect()

      if (horizontalRail) {
        // The top bar spans the viewport, so anchoring to its right edge would push the panel
        // to the far right on wider phones and unfolded foldables. Open below the bar instead.
        const viewportWidth = window.innerWidth
        const panelWidth = Math.max(0, viewportWidth - 16)
        setPortalLeftOffset(8)
        setExpandPortalWidth(panelWidth)
        setPortalTopOffset(Math.max(12, Math.round((railRect?.bottom ?? 0) + 8)))
        setPreviewPortalLeftOffset(8)
        setPreviewPortalWidth(panelWidth)
        return
      }

      setPortalTopOffset(null)
      const baseLeft = railRect?.right ?? SIDEBAR_RAIL_WIDTH_PX
      const desiredLeft = baseLeft + SIDEBAR_PORTAL_GAP_PX
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : SIDEBAR_PORTAL_MAX_WIDTH_PX
      const panelWidth = Math.min(SIDEBAR_PORTAL_MAX_WIDTH_PX, Math.max(280, viewportWidth - 32))
      const maxLeft = Math.max(8, viewportWidth - panelWidth - 8)
      const computedLeft = Math.max(8, Math.min(desiredLeft, maxLeft))

      setPortalLeftOffset(computedLeft)
      setExpandPortalWidth(panelWidth)

      const desiredPreviewLeft = computedLeft + panelWidth + SIDEBAR_PREVIEW_PORTAL_GAP_PX
      const maxPreviewLeft = Math.max(8, viewportWidth - SIDEBAR_PREVIEW_PORTAL_MIN_WIDTH_PX - 8)
      const computedPreviewLeft = Math.max(8, Math.min(desiredPreviewLeft, maxPreviewLeft))
      const availablePreviewWidth = Math.max(
        SIDEBAR_PREVIEW_PORTAL_MIN_WIDTH_PX,
        viewportWidth - computedPreviewLeft - 8
      )
      const computedPreviewWidth = Math.min(SIDEBAR_PREVIEW_PORTAL_MAX_WIDTH_PX, availablePreviewWidth)

      setPreviewPortalLeftOffset(computedPreviewLeft)
      setPreviewPortalWidth(computedPreviewWidth)
    }

    updatePortalAnchor()
    window.addEventListener('resize', updatePortalAnchor)

    return () => {
      window.removeEventListener('resize', updatePortalAnchor)
    }
  }, [horizontalRail, isExpandPortalOpen])

  useEffect(() => {
    if (!isExpandPortalOpen || showConversationSortModal) return

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeExpandPortal()
      }
    }

    window.addEventListener('keydown', handleEscape)
    return () => {
      window.removeEventListener('keydown', handleEscape)
    }
  }, [closeExpandPortal, isExpandPortalOpen, showConversationSortModal])

  const previousPathnameRef = useRef(location.pathname)

  useEffect(() => {
    const pathChanged = previousPathnameRef.current !== location.pathname
    if (pathChanged && isExpandPortalOpen) {
      closeExpandPortal(false)
    }
    previousPathnameRef.current = location.pathname
  }, [closeExpandPortal, isExpandPortalOpen, location.pathname])

  useEffect(() => {
    if (!isProjectsTab) {
      setSearchQuery('')
      setSubmittedSearch('')
    }
  }, [isProjectsTab])

  useEffect(() => {
    setHoverPreviewSearchQuery('')
  }, [hoveredPreviewConversation?.id])

  useEffect(() => {
    return () => {
      clearHoverPreviewCloseTimeout()
    }
  }, [clearHoverPreviewCloseTimeout])

  const handleSearchChange = (value: string) => {
    setSearchQuery(value)
    if (value.trim() !== submittedSearch) setSubmittedSearch('')
  }

  const handleSearchSubmit = () => {
    const trimmedQuery = searchQuery.trim()
    if (trimmedQuery && trimmedQuery === submittedSearch) {
      void chatSearch.refetch()
    } else {
      setSubmittedSearch(trimmedQuery)
    }
  }

  const handleSearchResultClick = (_conversationId: ConversationId, messageId: string) => {
    const match = searchHits.get(messageId)
    if (!match) return

    closeExpandPortal(false)
    navigate(getSearchResultHref(match))
    setSearchQuery('')
    setSubmittedSearch('')
  }

  const handleConversationHoverStart = useCallback(
    (conversation: Conversation) => {
      if (!isExpandPortalOpen) return
      clearHoverPreviewCloseTimeout()
      conversationPreviewIntent.run(() => setHoveredPreviewConversation(conversation))
    },
    [clearHoverPreviewCloseTimeout, conversationPreviewIntent, isExpandPortalOpen]
  )

  // Leaving a row drops any swap still deferred for it, then starts the close timer.
  const handleConversationHoverEnd = useCallback(() => {
    conversationPreviewIntent.cancel()
    scheduleHoverPreviewClose()
  }, [conversationPreviewIntent, scheduleHoverPreviewClose])

  const handleSelect = (id: ConversationId) => {
    const conversation = favoriteConversations.find(c => c.id === id)
    closeExpandPortal(false)
    navigate(`/chat/${conversation?.project_id || 'unknown'}/${id}`)
  }

  const handleProjectConversationSelect = useCallback(
    (conversation: Conversation) => {
      closeExpandPortal(false)
      navigate(`/chat/${conversation.project_id || 'unknown'}/${conversation.id}`)
    },
    [closeExpandPortal, dispatch, navigate]
  )

  const handlePreviewMessageSelect = useCallback(
    (messageId: string) => {
      if (!hoveredPreviewConversation) return

      const targetConversation = hoveredPreviewConversation
      const encodedMessageId = encodeURIComponent(String(messageId))

      closeExpandPortal(false)
      setHoverPreviewSearchQuery('')
      navigate(`/chat/${targetConversation.project_id || 'unknown'}/${targetConversation.id}#${encodedMessageId}`)
    },
    [closeExpandPortal, dispatch, hoveredPreviewConversation, navigate]
  )

  const handleToggleProjectExpansion = useCallback(
    (projectId: string) => {
      const normalizedProjectId = String(projectId)
      const projectConversationsQueryKey = ['conversations', 'project', normalizedProjectId]
      const projectConversationsInfiniteQueryKey = ['conversations', 'project', normalizedProjectId, 'infinite']

      if (!isExpandPortalOpen) {
        queryClient.invalidateQueries({ queryKey: projectConversationsQueryKey, refetchType: 'none' })
        queryClient.invalidateQueries({ queryKey: projectConversationsInfiniteQueryKey, refetchType: 'none' })
        setExpandedProjectIds(prev => (prev.includes(normalizedProjectId) ? prev : [normalizedProjectId, ...prev]))
        openExpandPortal()
        return
      }

      setExpandedProjectIds(prev => {
        const isCurrentlyExpanded = prev.includes(normalizedProjectId)

        if (!isCurrentlyExpanded) {
          queryClient.invalidateQueries({ queryKey: projectConversationsQueryKey, refetchType: 'none' })
          queryClient.invalidateQueries({ queryKey: projectConversationsInfiniteQueryKey, refetchType: 'none' })
        }

        return isCurrentlyExpanded ? prev.filter(id => id !== normalizedProjectId) : [...prev, normalizedProjectId]
      })
    },
    [isExpandPortalOpen, openExpandPortal, queryClient]
  )

  const handleDeleteSidebarProject = useCallback(
    async (project: SidebarProject) => {
      const shouldDelete = window.confirm(`Delete project "${project.name}"? This action cannot be undone.`)
      if (!shouldDelete) return

      try {
        await dispatch(deleteProject({ id: project.id })).unwrap()

        setExpandedProjectIds(prev => prev.filter(id => String(id) !== String(project.id)))

        if (userId) {
          queryClient.setQueryData<SidebarProject[]>(['projects', userId], previous =>
            previous ? previous.filter(item => String(item.id) !== String(project.id)) : previous
          )
        }

        queryClient.setQueryData<Conversation[]>(['conversations'], previous =>
          previous ? previous.filter(item => String(item.project_id) !== String(project.id)) : previous
        )
        queryClient.setQueriesData<Conversation[]>({ queryKey: ['conversations', 'recent'] }, previous =>
          previous ? previous.filter(item => String(item.project_id) !== String(project.id)) : previous
        )
        queryClient.removeQueries({ queryKey: ['conversations', 'project', project.id] })
        queryClient.removeQueries({ queryKey: ['conversations', 'project', project.id, 'infinite'] })

        queryClient.invalidateQueries({ queryKey: ['projects'] })
        queryClient.invalidateQueries({ queryKey: ['conversations'] })
      } catch (deleteError) {
        console.error('Failed to delete project from sidebar:', deleteError)
      }
    },
    [dispatch, queryClient, userId]
  )

  const handleDeleteSidebarConversation = useCallback(
    async (conversation: Conversation) => {
      const label = conversation.title || `Conversation ${conversation.id}`
      const shouldDelete = window.confirm(`Delete conversation "${label}"? This action cannot be undone.`)
      if (!shouldDelete) return

      const wasActiveConversation = String(activeConversationId) === String(conversation.id)
      const previousHistoryEntry = typeof window !== 'undefined' ? window.history.state?.idx : null

      try {
        await dispatch(deleteConversation({ id: conversation.id })).unwrap()

        queryClient.setQueryData<Conversation[]>(['conversations', 'project', conversation.project_id], previous =>
          previous ? previous.filter(item => String(item.id) !== String(conversation.id)) : previous
        )
        queryClient.setQueryData<SidebarInfiniteConversationData>(
          ['conversations', 'project', conversation.project_id, 'infinite'],
          previous =>
            previous
              ? {
                  ...previous,
                  pages: previous.pages.map(page => ({
                    ...page,
                    conversations: page.conversations.filter(item => String(item.id) !== String(conversation.id)),
                  })),
                }
              : previous
        )
        queryClient.setQueryData<Conversation[]>(['conversations'], previous =>
          previous ? previous.filter(item => String(item.id) !== String(conversation.id)) : previous
        )
        queryClient.setQueriesData<Conversation[]>({ queryKey: ['conversations', 'recent'] }, previous =>
          previous ? previous.filter(item => String(item.id) !== String(conversation.id)) : previous
        )
        queryClient.setQueriesData<Conversation[]>({ queryKey: ['conversations', 'favorites'] }, previous =>
          previous ? previous.filter(item => String(item.id) !== String(conversation.id)) : previous
        )

        if (wasActiveConversation) {
          closeExpandPortal(false)

          if (previousHistoryEntry != null && previousHistoryEntry > 0) {
            navigate(-1)
          } else {
            const fallbackConversation = recentConversations.find(candidate => {
              if (String(candidate.id) === String(conversation.id)) return false
              return String(candidate.project_id) === String(conversation.project_id)
            })

            if (fallbackConversation?.id && fallbackConversation.project_id) {
              navigate(`/chat/${fallbackConversation.project_id}/${fallbackConversation.id}`, { replace: true })
            } else {
              navigate('/homepage', { replace: true })
            }
          }
        }

        queryClient.invalidateQueries({ queryKey: ['projects'] })
        queryClient.invalidateQueries({ queryKey: ['conversations'] })
      } catch (deleteError) {
        console.error('Failed to delete conversation from sidebar:', deleteError)
      }
    },
    [activeConversationId, closeExpandPortal, dispatch, navigate, queryClient, recentConversations]
  )

  const handleOpenMoveConversation = useCallback((conversation: Conversation) => {
    if (copyingConversationRef.current) return
    setConversationToMove(conversation)
    setConversationAction(null)
    setCopyError(null)
    setDestinationProject(null)
    setShowMoveConfirm(false)
    setShowMoveModal(true)
  }, [])

  const closeConversationActions = useCallback(() => {
    if (copyingConversationRef.current) return
    setShowMoveModal(false)
    setConversationAction(null)
    setCopyError(null)
  }, [])

  const confirmCopyConversation = useCallback(async () => {
    if (!conversationToMove || copyingConversationRef.current) return
    copyingConversationRef.current = true
    setCopyingConversation(true)
    setCopyError(null)
    try {
      const result = await cloneConversation(conversationToMove.id)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['projects'] }),
        queryClient.invalidateQueries({ queryKey: ['conversations'] }),
      ])
      setShowMoveModal(false)
      setConversationToMove(null)
      navigate(`/chat/${result.project_id || conversationToMove.project_id || 'unknown'}/${result.id}`)
    } catch (error) {
      console.error('Failed to copy conversation:', error)
      setCopyError('Could not copy the conversation. Try again.')
    } finally {
      copyingConversationRef.current = false
      setCopyingConversation(false)
    }
  }, [conversationToMove, queryClient, navigate])

  const handleSelectDestinationProject = useCallback((project: { id: string; name: string }) => {
    setDestinationProject(project)
    setShowMoveModal(false)
    setShowMoveConfirm(true)
  }, [])

  const handleCancelMoveProject = useCallback(() => {
    setShowMoveConfirm(false)
    setDestinationProject(null)
  }, [])

  const confirmMoveProject = useCallback(async () => {
    if (!conversationToMove || !destinationProject) return

    const sourceProjectId = conversationToMove.project_id || null

    await moveConversationMutation.mutateAsync({
      conversationId: conversationToMove.id,
      sourceProjectId,
      destinationProjectId: destinationProject.id,
    })

    setShowMoveConfirm(false)
    setShowMoveModal(false)
    setConversationToMove(null)
    setDestinationProject(null)
  }, [conversationToMove, destinationProject, moveConversationMutation])

  const handleToggleFavorite = useCallback(
    async (conversation: Conversation) => {
      if (!isElectronMode) return

      const nextFavorite = favoriteConversationIds.has(conversation.id) ? 0 : 1
      const updatedConversation = { ...conversation, favorite: nextFavorite }

      queryClient.setQueriesData<Conversation[]>({ queryKey: ['conversations', 'favorites'] }, previous => {
        if (nextFavorite === 1) {
          const existingItems = previous || []
          return [updatedConversation, ...existingItems.filter(item => String(item.id) !== String(conversation.id))]
        }

        return previous ? previous.filter(item => String(item.id) !== String(conversation.id)) : previous
      })

      try {
        await localApi.patch(`/app/conversations/${conversation.id}/favorite`, { favorite: nextFavorite })
        queryClient.invalidateQueries({ queryKey: ['conversations', 'favorites'] })
      } catch (error) {
        queryClient.invalidateQueries({ queryKey: ['conversations', 'favorites'] })
        console.error('Failed to update conversation favorite from sidebar:', error)
      }
    },
    [favoriteConversationIds, isElectronMode, queryClient]
  )

  const handleCreateConversationForProject = useCallback(
    async (project: SidebarProject) => {
      try {
        const createdConversation = await dispatch(
          createConversation({
            projectId: project.id,
            title: `${project.name} Conversation`,
            cwd: project.cwd || null,
          })
        ).unwrap()

        setExpandedProjectIds(prev => {
          const normalizedProjectId = String(project.id)
          return prev.includes(normalizedProjectId) ? prev : [normalizedProjectId, ...prev]
        })

        queryClient.setQueryData<Conversation[]>(['conversations', 'project', project.id], previous => {
          const previousItems = previous || []
          return [createdConversation, ...previousItems.filter(item => item.id !== createdConversation.id)]
        })
        queryClient.setQueryData<SidebarInfiniteConversationData>(
          ['conversations', 'project', project.id, 'infinite'],
          previous => {
            if (!previous || previous.pages.length === 0) {
              return {
                pages: [{ conversations: [createdConversation], nextCursor: null, hasMore: false }],
                pageParams: [undefined],
              }
            }

            return {
              ...previous,
              pages: [
                {
                  ...previous.pages[0],
                  conversations: [
                    createdConversation,
                    ...previous.pages[0].conversations.filter(item => item.id !== createdConversation.id),
                  ],
                },
                ...previous.pages.slice(1),
              ],
            }
          }
        )

        queryClient.setQueryData<Conversation[]>(['conversations'], previous => {
          const previousItems = previous || []
          return [createdConversation, ...previousItems.filter(item => item.id !== createdConversation.id)]
        })

        queryClient.setQueriesData<Conversation[]>({ queryKey: ['conversations', 'recent'] }, previous => {
          const previousItems = previous || []
          return [createdConversation, ...previousItems.filter(item => item.id !== createdConversation.id)]
        })

        const activityTimestamp =
          createdConversation.updated_at || createdConversation.created_at || new Date().toISOString()
        const debugProjectOrder =
          typeof window !== 'undefined' && window.localStorage.getItem('sidebar:debugProjectOrder') === 'true'
        const previousProjectOrder = userId
          ? queryClient.getQueryData<SidebarProject[]>(['projects', userId])?.map(item => item.id)
          : undefined

        const applyProjectActivityOrdering = (previousProjects?: SidebarProject[]) => {
          if (!previousProjects || previousProjects.length === 0) return previousProjects

          const updatedProjects = previousProjects.map(existingProject => {
            if (String(existingProject.id) !== String(project.id)) return existingProject

            return {
              ...existingProject,
              updated_at: activityTimestamp,
              latest_conversation_updated_at: activityTimestamp,
            }
          })

          updatedProjects.sort((a, b) => {
            const getSortTime = (item: SidebarProject) => {
              const candidate = item.latest_conversation_updated_at || item.updated_at || item.created_at
              return candidate ? new Date(candidate).getTime() : 0
            }
            return getSortTime(b) - getSortTime(a)
          })

          return updatedProjects
        }

        if (userId) {
          queryClient.setQueryData<SidebarProject[]>(['projects', userId], applyProjectActivityOrdering)

          if (debugProjectOrder) {
            const nextProjectOrder = queryClient
              .getQueryData<SidebarProject[]>(['projects', userId])
              ?.map(item => item.id)
            console.debug('[SideBar] project order after creating conversation', {
              projectId: project.id,
              conversationId: createdConversation.id,
              previousProjectOrder,
              nextProjectOrder,
            })
          }
        }

        // Mark projects stale, but do not immediately refetch active queries.
        // Immediate refetch can return slightly stale ordering from backend and cause
        // the just-promoted project row to "jump" back down momentarily.
        queryClient.invalidateQueries({ queryKey: ['projects'], refetchType: 'none' })

        closeExpandPortal(false)
        const inheritedCwd = createdConversation.cwd || project.cwd || ''
        dispatch(chatSliceActions.ccCwdSet(inheritedCwd))
        navigate(`/chat/${createdConversation.project_id || project.id}/${createdConversation.id}`)
      } catch (createError) {
        console.error('Failed to create conversation from sidebar:', createError)
      }
    },
    [closeExpandPortal, dispatch, navigate, queryClient, userId]
  )

  const handleOpenEditProject = useCallback((project: SidebarProject) => {
    setEditingProject(project)
    setShowEditProjectModal(true)
  }, [])

  const handleCloseEditProjectModal = useCallback(() => {
    setShowEditProjectModal(false)
    setEditingProject(null)
  }, [])

  const handleOpenCreateProject = useCallback(() => {
    setEditingProject(null)
    setShowEditProjectModal(true)
  }, [])

  const updateConversationSortModalPosition = useCallback(() => {
    if (typeof window === 'undefined') return

    const rect = conversationSortButtonRef.current?.getBoundingClientRect()
    if (!rect) return

    const viewportPadding = 8
    const width = Math.min(CONVERSATION_SORT_POPOVER_WIDTH_PX, window.innerWidth - viewportPadding * 2)
    const desiredLeft = rect.right - width
    const left = Math.max(viewportPadding, Math.min(desiredLeft, window.innerWidth - width - viewportPadding))
    const desiredTop = rect.bottom + CONVERSATION_SORT_POPOVER_GAP_PX
    const top = Math.max(viewportPadding, Math.min(desiredTop, window.innerHeight - viewportPadding - 120))

    setConversationSortModalPosition({ top, left })
  }, [])

  const handleOpenConversationSortModal = useCallback(() => {
    setDraftConversationSortOptions(conversationSortOptions)
    updateConversationSortModalPosition()
    setShowConversationSortModal(true)
  }, [conversationSortOptions, updateConversationSortModalPosition])

  const handleCloseConversationSortModal = useCallback(() => {
    setShowConversationSortModal(false)
  }, [])

  const handleApplyConversationSortOptions = useCallback(() => {
    setConversationSortOptions(draftConversationSortOptions)
    setShowConversationSortModal(false)
  }, [draftConversationSortOptions])

  useEffect(() => {
    try {
      window.localStorage.setItem(CONVERSATION_SORT_STORAGE_KEY, JSON.stringify(conversationSortOptions))
    } catch (error) {
      console.warn('Failed to persist sidebar conversation sort options:', error)
    }
  }, [conversationSortOptions])

  useEffect(() => {
    if (!showConversationSortModal) return

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleCloseConversationSortModal()
    }

    updateConversationSortModalPosition()
    window.addEventListener('resize', updateConversationSortModalPosition)
    window.addEventListener('scroll', updateConversationSortModalPosition, true)
    window.addEventListener('keydown', handleEscape)

    return () => {
      window.removeEventListener('resize', updateConversationSortModalPosition)
      window.removeEventListener('scroll', updateConversationSortModalPosition, true)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [handleCloseConversationSortModal, showConversationSortModal, updateConversationSortModalPosition])

  const handleSidebarProjectCreated = useCallback(
    async (project: Project) => {
      const projectWithLatest: SidebarProject = {
        ...project,
        latest_conversation_updated_at: null,
      }

      if (userId) {
        queryClient.setQueryData<SidebarProject[]>(['projects', userId], previous => {
          const existingProjects = previous || []
          return [
            projectWithLatest,
            ...existingProjects.filter(existingProject => String(existingProject.id) !== String(project.id)),
          ]
        })
      }

      setExpandedProjectIds(prev => {
        const normalizedProjectId = String(project.id)
        return prev.includes(normalizedProjectId) ? prev : [normalizedProjectId, ...prev]
      })

      await handleCreateConversationForProject(projectWithLatest)
    },
    [handleCreateConversationForProject, queryClient, userId]
  )

  const sidebarActions = useMemo(
    () => [
      {
        key: 'theme',
        label: themeMode,
        icon:
          themeMode === 'System' ? (
            <Monitor className='h-5 w-5' aria-hidden='true' />
          ) : themeMode === 'Dark' ? (
            <Moon className='h-5 w-5' aria-hidden='true' />
          ) : (
            <Sun className='h-5 w-5' aria-hidden='true' />
          ),
        onClick: cycleTheme,
        title: `Theme: ${themeMode} (click to change)`,
        ariaLabel: `Theme: ${themeMode}`,
      },
      {
        key: 'logging',
        label: 'Logging',
        icon: <BarChart3 className='h-5 w-5' strokeWidth={2.25} aria-hidden='true' />,
        onClick: () => navigate('/logging'),
        title: 'Open logging',
        ariaLabel: 'Open logging',
      },
      {
        key: 'settings',
        label: 'Settings',
        icon: <Settings className='h-5 w-5' strokeWidth={2.25} aria-hidden='true' />,
        onClick: () => navigate('/settings'),
        title: 'Open settings',
        ariaLabel: 'Open settings',
      },
    ],
    [cycleTheme, navigate, themeMode]
  )

  const renderSidebarBody = (
    renderCollapsed: boolean,
    enableMiniHoverPreview: boolean = false,
    hoveredConversationId: ConversationId | null = null
  ) => {
    const actionIconShellClass = renderCollapsed
      ? 'flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-transparent dark:bg-transparent text-stone-900 dark:text-neutral-300'
      : 'flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-transparent dark:bg-neutral-900 dark:text-neutral-300 text-neutral-100'

    return (
      <>
        {!renderCollapsed && (
          <div className='px-2 pb-2'>
            <div className='rounded-full p-1'>
              <div className='grid grid-cols-2 gap-1'>
                <button
                  type='button'
                  onClick={() => setConversationTab('recent')}
                  className={`rounded-full px-3 py-2 text-sm font-semibold transition-[background-color,color,transform] duration-150 ${
                    conversationTab === 'recent'
                      ? 'bg-white/80 text-neutral-900 shadow-[0_0_8px_rgba(15,23,42,0.08)] dark:bg-white/15 dark:text-neutral-100 dark:shadow-none'
                      : 'text-neutral-500 hover:bg-white/45 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-neutral-200'
                  }`}
                >
                  Projects
                </button>
                <button
                  type='button'
                  onClick={() => setConversationTab('favorites')}
                  className={`rounded-full px-3 py-2 text-sm font-semibold transition-[background-color,color,transform] duration-150 ${
                    conversationTab === 'favorites'
                      ? 'bg-white/80 text-neutral-900 shadow-[0_0_8px_rgba(15,23,42,0.08)] dark:bg-white/15 dark:text-neutral-100 dark:shadow-none'
                      : 'text-neutral-500 hover:bg-white/45 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-neutral-200'
                  }`}
                >
                  Favorites
                </button>
              </div>
            </div>
          </div>
        )}

        {!renderCollapsed && isProjectsTab && (
          <>
            <div className='px-2 pb-2 relative z-50'>
              <SearchList
                value={searchQuery}
                onChange={handleSearchChange}
                onSubmit={handleSearchSubmit}
                results={sidebarSearchResults}
                loading={chatSearch.isFetching && !chatSearch.data}
                failed={!isHostClient || (chatSearch.isError && !chatSearch.isFetchNextPageError)}
                submitted={!!submittedSearch}
                role={searchRole}
                onRoleChange={setSearchRole}
                onLoadMore={chatSearch.hasNextPage ? () => void chatSearch.fetchNextPage({ cancelRefetch: false }) : undefined}
                loadingMore={chatSearch.isFetchingNextPage}
                loadMoreFailed={chatSearch.isFetchNextPageError}
                onResultClick={handleSearchResultClick}
                placeholder='Search chat...'
                dropdownVariant='neutral'
                dropdownZIndex={enableMiniHoverPreview ? 1301 : 50}
                inputRounding='full'
                fillViewport
                inputClassName='border-0 bg-white/55 px-4 py-2.5 text-neutral-800 placeholder:text-neutral-500 shadow-none outline-none focus:border-transparent focus:ring-2 focus:ring-blue-400/50 dark:border-0 dark:bg-white/10 dark:text-neutral-100 dark:placeholder:text-neutral-400 dark:focus:border-transparent dark:focus:ring-orange-400/40'
              />
            </div>
            <div className='px-2 pb-2'>
              <div className='flex items-center gap-2'>
                <button
                  onClick={handleOpenCreateProject}
                  className='group flex min-w-0 flex-1 items-center justify-center gap-2 rounded-full bg-white/80 px-3 py-2.5 shadow-[0_0_8px_rgba(15,23,42,0.08)] backdrop-blur-sm dark:bg-white/10 dark:text-neutral-100 dark:shadow-[0_0_8px_rgba(15,23,42,0.38)]'
                  title='Create a new project'
                  aria-label='Create a new project'
                >
                  <i className='bx bx-plus flex h-5 w-5 items-center justify-center text-lg leading-none transition-transform duration-100 group-active:scale-90'></i>
                  <span className='truncate text-sm font-medium leading-5'>New Project</span>
                </button>
                <button
                  ref={conversationSortButtonRef}
                  type='button'
                  onClick={handleOpenConversationSortModal}
                  className='group flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/80 shadow-[0_0_8px_rgba(15,23,42,0.08)] backdrop-blur-sm transition-transform duration-100 active:scale-95 dark:bg-white/10 dark:text-neutral-100 dark:shadow-[0_0_8px_rgba(15,23,42,0.38)]'
                  title='Sort project conversations'
                  aria-label='Sort project conversations'
                  aria-haspopup='dialog'
                  aria-expanded={showConversationSortModal}
                >
                  <i className='bx bx-sort-alt-2 text-xl leading-none transition-transform duration-100 group-active:scale-90' aria-hidden='true'></i>
                </button>
              </div>
            </div>
          </>
        )}

        <div className='flex-1 overflow-y-auto overflow-x-hidden p-2 pt-2 2xl:pt-2 no-scrollbar scroll-fade dark:border-neutral-800 rounded-xl border-t-0'>
          {loading && (
            <div
              className={`text-xs text-gray-500 dark:text-gray-300 px-2 py-1 ${renderCollapsed ? 'text-center' : ''}`}
              title={renderCollapsed ? 'Loading...' : undefined}
            >
              {renderCollapsed ? '...' : 'Loading...'}
            </div>
          )}
          {error && (
            <div
              className={`text-xs text-red-600 dark:text-red-400 px-2 py-1 ${renderCollapsed ? 'text-center' : ''}`}
              role='alert'
              title={renderCollapsed ? error : undefined}
            >
              {renderCollapsed ? '!' : error}
            </div>
          )}

          {isProjectsTab ? (
            <>
              {!renderCollapsed &&
                visibleProjects.map(project => (
                  <ProjectAccordionItem
                    key={project.id}
                    project={project}
                    isExpanded={expandedProjectIdSet.has(String(project.id))}
                    isCollapsed={renderCollapsed}
                    isTouchPrimary={isTouchPrimary}
                    activeConversationId={activeConversationId}
                    favoriteConversationIds={favoriteConversationIds}
                    hoveredPreviewConversationId={hoveredConversationId}
                    isElectronMode={isElectronMode}
                    conversationSortOptions={conversationSortOptions}
                    onToggle={handleToggleProjectExpansion}
                    onSelectConversation={handleProjectConversationSelect}
                    onCreateConversation={handleCreateConversationForProject}
                    onEditProject={handleOpenEditProject}
                    onDeleteProject={handleDeleteSidebarProject}
                    onToggleFavorite={handleToggleFavorite}
                    onMoveConversation={handleOpenMoveConversation}
                    onDeleteConversation={handleDeleteSidebarConversation}
                    enableConversationHoverPreview={enableMiniHoverPreview}
                    onConversationHoverStart={handleConversationHoverStart}
                    onConversationHoverEnd={handleConversationHoverEnd}
                  />
                ))}
              {visibleProjects.length === 0 && !loading && !error && !renderCollapsed && (
                <div className='text-xs text-neutral-500 dark:text-neutral-400 px-2 py-1'>No projects</div>
              )}
            </>
          ) : (
            <>
              {!renderCollapsed &&
                favoriteConversationDateGroups.map(group => (
                  <div key={group.key}>
                    <div className='px-2 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-blue-600 dark:text-orange-400'>
                      {group.label}
                    </div>
                    {group.conversations.map(conv => {
                      const isActive = activeConversationId === conv.id
                      const updatedDateLabel = formatDate(conv.updated_at, true)
                      const isPreviewHighlighted =
                        enableMiniHoverPreview &&
                        hoveredConversationId != null &&
                        String(hoveredConversationId) === String(conv.id)
                      const projectName = conv.project_id ? projectNameById.get(String(conv.project_id)) : undefined

                      return (
                        <div
                          key={conv.id}
                          className='group/fav relative mb-1 min-w-0 overflow-visible rounded-md'
                          style={CONVERSATION_ROW_VISIBILITY_STYLE}
                          onMouseEnter={() => {
                            if (!enableMiniHoverPreview) return
                            handleConversationHoverStart(conv)
                          }}
                          onMouseLeave={() => {
                            if (!enableMiniHoverPreview) return
                            handleConversationHoverEnd()
                          }}
                        >
                          <button
                            type='button'
                            onClick={() => handleSelect(conv.id)}
                            className={`w-full min-w-0 overflow-hidden rounded-md px-2 py-1.5 text-left text-xs transition-colors md:text-[11px] lg:text-[12px] ${
                              isActive
                                ? 'bg-blue-100 text-blue-700 dark:bg-neutral-500/40 dark:text-orange-300'
                                : isPreviewHighlighted
                                  ? 'bg-neutral-200/60 text-neutral-700 dark:bg-neutral-800/70 dark:text-neutral-300'
                                  : 'text-neutral-700 hover:bg-neutral-200/60 dark:text-neutral-300 dark:hover:bg-neutral-800/70'
                            }`}
                          >
                            <div className='min-w-0'>
                              <div className='truncate'>{conv.title || 'Untitled conversation'}</div>
                              {projectName && (
                                <div className='mt-0.5 truncate text-[10px] text-neutral-500 dark:text-neutral-400'>
                                  {projectName}
                                </div>
                              )}
                            </div>
                          </button>
                          <div className={`${SIDEBAR_ROW_ACTIONS_OVERLAY_BASE_CLASS} group-hover/fav:pointer-events-auto group-hover/fav:opacity-100`}>
                            {updatedDateLabel && (
                              <span
                                className='px-2 text-[10px] whitespace-nowrap text-neutral-500 dark:text-neutral-400'
                                style={customThemeEnabled ? { color: getThemeModeColor(customTheme.colors.toolJobsMutedText, isDarkMode) } : undefined}
                              >
                                Updated {updatedDateLabel}
                              </span>
                            )}
                            {isElectronMode && (
                              <Button
                                variant='outline2'
                                size='smaller'
                                rounded='full'
                                className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                                onClick={() => handleToggleFavorite(conv)}
                                title='Remove from favorites'
                                aria-label={`Remove ${conv.title || conv.id} from favorites`}
                              >
                                <i className='bx bxs-star text-[16px] text-yellow-500' aria-hidden='true'></i>
                              </Button>
                            )}
                            <Button
                              variant='outline2'
                              size='smaller'
                              rounded='full'
                              className={SIDEBAR_ROW_ACTION_BUTTON_CLASS}
                              onClick={() => handleOpenMoveConversation(conv)}
                              title='Conversation actions'
                              aria-label={`Conversation actions for ${conv.title || conv.id}`}
                            >
                              <i className='bx bx-dots-horizontal-rounded text-lg' aria-hidden='true'></i>
                            </Button>
                            <Button
                              variant='outline2'
                              size='smaller'
                              rounded='full'
                              className={`${SIDEBAR_ROW_ACTION_BUTTON_CLASS} text-red-500 dark:text-red-400`}
                              onClick={() => handleDeleteSidebarConversation(conv)}
                              title='Delete conversation'
                              aria-label={`Delete conversation ${conv.title || conv.id}`}
                            >
                              <i className='bx bx-trash text-lg' aria-hidden='true'></i>
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ))}
              {displayedFavoriteConversations.length === 0 && !loading && !error && (
                <div
                  className={`text-xs text-neutral-500 dark:text-neutral-400 px-2 py-1 ${renderCollapsed ? 'hidden' : ''}`}
                >
                  No favorite conversations
                </div>
              )}
            </>
          )}
        </div>

        {renderCollapsed && (
          <div className='px-0.5 py-2'>
            {sidebarActions.map(action => (
              <button
                key={action.key}
                type='button'
                onClick={action.onClick}
                title={action.title}
                aria-label={action.ariaLabel}
                className='group flex w-full items-center justify-center rounded-3xl px-0 py-1.5 transition-colors'
              >
                <span
                  className={`${actionIconShellClass} transition-transform duration-100 group-hover:scale-105 group-active:scale-95`}
                >
                  {action.icon}
                </span>
              </button>
            ))}
          </div>
        )}
      </>
    )
  }

  const handleToggleSidebar = useCallback(() => {
    if (isExpandPortalOpen) {
      closeExpandPortal(false)
      return
    }

    openExpandPortal()
  }, [closeExpandPortal, isExpandPortalOpen, openExpandPortal])

  const showExpandedPortal = isExpandPortalOpen
  const hoveredPreviewConversationId = hoveredPreviewConversation?.id ?? null
  const shouldShowConversationPreviewPortal =
    showExpandedPortal && !!hoveredPreviewConversationId
  const sidebarToggleAriaLabel = showExpandedPortal ? 'Close sidebar panel' : 'Open sidebar panel'
  const sidebarToggleIcon = showExpandedPortal ? (
    <PanelLeftClose className='h-5 w-5' strokeWidth={2.25} aria-hidden='true' />
  ) : (
    <PanelLeftOpen className='h-5 w-5' strokeWidth={2.25} aria-hidden='true' />
  )
  const conversationSortThemeStyles = customThemeEnabled
    ? {
        backdrop: {
          backgroundColor: getThemeModeColor(customTheme.colors.authModalBackdrop, isDarkMode),
        } satisfies React.CSSProperties,
        modal: {
          backgroundColor: getThemeModeColor(customTheme.colors.settingsPaneBodyBg, isDarkMode),
          color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode),
        } satisfies React.CSSProperties,
        section: {
          backgroundColor: getThemeModeColor(customTheme.colors.settingsCustomThemesCardBg, isDarkMode),
        } satisfies React.CSSProperties,
        primaryText: {
          color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode),
        } satisfies React.CSSProperties,
        mutedText: {
          color: getThemeModeColor(customTheme.colors.toolJobsMutedText, isDarkMode),
        } satisfies React.CSSProperties,
        button: {
          backgroundColor: getThemeModeColor(customTheme.colors.settingsCustomThemesButtonBg, isDarkMode),
          color: getThemeModeColor(customTheme.colors.settingsCustomThemesButtonText, isDarkMode),
        } satisfies React.CSSProperties,
        activeBadge: {
          backgroundColor: getThemeModeColor(customTheme.colors.composerToggleActiveBg, isDarkMode),
          color: getThemeModeColor(customTheme.colors.composerToggleActiveText, isDarkMode),
        } satisfies React.CSSProperties,
        primaryButton: {
          backgroundColor: getThemeModeColor(customTheme.colors.settingsCustomThemesPrimaryButtonBg, isDarkMode),
          color: getThemeModeColor(customTheme.colors.settingsCustomThemesPrimaryButtonText, isDarkMode),
        } satisfies React.CSSProperties,
      }
    : null

  const {
    data: topLevelUserPreviewMessages = [],
    isLoading: topLevelUserPreviewLoading,
    error: topLevelUserPreviewError,
  } = useLocalTopLevelUserMessages(hoveredPreviewConversationId, shouldShowConversationPreviewPortal)

  // The API projects through generated launch-context roots and returns real prompt IDs.
  const normalizedHoverPreviewSearch = hoverPreviewSearchQuery.trim().toLowerCase()
  const filteredTopLevelUserPreviewMessages = useMemo(() => {
    if (!normalizedHoverPreviewSearch) return topLevelUserPreviewMessages

    return topLevelUserPreviewMessages.filter(message => {
      const searchableContent = [message.note, message.plain_text_content, message.content]
        .filter(Boolean)
        .join('\n')
        .toLowerCase()

      return searchableContent.includes(normalizedHoverPreviewSearch)
    })
  }, [normalizedHoverPreviewSearch, topLevelUserPreviewMessages])

  return (
    <>
      <aside
        ref={sidebarRef}
        className={`sidebar-rail relative z-10 ${horizontalRail ? 'flex h-14 w-full flex-row items-center overflow-x-auto pr-28' : `h-full flex w-12 flex-col overflow-hidden`} flex-shrink-0 bg-transparent dark:bg-transparent ${className}`}
        aria-label='Sidebar rail'
      >
        <div className={`flex shrink-0 items-center justify-center ${horizontalRail ? 'px-1' : 'py-3 my-1 md:py-2.5 lg:p-1 xl:p-1 2xl:px-1 2xl:py-2'}`}>
          <Button
            ref={expandButtonRef}
            variant='outline2'
            size='circle'
            rounded='full'
            onClick={handleToggleSidebar}
            className='mx-auto p-2 transition-transform duration-150 hover:scale-[1.02] active:scale-[0.98]'
            aria-label={sidebarToggleAriaLabel}
            aria-haspopup='dialog'
            aria-expanded={showExpandedPortal}
          >
            {sidebarToggleIcon}
          </Button>
        </div>

        {horizontalRail ? (
          <div className='flex shrink-0 items-center'>
            {sidebarActions.map(action => (
              <button key={action.key} type='button' onClick={action.onClick} title={action.title}
                aria-label={action.ariaLabel} className='flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-stone-900 dark:text-neutral-300'>
                {action.icon}
              </button>
            ))}
          </div>
        ) : renderSidebarBody(true, false, hoveredPreviewConversationId)}
      </aside>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {showExpandedPortal && (
              <motion.div
                className='fixed inset-x-0 bottom-0 z-[1200]'
                style={{ top: 'var(--titlebar-height, 0px)' }}
                initial={false}
              >
                <motion.button
                  type='button'
                  className={`absolute inset-0 rounded-2xl bg-neutral-900/10 dark:bg-neutral-950/45 ${horizontalRail ? '' : 'ml-12'}`}
                  aria-label='Close sidebar panel'
                  onClick={() => closeExpandPortal()}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={softTransition}
                />

                <motion.section
                  role='dialog'
                  aria-modal='true'
                  aria-label='Sidebar panel'
                  className='absolute top-3 bottom-3 overflow-hidden rounded-xl border border-neutral-200/90 bg-white/55 shadow-2xl backdrop-blur-xl dark:border-neutral-700/80 dark:bg-yBlack-900/25'
                  style={{
                    ...(portalTopOffset !== null ? { top: `${portalTopOffset}px` } : null),
                    left: `${portalLeftOffset}px`,
                    width: `${expandPortalWidth}px`,
                    transformOrigin: 'left center',
                  }}
                  initial={{ opacity: 0, x: -16, scale: 0.985 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  exit={{ opacity: 0, x: -10, scale: 0.985 }}
                  transition={shellSpringTransition}
                >
                  <div className='h-full min-h-0 flex flex-col overflow-hidden rounded-xl'>
                    <div className='flex items-center justify-between px-3 py-2 border-b border-neutral-200/80 dark:border-neutral-800/80'>
                      <h2 className='text-sm font-semibold text-neutral-800 dark:text-neutral-100'>Sidebar</h2>
                      <div className='flex items-center gap-1'>
                        <Button
                          variant='outline2'
                          size='circle'
                          rounded='full'
                          className='p-2'
                          onClick={() => closeExpandPortal()}
                          aria-label='Close sidebar panel'
                        >
                          <i className='bx bx-x text-lg' aria-hidden='true'></i>
                        </Button>
                      </div>
                    </div>

                    {renderSidebarBody(false, true, hoveredPreviewConversationId)}
                  </div>
                </motion.section>

                <AnimatePresence>
                  {shouldShowConversationPreviewPortal && (
                    <motion.section
                      ref={hoverPreviewPanelRef}
                      role='dialog'
                      aria-modal='false'
                      aria-label='Top level user messages preview'
                      className='absolute top-3 bottom-3 rounded-xl border border-neutral-200/90 bg-neutral-50 shadow-2xl backdrop-blur-sm dark:border-neutral-700/80 dark:bg-neutral-800'
                      style={{
                        ...(portalTopOffset !== null ? { top: `${portalTopOffset}px` } : null),
                        left: `${previewPortalLeftOffset}px`,
                        width: `${previewPortalWidth}px`,
                        transformOrigin: 'left center',
                      }}
                      onMouseEnter={() => {
                        clearHoverPreviewCloseTimeout()
                        conversationPreviewIntent.cancel()
                      }}
                      onMouseLeave={() => {
                        scheduleHoverPreviewClose()
                      }}
                      initial={{ opacity: 0, x: -12, scale: 0.985 }}
                      animate={{ opacity: 1, x: 0, scale: 1 }}
                      exit={{ opacity: 0, x: -8, scale: 0.985 }}
                      transition={contentSpringTransition}
                    >
                      <div className='h-full min-h-0 flex flex-col'>
                        <div className='px-3 py-2 border-b border-neutral-200/80 dark:border-neutral-800/80 space-y-2'>
                          <div>
                            <h3 className='text-sm font-semibold text-neutral-800 dark:text-neutral-100 truncate'>
                              {hoveredPreviewConversation?.title || 'Untitled conversation'}
                            </h3>
                            <p className='text-[11px] text-neutral-500 dark:text-neutral-400'>
                              Top-level user messages
                            </p>
                          </div>

                          <div className='relative'>
                            <input
                              type='text'
                              value={hoverPreviewSearchQuery}
                              onChange={event => setHoverPreviewSearchQuery(event.target.value)}
                              placeholder='Search messages in this preview...'
                              className='w-full rounded-md border border-neutral-200 bg-neutral-50 px-2.5 py-1.5 text-xs text-neutral-800 outline-none focus:border-blue-400 dark:border-neutral-700 dark:bg-neutral-900/80 dark:text-neutral-100 dark:focus:border-orange-400'
                            />
                          </div>
                        </div>

                        <div className='flex-1 min-h-0 overflow-y-auto thin-scrollbar p-3 space-y-2'>
                          {topLevelUserPreviewLoading && (
                            <div className='text-xs text-neutral-500 dark:text-neutral-400'>
                              Loading top-level messages...
                            </div>
                          )}

                          {!topLevelUserPreviewLoading && topLevelUserPreviewError && (
                            <div className='text-xs text-red-500 dark:text-red-400'>
                              {String(topLevelUserPreviewError) || 'Failed to load messages'}
                            </div>
                          )}

                          {!topLevelUserPreviewLoading &&
                            !topLevelUserPreviewError &&
                            topLevelUserPreviewMessages.length === 0 && (
                              <div className='text-xs text-neutral-500 dark:text-neutral-400'>
                                No top-level user messages
                              </div>
                            )}

                          {!topLevelUserPreviewLoading &&
                            !topLevelUserPreviewError &&
                            topLevelUserPreviewMessages.length > 0 &&
                            filteredTopLevelUserPreviewMessages.length === 0 && (
                              <div className='text-xs text-neutral-500 dark:text-neutral-400'>
                                No messages match "{hoverPreviewSearchQuery}".
                              </div>
                            )}

                          {!topLevelUserPreviewLoading &&
                            !topLevelUserPreviewError &&
                            filteredTopLevelUserPreviewMessages.map(message => (
                              <button
                                type='button'
                                key={message.id}
                                onClick={() => handlePreviewMessageSelect(String(message.id))}
                                className='w-full text-left rounded-lg border border-neutral-200/80 bg-neutral-50 px-3 py-2 transition-colors hover:bg-neutral-100 dark:border-neutral-700/70 dark:bg-neutral-900/80 dark:hover:bg-neutral-800'
                                title='Open this conversation branch'
                              >
                                <MarkdownContent
                                  content={message.note || message.plain_text_content || message.content}
                                  className='text-[11px] font-medium text-blue-600 dark:text-orange-400 prose-p:my-0 prose-pre:my-2 prose-ul:my-1 prose-ol:my-1'
                                />
                              </button>
                            ))}
                        </div>
                      </div>
                    </motion.section>
                  )}
                </AnimatePresence>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Project Conversation Sort Modal */}
      {showConversationSortModal && (
        <div
          className='fixed inset-0 z-[1300] bg-neutral-950/10 backdrop-blur-[2px] dark:bg-black/30'
          style={conversationSortThemeStyles?.backdrop}
          onClick={handleCloseConversationSortModal}
        >
          <section
            role='dialog'
            aria-modal='true'
            aria-labelledby='conversation-sort-title'
            className='fixed w-[calc(100vw-16px)] max-w-sm overflow-visible rounded-[1.75rem] bg-neutral-50/95 p-5 text-neutral-900 backdrop-blur-xl dark:bg-neutral-900/95 dark:text-neutral-100'
            style={{
              ...conversationSortThemeStyles?.modal,
              top: `${conversationSortModalPosition.top}px`,
              left: `${conversationSortModalPosition.left}px`,
              width: `${CONVERSATION_SORT_POPOVER_WIDTH_PX}px`,
            }}
            onClick={event => event.stopPropagation()}
          >
            <header className='flex items-start gap-4'>
              <div
                className='flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700 dark:bg-orange-500/15 dark:text-orange-200'
                style={conversationSortThemeStyles?.activeBadge}
              >
                <Clock3 size={20} strokeWidth={2.25} aria-hidden='true' />
              </div>
              <div className='min-w-0 flex-1'>
                <h3
                  id='conversation-sort-title'
                  className='text-lg font-semibold tracking-tight text-neutral-950 dark:text-neutral-50'
                  style={conversationSortThemeStyles?.primaryText}
                >
                  Sort conversations
                </h3>
                <p
                  className='mt-1 text-sm leading-5 text-neutral-600 dark:text-neutral-400'
                  style={conversationSortThemeStyles?.mutedText}
                >
                  Choose how conversations are ordered inside expanded projects.
                </p>
              </div>
              <button
                type='button'
                className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/60 text-neutral-600 transition-[background-color,color,transform] duration-150 hover:bg-white hover:text-neutral-950 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/60 dark:bg-white/10 dark:text-neutral-300 dark:hover:bg-white/15 dark:hover:text-white dark:focus-visible:ring-orange-400/60'
                style={conversationSortThemeStyles?.button}
                onClick={handleCloseConversationSortModal}
                aria-label='Close conversation sort options'
              >
                <X size={18} strokeWidth={2.25} aria-hidden='true' />
              </button>
            </header>

            <div
              className='mt-5 space-y-4 rounded-3xl bg-white/45 p-4 backdrop-blur-xl dark:bg-black/15'
              style={conversationSortThemeStyles?.section}
            >
              <div>
                <div className='mb-2 flex items-center gap-2'>
                  <CalendarPlus size={15} strokeWidth={2.25} aria-hidden='true' />
                  <span
                    className='text-xs font-semibold uppercase tracking-[0.12em] text-neutral-500 dark:text-neutral-400'
                    style={conversationSortThemeStyles?.mutedText}
                  >
                    Sort by
                  </span>
                </div>
                <SidebarSortDropdown<SidebarConversationSortField>
                  value={draftConversationSortOptions.field}
                  onChange={field =>
                    setDraftConversationSortOptions(prev => ({
                      ...prev,
                      field,
                    }))
                  }
                  options={[
                    { value: 'updated_at', label: 'Update time' },
                    { value: 'created_at', label: 'Creation time' },
                  ]}
                  ariaLabel='Choose project conversation sort field'
                />
              </div>

              <div>
                <div className='mb-2 flex items-center gap-2'>
                  {draftConversationSortOptions.order === 'desc' ? (
                    <ArrowDown size={15} strokeWidth={2.25} aria-hidden='true' />
                  ) : (
                    <ArrowUp size={15} strokeWidth={2.25} aria-hidden='true' />
                  )}
                  <span
                    className='text-xs font-semibold uppercase tracking-[0.12em] text-neutral-500 dark:text-neutral-400'
                    style={conversationSortThemeStyles?.mutedText}
                  >
                    Direction
                  </span>
                </div>
                <SidebarSortDropdown<SidebarConversationSortOrder>
                  value={draftConversationSortOptions.order}
                  onChange={order =>
                    setDraftConversationSortOptions(prev => ({
                      ...prev,
                      order,
                    }))
                  }
                  options={[
                    { value: 'desc', label: 'Newest first' },
                    { value: 'asc', label: 'Oldest first' },
                  ]}
                  ariaLabel='Choose project conversation sort order'
                />
              </div>
            </div>

            <footer className='mt-5 flex items-center justify-between gap-3'>
              <p
                className='text-xs text-neutral-500 dark:text-neutral-400'
                style={conversationSortThemeStyles?.mutedText}
              >
                Saved for your next session
              </p>
              <div className='flex items-center gap-2'>
                <button
                  type='button'
                  className='rounded-full bg-white/60 px-4 py-2.5 text-sm font-medium text-neutral-700 transition-[background-color,color,transform] duration-150 hover:bg-white active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/60 dark:bg-white/10 dark:text-neutral-200 dark:hover:bg-white/15 dark:focus-visible:ring-orange-400/60'
                  style={conversationSortThemeStyles?.button}
                  onClick={handleCloseConversationSortModal}
                >
                  Cancel
                </button>
                <button
                  type='button'
                  className='rounded-full bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-[filter,transform] duration-150 hover:brightness-110 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-50 dark:bg-orange-500 dark:text-neutral-950 dark:focus-visible:ring-orange-400/70 dark:focus-visible:ring-offset-neutral-900'
                  style={conversationSortThemeStyles?.primaryButton}
                  onClick={handleApplyConversationSortOptions}
                >
                  Apply
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}

      {/* Conversation Actions Modal */}
      {showMoveModal && conversationToMove && (
        <div
          className='fixed inset-0 bg-neutral-400/40 dark:bg-black/30 bg-opacity-50 backdrop-blur-sm flex items-center justify-center z-[1300] p-4'
          onClick={closeConversationActions}
        >
          <div
            className='bg-neutral-100 text-neutral-900 mica-medium dark:bg-yBlack-900 rounded-3xl border border-gray-200 dark:border-zinc-700 w-full max-w-md p-6 shadow-[0_8px_32px_rgba(0,0,0,0.1)] dark:shadow-[0_8px_32px_rgba(0,0,0,0.3)]'
            onClick={event => event.stopPropagation()}
          >
            <h3 className='text-xl font-semibold mb-2 dark:text-neutral-100'>Conversation Actions</h3>
            <p className='text-sm text-neutral-600 dark:text-neutral-400 mb-4'>
              Choose an action for "
              <span className='font-medium'>{conversationToMove.title || `Conversation ${conversationToMove.id}`}</span>
              ".
            </p>

            {!conversationAction && (
              <div className='space-y-3'>
                <button
                  type='button'
                  className='w-full text-left px-4 py-3 rounded-xl border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-50 dark:hover:bg-neutral-800/50'
                  onClick={() => setConversationAction('move')}
                >
                  <span className='font-medium'>Move conversation</span>
                  <span className='block text-sm text-neutral-500 dark:text-neutral-400'>Move to another project.</span>
                </button>
                <button
                  type='button'
                  className='w-full text-left px-4 py-3 rounded-xl border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-50 dark:hover:bg-neutral-800/50'
                  onClick={() => setConversationAction('copy')}
                >
                  <span className='font-medium'>Copy conversation</span>
                  <span className='block text-sm text-neutral-500 dark:text-neutral-400'>Create a separate copy in the same project.</span>
                </button>
              </div>
            )}
            {conversationAction === 'copy' && (
              <div>
                <h4 className='text-sm font-semibold mb-2'>Copy conversation?</h4>
                <p className='text-sm text-neutral-600 dark:text-neutral-400'>
                  Create a separate copy of this conversation? The original stays unchanged.
                </p>
                {copyError && <p role='alert' className='mt-2 text-sm text-red-600 dark:text-red-400'>{copyError}</p>}
              </div>
            )}
            {conversationAction === 'move' && (
              <>
                <h4 className='text-sm font-semibold mb-2 dark:text-neutral-200'>Move to Project</h4>
                <div className='max-h-[400px] overflow-y-auto space-y-3 thin-scrollbar'>
                  {projectData
                    .filter(project => project.id !== conversationToMove.project_id)
                    .map(project => (
                      <button
                        key={project.id}
                        className='w-full text-left px-4 py-3 rounded-xl border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-50 dark:hover:bg-neutral-800/50 transition-colors flex items-center justify-between'
                        onClick={() => handleSelectDestinationProject({ id: project.id, name: project.name })}
                      >
                        <span className='font-medium dark:text-neutral-100'>{project.name}</span>
                        <i className='bx bx-chevron-right text-lg text-neutral-400' aria-hidden='true'></i>
                      </button>
                    ))}
                  {projectData.filter(project => project.id !== conversationToMove.project_id).length === 0 && (
                    <p className='text-sm text-neutral-500 dark:text-neutral-400 text-center py-4'>No other projects available.</p>
                  )}
                </div>
              </>
            )}
            <div className='flex gap-3 justify-end mt-4'>
              {conversationAction && (
                <Button variant='outline2' size='circle' rounded='full' disabled={copyingConversation}
                  onClick={() => { setConversationAction(null); setCopyError(null) }}>
                  Back
                </Button>
              )}
              <Button
                variant='outline2'
                size='circle'
                rounded='full'
                className='group'
                onClick={closeConversationActions}
                disabled={copyingConversation}
              >
                <p className='transition-transform duration-100 group-active:scale-95'>Cancel</p>
              </Button>
              {conversationAction === 'copy' && (
                <Button variant='outline2' size='circle' rounded='full' disabled={copyingConversation}
                  onClick={() => { void confirmCopyConversation() }}>
                  {copyingConversation ? 'Copying…' : 'Copy'}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Move Confirmation Dialog */}
      {showMoveConfirm && conversationToMove && destinationProject && (
        <div
          className='fixed inset-0 bg-neutral-400/40 dark:bg-black/30 bg-opacity-50 backdrop-blur-sm flex items-center justify-center z-[1300] p-4'
          onClick={handleCancelMoveProject}
        >
          <div
            className='bg-neutral-100 text-neutral-900 mica-medium rounded-3xl border border-gray-200 dark:border-zinc-700 w-full max-w-md p-6 shadow-[0_8px_32px_rgba(0,0,0,0.1)] dark:shadow-[0_8px_32px_rgba(0,0,0,0.3)]'
            onClick={event => event.stopPropagation()}
          >
            <h3 className='text-[24px] font-semibold mb-2 dark:text-neutral-100'>Confirm Move</h3>
            <p className='text-[18px] text-neutral-800 dark:text-neutral-400 mb-4'>
              Move "
              <span className='font-medium'>{conversationToMove.title || `Conversation ${conversationToMove.id}`}</span>
              " to a new project?
            </p>
            <div className='flex items-center justify-center gap-3 py-4 px-2 acrylic rounded-xl mb-4'>
              <div className='text-center'>
                <div className='text-[16px] text-neutral-500 dark:text-neutral-400 mb-1'>From</div>
                <div className='font-medium dark:text-neutral-100 text-[16px]'>
                  {conversationToMove.project_id
                    ? projectNameById.get(String(conversationToMove.project_id)) || 'Unknown Project'
                    : 'No Project'}
                </div>
              </div>
              <i className='bx bx-right-arrow-alt text-2xl text-neutral-400' aria-hidden='true'></i>
              <div className='text-center'>
                <div className='text-[16px] text-neutral-500 dark:text-neutral-400 mb-1'>To</div>
                <div className='font-medium dark:text-neutral-100 text-[16px]'>{destinationProject.name}</div>
              </div>
            </div>
            <div className='flex gap-3 pt-2 justify-end'>
              <Button
                variant='outline2'
                size='circle'
                rounded='full'
                className='group'
                onClick={handleCancelMoveProject}
              >
                <p className='transition-transform duration-100 group-active:scale-95'>Cancel</p>
              </Button>
              <Button
                variant='outline2'
                size='circle'
                rounded='full'
                className='group bg-blue-500 hover:bg-blue-600 dark:bg-blue-600 hover:text-black dark:hover:bg-blue-700 text-white border-blue-600 dark:border-blue-700'
                onClick={confirmMoveProject}
                disabled={moveConversationMutation.isPending}
              >
                <p className='transition-transform duration-100 group-active:scale-95'>
                  {moveConversationMutation.isPending ? 'Moving...' : 'Move'}
                </p>
              </Button>
            </div>
          </div>
        </div>
      )}

      <EditProject
        isOpen={showEditProjectModal}
        onClose={handleCloseEditProjectModal}
        editingProject={editingProject}
        onProjectCreated={handleSidebarProjectCreated}
      />
    </>
  )
}

export default SideBar
