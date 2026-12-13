/// <reference types="vite/client" />

// Build-time constants defined in vite.config.ts
declare const __BUILD_TARGET__: 'electron' | 'standalone' | 'browser-client'
declare const __IS_ELECTRON__: boolean
declare const __YGG_CODEX_DEV_LOGS__: boolean

interface ImportMetaEnv {
  /** Optional dev-only override of the Ygg server origin for browser targets (fully-local plan Q15). */
  readonly VITE_YGG_SERVER_ORIGIN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// Electron API types (available when running in Electron)
interface ElectronAPI {
  requestVoiceMicrophone?: () => Promise<'granted' | 'denied' | 'restricted' | 'unknown' | 'unsupported'>
  onVoiceSuspend?: (stop: () => void) => () => void
  providerModels?: { openFile: () => Promise<void> }
  executionPreferences: {
    read: () => Promise<import('../../../shared/hostExecutionPreferences').HostExecutionSnapshot>
    save: (request: unknown) => Promise<import('../../../shared/hostExecutionPreferences').HostExecutionSnapshot>
    importLegacy: (raw: unknown) => Promise<import('../../../shared/hostExecutionPreferences').HostExecutionSnapshot>
  }
  prompts: {
    read: () => Promise<import('../../../shared/hostPrompts').HostPromptSnapshot>
    save: (revision: number, prompts: unknown, identity: { hostId: string; epoch: string }) => Promise<{ snapshot?: import('../../../shared/hostPrompts').HostPromptSnapshot; error?: string; conflict?: boolean }>
    importLegacy: (prompts: unknown) => Promise<import('../../../shared/hostPrompts').HostPromptSnapshot>
  }
  /** Local identity + ChatGPT (Codex) connection status. */
  auth: {
    status: () => Promise<any>
    migrate: (values: unknown) => Promise<any>
    check: () => Promise<any>
    onChanged: (callback: (state: any) => void) => () => void
  }
  storage: {
    get: (key: string) => Promise<any>
    set: (key: string, value: any) => Promise<{ success: boolean; error?: string }>
    clear: () => Promise<{ success: boolean; error?: string }>
  }
  secrets: {
    consolidate: () => Promise<{ success: boolean; migrated?: number; removed?: number; complete?: boolean; warnings?: string[]; error?: string }>
    braveSearch: {
      get: () => Promise<{ success: boolean; value: string | null; error?: string }>
      has: () => Promise<{ success: boolean; configured: boolean; error?: string }>
      set: (value: string) => Promise<{ success: boolean; error?: string }>
      delete: () => Promise<{ success: boolean; error?: string }>
    }
  }
  platformInfo: {
    get: () => Promise<{ platform: string; version: string; isElectron: boolean }>
  }
  window: {
    minimize: () => Promise<void>
    maximize: () => Promise<void>
    close: () => Promise<void>
    openFloating: () => Promise<{ success: boolean; error?: string }>
    closeFloating: () => Promise<{ success: boolean; error?: string }>
    toggleFloating: () => Promise<{ success: boolean; error?: string; isOpen: boolean }>
    isFloatingOpen: () => Promise<boolean>
    /** Open (or focus) the detached agents window. */
    openAgents?: () => Promise<{ success: boolean; error?: string }>
    /** From the agents window: focus the main window and show this app route there. */
    openInMain?: (href: string) => Promise<{ success: boolean; error?: string }>
    /** Main window: routes the agents window asked to show. */
    onNavigateRequested?: (callback: (href: string) => void) => () => void
    /** Main window: hand the Task Manager entries to the detached apps window (opening it). */
    openApps?: (handoff: unknown) => Promise<{ success: boolean; error?: string }>
    isAppsOpen?: () => Promise<boolean>
    onAppsWindowChanged?: (callback: (open: boolean) => void) => () => void
    /** Main window: the entry list the closed apps window handed back, once. */
    takeAppsReturn?: () => Promise<unknown>
    /** Apps window: receives queued hand-offs (now and on each ping). */
    onAppsHandoff?: (callback: (handoffs: unknown[]) => void) => () => void
    reportApps?: (snapshot: unknown) => void
    toggleCompact: () => Promise<{ success: boolean; error?: string; compact: boolean }>
    isCompact: () => Promise<boolean>
    getState: () => Promise<{ isMaximized: boolean; isFullScreen: boolean }>
    onStateChanged: (callback: (payload: { isMaximized: boolean; isFullScreen: boolean }) => void) => () => void
  }
  /** OS run-completion notifications (main process `electron/systemNotifications.ts`). */
  notifications?: {
    show: (
      payload: import('./features/chats/systemRunNotifications').SystemRunNotificationPayload,
      options?: { onlyWhenUnfocused?: boolean; force?: boolean }
    ) => Promise<{ shown: boolean; reason?: string }>
    /** Take (and clear) the payload of the last clicked notification; main window only. */
    takeActivation: () => Promise<import('./features/chats/systemRunNotifications').SystemRunNotificationPayload | null>
    onActivated: (callback: () => void) => () => void
  }
  theme: {
    update: (themePreference: boolean | 'light' | 'dark' | 'system') => Promise<void>
  }
  networkBinding?: {
    read: () => Promise<import('../../../shared/hostNetworkBinding').HostNetworkBindingStatus>
    save: (binding: import('../../../shared/hostNetworkBinding').HostNetworkBinding) => Promise<
      { status: import('../../../shared/hostNetworkBinding').HostNetworkBindingStatus } | { error: string }
    >
  }
  sync: {
    status: () => Promise<{
      localServerRunning: boolean
      localServerPort: number | null
      localServerUrl: string | null
      localServerLanUrl?: string | null
      localServerBindHost?: string
      localServerExposure?: string
      localServerError?: string | null
    }>
  }
  shell: {
    openPath: (path: string) => Promise<{ success: boolean; error?: string }>
    openExternal: (url: string) => Promise<{ success: boolean; error?: string }>
  }
  browser: {
    isGuestDevToolsEnabled: () => Promise<boolean>
    openGuestDevTools: (webContentsId: number) => Promise<{ success: boolean; error?: string }>
  }
  logs: {
    appendClientError: (content: string) => Promise<{ success: boolean; error?: string; filePath?: string }>
    getClientErrorLogPath: () => Promise<{ success: boolean; error?: string; filePath?: string }>
  }
  terminal: {
    create: (options?: {
      cwd?: string
      cols?: number
      rows?: number
      title?: string
    }) => Promise<{ success: boolean; sessionId?: string; cwd?: string; shell?: string; cols?: number; rows?: number; title?: string; error?: string }>
    write: (sessionId: string, data: string) => Promise<{ success: boolean; error?: string }>
    resize: (sessionId: string, cols: number, rows: number) => Promise<{ success: boolean; error?: string }>
    kill: (sessionId: string) => Promise<{ success: boolean; error?: string }>
    onData: (callback: (payload: { sessionId: string; data: string }) => void) => () => void
    onExit: (callback: (payload: { sessionId: string; exitCode: number | null; signal?: number; cwd?: string; shell?: string }) => void) => () => void
  }
  dialog: {
    openFile: (options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
      properties?: ('openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles')[]
    }) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; filePaths?: string[]; error?: string }>
    saveFile: (options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
    }) => Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }>
    selectFolder: (options?: { title?: string; defaultPath?: string }) => Promise<{ success: boolean; path?: string; error?: string }>
  }
  fs: {
    readFile: (filePath: string, encoding?: BufferEncoding) => Promise<{ success: boolean; content?: string; error?: string } | string>
    writeFile: (filePath: string, content: string, encoding?: BufferEncoding) => Promise<{ success: boolean; error?: string }>
  }
  openaiChatGPT: {
    streamStart: (payload: any) => Promise<{ success: boolean; streamId?: string; error?: string }>
    streamAbort: (streamId: string) => Promise<{ success: boolean; error?: string }>
    isAuthenticated: () => Promise<boolean>
    clearTokens: () => Promise<{ success: boolean; error?: string }>
    usage: () => Promise<any>
    onStreamEvent: (callback: (payload: { streamId: string; chunk: any }) => void) => () => void
  }
  autoUpdater: {
    check: () => Promise<{ success: boolean; error?: string }>
    installNow: () => Promise<{ success: boolean; error?: string }>
    /** Opens the GitHub release page (macOS, where unsigned updates cannot be installed in place). */
    openReleasePage?: () => Promise<{ success: boolean; error?: string }>
    onChecking: (callback: () => void) => () => void
    onUpdateAvailable: (
      callback: (info: { version: string; manualInstall?: boolean; releaseUrl?: string }) => void
    ) => () => void
    onUpdateNotAvailable: (callback: (info: any) => void) => () => void
    onDownloadProgress: (
      callback: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void
    ) => () => void
    onUpdateDownloaded: (callback: (info: { version: string }) => void) => () => void
    onError: (callback: (error: string) => void) => () => void
  }
  customTool: {
    execute: (
      toolPath: string,
      args?: Record<string, any>
    ) => Promise<{ success: boolean; result?: any; error?: string }>
    clearCache: (toolPath?: string) => Promise<{ success: boolean; cleared?: number; error?: string }>
  }
  dev?: {
    codexDevLogsEnabled?: boolean
  }
  platform: string
}

interface Window {
  electronAPI?: ElectronAPI
}


declare namespace JSX {
  interface IntrinsicElements {
    webview: any
  }
}
