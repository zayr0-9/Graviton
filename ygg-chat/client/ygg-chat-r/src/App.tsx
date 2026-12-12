import { OPEN_HOST_FILE } from './helpers/hostFileNavigation'
import { AnimatePresence } from 'framer-motion'
import { useCallback, useEffect, useRef, useState } from 'react'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from './components/ThemeManager/themeConfig'
import { HashRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import './App.css'
import { HtmlIframeRegistryProvider, useHtmlIframeRegistry } from './components/HtmlIframeRegistry/HtmlIframeRegistry'
import { GlobalNotifications } from './components/GlobalNotifications/GlobalNotifications'
import { HtmlToolsModal } from './components/HtmlToolsModal/HtmlToolsModal'
import { RunningAgentsFloatingButton } from './components/RunningAgentsFloatingButton'
import { ChatSelectionProvider, useChatNavigate } from './components/ChatSelection/ChatSelectionProvider'
import AgentsWindow from './containers/AgentsWindow'
import AppsWindow from './containers/AppsWindow'
import { AGENTS_WINDOW_ROUTE, isAgentsWindow } from './platform/agentsWindow'
import { APPS_WINDOW_ROUTE, isAppsWindow } from './platform/appsWindow'
import { LiquidGlassSVG } from './components/LiquidGlassSVG'
import ProtectedRoute from './components/ProtectedRoute'
import { TitleBar } from './components/TitleBar/TitleBar'
import { UpdateModal } from './components/UpdateModal/UpdateModal'
import VideoBackground from './components/VideoBackground'
import { Chat, ConversationPage, HomepageRedirect, LoggingPage, RecentLineages, Settings } from './containers'
import RightBar from './containers/rightBar'
import SideBar from './containers/sideBar'
import { selectCcCwd, selectCurrentConversationId } from './features/chats'
import { selectCurrentUser } from './features/users'
import { useAppSelector } from './hooks/redux'
import { useIsMobile } from './hooks/useMediaQuery'
import { useConversations, useResearchNotes } from './hooks/useQueries'
import { dispatchChatInsertFilePath } from './helpers/chatInputBridge'
import IdeContextBootstrap from './IdeContextBootstrap'
import { KeyboardProvider } from './keyboard/KeyboardProvider'
import { NavigationCommands } from './keyboard/NavigationCommands'

import { isBrowserClient, isHostClient } from './platform/clientCapabilities'

// Hash routing everywhere: Electron loads from file:// and the shared UI is served by the host.
const Router = HashRouter

const TOOL_VIEWER_HIDDEN_ROUTES = new Set(['/'])

const RIGHTBAR_HIDDEN_ROUTES = new Set(['/', '/settings', '/infrastructure', '/logging'])

const CHAT_ROUTE_PATTERN = /^\/chat\/[^/]+\/[^/]+(?:\/lineage\/[^/]+)?$/
const RECENT_LINEAGES_ROUTE_PATTERN = /^\/projects\/[^/]+\/lineages\/recent$/

const SIDEBAR_VISIBLE_ROUTE_PATTERNS = [
  /^\/homepage$/,
  /^\/conversationPage$/,
  CHAT_ROUTE_PATTERN,
  RECENT_LINEAGES_ROUTE_PATTERN,
  /^\/logging$/,
]

const getRouteAnimationKey = (pathname: string) => {
  if (CHAT_ROUTE_PATTERN.test(pathname)) {
    return '/chat/:projectId/:id'
  }

  return pathname
}

import { AgentsHeaderProvider } from './components/ChatPane/QuietComposerLayout'
import { useSystemNotificationActivation } from './hooks/useSystemNotificationActivation'

const HtmlToolsShell = ({ enabled }: { enabled: boolean }) => {
  const location = useLocation()
  const registry = useHtmlIframeRegistry()
  const currentUser = useAppSelector(selectCurrentUser)
  const isMobile = useIsMobile()
  const { data: notes = [] } = useResearchNotes()
  const { data: allConversations = [] } = useConversations()
  const isHiddenRoute = TOOL_VIEWER_HIDDEN_ROUTES.has(location.pathname)
  const canShow = Boolean(enabled && registry && currentUser && !isHiddenRoute)
  const bootstrappedUserIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (isBrowserClient || !registry || !enabled || !currentUser || bootstrappedUserIdRef.current === currentUser.id) return
    bootstrappedUserIdRef.current = currentUser.id
    registry.bootstrapFromLocalCache(currentUser.id)
  }, [currentUser, enabled, registry])

  useEffect(() => {
    if (!registry || !enabled || !currentUser) return
    if (!registry.isModalOpen || (isBrowserClient ? bootstrappedUserIdRef.current === currentUser.id : registry.entries.length > 0)) return
    if (isBrowserClient) bootstrappedUserIdRef.current = currentUser.id
    registry.bootstrapFromLocalCache(currentUser.id)
  }, [currentUser, enabled, registry])

  useEffect(() => {
    if (!registry || !registry.isModalOpen) return
    if (!enabled || !currentUser || isHiddenRoute) {
      registry.closeModal()
    }
  }, [currentUser, enabled, isHiddenRoute, registry])

  if (!canShow || !registry) return null

  const isHomepageFullscreen = registry.isHomepageFullscreen

  const toggleAppsModal = () => {
    // Moved to its own window: bring that window forward.
    if (registry.detached) {
      registry.openModal()
      return
    }
    if (registry.isModalOpen) {
      registry.closeModal()
      return
    }
    registry.openModal()
  }

  return (
    <>
      <HtmlToolsModal />
      {!isHomepageFullscreen && (
        <RunningAgentsFloatingButton
          notes={notes}
          allConversations={allConversations}
          onOpenApps={toggleAppsModal}
          appsOpen={registry.isModalOpen || registry.detached}
          className={isMobile ? 'bottom-32 right-5' : 'bottom-6 right-14'}
        />
      )}
    </>
  )
}

const SideBarShell = () => {
  const location = useLocation()
  const currentUser = useAppSelector(selectCurrentUser)
  const currentConversationId = useAppSelector(selectCurrentConversationId)

  if (!currentUser) return null

  const isVisibleRoute = SIDEBAR_VISIBLE_ROUTE_PATTERNS.some(pattern => pattern.test(location.pathname))

  return <SideBar limit={120} activeConversationId={currentConversationId} className={isVisibleRoute ? '' : 'hidden'} />
}

const RightBarShell = () => {
  const location = useLocation()
  const [mobileOpen, setMobileOpen] = useState(false)
  const workspaceDialog = useRef<HTMLDialogElement>(null)
  const isMobile = useIsMobile()
  useEffect(() => {
    const dialog = workspaceDialog.current
    if (!dialog?.isConnected) return
    if (mobileOpen && !dialog.open) dialog.showModal()
    else if (!mobileOpen && dialog.open) dialog.close()
  }, [mobileOpen, isMobile, location.pathname])
  useEffect(() => {
    const open = () => setMobileOpen(true)
    window.addEventListener(OPEN_HOST_FILE, open)
    return () => window.removeEventListener(OPEN_HOST_FILE, open)
  }, [])
  const currentConversationId = useAppSelector(selectCurrentConversationId)
  const ccCwd = useAppSelector(selectCcCwd)
  const { data: notes = [], isLoading: isLoadingNotes } = useResearchNotes()
  const isChatRoute = CHAT_ROUTE_PATTERN.test(location.pathname)

  const handleFilePathInsert = useCallback((path: string) => {
    dispatchChatInsertFilePath(path)
  }, [])

  if (RIGHTBAR_HIDDEN_ROUTES.has(location.pathname) || RECENT_LINEAGES_ROUTE_PATTERN.test(location.pathname))
    return null

  const workspace = (
    <RightBar
      fullscreenWorkspace={isMobile}
      conversationId={isChatRoute ? currentConversationId : null}
      notes={notes}
      isLoadingNotes={isLoadingNotes}
      ccCwd={isChatRoute ? ccCwd : ''}
      onFilePathInsert={isChatRoute ? handleFilePathInsert : undefined}
    />
  )
  if (!isMobile) return workspace
  return <>
    <button type='button' className='fixed right-3 top-[calc(var(--titlebar-height,0px)+0.75rem)] z-40 rounded-full bg-white/90 px-3 py-2 text-sm dark:bg-neutral-800' aria-expanded={mobileOpen} onClick={() => setMobileOpen(true)}>Workspace</button>
    <dialog ref={workspaceDialog} className='fixed inset-0 m-0 h-[100dvh] max-h-none w-screen max-w-none border-0 bg-white p-0 text-inherit dark:bg-neutral-950' aria-label='Workspace' onCancel={() => setMobileOpen(false)} onClose={() => setMobileOpen(false)}>
      <div className='flex h-full min-h-0 flex-col' style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <button type='button' className='min-h-11 self-end px-4 py-3' onClick={() => setMobileOpen(false)}>Close workspace</button>
        <div className='min-h-0 flex-1 overflow-auto'>{workspace}</div>
      </div>
    </dialog>
  </>
}

function AnimatedRoutes() {
  const location = useLocation()

  return (
    <AnimatePresence mode='popLayout'>
      <Routes location={location} key={getRouteAnimationKey(location.pathname)}>
        {/* Protected routes */}
        <Route
          path='/conversationPage'
          element={
            <ProtectedRoute>
              <ConversationPage />
            </ProtectedRoute>
          }
        />
        <Route path='/' element={<Navigate to='/homepage' replace />} />
        <Route
          path='/homepage'
          element={
            <ProtectedRoute>
              <HomepageRedirect />
            </ProtectedRoute>
          }
        />
        <Route
          path='/chat/:projectId/:id'
          element={
            <ProtectedRoute>
              <Chat />
            </ProtectedRoute>
          }
        />
        <Route
          path='/chat/:projectId/:id/lineage/:lineageId'
          element={
            <ProtectedRoute>
              <Chat />
            </ProtectedRoute>
          }
        />
        <Route
          path='/projects/:projectId/lineages/recent'
          element={
            isHostClient ? (
              <ProtectedRoute>
                <RecentLineages />
              </ProtectedRoute>
            ) : (
              <Navigate to='/homepage' replace />
            )
          }
        />
        <Route
          path='/settings'
          element={
            <ProtectedRoute>
              <Settings />
            </ProtectedRoute>
          }
        />
        <Route
          path='/logging'
          element={
            <ProtectedRoute>
              <LoggingPage />
            </ProtectedRoute>
          }
        />

        {/* Fallback */}
        <Route path='*' element={<Navigate to='/' replace />} />
      </Routes>
    </AnimatePresence>
  )
}

const GlobalCustomThemeCssVariables = () => {
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()

  useEffect(() => {
    if (typeof document === 'undefined') return

    const rootStyle = document.documentElement.style
    const variableNames = [
      '--thin-scrollbar-thumb',
      '--thin-scrollbar-thumb-hover',
      '--thin-scrollbar-track',
      '--thin-scrollbar-shadow',
    ]

    if (!customThemeEnabled) {
      variableNames.forEach(name => rootStyle.removeProperty(name))
      return
    }

    rootStyle.setProperty('--thin-scrollbar-thumb', getThemeModeColor(customTheme.colors.thinScrollbarThumb, isDarkMode))
    rootStyle.setProperty(
      '--thin-scrollbar-thumb-hover',
      getThemeModeColor(customTheme.colors.thinScrollbarThumbHover, isDarkMode)
    )
    rootStyle.setProperty('--thin-scrollbar-track', getThemeModeColor(customTheme.colors.thinScrollbarTrack, isDarkMode))
    rootStyle.setProperty('--thin-scrollbar-shadow', getThemeModeColor(customTheme.colors.thinScrollbarShadow, isDarkMode))

    return () => {
      variableNames.forEach(name => rootStyle.removeProperty(name))
    }
  }, [customTheme, customThemeEnabled, isDarkMode])

  return null
}

/** Opens the run behind a clicked OS completion notification (Electron only). */
const SystemNotificationActivation = () => {
  useSystemNotificationActivation()
  return null
}

/** Main window: shows the chat the detached agents window asked for ("Open chat" there). */
const AgentsWindowNavigation = () => {
  const navigate = useChatNavigate()
  useEffect(() => window.electronAPI?.window?.onNavigateRequested?.(href => navigate(href)), [navigate])
  return null
}

function App() {
  const currentUser = useAppSelector(selectCurrentUser)
  const resetKey = currentUser?.id ?? null

  // The detached agents window shares this bundle but renders only the agents view.
  if (isAgentsWindow()) {
    return (
      <Router>
        <ChatSelectionProvider>
          <GlobalCustomThemeCssVariables />
          <VideoBackground />
          <HtmlIframeRegistryProvider resetKey={resetKey}><AgentsHeaderProvider>
            <Routes>
              <Route path={`${AGENTS_WINDOW_ROUTE}/*`} element={<AgentsWindow />} />
              <Route path='*' element={<Navigate to={AGENTS_WINDOW_ROUTE} replace />} />
            </Routes>
          </AgentsHeaderProvider></HtmlIframeRegistryProvider>
          <GlobalNotifications />
        </ChatSelectionProvider>
      </Router>
    )
  }

  // The detached apps window renders only the Task Manager, which owns the app iframes there.
  if (isAppsWindow()) {
    return (
      <Router>
        <ChatSelectionProvider>
          <GlobalCustomThemeCssVariables />
          <VideoBackground />
          <HtmlIframeRegistryProvider resetKey={resetKey}>
            <Routes>
              <Route path={`${APPS_WINDOW_ROUTE}/*`} element={<AppsWindow />} />
              <Route path='*' element={<Navigate to={APPS_WINDOW_ROUTE} replace />} />
            </Routes>
          </HtmlIframeRegistryProvider>
          <GlobalNotifications />
        </ChatSelectionProvider>
      </Router>
    )
  }

  const appShell = (
    <>
      {/* Custom title bar for Windows Electron */}
      <TitleBar />
      {/* Persistent custom theme CSS variables */}
      <GlobalCustomThemeCssVariables />
      {/* Persistent app background across all routes */}
      <VideoBackground />
      {/* SVG filters for liquid glass effect */}
      <LiquidGlassSVG />
      {/* Establish IDE Context WebSocket globally so it's not tied to any specific page */}
      <IdeContextBootstrap />
      {/* Global update modal for Electron auto-updates */}
      <UpdateModal />
      <div className='app-content'>
        <SideBarShell />
        <div className='app-main'>
          <AnimatedRoutes />
        </div>
        <RightBarShell />
      </div>
      <HtmlToolsShell enabled={isHostClient} />
      <GlobalNotifications />
      <SystemNotificationActivation />
      <AgentsWindowNavigation />
    </>
  )

  return (
    <>
      <Router>
        <KeyboardProvider>
          <NavigationCommands>
            <ChatSelectionProvider>
              {isHostClient ? (
                <HtmlIframeRegistryProvider resetKey={resetKey}><AgentsHeaderProvider>{appShell}</AgentsHeaderProvider></HtmlIframeRegistryProvider>
              ) : (
                appShell
              )}
            </ChatSelectionProvider>
          </NavigationCommands>
        </KeyboardProvider>
      </Router>
    </>
  )
}

export default App
