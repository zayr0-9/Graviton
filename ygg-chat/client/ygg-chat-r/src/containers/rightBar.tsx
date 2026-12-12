import { OPEN_HOST_FILE } from '../helpers/hostFileNavigation'
import { getTerminalClient } from '../platform/terminalClient'
import { isBrowserClient } from '../platform/clientCapabilities'
import { getClientId } from '../helpers/clientId'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, ArrowUpToLine, ChevronRight, Crosshair, Eraser, File, GitBranch as GitBranchIcon, GitCompareArrows, GitFork, LoaderCircle, Plus, RotateCcw, RotateCw, Settings2, SquareArrowOutUpRight, Terminal, X } from 'lucide-react'
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { ConversationId } from '../../../../shared/types'
import { BrowserPane, Button, XtermTerminalPane } from '../components'
import {
  LazyMonacoFileEditorPane as MonacoFileEditorPane,
  LazyMonacoGitDiffPane as MonacoGitDiffPane,
  loadMonacoWorkspace,
  whenMonacoWorkspaceLoaded,
} from '../components/Monaco/monacoWorkspace'
import { CommitGraph } from '../components/CommitGraph/CommitGraph'
import { ResearchNotePane } from '../components/MarkdownContent/ResearchNotePane'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode, type ThemeColorPair } from '../components/ThemeManager/themeConfig'
import { updateResearchNote } from '../features/conversations/conversationActions'
import { makeSelectConversationById } from '../features/conversations/conversationSelectors'
import { Conversation } from '../features/conversations/conversationTypes'
import { setCurrentSelection, type SelectionInfo } from '../features/ideContext'
import { uiActions } from '../features/ui'
import {
  loadTerminalDockState,
  saveTerminalDockState,
  type TerminalDockPreferences,
} from '../helpers/terminalDockStorage'
import {
  OPEN_WORKSPACE_MUTATION_DIFFS_EVENT,
  type OpenWorkspaceMutationDiffsDetail,
} from '../helpers/workspaceMutationDiffBridge'
import { useAuth } from '../hooks/useAuth'
import {
  DirectoryFileEntry,
  GitBranch,
  GitCommit,
  GitStatusFile,
  ResearchNoteItem,
  useDirectoryFiles,
  useDirectoryFileSearch,
  useGitCheckoutBranch,
  useGitCreateBranch,
  useGitDiff,
  useGitOverview,
  useGitStageFiles,
  useGitUnstageFiles,
} from '../hooks/useQueries'
import { resolveLanguageInfo } from '../lib/lsp/languageIds'
import type { RootState } from '../store/store'
import { localApi } from '../utils/api'
import type { LocalGitFileContextResponse } from '../../shared/localGit'
import { RightBarFileExplorer } from './RightBarFileExplorer'
import './rightBarWorkspace.css'

const monacoDockFallback = (
  <div className='flex h-full items-center justify-center text-xs text-neutral-500 dark:text-neutral-400'>
    Loading editor…
  </div>
)

interface RightBarProps {
  fullscreenWorkspace?: boolean
  conversationId: ConversationId | null
  notes?: ResearchNoteItem[]
  isLoadingNotes?: boolean
  className?: string
  ccCwd?: string
  onFilePathInsert?: (path: string) => void
}

type FileEditorState = {
  path: string
  relativePath: string
  markdownMode: 'preview' | 'edit' | null
  content: string
  savedContent: string
  contentHash?: string
  loading: boolean
  saving: boolean
  error: string | null
}

type LspResolveState = {
  available: boolean
  filePath: string
  fileUri: string
  lspLanguageId: string | null
  serverId: string | null
  sessionKey: string | null
  workspacePath: string | null
  workspaceUri: string | null
  command: string | null
  commandSource: string | null
  args: string[]
  reason?: string | null
}

type LspSessionState = {
  sessionKey: string
  serverId: string
  workspacePath: string
  workspaceUri: string
  status: 'idle' | 'starting' | 'running' | 'stopped' | 'error'
  pid: number | null
  command: string | null
  commandSource: string | null
  args: string[]
  attachedClientId: string | null
  attached: boolean
  lastActivityAt: string | null
  startedAt: string | null
  lastError: string | null
  restartCount: number
  stderrTail: string[]
}

type GitDiffTabState = {
  repoRoot: string
  id: string
  path: string
  relativePath: string
  displayPath: string
  staged: boolean
  untracked: boolean
  conflicted: boolean
}

type WorkspaceMutationDiffRequest = {
  filePaths: string[]
  basePath: string | null
  focusPath: string | null
}

type TerminalDockState = {
  id: string
  sessionId: string | null
  cwd: string
  shell: string
  title: string
  history: string
  status: 'launching' | 'open' | 'closed' | 'error'
  error: string | null
  exitCode: number | null
}

type BrowserDockState = {
  id: string
  title: string
  requestedUrl: string
  currentUrl: string
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  lastError: string | null
}

const getFileDockTabId = (filePath: string): string => `file:${filePath}`
const getTerminalDockTabId = (terminalId: string): string => `terminal:${terminalId}`
const getBrowserDockTabId = (browserId: string): string => `browser:${browserId}`
const getGitDiffDockTabId = (
  file: Pick<GitDiffTabState, 'repoRoot' | 'relativePath' | 'staged' | 'untracked' | 'conflicted'>,
  stagedView: boolean
): string =>
  `git-diff:${file.untracked ? 'untracked' : file.conflicted ? 'conflicted' : stagedView ? 'staged' : 'unstaged'}:${JSON.stringify([file.repoRoot, file.relativePath])}`

const normalizeRelativeGitPath = (value: string | null | undefined): string =>
  String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')

const getDefaultGitDiffStagedView = (
  file: Pick<GitStatusFile, 'staged' | 'unstaged' | 'untracked' | 'conflicted'>
): boolean => !file.untracked && !file.conflicted && file.staged && !file.unstaged

const buildGitDiffDockTabState = (params: {
  repoRoot: string
  path: string
  relativePath: string
  displayPath: string
  staged: boolean
  untracked: boolean
  conflicted: boolean
}): GitDiffTabState => ({
  id: getGitDiffDockTabId(params, params.staged),
  repoRoot: params.repoRoot,
  path: params.path,
  relativePath: params.relativePath,
  displayPath: params.displayPath,
  staged: params.staged,
  untracked: params.untracked,
  conflicted: params.conflicted,
})

const TERMINAL_HISTORY_LIMIT = 200000
const DEFAULT_BROWSER_HOME_URL = 'https://example.com'
const RIGHT_BAR_DEFAULT_WIDTH_PX = 360
const RIGHT_BAR_COLLAPSED_WIDTH_PX = 44
const RIGHT_BAR_MIN_WIDTH_PX = 280
const RIGHT_BAR_MAX_WIDTH_PX = 720
const RIGHT_BAR_RESIZE_HANDLE_WIDTH_PX = 12
const DOCKED_EDITOR_MIN_WIDTH_PX = 260
const DOCKED_EDITOR_DEFAULT_WIDTH_PX = 720
const DOCKED_TOTAL_WIDTH_RATIO = 0.9
const DOCKED_LAYOUT_GAP_PX = 8
const DOCKED_CHAT_MIN_WIDTH_PX = 580
const RIGHT_BAR_EXPANDED_CONTENT_DEFER_MS = 260

const RightBar: React.FC<RightBarProps> = ({
  fullscreenWorkspace = false,
  conversationId,
  className = '',
  ccCwd = '',
  onFilePathInsert,
}) => {
  const dispatch = useDispatch()
  const queryClient = useQueryClient()
  const { userId } = useAuth()
  const terminalClient = getTerminalClient()

  // File browser state
  const [currentPath, setCurrentPath] = useState<string>(ccCwd)
  const [pathHistory, setPathHistory] = useState<string[]>([])
  const [fileSearchQuery, setFileSearchQuery] = useState('')
  const [debouncedFileSearchQuery, setDebouncedFileSearchQuery] = useState('')
  const [followGitignore, setFollowGitignore] = useState(true)
  const initialTerminalDockState = useMemo(() => loadTerminalDockState(), [])
  const storedCollapsed = useSelector((state: RootState) => state.ui.rightBarCollapsed)
  const isCollapsed = !fullscreenWorkspace && storedCollapsed
  const rightBarWidth = useSelector((state: RootState) => state.ui.rightBarWidth)
  const [isExpandedContentReady, setIsExpandedContentReady] = useState(() => !isCollapsed)
  const shouldRenderExpandedContent = !isCollapsed && isExpandedContentReady
  const shouldLoadFileBrowser = shouldRenderExpandedContent && !!ccCwd
  const { data: directoryData, isLoading: isLoadingFiles, error: filesError } = useDirectoryFiles(
    shouldLoadFileBrowser ? currentPath || null : null
  )
  const fileSearchBasePath = shouldLoadFileBrowser ? ccCwd || currentPath || null : null
  const activeFileSearchQuery = shouldLoadFileBrowser ? debouncedFileSearchQuery.trim() : ''
  const isFileSearchMode = activeFileSearchQuery.length > 0
  const {
    data: fileSearchData,
    isLoading: isLoadingFileSearch,
    isFetching: isFetchingFileSearch,
    error: fileSearchError,
  } = useDirectoryFileSearch(fileSearchBasePath, activeFileSearchQuery, followGitignore, 200)
  const displayedDirectoryFiles = isFileSearchMode ? fileSearchData?.files || [] : directoryData?.files || []
  const isSearchingFiles = isLoadingFileSearch || isFetchingFileSearch
  const extensionConnected = useSelector((state: RootState) => state.ideContext.extensionConnected)
  const hasConnectedIdeExtensions = useSelector((state: RootState) =>
    state.ideContext.extensions.some(extension => extension.isConnected)
  )
  const isDarkMode = useHtmlDarkMode()
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const [openFileEditors, setOpenFileEditors] = useState<FileEditorState[]>([])
  const [markdownReaderView, setMarkdownReaderView] = useState({ zoom: 100, fontSize: 13 })
  const [openGitDiffTabs, setOpenGitDiffTabs] = useState<GitDiffTabState[]>([])
  const [openTerminalTabs, setOpenTerminalTabs] = useState<TerminalDockState[]>(() =>
    initialTerminalDockState.sessions.map(session => ({
      ...session,
      sessionId: null,
      status: 'closed',
      error: null,
      exitCode: null,
    }))
  )
  const [openBrowserTabs, setOpenBrowserTabs] = useState<BrowserDockState[]>([])
  const [terminalPreferences, setTerminalPreferences] = useState<TerminalDockPreferences>(
    () => initialTerminalDockState.preferences
  )
  const [isTerminalPreferencesOpen, setIsTerminalPreferencesOpen] = useState(false)
  const [activeDockTabId, setActiveDockTabId] = useState<string | null>(() =>
    initialTerminalDockState.activeTerminalTabId
      ? getTerminalDockTabId(initialTerminalDockState.activeTerminalTabId)
      : null
  )
  const [activeFileEditorPath, setActiveFileEditorPath] = useState<string | null>(null)
  const [isLspStatusPanelOpen, setIsLspStatusPanelOpen] = useState(false)
  const [lspResolveState, setLspResolveState] = useState<LspResolveState | null>(null)
  const [lspSessionsState, setLspSessionsState] = useState<LspSessionState[]>([])
  const [lspStatusLoading, setLspStatusLoading] = useState(false)
  const [lspStatusError, setLspStatusError] = useState<string | null>(null)
  const [lspStatusRefreshNonce, setLspStatusRefreshNonce] = useState(0)
  const openFileEditorsRef = useRef<FileEditorState[]>([])
  const fileEditorRequestIdRef = useRef<Record<string, number>>({})
  const terminalLaunchRequestIdRef = useRef<Record<string, number>>({})
  const restoredTerminalTabsRef = useRef<Set<string>>(new Set())
  const asideRef = useRef<HTMLElement | null>(null)
  const parentContainerRef = useRef<HTMLElement | null>(null)
  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const [isResizingDock, setIsResizingDock] = useState(false)
  const [explorerSplitPercent, setExplorerSplitPercent] = useState(50)
  const [isResizingExplorer, setIsResizingExplorer] = useState(false)
  const explorerPanelRef = useRef<HTMLDivElement | null>(null)
  const lowerPanelRef = useRef<HTMLDivElement | null>(null)
  const explorerResizeRef = useRef<{
    pointerId: number
    startY: number
    height: number
    totalHeight: number
  } | null>(null)
  const [parentContainerWidth, setParentContainerWidth] = useState<number | null>(null)
  const [dockedLayoutWidth, setDockedLayoutWidth] = useState<number | null>(null)
  const activeFileEditor = useMemo(
    () =>
      activeDockTabId?.startsWith('file:')
        ? (openFileEditors.find(editor => getFileDockTabId(editor.path) === activeDockTabId) ?? null)
        : null,
    [activeDockTabId, openFileEditors]
  )
  const activeGitDiffTab = useMemo(
    () =>
      activeDockTabId?.startsWith('git-diff:')
        ? (openGitDiffTabs.find(tab => tab.id === activeDockTabId) ?? null)
        : null,
    [activeDockTabId, openGitDiffTabs]
  )
  const activeTerminalDock = useMemo(
    () =>
      activeDockTabId?.startsWith('terminal:')
        ? (openTerminalTabs.find(tab => getTerminalDockTabId(tab.id) === activeDockTabId) ?? null)
        : null,
    [activeDockTabId, openTerminalTabs]
  )
  const activeBrowserDock = useMemo(
    () =>
      activeDockTabId?.startsWith('browser:')
        ? (openBrowserTabs.find(tab => getBrowserDockTabId(tab.id) === activeDockTabId) ?? null)
        : null,
    [activeDockTabId, openBrowserTabs]
  )
  const activeLspSession = useMemo(
    () =>
      lspResolveState?.sessionKey
        ? (lspSessionsState.find(session => session.sessionKey === lspResolveState.sessionKey) ?? null)
        : null,
    [lspResolveState?.sessionKey, lspSessionsState]
  )
  const isEditorDirty = activeFileEditor ? activeFileEditor.content !== activeFileEditor.savedContent : false
  const hasAnyDirtyEditors = openFileEditors.some(editor => editor.content !== editor.savedContent)
  const hasDockTabs =
    openFileEditors.length > 0 ||
    openGitDiffTabs.length > 0 ||
    openTerminalTabs.length > 0 ||
    openBrowserTabs.length > 0
  const isEditorDockOpen = shouldRenderExpandedContent && hasDockTabs && !!activeDockTabId
  const monacoTheme = isDarkMode ? 'vs-dark' : 'vs'

  useEffect(() => {
    if (isCollapsed) {
      setIsExpandedContentReady(false)
      return
    }

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setIsExpandedContentReady(true)
      return
    }

    const timeoutId = window.setTimeout(() => {
      setIsExpandedContentReady(true)
    }, RIGHT_BAR_EXPANDED_CONTENT_DEFER_MS)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [isCollapsed])

  useEffect(() => {
    openFileEditorsRef.current = openFileEditors
  }, [openFileEditors])

  useEffect(() => {
    if (!isLspStatusPanelOpen || !activeFileEditor?.path) {
      if (!isLspStatusPanelOpen) {
        setLspStatusLoading(false)
        setLspStatusError(null)
      }
      return
    }

    let cancelled = false

    const loadLspStatus = async () => {
      setLspStatusLoading(true)
      setLspStatusError(null)

      try {
        const [resolveResponse, sessionsResponse] = await Promise.all([
          localApi.get<LspResolveState>(`/lsp/resolve?path=${encodeURIComponent(activeFileEditor.path)}&clientId=${encodeURIComponent(getClientId())}`, {
            cache: 'no-store',
          }),
          localApi.get<{ sessions?: LspSessionState[] }>('/lsp/sessions', {
            cache: 'no-store',
          }),
        ])

        if (cancelled) return
        setLspResolveState(resolveResponse)
        setLspSessionsState(Array.isArray(sessionsResponse?.sessions) ? sessionsResponse.sessions : [])
      } catch (error) {
        if (cancelled) return
        setLspStatusError(error instanceof Error ? error.message : 'Failed to load LSP status.')
      } finally {
        if (!cancelled) {
          setLspStatusLoading(false)
        }
      }
    }

    void loadLspStatus()
    const intervalId = window.setInterval(() => {
      void loadLspStatus()
    }, 5000)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [activeFileEditor?.path, isLspStatusPanelOpen, lspStatusRefreshNonce])

  useEffect(() => {
    // Subscribe once Monaco is loaded (by the first opened file); never load it just for this.
    let subscription: { dispose: () => void } | null = null
    const stopWaiting = whenMonacoWorkspaceLoaded(workspace => {
      subscription = workspace.onTrackedModelContentChange(({ filePath, content }) => {
        setOpenFileEditors(prev => {
          let changed = false
          const nextEditors = prev.map(editor => {
            if (editor.path !== filePath || editor.content === content) {
              return editor
            }
            changed = true
            return {
              ...editor,
              content,
            }
          })

          return changed ? nextEditors : prev
        })
      })
    })

    return () => {
      stopWaiting()
      subscription?.dispose()
    }
  }, [])

  useEffect(() => {
    return () => {
      const openPaths = openFileEditorsRef.current.map(editor => editor.path)
      if (openPaths.length === 0) return
      // An open editor means the workspace load already started, so this never starts one.
      void loadMonacoWorkspace().then(workspace => {
        for (const filePath of openPaths) {
          workspace.releaseModel(filePath)
          void workspace.lspClientPool.didCloseDocument(filePath)
        }
      })
    }
  }, [])

  const maxResizableSidebarWidth = useMemo(() => {
    if (parentContainerWidth == null || parentContainerWidth <= 0) return RIGHT_BAR_MAX_WIDTH_PX

    return Math.max(
      RIGHT_BAR_MIN_WIDTH_PX,
      Math.min(RIGHT_BAR_MAX_WIDTH_PX, parentContainerWidth - DOCKED_CHAT_MIN_WIDTH_PX)
    )
  }, [parentContainerWidth])
  const resolvedRightBarWidth = useMemo(
    () => fullscreenWorkspace ? (parentContainerWidth || window.innerWidth) :
      Math.min(maxResizableSidebarWidth, Math.max(RIGHT_BAR_MIN_WIDTH_PX, rightBarWidth || RIGHT_BAR_DEFAULT_WIDTH_PX)),
    [fullscreenWorkspace, parentContainerWidth, maxResizableSidebarWidth, rightBarWidth]
  )
  const dockedSidebarPanelWidth = resolvedRightBarWidth
  const maxDockOverlayWidth = useMemo(() => {
    if (fullscreenWorkspace) return parentContainerWidth || window.innerWidth
    if (parentContainerWidth == null || parentContainerWidth <= 0) return 0

    return Math.max(
      0,
      Math.min(
        parentContainerWidth - resolvedRightBarWidth - DOCKED_LAYOUT_GAP_PX,
        Math.round(parentContainerWidth * DOCKED_TOTAL_WIDTH_RATIO) - resolvedRightBarWidth - DOCKED_LAYOUT_GAP_PX
      )
    )
  }, [fullscreenWorkspace, parentContainerWidth, resolvedRightBarWidth])
  const minDockOverlayWidth = useMemo(
    () => Math.min(DOCKED_EDITOR_MIN_WIDTH_PX, maxDockOverlayWidth),
    [maxDockOverlayWidth]
  )
  const defaultDockOverlayWidth = useMemo(() => {
    if (maxDockOverlayWidth <= 0) return 0
    return Math.max(minDockOverlayWidth, Math.min(DOCKED_EDITOR_DEFAULT_WIDTH_PX, maxDockOverlayWidth))
  }, [maxDockOverlayWidth, minDockOverlayWidth])
  const shouldMountDockOverlay = shouldRenderExpandedContent && hasDockTabs && maxDockOverlayWidth > 0
  const dockOverlayWidthPx = useMemo(() => {
    if (!shouldMountDockOverlay) return 0
    if (fullscreenWorkspace) return maxDockOverlayWidth
    const baseWidth = dockedLayoutWidth == null ? defaultDockOverlayWidth : dockedLayoutWidth
    return Math.max(minDockOverlayWidth, Math.min(maxDockOverlayWidth, Math.round(baseWidth)))
  }, [fullscreenWorkspace, defaultDockOverlayWidth, dockedLayoutWidth, maxDockOverlayWidth, minDockOverlayWidth, shouldMountDockOverlay])
  const isDockOverlayVisible = isEditorDockOpen && dockOverlayWidthPx > 0
  const asideWidthPx = useMemo(
    () => (isCollapsed ? RIGHT_BAR_COLLAPSED_WIDTH_PX : resolvedRightBarWidth),
    [isCollapsed, resolvedRightBarWidth]
  )

  useEffect(() => {
    const asideElement = asideRef.current
    const parentElement = asideElement?.parentElement
    if (!parentElement) return

    parentContainerRef.current = parentElement

    const updateParentWidth = () => {
      const nextWidth = parentElement.clientWidth || 0
      if (nextWidth <= 0) return
      setParentContainerWidth(currentWidth => (currentWidth === nextWidth ? currentWidth : nextWidth))
    }

    updateParentWidth()

    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => updateParentWidth()) : null

    resizeObserver?.observe(parentElement)
    window.addEventListener('resize', updateParentWidth)

    return () => {
      if (parentContainerRef.current === parentElement) {
        parentContainerRef.current = null
      }
      resizeObserver?.disconnect()
      window.removeEventListener('resize', updateParentWidth)
    }
  }, [])

  useEffect(() => {
    if (!isEditorDockOpen || maxDockOverlayWidth <= 0) return

    setDockedLayoutWidth(currentWidth => {
      const baseWidth = currentWidth == null ? defaultDockOverlayWidth : currentWidth
      const nextWidth = Math.max(minDockOverlayWidth, Math.min(maxDockOverlayWidth, Math.round(baseWidth)))
      return currentWidth === nextWidth ? currentWidth : nextWidth
    })
  }, [defaultDockOverlayWidth, isEditorDockOpen, maxDockOverlayWidth, minDockOverlayWidth])

  useEffect(() => {
    if (!isResizingSidebar) return

    const clampSidebarWidth = (width: number) =>
      Math.max(RIGHT_BAR_MIN_WIDTH_PX, Math.min(maxResizableSidebarWidth, Math.round(width)))

    const handleMove = (clientX: number) => {
      const parentElement = parentContainerRef.current ?? asideRef.current?.parentElement
      if (!parentElement) return

      const rect = parentElement.getBoundingClientRect()
      const nextWidth = clampSidebarWidth(rect.right - clientX)
      dispatch(uiActions.rightBarWidthSet(nextWidth))
    }

    const stopResizing = () => setIsResizingSidebar(false)
    const onMouseMove = (event: MouseEvent) => handleMove(event.clientX)
    const onMouseUp = stopResizing
    const onTouchMove = (event: TouchEvent) => {
      if (!event.touches?.[0]) return
      event.preventDefault()
      handleMove(event.touches[0].clientX)
    }
    const onTouchEnd = stopResizing
    const onWindowBlur = stopResizing

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('blur', onWindowBlur)

    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('blur', onWindowBlur)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
    }
  }, [dispatch, isResizingSidebar, maxResizableSidebarWidth])

  useEffect(() => {
    if (!isResizingDock || maxDockOverlayWidth <= 0) return

    const clampDockWidth = (width: number) =>
      Math.max(minDockOverlayWidth, Math.min(maxDockOverlayWidth, Math.round(width)))

    const handleMove = (clientX: number) => {
      const asideElement = asideRef.current
      if (!asideElement) return

      const asideRect = asideElement.getBoundingClientRect()
      const dockRightEdge = asideRect.left - DOCKED_LAYOUT_GAP_PX
      const nextWidth = clampDockWidth(dockRightEdge - clientX)
      setDockedLayoutWidth(currentWidth => (currentWidth === nextWidth ? currentWidth : nextWidth))
    }

    const stopResizing = () => setIsResizingDock(false)
    const onMouseMove = (event: MouseEvent) => handleMove(event.clientX)
    const onMouseUp = stopResizing
    const onTouchMove = (event: TouchEvent) => {
      if (!event.touches?.[0]) return
      event.preventDefault()
      handleMove(event.touches[0].clientX)
    }
    const onTouchEnd = stopResizing
    const onWindowBlur = stopResizing

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('blur', onWindowBlur)

    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('blur', onWindowBlur)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
    }
  }, [isResizingDock, maxDockOverlayWidth, minDockOverlayWidth])

  useEffect(() => {
    if (!shouldRenderExpandedContent || !ccCwd) {
      explorerResizeRef.current = null
      setIsResizingExplorer(false)
    }
  }, [ccCwd, shouldRenderExpandedContent])

  useEffect(() => {
    if (!isResizingExplorer) return

    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    const stopResizing = () => {
      explorerResizeRef.current = null
      setIsResizingExplorer(false)
    }
    window.addEventListener('blur', stopResizing)

    return () => {
      window.removeEventListener('blur', stopResizing)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
    }
  }, [isResizingExplorer])

  // Sync currentPath with ccCwd only when the actual cwd prop changes
  useEffect(() => {
    if (ccCwd && ccCwd !== currentPath) {
      setCurrentPath(ccCwd)
      setPathHistory([])
      setFileSearchQuery('')
      setDebouncedFileSearchQuery('')
    }
    // Intentionally keyed only to ccCwd so folder navigation inside the browser
    // does not get reset back to the root cwd on every currentPath update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ccCwd])

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedFileSearchQuery(fileSearchQuery)
    }, 220)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [fileSearchQuery])

  // Tab state: 'git' for repository tools, 'note' for single conversation note,
  // 'terminal' for terminal management
  const [activeTab, setActiveTab] = useState<'git' | 'note' | 'terminal'>('note')
  const isTerminalPanelCompact = shouldRenderExpandedContent && activeTab === 'terminal' && openTerminalTabs.length === 0
  const [gitRepositoryPath, setGitRepositoryPath] = useState<string | null>(null)
  const gitBasePath = gitRepositoryPath || currentPath || ccCwd || null
  const isGitTabAvailable = true
  const [selectedGitDiff, setSelectedGitDiff] = useState<{
    relativePath: string
    staged: boolean
    untracked: boolean
  } | null>(null)
  const [pendingWorkspaceMutationDiffRequest, setPendingWorkspaceMutationDiffRequest] =
    useState<WorkspaceMutationDiffRequest | null>(null)
  useEffect(() => {
    setGitRepositoryPath(null)
    setPendingWorkspaceMutationDiffRequest(null)
  }, [currentPath, ccCwd, conversationId])
  const [gitActionFeedback, setGitActionFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  )
  const [newGitBranchName, setNewGitBranchName] = useState('')
  const {
    data: gitOverviewData,
    isLoading: isLoadingGitOverview,
    isFetching: isFetchingGitOverview,
    refetch: refetchGitOverview,
  } = useGitOverview(gitBasePath, isGitTabAvailable && activeTab === 'git' && shouldRenderExpandedContent)
  const selectedGitStatusFile = useMemo(
    () => gitOverviewData?.status.all.find(file => file.relativePath === selectedGitDiff?.relativePath) ?? null,
    [gitOverviewData?.status.all, selectedGitDiff?.relativePath]
  )
  const shouldLoadGitDiff =
    isGitTabAvailable &&
    shouldRenderExpandedContent &&
    !!activeGitDiffTab?.repoRoot &&
    !!activeGitDiffTab?.relativePath &&
    !!activeDockTabId
  const {
    data: gitDiffData,
    isLoading: isLoadingGitDiff,
    isFetching: isFetchingGitDiff,
  } = useGitDiff(
    activeGitDiffTab?.repoRoot,
    activeGitDiffTab?.relativePath,
    Boolean(activeGitDiffTab?.staged),
    shouldLoadGitDiff
  )
  const gitStageFilesMutation = useGitStageFiles()
  const gitUnstageFilesMutation = useGitUnstageFiles()
  const gitCheckoutBranchMutation = useGitCheckoutBranch()
  const gitCreateBranchMutation = useGitCreateBranch()

  // Local note state for debounced updates
  const [localNote, setLocalNote] = useState('')
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  // Get conversation data using selector
  const conversation = useSelector(conversationId ? makeSelectConversationById(conversationId) : () => null)

  // Reset the displayed note when switching conversations, including to one without a note.
  useEffect(() => {
    setLocalNote(conversation?.research_note ?? '')
  }, [conversationId, conversation?.research_note])

  // Debounced update function
  const debouncedUpdate = useCallback(
    (note: string) => {
      if (!conversationId) return

      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current)
      }

      debounceTimeoutRef.current = setTimeout(() => {
        dispatch(updateResearchNote({ id: conversationId, researchNote: note }) as any)
          .unwrap()
          .then(() => {
            const projectId = conversation?.project_id

            // Update all conversations cache
            const conversationsCache = queryClient.getQueryData<Conversation[]>(['conversations'])
            if (conversationsCache) {
              queryClient.setQueryData(
                ['conversations'],
                conversationsCache.map(conv => (conv.id === conversationId ? { ...conv, research_note: note } : conv))
              )
            }

            // Update project conversations cache if project exists
            if (projectId) {
              const projectConversationsCache = queryClient.getQueryData<Conversation[]>([
                'conversations',
                'project',
                projectId,
              ])
              if (projectConversationsCache) {
                queryClient.setQueryData(
                  ['conversations', 'project', projectId],
                  projectConversationsCache.map(conv =>
                    conv.id === conversationId ? { ...conv, research_note: note } : conv
                  )
                )
              }
            }

            // Update recent conversations cache
            const recentCache = queryClient.getQueryData<Conversation[]>(['conversations', 'recent'])
            if (recentCache) {
              queryClient.setQueryData(
                ['conversations', 'recent'],
                recentCache.map(conv => (conv.id === conversationId ? { ...conv, research_note: note } : conv))
              )
            }

            // Update research notes cache
            const researchNotesCache = queryClient.getQueryData<ResearchNoteItem[]>(['research-notes', userId])
            if (researchNotesCache) {
              if (!note || note.trim().length === 0) {
                queryClient.setQueryData(
                  ['research-notes', userId],
                  researchNotesCache.filter(item => item.id !== conversationId)
                )
              } else {
                const existingIndex = researchNotesCache.findIndex(item => item.id === conversationId)
                if (existingIndex >= 0) {
                  queryClient.setQueryData(
                    ['research-notes', userId],
                    researchNotesCache.map(item =>
                      item.id === conversationId
                        ? {
                            ...item,
                            research_note: note,
                            updated_at: new Date().toISOString(),
                          }
                        : item
                    )
                  )
                } else {
                  queryClient.setQueryData(
                    ['research-notes', userId],
                    [
                      {
                        id: conversationId,
                        title: conversation?.title || `Conversation ${conversationId}`,
                        research_note: note,
                        updated_at: new Date().toISOString(),
                        project_id: conversation?.project_id || null,
                      },
                      ...researchNotesCache,
                    ]
                  )
                }
              }
            }
          })
          .catch((error: unknown) => {
            console.error('Failed to update research note:', error)
          })
      }, 1000)
    },
    [conversationId, conversation?.project_id, conversation?.title, dispatch, queryClient, userId]
  )

  // Handle text change
  const handleNoteChange = useCallback(
    (value: string) => {
      setLocalNote(value)
      debouncedUpdate(value)
    },
    [debouncedUpdate]
  )

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current)
      }
    }
  }, [])

  const toggleCollapse = () => {
    if (!isCollapsed && !confirmCollapseDirtyEditors()) return
    dispatch(uiActions.rightBarToggled())
  }

  const beginSidebarResize = useCallback(() => {
    if (isCollapsed) return

    setIsResizingSidebar(true)
  }, [isCollapsed])

  const handleSidebarResizeMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      beginSidebarResize()
    },
    [beginSidebarResize]
  )

  const handleSidebarResizeTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      beginSidebarResize()
    },
    [beginSidebarResize]
  )

  const beginDockResize = useCallback(() => {
    if (!isEditorDockOpen || maxDockOverlayWidth <= 0) return
    setIsResizingDock(true)
  }, [isEditorDockOpen, maxDockOverlayWidth])

  const handleDockResizeMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      beginDockResize()
    },
    [beginDockResize]
  )

  const handleDockResizeTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      beginDockResize()
    },
    [beginDockResize]
  )

  // const handleNoteClick = (noteItem: ResearchNoteItem) => {
  //   navigate(`/chat/${noteItem.project_id || 'unknown'}/${noteItem.id}`)
  // }

  // File browser navigation
  const handleFileClick = (file: DirectoryFileEntry) => {
    if (!file.isDirectory) return

    setPathHistory(prev => (currentPath && currentPath !== file.path ? [...prev, currentPath] : prev))
    setCurrentPath(file.path)
    setFileSearchQuery('')
    setDebouncedFileSearchQuery('')
  }

  const handleGoBack = () => {
    if (pathHistory.length > 0) {
      const previousPath = pathHistory[pathHistory.length - 1]
      setPathHistory(prev => prev.slice(0, -1))
      setCurrentPath(previousPath)
    } else if (ccCwd) {
      setCurrentPath(ccCwd)
    }
  }

  const handleGoToRoot = () => {
    if (ccCwd) {
      setCurrentPath(ccCwd)
      setPathHistory([])
    }
  }

  const handleClearFileSearch = () => {
    setFileSearchQuery('')
    setDebouncedFileSearchQuery('')
  }

  const getFileName = useCallback((filePath: string) => {
    const normalized = filePath.replace(/\\/g, '/')
    const lastSlash = normalized.lastIndexOf('/')
    return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  }, [])

  const getBrowserDisplayLabel = useCallback((url: string) => {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./i, '').trim()
      return hostname || 'Browser'
    } catch {
      return 'Browser'
    }
  }, [])

  const deriveEditorRelativePath = useCallback(
    (filePath: string, fallbackRelativePath?: string | null) => {
      const normalizedFilePath = filePath.replace(/\\/g, '/')
      const normalizedFallback = (fallbackRelativePath || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/^\//, '')

      const preferredBasePath = (ccCwd || '').trim()
      if (preferredBasePath) {
        const normalizedBasePath = preferredBasePath.replace(/\\/g, '/').replace(/\/+$/, '')
        const lowerFilePath = normalizedFilePath.toLowerCase()
        const lowerBasePath = normalizedBasePath.toLowerCase()

        if (lowerFilePath === lowerBasePath) {
          return getFileName(normalizedFilePath)
        }

        if (lowerFilePath.startsWith(`${lowerBasePath}/`)) {
          return normalizedFilePath.slice(normalizedBasePath.length + 1)
        }
      }

      if (normalizedFallback) {
        return normalizedFallback
      }

      const currentBasePath = (currentPath || '').trim()
      if (currentBasePath) {
        const normalizedBasePath = currentBasePath.replace(/\\/g, '/').replace(/\/+$/, '')
        const lowerFilePath = normalizedFilePath.toLowerCase()
        const lowerBasePath = normalizedBasePath.toLowerCase()

        if (lowerFilePath === lowerBasePath) {
          return getFileName(normalizedFilePath)
        }

        if (lowerFilePath.startsWith(`${lowerBasePath}/`)) {
          return normalizedFilePath.slice(normalizedBasePath.length + 1)
        }
      }

      return getFileName(normalizedFilePath)
    },
    [ccCwd, currentPath, getFileName]
  )

  const handleMonacoSelectionChange = useCallback(
    (selection: SelectionInfo | null) => {
      console.log('[MonacoIdeSelection][RightBar] selection callback', {
        extensionConnected,
        hasConnectedIdeExtensions,
        hasSelection: Boolean(selection?.selectedText?.trim()),
        filePath: selection?.filePath ?? null,
        relativePath: selection?.relativePath ?? null,
        startLine: selection?.startLine ?? null,
        endLine: selection?.endLine ?? null,
        preview: selection?.selectedText?.slice(0, 120) ?? null,
      })

      if (extensionConnected || hasConnectedIdeExtensions) {
        console.log('[MonacoIdeSelection][RightBar] blocked dispatch because IDE extension is considered connected', {
          extensionConnected,
          hasConnectedIdeExtensions,
        })
        return
      }

      console.log('[MonacoIdeSelection][RightBar] dispatch setCurrentSelection', {
        hasSelection: Boolean(selection),
        filePath: selection?.filePath ?? null,
      })
      dispatch(setCurrentSelection(selection))
    },
    [dispatch, extensionConnected, hasConnectedIdeExtensions]
  )

  const appendTerminalHistory = useCallback((existingHistory: string, nextChunk: string) => {
    if (!nextChunk) return existingHistory
    const merged = existingHistory + nextChunk
    return merged.length > TERMINAL_HISTORY_LIMIT ? merged.slice(-TERMINAL_HISTORY_LIMIT) : merged
  }, [])

  useEffect(() => {
    if (!terminalClient) return

    const unsubscribeData = terminalClient.onData(payload => {
      if (!payload?.sessionId || typeof payload.data !== 'string') return
      setOpenTerminalTabs(current =>
        current.map(tab =>
          tab.sessionId !== payload.sessionId
            ? tab
            : {
                ...tab,
                history: appendTerminalHistory(tab.history, payload.data),
                status: tab.status === 'launching' ? 'open' : tab.status,
                error: null,
              }
        )
      )
    })

    const unsubscribeExit = terminalClient.onExit(payload => {
      if (!payload?.sessionId) return
      setOpenTerminalTabs(current =>
        current.map(tab =>
          tab.sessionId !== payload.sessionId
            ? tab
            : {
                ...tab,
                sessionId: null,
                cwd: payload.cwd || tab.cwd,
                shell: payload.shell || tab.shell,
                status: tab.status === 'error' ? 'error' : 'closed',
                exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : null,
              }
        )
      )
    })

    return () => {
      unsubscribeData()
      unsubscribeExit()
    }
  }, [appendTerminalHistory])

  useEffect(() => {
    const persistedSessions = openTerminalTabs.map(tab => ({
      id: tab.id,
      cwd: tab.cwd,
      title: tab.title,
      shell: tab.shell,
      history: terminalPreferences.persistHistory ? tab.history : '',
    }))

    saveTerminalDockState({
      preferences: terminalPreferences,
      sessions: persistedSessions,
      activeTerminalTabId: activeDockTabId?.startsWith('terminal:') ? activeDockTabId.slice('terminal:'.length) : null,
    })
  }, [activeDockTabId, openTerminalTabs, terminalPreferences])

  const dockTabs = useMemo(
    () => [
      ...openFileEditors.map(editor => ({
        id: getFileDockTabId(editor.path),
        label: getFileName(editor.path),
        title: editor.path,
        kind: 'file' as const,
        isDirty: editor.content !== editor.savedContent,
        isSaving: editor.saving,
      })),
      ...openGitDiffTabs.map(tab => ({
        id: tab.id,
        label: `${getFileName(tab.path)}${tab.staged ? ' (staged)' : tab.untracked ? ' (new)' : ''}`,
        title: tab.displayPath,
        kind: 'diff' as const,
        isDirty: false,
        isSaving: false,
      })),
      ...openTerminalTabs.map(tab => ({
        id: getTerminalDockTabId(tab.id),
        label: tab.title,
        title: tab.cwd,
        kind: 'terminal' as const,
        isDirty: false,
        isSaving: false,
      })),
      ...openBrowserTabs.map(tab => ({
        id: getBrowserDockTabId(tab.id),
        label: tab.title || getBrowserDisplayLabel(tab.currentUrl || tab.requestedUrl),
        title: tab.currentUrl || tab.requestedUrl,
        kind: 'browser' as const,
        isDirty: false,
        isSaving: false,
      })),
    ],
    [getBrowserDisplayLabel, getFileName, openBrowserTabs, openFileEditors, openGitDiffTabs, openTerminalTabs]
  )

  const buildDockTabIds = useCallback(
    (
      editors: FileEditorState[] = openFileEditors,
      diffTabs: GitDiffTabState[] = openGitDiffTabs,
      terminalTabs: TerminalDockState[] = openTerminalTabs,
      browserTabs: BrowserDockState[] = openBrowserTabs
    ) => [
      ...editors.map(editor => getFileDockTabId(editor.path)),
      ...diffTabs.map(tab => tab.id),
      ...terminalTabs.map(tab => getTerminalDockTabId(tab.id)),
      ...browserTabs.map(tab => getBrowserDockTabId(tab.id)),
    ],
    [openBrowserTabs, openFileEditors, openGitDiffTabs, openTerminalTabs]
  )

  useEffect(() => {
    if (activeDockTabId) return
    if (dockTabs.length === 0) return
    setActiveDockTabId(dockTabs[0].id)
  }, [activeDockTabId, dockTabs])

  useEffect(() => {
    if (!activeDockTabId?.startsWith('file:')) return
    setActiveFileEditorPath(activeDockTabId.slice('file:'.length))
  }, [activeDockTabId])

  const updateOpenFileEditor = useCallback(
    (filePath: string, updater: (editor: FileEditorState) => FileEditorState) => {
      setOpenFileEditors(prev => prev.map(editor => (editor.path === filePath ? updater(editor) : editor)))
    },
    []
  )

  const closeFileEditorResources = useCallback((filePath: string) => {
    void loadMonacoWorkspace().then(workspace => {
      workspace.releaseModel(filePath)
      void workspace.lspClientPool.didCloseDocument(filePath)
    })
  }, [])

  const confirmDiscardSingleEditor = useCallback(
    (filePath: string) => {
      const editor = openFileEditors.find(item => item.path === filePath)
      if (!editor || editor.content === editor.savedContent) return true
      return window.confirm(`Discard unsaved changes in ${getFileName(filePath)}?`)
    },
    [getFileName, openFileEditors]
  )

  const confirmCollapseDirtyEditors = useCallback(() => {
    if (!hasAnyDirtyEditors) return true
    return window.confirm('Collapse the right sidebar while keeping unsaved editor tabs open?')
  }, [hasAnyDirtyEditors])

  const openFileEditor = useCallback(
    async (filePath: string, options?: { relativePath?: string | null }) => {
      if (!filePath) return

      const relativePath = deriveEditorRelativePath(filePath, options?.relativePath)
      const existingEditor = openFileEditors.find(editor => editor.path === filePath)
      const languageInfo = resolveLanguageInfo(filePath)
      dispatch(uiActions.rightBarExpanded())
      setActiveFileEditorPath(filePath)
      setActiveDockTabId(getFileDockTabId(filePath))

      if (existingEditor?.relativePath !== relativePath) {
        updateOpenFileEditor(filePath, editor => ({ ...editor, relativePath }))
      }

      if (existingEditor && !existingEditor.loading && !existingEditor.error) {
        return
      }

      if (!existingEditor) {
        void loadMonacoWorkspace().then(workspace => {
          workspace.retainModel(filePath, '', languageInfo.monacoLanguageId)
        })
        setOpenFileEditors(prev => [
          ...prev,
          {
            path: filePath,
            relativePath,
            markdownMode: languageInfo.monacoLanguageId === 'markdown' ? 'preview' : null,
            content: '',
            savedContent: '',
            loading: true,
            saving: false,
            error: null,
          },
        ])
      } else {
        updateOpenFileEditor(filePath, editor => ({ ...editor, relativePath, loading: true, error: null }))
      }

      const requestId = (fileEditorRequestIdRef.current[filePath] || 0) + 1
      fileEditorRequestIdRef.current[filePath] = requestId

      try {
        const params = new URLSearchParams({ path: filePath })
        const result = await localApi.get<{ path?: string; content?: string; size?: number; contentHash?: string }>(
          `/local/file-content?${params}`
        )
        if (fileEditorRequestIdRef.current[filePath] !== requestId) return
        const content = typeof result?.content === 'string' ? result.content : ''
        updateOpenFileEditor(filePath, editor => ({
          ...editor,
          content,
          savedContent: content,
          contentHash: result.contentHash,
          loading: false,
          saving: false,
          error: null,
        }))
        void loadMonacoWorkspace().then(workspace => {
          workspace.setModelContent(filePath, content)
          void workspace.lspClientPool.didOpenDocument(filePath, content)
        })
      } catch (error) {
        if (fileEditorRequestIdRef.current[filePath] !== requestId) return
        updateOpenFileEditor(filePath, editor => ({
          ...editor,
          content: '',
          savedContent: '',
          loading: false,
          saving: false,
          error: error instanceof Error ? error.message : 'Failed to load file',
        }))
      }
    },
    [deriveEditorRelativePath, dispatch, openFileEditors, updateOpenFileEditor]
  )

  const handleFileEditorChange = useCallback(
    (nextValue: string) => {
      if (!activeFileEditorPath) return
      updateOpenFileEditor(activeFileEditorPath, editor => ({ ...editor, content: nextValue }))
      void loadMonacoWorkspace().then(workspace => {
        void workspace.lspClientPool.didChangeDocument(activeFileEditorPath, nextValue)
      })
    },
    [activeFileEditorPath, updateOpenFileEditor]
  )

  const openGitDiffTab = useCallback(
    (file: GitStatusFile, stagedView: boolean) => {
      const repoRoot = gitOverviewData?.summary?.repoRoot
      if (!repoRoot) return
      const nextTab = buildGitDiffDockTabState({
        repoRoot,
        path: file.path,
        relativePath: file.relativePath,
        displayPath: file.displayPath,
        staged: !file.untracked && stagedView,
        untracked: file.untracked,
        conflicted: file.conflicted,
      })

      dispatch(uiActions.rightBarExpanded())
      setOpenGitDiffTabs(prev => (prev.some(tab => tab.id === nextTab.id) ? prev : [...prev, nextTab]))
      setActiveDockTabId(nextTab.id)
    },
    [dispatch, gitOverviewData?.summary?.repoRoot]
  )

  useEffect(() => {
    const handleOpenWorkspaceMutationDiffs = (event: CustomEvent<OpenWorkspaceMutationDiffsDetail>) => {

      const filePaths = Array.isArray(event.detail?.filePaths)
        ? event.detail.filePaths.map(path => String(path || '').trim()).filter(Boolean)
        : []
      if (filePaths.length === 0) return

      const nextBasePath =
        typeof event.detail?.basePath === 'string' && event.detail.basePath.trim().length > 0
          ? event.detail.basePath.trim()
          : null

      setGitActionFeedback(null)
      setActiveTab('git')
      dispatch(uiActions.rightBarExpanded())
      setPendingWorkspaceMutationDiffRequest({
        filePaths,
        basePath: nextBasePath,
        focusPath:
          typeof event.detail?.focusPath === 'string' && event.detail.focusPath.trim().length > 0
            ? event.detail.focusPath.trim()
            : filePaths[0] || null,
      })
    }

    window.addEventListener(OPEN_WORKSPACE_MUTATION_DIFFS_EVENT, handleOpenWorkspaceMutationDiffs as EventListener)
    return () => {
      window.removeEventListener(OPEN_WORKSPACE_MUTATION_DIFFS_EVENT, handleOpenWorkspaceMutationDiffs as EventListener)
    }
  }, [dispatch])

  useEffect(() => {
    if (!pendingWorkspaceMutationDiffRequest) return
    if (isCollapsed || activeTab !== 'git') return

    let cancelled = false
    const request = pendingWorkspaceMutationDiffRequest
    const openDiffs = async () => {
      const tabsToOpen: GitDiffTabState[] = []
      const errors: string[] = []
      let focusedTab: GitDiffTabState | undefined
      // Resolve independently of the overview; the files can belong to different repositories.
      for (const filePath of new Set(request.filePaths)) {
        if (cancelled) return
        try {
          const params = new URLSearchParams({ path: filePath })
          if (request.basePath) params.set('basePath', request.basePath)
          const context = await localApi.get<LocalGitFileContextResponse>(`/local/git/file-context?${params}`)
          if (cancelled) return
          if (!context.repoRoot || !context.relativePath) {
            errors.push(`${filePath}: This file is not inside a Git repository.`)
            continue
          }
          const tab = buildGitDiffDockTabState({
            repoRoot: context.repoRoot,
            path: context.path,
            relativePath: context.relativePath,
            displayPath: context.status?.displayPath || context.relativePath,
            staged: context.status ? getDefaultGitDiffStagedView(context.status) : false,
            untracked: context.status?.untracked || false,
            conflicted: context.status?.conflicted || false,
          })
          if (!tabsToOpen.some(existing => existing.id === tab.id)) tabsToOpen.push(tab)
          if (filePath === request.focusPath) focusedTab = tab
        } catch (error) {
          errors.push(`${filePath}: ${error instanceof Error ? error.message : 'Failed to resolve repository'}`)
        }
      }
      if (cancelled) return
      setGitActionFeedback(errors.length ? { type: 'error', message: errors.join('\n') } : null)
      const nextFocusedTab = focusedTab || tabsToOpen[0]
      if (nextFocusedTab) {
        setOpenGitDiffTabs(prev => {
          const nextTabs = [...prev]
          for (const tab of tabsToOpen) {
            if (!nextTabs.some(existing => existing.id === tab.id)) nextTabs.push(tab)
          }
          return nextTabs
        })
        setGitRepositoryPath(nextFocusedTab.repoRoot)
        setActiveDockTabId(nextFocusedTab.id)
      }
      setPendingWorkspaceMutationDiffRequest(null)
    }
    void openDiffs()
    return () => {
      cancelled = true
    }
  }, [activeTab, isCollapsed, pendingWorkspaceMutationDiffRequest])

  const getTerminalLaunchCwd = useCallback(() => (currentPath || ccCwd || '').trim(), [ccCwd, currentPath])

  const createTerminalStateId = useCallback(
    () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    []
  )

  const createBrowserStateId = useCallback(
    () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    []
  )

  useEffect(() => {
    const open = (event: Event) => {
      const filePath = (event as CustomEvent<{ path?: string }>).detail?.path
      if (typeof filePath === 'string') void openFileEditor(filePath)
    }
    window.addEventListener(OPEN_HOST_FILE, open)
    return () => window.removeEventListener(OPEN_HOST_FILE, open)
  }, [openFileEditor])

  const updateBrowserDock = useCallback((browserId: string, updates: Partial<BrowserDockState>) => {
    setOpenBrowserTabs(current => current.map(tab => (tab.id === browserId ? { ...tab, ...updates } : tab)))
  }, [])

  const openBrowserDock = useCallback(
    (initialUrl: string = DEFAULT_BROWSER_HOME_URL) => {
      if (isBrowserClient) {
        const url = new URL(initialUrl)
        if (url.protocol === 'https:' || url.protocol === 'http:') window.open(url.href, '_blank', 'noopener,noreferrer')
        return
      }

      const browserId = createBrowserStateId()
      const nextTab: BrowserDockState = {
        id: browserId,
        title: getBrowserDisplayLabel(initialUrl),
        requestedUrl: initialUrl,
        currentUrl: initialUrl,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        lastError: null,
      }

      setOpenBrowserTabs(current => [...current, nextTab])
      dispatch(uiActions.rightBarExpanded())
      setActiveDockTabId(getBrowserDockTabId(browserId))
    },
    [createBrowserStateId, dispatch, getBrowserDisplayLabel]
  )

  const launchTerminalDock = useCallback(
    async (
      targetCwd?: string,
      options?: {
        terminalId?: string
        activate?: boolean
        preservedHistory?: string
        title?: string
      }
    ) => {
      if (!terminalClient) return

      const cwd = (targetCwd || currentPath || ccCwd || '').trim()
      const terminalId = options?.terminalId || createTerminalStateId()
      const activate = options?.activate ?? true
      const existingTab = openTerminalTabs.find(tab => tab.id === terminalId) ?? null

      if (!cwd) {
        const errorTab: TerminalDockState = {
          id: terminalId,
          sessionId: null,
          cwd: '',
          shell: '',
          title: options?.title || existingTab?.title || 'Terminal',
          history: options?.preservedHistory || existingTab?.history || '',
          status: 'error',
          error: 'No working directory selected for terminal',
          exitCode: null,
        }
        setOpenTerminalTabs(current =>
          current.some(tab => tab.id === terminalId)
            ? current.map(tab => (tab.id === terminalId ? errorTab : tab))
            : [...current, errorTab]
        )
        if (activate) {
          dispatch(uiActions.rightBarExpanded())
          setActiveDockTabId(getTerminalDockTabId(terminalId))
        }
        return
      }

      if (existingTab?.sessionId && existingTab.cwd === cwd && existingTab.status === 'open') {
        if (activate) {
          dispatch(uiActions.rightBarExpanded())
          setActiveDockTabId(getTerminalDockTabId(terminalId))
        }
        return
      }

      const title = options?.title || existingTab?.title || getFileName(cwd) || 'Terminal'
      const requestId = (terminalLaunchRequestIdRef.current[terminalId] || 0) + 1
      terminalLaunchRequestIdRef.current[terminalId] = requestId

      const nextTab: TerminalDockState = {
        id: terminalId,
        sessionId: null,
        cwd,
        shell: existingTab?.shell || '',
        title,
        history: options?.preservedHistory ?? existingTab?.history ?? '',
        status: 'launching',
        error: null,
        exitCode: null,
      }

      setOpenTerminalTabs(current =>
        current.some(tab => tab.id === terminalId)
          ? current.map(tab => (tab.id === terminalId ? nextTab : tab))
          : [...current, nextTab]
      )

      if (activate) {
        dispatch(uiActions.rightBarExpanded())
        setActiveDockTabId(getTerminalDockTabId(terminalId))
      }

      if (existingTab?.sessionId) {
        try {
          await terminalClient.kill(existingTab.sessionId)
        } catch {
          // Ignore stale-session kill failures during restart.
        }
      }

      try {
        const result = await terminalClient.create({
          cwd,
          cols: 120,
          rows: 32,
          title,
        })

        if (terminalLaunchRequestIdRef.current[terminalId] !== requestId) {
          if (result?.sessionId) {
            void terminalClient.kill(result.sessionId)
          }
          return
        }

        if (!result?.success || !result.sessionId) {
          throw new Error(result?.error || 'Failed to start terminal session')
        }

        setOpenTerminalTabs(current =>
          current.map(tab =>
            tab.id !== terminalId
              ? tab
              : {
                  ...tab,
                  sessionId: result.sessionId,
                  cwd: result.cwd || cwd,
                  shell: result.shell || '',
                  title: result.title || title,
                  status: 'open',
                  error: null,
                  exitCode: null,
                }
          )
        )
      } catch (error) {
        if (terminalLaunchRequestIdRef.current[terminalId] !== requestId) return
        setOpenTerminalTabs(current =>
          current.map(tab =>
            tab.id !== terminalId
              ? tab
              : {
                  ...tab,
                  sessionId: null,
                  cwd,
                  shell: tab.shell || '',
                  title,
                  status: 'error',
                  error: error instanceof Error ? error.message : 'Failed to start terminal session',
                  exitCode: null,
                }
          )
        )
      }
    },
    [ccCwd, createTerminalStateId, currentPath, dispatch, getFileName, openTerminalTabs]
  )

  useEffect(() => {
    if (!terminalPreferences.restoreSessionsOnLaunch || !terminalClient) return

    for (const tab of openTerminalTabs) {
      if (!initialTerminalDockState.sessions.some(session => session.id === tab.id)) continue
      if (restoredTerminalTabsRef.current.has(tab.id)) continue
      restoredTerminalTabsRef.current.add(tab.id)
      void launchTerminalDock(tab.cwd, {
        terminalId: tab.id,
        activate: activeDockTabId === getTerminalDockTabId(tab.id),
        preservedHistory: terminalPreferences.persistHistory ? tab.history : '',
        title: tab.title,
      })
    }
  }, [
    activeDockTabId,
    initialTerminalDockState.sessions,
    launchTerminalDock,
    openTerminalTabs,
    terminalPreferences,
  ])

  const reportTerminalDeliveryFailure = useCallback((sessionId: string, error: unknown) => {
    const message = error instanceof Error ? error.message : 'Terminal input delivery is uncertain. Close and reopen this terminal.'
    setOpenTerminalTabs(current => current.map(tab => tab.sessionId === sessionId ? { ...tab, status: 'error', error: message } : tab))
  }, [])

  const handleTerminalInput = useCallback(
    (data: string) => {
      if (!activeTerminalDock?.sessionId || !terminalClient) return
      const sessionId = activeTerminalDock.sessionId
      void terminalClient.write(sessionId, data).then(result => {
        if (!result?.success) reportTerminalDeliveryFailure(sessionId, new Error(result?.error || 'Terminal write failed'))
      }).catch(error => reportTerminalDeliveryFailure(sessionId, error))
    },
    [activeTerminalDock?.sessionId]
  )

  const handleTerminalResize = useCallback(
    (cols: number, rows: number) => {
      if (!activeTerminalDock?.sessionId || !terminalClient) return
      const sessionId = activeTerminalDock.sessionId
      void terminalClient.resize(sessionId, cols, rows).then(result => {
        if (!result?.success) reportTerminalDeliveryFailure(sessionId, new Error(result?.error || 'Terminal resize failed'))
      }).catch(error => reportTerminalDeliveryFailure(sessionId, error))
    },
    [activeTerminalDock?.sessionId]
  )

  const clearTerminalDockBuffer = useCallback((terminalId: string) => {
    setOpenTerminalTabs(current => current.map(tab => (tab.id === terminalId ? { ...tab, history: '' } : tab)))
  }, [])

  const restartTerminalDock = useCallback(
    (terminalId: string) => {
      const target = openTerminalTabs.find(tab => tab.id === terminalId)
      void launchTerminalDock(target?.cwd || getTerminalLaunchCwd(), {
        terminalId,
        preservedHistory: terminalPreferences.persistHistory ? target?.history || '' : '',
        title: target?.title,
      })
    },
    [getTerminalLaunchCwd, launchTerminalDock, openTerminalTabs, terminalPreferences.persistHistory]
  )

  const openNewTerminalDock = useCallback(
    (targetCwd?: string) => {
      setActiveTab('terminal')
      void launchTerminalDock(targetCwd || getTerminalLaunchCwd())
    },
    [getTerminalLaunchCwd, launchTerminalDock]
  )

  const selectDockTab = useCallback((tabId: string) => {
    setActiveDockTabId(tabId)
    if (tabId.startsWith('file:')) {
      const nextPath = tabId.slice('file:'.length)
      setActiveFileEditorPath(nextPath)
      return
    }
    if (tabId.startsWith('terminal:')) {
      setActiveTab('terminal')
    }
  }, [])

  const closeFileEditorTab = useCallback(
    (filePath: string) => {
      const tabIndex = openFileEditors.findIndex(editor => editor.path === filePath)
      if (tabIndex === -1) return
      if (!confirmDiscardSingleEditor(filePath)) return

      fileEditorRequestIdRef.current[filePath] = (fileEditorRequestIdRef.current[filePath] || 0) + 1
      closeFileEditorResources(filePath)
      const remainingEditors = openFileEditors.filter(editor => editor.path !== filePath)
      const removedTabId = getFileDockTabId(filePath)
      setOpenFileEditors(remainingEditors)
      setActiveFileEditorPath(currentActive => {
        if (currentActive !== filePath) return currentActive
        const fallbackIndex = Math.min(tabIndex, remainingEditors.length - 1)
        return fallbackIndex >= 0 ? (remainingEditors[fallbackIndex]?.path ?? null) : null
      })
      setActiveDockTabId(currentActive => {
        if (currentActive !== removedTabId) return currentActive
        const remainingDockTabs = buildDockTabIds(remainingEditors, openGitDiffTabs, openTerminalTabs, openBrowserTabs)
        const fallbackIndex = Math.min(tabIndex, remainingDockTabs.length - 1)
        return fallbackIndex >= 0 ? (remainingDockTabs[fallbackIndex] ?? null) : null
      })
    },
    [
      buildDockTabIds,
      closeFileEditorResources,
      confirmDiscardSingleEditor,
      openBrowserTabs,
      openFileEditors,
      openGitDiffTabs,
      openTerminalTabs,
    ]
  )

  const closeGitDiffTab = useCallback(
    (tabId: string) => {
      const tabIndex = openGitDiffTabs.findIndex(tab => tab.id === tabId)
      if (tabIndex === -1) return
      const remainingDiffTabs = openGitDiffTabs.filter(tab => tab.id !== tabId)
      setOpenGitDiffTabs(remainingDiffTabs)
      setActiveDockTabId(currentActive => {
        if (currentActive !== tabId) return currentActive
        const remainingDockTabs = buildDockTabIds(openFileEditors, remainingDiffTabs, openTerminalTabs, openBrowserTabs)
        const fallbackIndex = Math.min(openFileEditors.length + tabIndex, remainingDockTabs.length - 1)
        return fallbackIndex >= 0 ? (remainingDockTabs[fallbackIndex] ?? null) : null
      })
    },
    [buildDockTabIds, openBrowserTabs, openFileEditors, openGitDiffTabs, openTerminalTabs]
  )

  const closeTerminalDock = useCallback(
    (terminalId: string) => {
      terminalLaunchRequestIdRef.current[terminalId] = (terminalLaunchRequestIdRef.current[terminalId] || 0) + 1
      const target = openTerminalTabs.find(tab => tab.id === terminalId)
      if (target?.sessionId && terminalClient) {
        void terminalClient.kill(target.sessionId)
      }

      const removedTabId = getTerminalDockTabId(terminalId)
      const remainingTerminals = openTerminalTabs.filter(tab => tab.id !== terminalId)
      setOpenTerminalTabs(remainingTerminals)
      setActiveDockTabId(currentActive => {
        if (currentActive !== removedTabId) return currentActive
        const remainingDockTabs = buildDockTabIds(openFileEditors, openGitDiffTabs, remainingTerminals, openBrowserTabs)
        return remainingDockTabs[0] ?? null
      })
    },
    [buildDockTabIds, openBrowserTabs, openFileEditors, openGitDiffTabs, openTerminalTabs]
  )

  const closeBrowserDock = useCallback(
    (browserId: string) => {
      const tabIndex = openBrowserTabs.findIndex(tab => tab.id === browserId)
      if (tabIndex === -1) return

      const removedTabId = getBrowserDockTabId(browserId)
      const remainingBrowsers = openBrowserTabs.filter(tab => tab.id !== browserId)
      setOpenBrowserTabs(remainingBrowsers)
      setActiveDockTabId(currentActive => {
        if (currentActive !== removedTabId) return currentActive
        const remainingDockTabs = buildDockTabIds(openFileEditors, openGitDiffTabs, openTerminalTabs, remainingBrowsers)
        const browserStartIndex = openFileEditors.length + openGitDiffTabs.length + openTerminalTabs.length + tabIndex
        const fallbackIndex = Math.min(browserStartIndex, remainingDockTabs.length - 1)
        return fallbackIndex >= 0 ? (remainingDockTabs[fallbackIndex] ?? null) : null
      })
    },
    [buildDockTabIds, openBrowserTabs, openFileEditors, openGitDiffTabs, openTerminalTabs]
  )

  const closeDockTab = useCallback(
    (tabId: string) => {
      if (tabId.startsWith('file:')) {
        closeFileEditorTab(tabId.slice('file:'.length))
        return
      }
      if (tabId.startsWith('terminal:')) {
        closeTerminalDock(tabId.slice('terminal:'.length))
        return
      }
      if (tabId.startsWith('browser:')) {
        closeBrowserDock(tabId.slice('browser:'.length))
        return
      }
      closeGitDiffTab(tabId)
    },
    [closeBrowserDock, closeFileEditorTab, closeGitDiffTab, closeTerminalDock]
  )

  const closeMonacoDock = useCallback(() => {
    if (!confirmCollapseDirtyEditors()) return
    Object.keys(terminalLaunchRequestIdRef.current).forEach(terminalId => {
      terminalLaunchRequestIdRef.current[terminalId] += 1
    })
    openTerminalTabs.forEach(tab => {
      if (tab.sessionId && terminalClient) {
        void terminalClient.kill(tab.sessionId)
      }
    })
    fileEditorRequestIdRef.current = {}
    openFileEditors.forEach(editor => closeFileEditorResources(editor.path))
    setOpenFileEditors([])
    setOpenGitDiffTabs([])
    setOpenTerminalTabs([])
    setOpenBrowserTabs([])
    setActiveFileEditorPath(null)
    setActiveDockTabId(null)
  }, [closeFileEditorResources, confirmCollapseDirtyEditors, openFileEditors, openTerminalTabs])

  const saveFileEditor = useCallback(async () => {
    if (
      !activeFileEditor ||
      activeFileEditor.loading ||
      activeFileEditor.saving ||
      activeFileEditor.content === activeFileEditor.savedContent
    ) {
      return
    }

    updateOpenFileEditor(activeFileEditor.path, editor => ({ ...editor, saving: true, error: null }))

    try {
      const result = await localApi.post<{ path?: string; size?: number; saved?: boolean; contentHash?: string }>('/local/file-content', {
        path: activeFileEditor.path,
        content: activeFileEditor.content,
        expectedHash: activeFileEditor.contentHash,
      })

      if (result?.saved === false) {
        throw new Error('Save failed')
      }

      updateOpenFileEditor(activeFileEditor.path, editor => ({
        ...editor,
        savedContent: activeFileEditor.content,
        contentHash: result.contentHash,
        saving: false,
        error: null,
      }))
      void loadMonacoWorkspace().then(workspace => {
        void workspace.lspClientPool.didSaveDocument(activeFileEditor.path, activeFileEditor.content)
      })
    } catch (error) {
      updateOpenFileEditor(activeFileEditor.path, editor => ({
        ...editor,
        saving: false,
        error: error instanceof Error ? error.message : 'Failed to save file',
      }))
    }
  }, [activeFileEditor, updateOpenFileEditor])

  const refreshLspStatusPanel = useCallback(() => {
    setLspStatusRefreshNonce(prev => prev + 1)
  }, [])

  const restartActiveLspSession = useCallback(async () => {
    if (!lspResolveState?.serverId || !lspResolveState.workspacePath) return

    setLspStatusLoading(true)
    setLspStatusError(null)
    try {
      await localApi.post('/lsp/restart', {
        serverId: lspResolveState.serverId,
        workspacePath: lspResolveState.workspacePath,
        clientId: getClientId(),
      })
      refreshLspStatusPanel()
    } catch (error) {
      setLspStatusError(error instanceof Error ? error.message : 'Failed to restart LSP session.')
      setLspStatusLoading(false)
    }
  }, [lspResolveState?.serverId, lspResolveState?.workspacePath, refreshLspStatusPanel])

  const shutdownActiveLspSession = useCallback(async () => {
    if (!lspResolveState?.serverId || !lspResolveState.workspacePath) return

    setLspStatusLoading(true)
    setLspStatusError(null)
    try {
      await localApi.post('/lsp/shutdown', {
        serverId: lspResolveState.serverId,
        workspacePath: lspResolveState.workspacePath,
        clientId: getClientId(),
      })
      refreshLspStatusPanel()
    } catch (error) {
      setLspStatusError(error instanceof Error ? error.message : 'Failed to stop LSP session.')
      setLspStatusLoading(false)
    }
  }, [lspResolveState?.serverId, lspResolveState?.workspacePath, refreshLspStatusPanel])

  const activeLspStatusTone = !lspResolveState?.available
    ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200'
    : activeLspSession?.status === 'running'
      ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200'
      : activeLspSession?.status === 'error'
        ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200'
        : 'border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-200'

  const activeLspStatusLabel = !activeFileEditor
    ? 'LSP'
    : !lspResolveState
      ? 'LSP idle'
      : !lspResolveState.available
        ? 'LSP unavailable'
        : activeLspSession?.status
          ? `LSP ${activeLspSession.status}`
          : 'LSP ready'

  const activeLspStatusPanel = activeFileEditor ? (
    <div className='space-y-3 px-4 py-3 text-xs text-neutral-700 dark:text-neutral-200'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          <div className='text-sm font-semibold text-neutral-800 dark:text-neutral-100'>Language Server</div>
          <div className='mt-0.5 text-[11px] text-neutral-500 dark:text-neutral-400'>
            {activeFileEditor.relativePath || activeFileEditor.path}
          </div>
        </div>
        <div className='flex flex-wrap items-center gap-2'>
          <span className={`rounded-full border px-2.5 py-1 font-medium ${activeLspStatusTone}`}>
            {activeLspStatusLabel}
          </span>
          <Button variant='outline2' size='small' onClick={refreshLspStatusPanel} disabled={lspStatusLoading}>
            Refresh
          </Button>
          <Button
            variant='outline2'
            size='small'
            onClick={() => setIsLspStatusPanelOpen(false)}
            disabled={lspStatusLoading}
          >
            Hide
          </Button>
        </div>
      </div>

      {lspStatusError ? (
        <div className='rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-200'>
          {lspStatusError}
        </div>
      ) : null}

      <dl className='grid grid-cols-1 gap-x-4 gap-y-2 md:grid-cols-2'>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Server</dt>
          <dd className='mt-0.5 break-all'>{lspResolveState?.serverId || 'N/A'}</dd>
        </div>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Language</dt>
          <dd className='mt-0.5 break-all'>{lspResolveState?.lspLanguageId || 'N/A'}</dd>
        </div>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Workspace</dt>
          <dd className='mt-0.5 break-all'>{lspResolveState?.workspacePath || 'N/A'}</dd>
        </div>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Command</dt>
          <dd className='mt-0.5 break-all'>
            {activeLspSession?.command || lspResolveState?.command || 'Unavailable'}
            {activeLspSession?.pid ? ` (pid ${activeLspSession.pid})` : ''}
          </dd>
        </div>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Session</dt>
          <dd className='mt-0.5 break-all'>{activeLspSession?.sessionKey || lspResolveState?.sessionKey || 'N/A'}</dd>
        </div>
        <div>
          <dt className='text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>Attached</dt>
          <dd className='mt-0.5'>{activeLspSession ? (activeLspSession.attached ? 'Yes' : 'No') : 'N/A'}</dd>
        </div>
      </dl>

      {lspResolveState?.reason ? (
        <div className='rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-700 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200'>
          {lspResolveState.reason}
        </div>
      ) : null}

      {activeLspSession ? (
        <div className='flex flex-wrap items-center gap-2'>
          <Button
            variant='outline2'
            size='small'
            onClick={() => void restartActiveLspSession()}
            disabled={lspStatusLoading}
          >
            Restart session
          </Button>
          <Button
            variant='outline2'
            size='small'
            onClick={() => void shutdownActiveLspSession()}
            disabled={lspStatusLoading}
          >
            Stop session
          </Button>
          <span className='text-[11px] text-neutral-500 dark:text-neutral-400'>
            {activeLspSession.lastActivityAt ? `Last activity: ${activeLspSession.lastActivityAt}` : 'No activity yet'}
          </span>
        </div>
      ) : null}

      {activeLspSession?.lastError ? (
        <div className='rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/40 dark:text-rose-200'>
          {activeLspSession.lastError}
        </div>
      ) : null}

      {Array.isArray(activeLspSession?.stderrTail) && activeLspSession.stderrTail.length > 0 ? (
        <div>
          <div className='mb-1 text-[11px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400'>
            stderr tail
          </div>
          <pre className='max-h-40 overflow-auto rounded-lg bg-neutral-950 px-3 py-2 text-[11px] text-neutral-100'>
            {activeLspSession.stderrTail.slice(-12).join('\n')}
          </pre>
        </div>
      ) : null}
    </div>
  ) : null

  const activeFileEditorTabToolbar = activeFileEditor ? (
    <div className='flex items-center gap-2'>
      <span className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${activeLspStatusTone}`}>
        {activeLspStatusLabel}
      </span>
      <Button variant='outline2' size='small' onClick={() => setIsLspStatusPanelOpen(prev => !prev)}>
        {isLspStatusPanelOpen ? 'Hide LSP' : 'LSP'}
      </Button>
    </div>
  ) : null

  useEffect(() => {
    if (activeTab !== 'git') return

    const selected = selectedGitDiff
    const isSelectionStillValid =
      !!selected &&
      !!gitOverviewData?.status.all.some(file => {
        if (file.relativePath !== selected.relativePath) return false
        if (selected.untracked) return file.untracked
        if (selected.staged) return file.staged || file.conflicted
        return file.unstaged || file.untracked || file.conflicted
      })

    if (isSelectionStillValid) return

    const fallbackFile =
      gitOverviewData?.status.conflicted[0] ||
      gitOverviewData?.status.staged[0] ||
      gitOverviewData?.status.unstaged[0] ||
      gitOverviewData?.status.untracked[0] ||
      null

    setSelectedGitDiff(
      fallbackFile
        ? {
            relativePath: fallbackFile.relativePath,
            staged: fallbackFile.staged,
            untracked: fallbackFile.untracked,
          }
        : null
    )
  }, [activeTab, gitOverviewData, selectedGitDiff])

  const gitSummary = gitOverviewData?.summary ?? null
  const gitStatusSections = useMemo(
    () => [
      {
        key: 'conflicted' as const,
        label: 'Conflicted',
        files: gitOverviewData?.status.conflicted || [],
      },
      {
        key: 'staged' as const,
        label: 'Staged changes',
        files: gitOverviewData?.status.staged || [],
      },
      {
        key: 'unstaged' as const,
        label: 'Unstaged changes',
        files: gitOverviewData?.status.unstaged || [],
      },
      {
        key: 'untracked' as const,
        label: 'Untracked',
        files: gitOverviewData?.status.untracked || [],
      },
    ],
    [gitOverviewData]
  )
  const displayedGitCommits = useMemo(() => (gitOverviewData?.commits || []).slice(0, 8), [gitOverviewData?.commits])
  const graphCommits = useMemo(() => gitOverviewData?.commits || [], [gitOverviewData?.commits])
  const displayedLocalBranches = useMemo(
    () => (gitOverviewData?.branches.local || []).slice(0, 8),
    [gitOverviewData?.branches.local]
  )
  const displayedRemoteBranches = useMemo(
    () => (gitOverviewData?.branches.remote || []).slice(0, 4),
    [gitOverviewData?.branches.remote]
  )
  const isGitBusy =
    gitStageFilesMutation.isPending ||
    gitUnstageFilesMutation.isPending ||
    gitCheckoutBranchMutation.isPending ||
    gitCreateBranchMutation.isPending

  const handleSelectGitDiff = useCallback(
    (file: GitStatusFile, staged: boolean, openInDock = true) => {
      setSelectedGitDiff({
        relativePath: file.relativePath,
        staged: !file.untracked && staged,
        untracked: file.untracked,
      })
      if (openInDock) {
        openGitDiffTab(file, staged)
      }
    },
    [openGitDiffTab]
  )

  const handleGitStageAll = useCallback(async () => {
    if (!gitBasePath) return
    try {
      const result = await gitStageFilesMutation.mutateAsync({ path: gitBasePath })
      setGitActionFeedback({ type: 'success', message: result.message })
      await refetchGitOverview()
    } catch (error) {
      setGitActionFeedback({
        type: 'error',
        message: error instanceof Error ? error.message : 'Failed to stage all changes',
      })
    }
  }, [gitBasePath, gitStageFilesMutation, refetchGitOverview])

  const handleGitStageFile = useCallback(
    async (file: GitStatusFile) => {
      if (!gitBasePath) return
      try {
        const result = await gitStageFilesMutation.mutateAsync({
          path: gitBasePath,
          files: [file.relativePath],
        })
        setGitActionFeedback({ type: 'success', message: result.message })
        setSelectedGitDiff({ relativePath: file.relativePath, staged: true, untracked: false })
        await refetchGitOverview()
      } catch (error) {
        setGitActionFeedback({
          type: 'error',
          message: error instanceof Error ? error.message : `Failed to stage ${file.relativePath}`,
        })
      }
    },
    [gitBasePath, gitStageFilesMutation, refetchGitOverview]
  )

  const handleGitUnstageFile = useCallback(
    async (file: GitStatusFile) => {
      if (!gitBasePath) return
      try {
        const result = await gitUnstageFilesMutation.mutateAsync({
          path: gitBasePath,
          files: [file.relativePath],
        })
        setGitActionFeedback({ type: 'success', message: result.message })
        setSelectedGitDiff({ relativePath: file.relativePath, staged: false, untracked: false })
        await refetchGitOverview()
      } catch (error) {
        setGitActionFeedback({
          type: 'error',
          message: error instanceof Error ? error.message : `Failed to unstage ${file.relativePath}`,
        })
      }
    },
    [gitBasePath, gitUnstageFilesMutation, refetchGitOverview]
  )

  const handleGitCheckoutBranch = useCallback(
    async (branch: GitBranch) => {
      if (!gitBasePath || !branch.name || branch.current) return
      try {
        const result = await gitCheckoutBranchMutation.mutateAsync({ path: gitBasePath, branch: branch.name })
        setGitActionFeedback({ type: 'success', message: result.message })
        await refetchGitOverview()
      } catch (error) {
        setGitActionFeedback({
          type: 'error',
          message: error instanceof Error ? error.message : `Failed to checkout ${branch.name}`,
        })
      }
    },
    [gitBasePath, gitCheckoutBranchMutation, refetchGitOverview]
  )

  const handleGitCreateBranch = useCallback(async () => {
    const nextBranch = newGitBranchName.trim()
    if (!gitBasePath || !nextBranch) return
    try {
      const result = await gitCreateBranchMutation.mutateAsync({
        path: gitBasePath,
        branch: nextBranch,
        checkout: true,
      })
      setGitActionFeedback({ type: 'success', message: result.message })
      setNewGitBranchName('')
      await refetchGitOverview()
    } catch (error) {
      setGitActionFeedback({
        type: 'error',
        message: error instanceof Error ? error.message : `Failed to create branch ${nextBranch}`,
      })
    }
  }, [gitBasePath, gitCreateBranchMutation, newGitBranchName, refetchGitOverview])

  const themeColor = (pair: ThemeColorPair) => getThemeModeColor(pair, isDarkMode)
  const explorerTheme = customThemeEnabled ? {
    '--explorer-surface': themeColor(customTheme.colors.settingsCustomThemesCardBg),
    '--explorer-field': themeColor(customTheme.colors.settingsCustomThemesInnerCardBg),
    '--explorer-button': themeColor(customTheme.colors.settingsCustomThemesButtonBg),
    '--explorer-button-text': themeColor(customTheme.colors.settingsCustomThemesButtonText),
    '--explorer-text': themeColor(customTheme.colors.toolJobsPrimaryText),
    '--explorer-muted': themeColor(customTheme.colors.toolJobsMutedText),
    '--explorer-active': themeColor(customTheme.colors.composerToggleActiveBg),
    '--explorer-accent': themeColor(customTheme.colors.composerToggleActiveText),
    '--explorer-error-bg': themeColor(customTheme.colors.toolJobsErrorBg),
    '--explorer-error-text': themeColor(customTheme.colors.toolJobsErrorText),
  } as React.CSSProperties : undefined

  const workspaceTheme = customThemeEnabled ? {
    '--workspace-surface': themeColor(customTheme.colors.settingsCustomThemesCardBg),
    '--workspace-field': themeColor(customTheme.colors.settingsCustomThemesInnerCardBg),
    '--workspace-button': themeColor(customTheme.colors.settingsCustomThemesButtonBg),
    '--workspace-button-text': themeColor(customTheme.colors.settingsCustomThemesButtonText),
    '--workspace-text': themeColor(customTheme.colors.toolJobsPrimaryText),
    '--workspace-muted': themeColor(customTheme.colors.toolJobsMutedText),
    '--workspace-active': themeColor(customTheme.colors.composerToggleActiveBg),
    '--workspace-accent': themeColor(customTheme.colors.composerToggleActiveText),
    '--workspace-error-bg': themeColor(customTheme.colors.toolJobsErrorBg),
    '--workspace-error-text': themeColor(customTheme.colors.toolJobsErrorText),
  } as React.CSSProperties : undefined

  const sidebarToggleLabel = isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'
  const renderWorkspaceToolbar = (docked: boolean) => (
    <div className={`right-bar-workspace-toolbar flex shrink-0 items-center gap-2 ${
      isCollapsed ? 'justify-center py-3 my-1 md:py-2.5 lg:p-1 xl:p-1 2xl:px-1 2xl:py-2' : 'px-4 py-2'
    } ${docked ? 'right-bar-workspace-toolbar-docked rounded-t-2xl' : ''}`}>
      {!fullscreenWorkspace && (
        <Button
          variant='outline2'
          size='circle'
          rounded='full'
          onClick={toggleCollapse}
          className={isCollapsed
            ? 'mx-auto p-2 transition-transform duration-150 motion-safe:hover:scale-[1.02] motion-safe:active:scale-[0.98] motion-reduce:transition-none'
            : 'explorer-icon'}
          title={sidebarToggleLabel}
          aria-label={sidebarToggleLabel}
          aria-expanded={!isCollapsed}
        >
          <ChevronRight aria-hidden='true' size={18} strokeWidth={2.25} className={`right-bar-workspace-chevron ${isCollapsed ? 'h-5 w-5' : ''}`} />
        </Button>
      )}
      {shouldRenderExpandedContent && (
        <>
          {docked && <span className='shrink-0 px-1 text-sm font-semibold'>Dock</span>}
          <button type='button' className='right-bar-browser-button flex min-w-0 items-center rounded-full px-3 text-sm font-medium' onClick={() => openBrowserDock()}>
            <span className='truncate'>New browser</span>
          </button>
        </>
      )}
    </div>
  )

  return (
    <aside
      ref={asideRef}
      className={`right-bar-workspace relative z-10 h-full flex flex-col ${isEditorDockOpen ? 'overflow-visible' : 'overflow-hidden'} bg-transparent dark:bg-transparent flex-shrink-0 ${isResizingSidebar ? 'transition-none' : 'transition-[width,flex-basis] duration-[var(--ygg-motion-duration-layout)] ease-[var(--ygg-motion-ease-emphasized)] motion-reduce:transition-none'} ${className}`}
      style={{
        ...explorerTheme,
        ...workspaceTheme,
        width: `${asideWidthPx}px`,
        maxWidth: '100%',
        flexBasis: `${asideWidthPx}px`,
      }}
      aria-label='Research Notes'
    >
      {!fullscreenWorkspace && !isCollapsed && (
        <div
          className='group absolute inset-y-0 left-0 z-30 flex touch-none cursor-col-resize select-none items-center justify-center'
          style={{ width: `${RIGHT_BAR_RESIZE_HANDLE_WIDTH_PX}px` }}
          role='separator'
          aria-orientation='vertical'
          aria-label='Drag to resize right sidebar'
          aria-valuemin={RIGHT_BAR_MIN_WIDTH_PX}
          aria-valuemax={maxResizableSidebarWidth}
          aria-valuenow={resolvedRightBarWidth}
          onMouseDown={handleSidebarResizeMouseDown}
          onTouchStart={handleSidebarResizeTouchStart}
          title='Drag to resize sidebar'
        >
          <div
            className={`h-full w-px transition-colors ${
              isResizingSidebar
                ? 'bg-neutral-400/80 dark:bg-neutral-500/80'
                : 'bg-transparent group-hover:bg-neutral-300 dark:group-hover:bg-neutral-700'
            }`}
          />
        </div>
      )}

      {(isResizingSidebar || isResizingDock) && (
        <div
          className='fixed inset-0 z-[2000] cursor-col-resize select-none bg-transparent'
          aria-hidden='true'
          onMouseUp={() => {
            setIsResizingSidebar(false)
            setIsResizingDock(false)
          }}
          onTouchEnd={() => {
            setIsResizingSidebar(false)
            setIsResizingDock(false)
          }}
        />
      )}

      {/* Main content wrapper - compact sidebar with floating dock overlay */}
      <div
        className={`relative flex-1 ${isCollapsed ? 'flex flex-col' : 'flex min-h-0'} ${isEditorDockOpen ? 'overflow-visible' : ''}`}
      >
        {shouldMountDockOverlay && (
          <div
            className={`absolute inset-y-0 z-20 flex min-h-0 min-w-0 flex-col pb-2 transition-opacity duration-[var(--ygg-motion-duration-standard)] motion-reduce:transition-none ${
              isDockOverlayVisible ? 'visible opacity-100' : 'pointer-events-none invisible opacity-0'
            }`}
            style={{
              width: `${dockOverlayWidthPx}px`,
              right: fullscreenWorkspace ? 0 : `calc(100% + ${DOCKED_LAYOUT_GAP_PX}px)`,
              backgroundColor: fullscreenWorkspace ? (isDarkMode ? '#171717' : '#fff') : undefined,
            }}
            aria-hidden={!isDockOverlayVisible}
          >
            {isDockOverlayVisible && renderWorkspaceToolbar(true)}
            <div className='relative min-h-0 min-w-0 flex-1'>
              <div
                className='group absolute inset-y-0 left-0 z-30 flex cursor-col-resize select-none items-center justify-center'
                style={{ width: `${RIGHT_BAR_RESIZE_HANDLE_WIDTH_PX}px` }}
                role='separator'
                aria-orientation='vertical'
                aria-label='Drag to resize dock'
                aria-valuemin={minDockOverlayWidth}
                aria-valuemax={maxDockOverlayWidth}
                aria-valuenow={dockOverlayWidthPx}
                onMouseDown={handleDockResizeMouseDown}
                onTouchStart={handleDockResizeTouchStart}
                title='Drag to resize dock'
              >
                <div
                  className={`h-full w-px transition-colors ${
                    isResizingDock
                      ? 'bg-neutral-400/80 dark:bg-neutral-500/80'
                      : 'bg-transparent group-hover:bg-neutral-300 dark:group-hover:bg-neutral-700'
                  }`}
                />
              </div>

              {activeFileEditor ? (
                <Suspense fallback={monacoDockFallback}>
                  <MonacoFileEditorPane
                    filePath={activeFileEditor.path}
                    relativePath={activeFileEditor.relativePath}
                    value={activeFileEditor.content}
                    markdownMode={activeFileEditor.markdownMode}
                    markdownReaderView={markdownReaderView}
                    onMarkdownReaderViewChange={setMarkdownReaderView}
                    onToggleMarkdownMode={() => {
                      updateOpenFileEditor(activeFileEditor.path, editor => ({
                        ...editor,
                        markdownMode: editor.markdownMode === 'preview' ? 'edit' : 'preview',
                      }))
                    }}
                    loading={activeFileEditor.loading}
                    error={activeFileEditor.error}
                    isDirty={isEditorDirty}
                    isSaving={activeFileEditor.saving}
                    theme={monacoTheme}
                    tabs={dockTabs}
                    activeTabId={activeDockTabId}
                    onChange={handleFileEditorChange}
                    onSave={() => {
                      void saveFileEditor()
                    }}
                    onClose={closeMonacoDock}
                    onSelectTab={selectDockTab}
                    onCloseTab={closeDockTab}
                    tabToolbar={activeFileEditorTabToolbar}
                    statusPanel={isLspStatusPanelOpen ? activeLspStatusPanel : null}
                    onSelectionChange={handleMonacoSelectionChange}
                  />
                </Suspense>
              ) : activeGitDiffTab ? (
                <Suspense fallback={monacoDockFallback}>
                  <MonacoGitDiffPane
                    title={activeGitDiffTab.displayPath}
                    filePath={activeGitDiffTab.path}
                    originalValue={gitDiffData?.original?.content ?? ''}
                    modifiedValue={gitDiffData?.modified?.content ?? ''}
                    originalLabel={gitDiffData?.original?.label ?? 'Original'}
                    modifiedLabel={gitDiffData?.modified?.label ?? 'Modified'}
                    loading={isLoadingGitDiff || isFetchingGitDiff}
                    error={null}
                    theme={monacoTheme}
                    language={gitDiffData?.languageHint || 'plaintext'}
                    message={gitDiffData?.message ?? null}
                    patch={gitDiffData?.diff ?? ''}
                    preferPatch={Boolean(gitDiffData?.preferPatch || (!gitDiffData?.original && !gitDiffData?.modified))}
                    tabs={dockTabs}
                    activeTabId={activeDockTabId}
                    onClose={closeMonacoDock}
                    onOpenFile={
                      activeGitDiffTab.path
                        ? () =>
                            void openFileEditor(activeGitDiffTab.path, { relativePath: activeGitDiffTab.relativePath })
                        : null
                    }
                    onSelectTab={selectDockTab}
                    onCloseTab={closeDockTab}
                  />
                </Suspense>
              ) : activeTerminalDock ? (
                <XtermTerminalPane
                  tabId={getTerminalDockTabId(activeTerminalDock.id)}
                  title={activeTerminalDock.title}
                  cwd={activeTerminalDock.cwd}
                  shell={activeTerminalDock.shell}
                  sessionId={activeTerminalDock.sessionId}
                  history={activeTerminalDock.history}
                  status={activeTerminalDock.status}
                  error={activeTerminalDock.error}
                  exitCode={activeTerminalDock.exitCode}
                  theme={monacoTheme}
                  tabs={dockTabs}
                  activeTabId={activeDockTabId}
                  onInput={handleTerminalInput}
                  onResize={handleTerminalResize}
                  onRestart={() => restartTerminalDock(activeTerminalDock.id)}
                  onClear={() => clearTerminalDockBuffer(activeTerminalDock.id)}
                  onClose={() => closeTerminalDock(activeTerminalDock.id)}
                  onSelectTab={selectDockTab}
                  onCloseTab={closeDockTab}
                />
              ) : null}
              {openBrowserTabs.length > 0 ? (
                <div className={activeBrowserDock ? 'h-full' : 'hidden'}>
                  <BrowserPane
                    browserTabs={openBrowserTabs}
                    activeBrowserTabId={activeBrowserDock?.id ?? null}
                    theme={monacoTheme}
                    tabs={dockTabs}
                    activeTabId={activeDockTabId}
                    onUpdateTab={updateBrowserDock}
                    onOpenNewTab={() => openBrowserDock()}
                    onClose={() => {
                      if (activeBrowserDock) {
                        closeBrowserDock(activeBrowserDock.id)
                      }
                    }}
                    onSelectTab={selectDockTab}
                    onCloseTab={closeDockTab}
                  />
                </div>
              ) : null}
            </div>
          </div>
        )}
        <div
          className={`min-w-0 overflow-hidden flex ${isCollapsed ? 'flex-col' : 'min-h-0 flex-1 flex-col'} ${
            isEditorDockOpen ? 'flex-shrink-0  ' : 'flex-1'
          }`}
          style={
            isEditorDockOpen
              ? {
                  width: `${dockedSidebarPanelWidth}px`,
                  minWidth: `${dockedSidebarPanelWidth}px`,
                  maxWidth: `${dockedSidebarPanelWidth}px`,
                  flexBasis: `${dockedSidebarPanelWidth}px`,
                }
              : undefined
          }
        >
          {/* Resize only the sidebar slot, keeping the dock and its editor at their final bounds. */}
          <div
            className={`right-bar-toolbar-slot shrink-0 ${isCollapsed ? '' : 't-resize'}`}
            inert={isDockOverlayVisible}
          >
            {renderWorkspaceToolbar(false)}
          </div>

          {/* File browser - show when ccCwd is set and expanded */}
          {shouldRenderExpandedContent && ccCwd && (
            <div
              ref={explorerPanelRef}
              className='min-w-0 min-h-0 flex flex-col overflow-hidden px-2 pb-2'
              style={{ flex: isTerminalPanelCompact ? '1 1 0%' : `${explorerSplitPercent} 1 0%` }}
            >
              <RightBarFileExplorer
                workspacePath={ccCwd}
                currentPath={currentPath}
                canGoBack={pathHistory.length > 0}
                query={fileSearchQuery}
                isSearch={isFileSearchMode}
                followGitignore={followGitignore}
                respectingGitignore={fileSearchData?.respectingGitignore}
                truncated={fileSearchData?.truncated}
                loading={isFileSearchMode ? isSearchingFiles : isLoadingFiles}
                error={isFileSearchMode ? fileSearchError : filesError}
                files={displayedDirectoryFiles}
                activeFilePath={activeFileEditor?.path}
                onGoToRoot={handleGoToRoot}
                onGoBack={handleGoBack}
                onQueryChange={setFileSearchQuery}
                onClearSearch={handleClearFileSearch}
                onToggleGitignore={() => setFollowGitignore(value => !value)}
                onOpenDirectory={handleFileClick}
                onOpenFile={file => void openFileEditor(file.path, { relativePath: file.relativePath })}
                onOpenTerminal={() => void openNewTerminalDock(currentPath || ccCwd)}
                onInsertPath={onFilePathInsert}
              />
            </div>
          )}

          {shouldRenderExpandedContent && ccCwd && !isTerminalPanelCompact && (
            <div
              role='separator'
              aria-orientation='horizontal'
              aria-label='Resize file explorer and lower panel'
              aria-valuemin={15}
              aria-valuemax={85}
              aria-valuenow={Math.round(explorerSplitPercent)}
              tabIndex={0}
              title='Drag to resize file explorer; double-click to reset'
              data-resizing={isResizingExplorer}
              className='right-bar-explorer-resize group relative z-30 h-2 shrink-0 touch-none cursor-row-resize select-none rounded-full'
              onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary) return
                const height = explorerPanelRef.current?.getBoundingClientRect().height || 0
                const totalHeight = height + (lowerPanelRef.current?.getBoundingClientRect().height || 0)
                if (totalHeight <= 0) return
                event.preventDefault()
                event.stopPropagation()
                event.currentTarget.setPointerCapture(event.pointerId)
                explorerResizeRef.current = { pointerId: event.pointerId, startY: event.clientY, height, totalHeight }
                setIsResizingExplorer(true)
              }}
              onPointerMove={event => {
                const drag = explorerResizeRef.current
                if (!drag || drag.pointerId !== event.pointerId) return
                const nextPercent = ((drag.height + event.clientY - drag.startY) / drag.totalHeight) * 100
                setExplorerSplitPercent(Math.max(15, Math.min(85, nextPercent)))
              }}
              onPointerUp={event => {
                if (explorerResizeRef.current?.pointerId !== event.pointerId) return
                explorerResizeRef.current = null
                setIsResizingExplorer(false)
                event.currentTarget.releasePointerCapture(event.pointerId)
              }}
              onPointerCancel={() => {
                explorerResizeRef.current = null
                setIsResizingExplorer(false)
              }}
              onLostPointerCapture={() => {
                explorerResizeRef.current = null
                setIsResizingExplorer(false)
              }}
              onDoubleClick={() => setExplorerSplitPercent(50)}
              onKeyDown={event => {
                if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                setExplorerSplitPercent(value => {
                  if (event.key === 'Home') return 15
                  if (event.key === 'End') return 85
                  return Math.max(15, Math.min(85, value + (event.key === 'ArrowUp' ? -5 : 5)))
                })
              }}
            >
              <span aria-hidden='true' className={`absolute left-1/2 top-1/2 h-0.5 w-10 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                isResizingExplorer ? 'bg-current' : 'bg-stone-500/60 group-hover:bg-current group-focus-visible:bg-current dark:bg-stone-400/60'
              }`} />
            </div>
          )}

          {/* Tab buttons - only show when expanded */}
          {shouldRenderExpandedContent && (
            <div role='group' aria-label='Workspace panels' className='workspace-panel-switcher mx-2 flex min-w-0 shrink-0 gap-1 rounded-full p-1'>
              {(['git', 'note', 'terminal'] as const).map(tab => (
                <button
                  key={tab}
                  type='button'
                  aria-pressed={activeTab === tab}
                  onClick={() => setActiveTab(tab)}
                  className='workspace-panel-switch workspace-focus min-w-0 flex-1 truncate rounded-full px-2 py-2 text-sm font-medium'
                  title={tab === 'terminal' ? 'Terminal sessions' : undefined}
                >
                  {tab === 'git' ? 'Git' : tab === 'note' ? 'Note' : `Terminal${openTerminalTabs.length > 0 ? ` (${openTerminalTabs.length})` : ''}`}
                </button>
              ))}
            </div>
          )}

          {/* Content Area */}
          <div
            ref={lowerPanelRef}
            style={shouldRenderExpandedContent && ccCwd && !isTerminalPanelCompact ? { flex: `${100 - explorerSplitPercent} 1 0%` } : undefined}
            className={`min-w-0 min-h-0 overflow-y-auto overflow-x-hidden rounded-xl p-2 ${
              isTerminalPanelCompact ? 'max-h-[45%] shrink-0' : 'flex-1'
            } ${isTerminalPanelCompact || (activeTab === 'git' && !isCollapsed) ? 'thin-scrollbar' : 'no-scrollbar scroll-fade'}`}
            data-heimdall-wheel-exempt='true'
            data-heimdall-contextmenu-exempt='true'
          >
            {isCollapsed ? (
              // Collapsed state - show icons only
              <div className='flex flex-col items-center gap-2'>
                {ccCwd && (
                  <Button
                    variant='outline2'
                    size='circle'
                    rounded='full'
                    className='h-10 w-10 transition-transform duration-200 hover:scale-103 '
                    onClick={toggleCollapse}
                    title='Expand to view files'
                  >
                    <i className='bx bx-folder text-lg' aria-hidden='true'></i>
                  </Button>
                )}
                <Button
                  variant='outline2'
                  size='circle'
                  rounded='full'
                  className='h-10 w-10 transition-transform duration-200 hover:scale-103 '
                  onClick={toggleCollapse}
                  title='Expand to view notes'
                >
                  <i className='bx bx-note text-lg' aria-hidden='true'></i>
                </Button>
                {(currentPath || ccCwd) && (
                  <Button
                    variant='outline2'
                    size='circle'
                    rounded='full'
                    className='h-10 w-10 transition-transform duration-200 hover:scale-103 '
                    onClick={() => {
                      dispatch(uiActions.rightBarExpanded())
                      setActiveTab('terminal')
                      openNewTerminalDock(currentPath || ccCwd)
                    }}
                    title='Open terminal'
                  >
                    <i className='bx bx-terminal text-lg' aria-hidden='true'></i>
                  </Button>
                )}
              </div>
            ) : !shouldRenderExpandedContent ? (
              <div className='h-full min-h-0' aria-hidden='true' />
            ) : activeTab === 'git' ? (
              pendingWorkspaceMutationDiffRequest ? (
                <div className='workspace-muted px-2 py-1 text-xs'>Resolving file repositories...</div>
              ) : !gitBasePath ? (
                <div className='workspace-muted px-2 py-1 text-xs'>
                  {gitActionFeedback?.message || 'Set conversation/project cwd first to inspect repository state.'}
                </div>
              ) : isLoadingGitOverview && !gitOverviewData ? (
                <div className='workspace-muted px-2 py-1 text-xs'>Loading repository...</div>
              ) : !gitOverviewData?.isGitRepo || !gitSummary ? (
                <div className='workspace-muted space-y-2 px-2 py-1 text-xs'>
                  <div>{gitActionFeedback?.message || 'No Git repository detected for this path.'}</div>
                  <div className='break-all'>{gitBasePath}</div>
                  <button type='button' className='workspace-action' onClick={() => void refetchGitOverview()}>Retry</button>
                </div>
              ) : (
                <section aria-label='Git repository' className='workspace-git space-y-3 rounded-2xl p-2'>
                  {gitActionFeedback && (
                    <div data-tone={gitActionFeedback.type} className='workspace-feedback flex items-center justify-between gap-2 rounded-xl p-2 text-xs'>
                      <span role={gitActionFeedback.type === 'error' ? 'alert' : 'status'} className='break-words min-w-0'>{gitActionFeedback.message}</span>
                      <button type='button' className='workspace-control workspace-control-small' onClick={() => setGitActionFeedback(null)} aria-label='Dismiss Git feedback' title='Dismiss Git feedback'>
                        <X size={16} strokeWidth={2.25} aria-hidden='true' />
                      </button>
                    </div>
                  )}

                  <div className='workspace-git-card min-w-0 rounded-xl p-3'>
                    <div className='flex flex-wrap items-start justify-between gap-2'>
                      <div className='min-w-0 flex-1'>
                        <div className='flex min-w-0 flex-wrap items-center gap-1.5'>
                          <GitFork size={16} strokeWidth={2.25} className='workspace-muted shrink-0' aria-hidden='true' />
                          <h2 className='min-w-0 truncate text-sm font-semibold' title={gitSummary.repoName}>{gitSummary.repoName}</h2>
                          <span className='workspace-badge' data-tone={gitSummary.isClean ? undefined : 'active'}>
                            {gitSummary.isClean ? 'Clean' : 'Changes'}
                          </span>
                        </div>
                        <div className='workspace-muted mt-1 break-all text-[11px]'>
                          {gitSummary.repoRoot}
                        </div>
                        <div className='workspace-muted mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px]'>
                          <span className='max-w-full truncate'>
                            branch: {gitSummary.currentBranch || 'detached HEAD'}
                          </span>
                          {gitSummary.headShortSha && <span className='shrink-0'>{gitSummary.headShortSha}</span>}
                          {gitSummary.upstreamBranch && (
                            <span className='max-w-full truncate'>{gitSummary.upstreamBranch}</span>
                          )}
                          {(gitSummary.ahead > 0 || gitSummary.behind > 0) && (
                            <span className='shrink-0'>
                              ↑{gitSummary.ahead} ↓{gitSummary.behind}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className='flex shrink-0 items-center gap-2'>
                        <button
                          type='button'
                          onClick={() => void refetchGitOverview()}
                          disabled={isFetchingGitOverview || isGitBusy}
                          className='workspace-control'
                          aria-label={
                            isFetchingGitOverview ? 'Refreshing repository overview' : 'Refresh repository overview'
                          }
                          title={
                            isFetchingGitOverview ? 'Refreshing repository overview' : 'Refresh repository overview'
                          }
                        >
                          {isFetchingGitOverview ? <LoaderCircle size={18} className='motion-safe:animate-spin' aria-hidden='true' /> : <RotateCw size={18} strokeWidth={2.25} aria-hidden='true' />}
                        </button>
                        <button
                          type='button'
                          onClick={() => void handleGitStageAll()}
                          disabled={gitSummary.changedFilesCount === 0 || gitStageFilesMutation.isPending}
                          className='workspace-control'
                          aria-label={
                            gitStageFilesMutation.isPending ? 'Staging all changed files' : 'Stage all changed files'
                          }
                          title={
                            gitStageFilesMutation.isPending ? 'Staging all changed files' : 'Stage all changed files'
                          }
                        >
                          {gitStageFilesMutation.isPending ? <LoaderCircle size={18} className='motion-safe:animate-spin' aria-hidden='true' /> : <ArrowUpToLine size={18} strokeWidth={2.25} aria-hidden='true' />}
                        </button>
                      </div>
                    </div>

                    <div className='mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px]'>
                      <span className='workspace-muted'>
                        Changed{' '}
                        <span className='workspace-primary font-semibold'>
                          {gitSummary.changedFilesCount}
                        </span>
                      </span>
                      <span className='workspace-muted'>
                        Staged{' '}
                        <span className='workspace-primary font-semibold'>
                          {gitSummary.stagedCount}
                        </span>
                      </span>
                      <span className='workspace-muted'>
                        Unstaged{' '}
                        <span className='workspace-primary font-semibold'>
                          {gitSummary.unstagedCount}
                        </span>
                      </span>
                      <span className='workspace-muted'>
                        Untracked{' '}
                        <span className='workspace-primary font-semibold'>
                          {gitSummary.untrackedCount}
                        </span>
                      </span>
                    </div>

                    {gitSummary.remoteUrl && (
                      <div className='workspace-muted mt-3 break-all text-[11px]'>
                        remote: {gitSummary.remoteUrl}
                      </div>
                    )}
                  </div>

                  <div className='workspace-git-card rounded-xl p-3'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <h3 className='text-xs font-semibold'>
                        Changes
                      </h3>
                      <span className='workspace-muted text-[11px]'>
                        {gitSummary.changedFilesCount} file{gitSummary.changedFilesCount === 1 ? '' : 's'}
                      </span>
                    </div>

                    {gitStatusSections.every(section => section.files.length === 0) ? (
                      <div className='workspace-muted text-xs'>Working tree is clean.</div>
                    ) : (
                      <div className='space-y-3'>
                        {gitStatusSections.map(section => (
                          <div key={section.key}>
                            <div className='mb-1 flex items-center justify-between gap-2'>
                              <div className='flex items-center gap-2'>
                                <span className='text-xs font-medium'>
                                  {section.label}
                                </span>
                                <span
                                  className='workspace-badge' data-tone={section.key === 'conflicted' ? 'error' : undefined}
                                >
                                  {section.files.length}
                                </span>
                              </div>
                              {section.key === 'unstaged' && (
                                <button
                                  type='button'
                                  onClick={() => void handleGitStageAll()}
                                  disabled={
                                    (gitSummary.unstagedCount === 0 && gitSummary.untrackedCount === 0) ||
                                    gitStageFilesMutation.isPending
                                  }
                                  className='workspace-control workspace-control-small'
                                  title={
                                    gitStageFilesMutation.isPending
                                      ? 'Staging all changed files'
                                      : 'Stage all changed files'
                                  }
                                  aria-label={
                                    gitStageFilesMutation.isPending
                                      ? 'Staging all changed files'
                                      : 'Stage all changed files'
                                  }
                                >
                                  {gitStageFilesMutation.isPending ? <LoaderCircle size={16} className='motion-safe:animate-spin' aria-hidden='true' /> : <ArrowUpToLine size={16} strokeWidth={2.25} aria-hidden='true' />}
                                </button>
                              )}
                            </div>

                            {section.files.length === 0 ? (
                              <div className='workspace-muted text-[11px]'>No files</div>
                            ) : (
                              <div
                                className={
                                  section.key === 'staged' || section.key === 'unstaged' || section.key === 'untracked'
                                    ? 'max-h-56 space-y-1 overflow-y-auto pr-1 thin-scrollbar'
                                    : 'space-y-1.5'
                                }
                              >
                                {section.files.map(file => {
                                  const isSelected =
                                    selectedGitDiff?.relativePath === file.relativePath &&
                                    (section.key === 'staged'
                                      ? Boolean(selectedGitDiff?.staged) && !selectedGitDiff?.untracked
                                      : section.key === 'untracked'
                                        ? Boolean(selectedGitDiff?.untracked)
                                        : !selectedGitDiff?.staged && !selectedGitDiff?.untracked)
                                  const normalizedRelativePath = normalizeRelativeGitPath(
                                    file.relativePath || file.displayPath || file.path
                                  )
                                  const fileName = getFileName(normalizedRelativePath || file.displayPath || file.path)
                                  const fileDirectoryPath = normalizedRelativePath.replace(/\/?[^/]+$/, '') || '.'

                                  return (
                                    <div
                                      key={`${section.key}-${file.relativePath}`}
                                      className='workspace-git-row relative min-w-0 rounded-xl p-1'
                                      data-selected={isSelected}
                                    >
                                      <div className='flex min-h-9 flex-wrap items-center gap-x-1.5'>
                                        <div className='flex min-w-[7rem] flex-1 items-center gap-1.5'>
                                          <span className='workspace-badge' data-tone={section.key === 'conflicted' ? 'error' : undefined}>{file.code}</span>
                                          <button
                                            type='button'
                                            aria-pressed={isSelected}
                                            onClick={() => handleSelectGitDiff(file, section.key === 'staged')}
                                            className='workspace-focus block min-h-9 w-full min-w-0 rounded-lg text-left'
                                            title={normalizedRelativePath || file.displayPath}
                                          >
                                            <span className='block truncate text-xs font-medium'>{fileName}</span>
                                            {fileDirectoryPath !== '.' && (
                                              <span className='workspace-muted block truncate text-[10px]'>{fileDirectoryPath}</span>
                                            )}
                                          </button>
                                        </div>
                                        <div className='workspace-git-actions ml-auto flex shrink-0 items-center gap-0.5 rounded-full motion-safe:transition-[opacity,translate]'>
                                          <button
                                            type='button'
                                            onClick={() => openGitDiffTab(file, section.key === 'staged')}
                                            className='workspace-control workspace-control-small'
                                            aria-label='Open diff'
                                            title='Open diff'
                                          >
                                            <GitCompareArrows size={16} strokeWidth={2.25} aria-hidden='true' />
                                          </button>
                                          {!file.isDeleted && (
                                            <button
                                              type='button'
                                              onClick={() =>
                                                void openFileEditor(file.path, { relativePath: file.relativePath })
                                              }
                                              className='workspace-control workspace-control-small'
                                              aria-label='Open file'
                                              title='Open file'
                                            >
                                              <File size={16} strokeWidth={2.25} aria-hidden='true' />
                                            </button>
                                          )}
                                          {onFilePathInsert && (
                                            <button
                                              type='button'
                                              onClick={() => onFilePathInsert(file.path)}
                                              className='workspace-control workspace-control-small'
                                              aria-label='Insert path'
                                              title='Insert path'
                                            >
                                              <SquareArrowOutUpRight size={16} strokeWidth={2.25} aria-hidden='true' />
                                            </button>
                                          )}
                                          {section.key === 'staged' ? (
                                            <button
                                              type='button'
                                              onClick={() => void handleGitUnstageFile(file)}
                                              disabled={gitUnstageFilesMutation.isPending}
                                              className='workspace-control workspace-control-small'
                                              aria-label='Unstage file'
                                              title='Unstage file'
                                            >
                                              <ArrowDownToLine size={16} strokeWidth={2.25} aria-hidden='true' />
                                            </button>
                                          ) : (
                                            <button
                                              type='button'
                                              onClick={() => void handleGitStageFile(file)}
                                              disabled={gitStageFilesMutation.isPending}
                                              className='workspace-control workspace-control-small'
                                              aria-label='Stage file'
                                              title='Stage file'
                                            >
                                              <ArrowUpToLine size={16} strokeWidth={2.25} aria-hidden='true' />
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className='workspace-git-card rounded-xl p-3'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <h3 className='text-xs font-semibold'>
                        Diff preview
                      </h3>
                      {selectedGitDiff && (
                        <span className='workspace-muted text-[11px]'>
                          {selectedGitDiff.staged ? 'staged' : selectedGitDiff.untracked ? 'untracked' : 'working tree'}
                        </span>
                      )}
                    </div>

                    {!selectedGitDiff || !selectedGitStatusFile ? (
                      <div className='workspace-muted text-xs'>Select a changed file to open its diff.</div>
                    ) : (
                      <div className='space-y-1.5'>
                        <div className='break-all text-xs font-medium'>{selectedGitStatusFile.displayPath}</div>
                        <div className='flex flex-wrap gap-2'>
                          <button
                            type='button'
                            onClick={() => openGitDiffTab(selectedGitStatusFile, Boolean(selectedGitDiff.staged))}
                            className='workspace-control workspace-control-small'
                            title='Open diff'
                            aria-label='Open diff'
                          >
                            <GitCompareArrows size={16} strokeWidth={2.25} aria-hidden='true' />
                          </button>
                          {!selectedGitStatusFile.isDeleted && (
                            <button
                              type='button'
                              onClick={() =>
                                void openFileEditor(selectedGitStatusFile.path, {
                                  relativePath: selectedGitStatusFile.relativePath,
                                })
                              }
                              className='workspace-control workspace-control-small'
                              title='Open file'
                              aria-label='Open file'
                            >
                              <File size={16} strokeWidth={2.25} aria-hidden='true' />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className='workspace-git-card rounded-xl p-3'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <h3 className='text-xs font-semibold'>
                        Branches
                      </h3>
                      <span className='workspace-muted text-[11px]'>
                        {gitOverviewData?.branches.local.length || 0} local
                      </span>
                    </div>

                    <div className='mb-3 flex gap-2'>
                      <input
                        value={newGitBranchName}
                        onChange={e => setNewGitBranchName(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void handleGitCreateBranch()
                          }
                        }}
                        placeholder='Branch name'
                        aria-label='New branch name'
                        className='workspace-field workspace-text-field min-w-0 flex-1 rounded-full px-3 text-sm'
                      />
                      <button
                        type='button'
                        onClick={() => void handleGitCreateBranch()}
                        disabled={!newGitBranchName.trim() || gitCreateBranchMutation.isPending}
                        className='workspace-control'
                        title={gitCreateBranchMutation.isPending ? 'Creating branch' : 'Create branch'}
                        aria-label={gitCreateBranchMutation.isPending ? 'Creating branch' : 'Create branch'}
                      >
                        {gitCreateBranchMutation.isPending ? <LoaderCircle size={18} className='motion-safe:animate-spin' aria-hidden='true' /> : <GitBranchIcon size={18} strokeWidth={2.25} aria-hidden='true' />}
                      </button>
                    </div>

                    <div className='space-y-1.5'>
                      {displayedLocalBranches.length === 0 ? (
                        <div className='workspace-muted text-xs'>No local branches.</div>
                      ) : (
                        displayedLocalBranches.map(branch => (
                          <div key={branch.name} className='flex items-center justify-between gap-2 px-1 py-1.5'>
                            <div className='min-w-0 flex-1'>
                              <div className='truncate text-xs font-medium' title={branch.name}>{branch.name}</div>
                              <div className='workspace-muted mt-0.5 text-[11px]'>
                                {branch.shortHash || '----'} {branch.relativeDate ? `• ${branch.relativeDate}` : ''}
                              </div>
                            </div>
                            {branch.current ? (
                              <span className='workspace-badge' data-tone='active'>Current</span>
                            ) : (
                              <button
                                type='button'
                                onClick={() => void handleGitCheckoutBranch(branch)}
                                disabled={gitCheckoutBranchMutation.isPending}
                                className='workspace-action'
                              >
                                Checkout
                              </button>
                            )}
                          </div>
                        ))
                      )}
                    </div>

                    {displayedRemoteBranches.length > 0 && (
                      <div className='mt-3'>
                        <div className='workspace-muted mb-2 text-[11px] font-medium'>
                          Remote
                        </div>
                        <div className='space-y-1'>
                          {displayedRemoteBranches.map(branch => (
                            <div key={branch.name} className='workspace-muted break-all text-[11px]'>
                              {branch.name}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className='workspace-git-card rounded-xl p-3'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <h3 className='text-xs font-semibold'>
                        Commit graph
                      </h3>
                      <span className='workspace-muted text-[11px]'>
                        last {graphCommits.length}
                      </span>
                    </div>
                    <CommitGraph commits={graphCommits} />
                  </div>

                  <div className='workspace-git-card rounded-xl p-3'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <h3 className='text-xs font-semibold'>
                        Recent commits
                      </h3>
                      <span className='workspace-muted text-[11px]'>
                        last {displayedGitCommits.length}
                      </span>
                    </div>
                    {displayedGitCommits.length === 0 ? (
                      <div className='workspace-muted text-xs'>No commits available.</div>
                    ) : (
                      <div className='space-y-1.5'>
                        {displayedGitCommits.map((commit: GitCommit) => (
                          <div key={commit.hash} className='px-1 py-1.5'>
                            <div className='flex items-center gap-2'>
                              <span className='workspace-muted shrink-0 font-mono text-[10px] font-semibold'>
                                {commit.shortHash}
                              </span>
                              <span className='truncate text-xs font-medium'>
                                {commit.subject}
                              </span>
                            </div>
                            <div className='workspace-muted mt-0.5 text-[10px]'>
                              {commit.author} • {commit.relativeDate}
                              {commit.decorations ? ` • ${commit.decorations}` : ''}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>
              )
            ) : activeTab === 'terminal' ? (
              <section aria-label='Terminal sessions' className='workspace-primary space-y-2'>
                <div className='workspace-panel-card rounded-2xl p-3'>
                  <div className='flex flex-wrap items-center justify-between gap-x-3 gap-y-2'>
                    <div className='flex min-w-0 items-center gap-2'>
                      <Terminal size={18} strokeWidth={2.25} className='workspace-muted shrink-0' aria-hidden='true' />
                      <div className='min-w-0'>
                        <h2 className='text-base font-semibold'>{openTerminalTabs.length ? 'Terminal sessions' : 'No terminals open'}</h2>
                        {openTerminalTabs.length > 0 && (
                          <p className='workspace-muted text-sm'>
                            {openTerminalTabs.filter(tab => tab.status === 'open' || tab.status === 'launching').length} running
                          </p>
                        )}
                      </div>
                    </div>
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <button
                        type='button'
                        onClick={() => openNewTerminalDock()}
                        disabled={!(currentPath || ccCwd)}
                        title={currentPath || ccCwd ? 'Open a terminal in the current folder' : 'Choose a workspace folder to open a terminal'}
                        className='workspace-action workspace-terminal-launch gap-1.5'
                      >
                        <Plus size={18} strokeWidth={2.25} aria-hidden='true' />
                        <span>New terminal</span>
                      </button>
                      <button
                        type='button'
                        onClick={() => setIsTerminalPreferencesOpen(value => !value)}
                        className='workspace-control workspace-terminal-preferences'
                        aria-expanded={isTerminalPreferencesOpen}
                        aria-label='Terminal preferences'
                        title='Terminal preferences'
                      >
                        <Settings2 size={18} strokeWidth={2.25} aria-hidden='true' />
                      </button>
                    </div>
                  </div>
                  {isTerminalPreferencesOpen && (
                    <div className='mt-2 grid gap-1'>
                      {([
                        ['restoreSessionsOnLaunch', 'Restore sessions'],
                        ['persistHistory', 'Persist history'],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type='button'
                          aria-label={label}
                          aria-pressed={terminalPreferences[key]}
                          onClick={() => setTerminalPreferences(current => ({ ...current, [key]: !current[key] }))}
                          className='workspace-panel-switch workspace-focus flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm'
                        >
                          <span>{label}</span>
                          <span className='workspace-badge'>{terminalPreferences[key] ? 'On' : 'Off'}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {((ccCwd && currentPath && currentPath !== ccCwd) || activeTerminalDock) && (
                    <div className='mt-2 flex flex-wrap gap-1.5'>
                      {ccCwd && currentPath && currentPath !== ccCwd && (
                        <button type='button' className='workspace-action' onClick={() => openNewTerminalDock(ccCwd)}>
                          Open at root
                        </button>
                      )}
                      {activeTerminalDock && (
                        <button type='button' className='workspace-action' onClick={() => setActiveDockTabId(getTerminalDockTabId(activeTerminalDock.id))}>
                          Focus active terminal
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {openTerminalTabs.length > 0 && (
                  <div className='px-2 py-1'>
                    <h3 className='mb-1 text-sm font-semibold'>Open tabs</h3>
                    <div className='divide-y divide-neutral-200/70 dark:divide-neutral-800/70'>
                      {openTerminalTabs.map(tab => {
                        const tabDockId = getTerminalDockTabId(tab.id)
                        const isFocused = activeDockTabId === tabDockId
                        const statusLabel =
                          tab.status === 'open'
                            ? 'running'
                            : tab.status === 'launching'
                              ? 'launching'
                              : tab.status === 'error'
                                ? 'error'
                                : tab.exitCode == null
                                  ? 'closed'
                                  : `exit ${tab.exitCode}`
                        const statusClassName =
                          tab.status === 'open'
                            ? 'text-emerald-600 dark:text-emerald-300'
                            : tab.status === 'launching'
                              ? 'text-amber-600 dark:text-amber-300'
                              : tab.status === 'error'
                                ? 'text-rose-600 dark:text-rose-300'
                                : 'text-neutral-500 dark:text-neutral-400'

                        return (
                          <div
                            key={tab.id}
                            className={`group relative px-1 py-1.5 transition-colors ${
                              isFocused
                                ? 'rounded-lg bg-violet-50/60 dark:bg-violet-500/10'
                                : 'hover:bg-neutral-100/60 dark:hover:bg-neutral-900/40'
                            }`}
                          >
                            <button
                              type='button'
                              onClick={() => {
                                dispatch(uiActions.rightBarExpanded())
                                setActiveDockTabId(tabDockId)
                              }}
                              className='min-w-0 w-full text-left'
                            >
                              <div className='flex min-w-0 items-center gap-2'>
                                <span className='truncate text-[11px] font-medium text-neutral-900 dark:text-neutral-100'>
                                  {tab.title}
                                </span>
                                <span className={`shrink-0 text-[10px] font-medium ${statusClassName}`}>
                                  {statusLabel}
                                </span>
                                {isFocused && (
                                  <span className='shrink-0 text-[10px] font-medium text-violet-600 dark:text-violet-300'>
                                    focused
                                  </span>
                                )}
                              </div>
                              <div
                                className='mt-0.5 truncate text-[10px] text-neutral-500 dark:text-neutral-400'
                                title={tab.cwd}
                              >
                                {tab.cwd}
                                {tab.history
                                  ? ` • ${Math.min(tab.history.length, TERMINAL_HISTORY_LIMIT).toLocaleString()} chars`
                                  : ''}
                              </div>
                            </button>
                            <div className='pointer-events-none absolute right-1 top-1 z-10 flex items-center gap-0.5 rounded-md bg-white/90 p-0.5 opacity-0 shadow-sm ring-1 ring-black/5 backdrop-blur-sm transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 dark:bg-neutral-950/90 dark:ring-white/10'>
                              <button
                                type='button'
                                aria-label='Focus terminal'
                                title='Focus terminal'
                                onClick={() => {
                                  dispatch(uiActions.rightBarExpanded())
                                  setActiveDockTabId(tabDockId)
                                }}
                                className='rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-200/80 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
                              >
                                <Crosshair className='h-3.5 w-3.5' />
                              </button>
                              <button
                                type='button'
                                aria-label='Restart terminal'
                                title='Restart terminal'
                                onClick={() => restartTerminalDock(tab.id)}
                                className='rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-200/80 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
                              >
                                <RotateCcw className='h-3.5 w-3.5' />
                              </button>
                              <button
                                type='button'
                                aria-label='Clear terminal buffer'
                                title='Clear terminal buffer'
                                onClick={() => clearTerminalDockBuffer(tab.id)}
                                className='rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-200/80 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
                              >
                                <Eraser className='h-3.5 w-3.5' />
                              </button>
                              <button
                                type='button'
                                aria-label='Close terminal'
                                title='Close terminal'
                                onClick={() => closeTerminalDock(tab.id)}
                                className='rounded p-1 text-neutral-500 transition-colors hover:bg-rose-50 hover:text-rose-600 dark:text-neutral-400 dark:hover:bg-rose-500/10 dark:hover:text-rose-300'
                              >
                                <X className='h-3.5 w-3.5' />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </section>
            ) : conversationId ? (
              <ResearchNotePane
                key={conversationId}
                content={localNote}
                onChange={handleNoteChange}
                fallbackFileSearchRoot={currentPath || ccCwd || null}
              />
            ) : (
              <div className='text-xs text-neutral-500 dark:text-neutral-400 px-2 py-1'>
                Select a conversation to add notes
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  )
}

export default RightBar
