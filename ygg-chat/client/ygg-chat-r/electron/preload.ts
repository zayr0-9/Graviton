import { contextBridge, ipcRenderer } from 'electron'

// Expose protected methods that allow the renderer process to use
// ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  requestVoiceMicrophone: () => ipcRenderer.invoke('voice:request-microphone'),
  onVoiceSuspend: (stop: () => void) => {
    const listener = () => stop()
    ipcRenderer.on('voice:suspend', listener)
    return () => { ipcRenderer.removeListener('voice:suspend', listener) }
  },
  dev: {
    codexDevLogsEnabled: /^(1|true|yes|on)$/i.test(process.env.YGG_CODEX_DEV_LOGS || ''),
  },
  // Identity is always the local user; these report/refresh the ChatGPT (Codex) connection.
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    migrate: (values: unknown) => ipcRenderer.invoke('auth:migrate', values),
    check: () => ipcRenderer.invoke('auth:check'),
    onChanged: (callback: (state: any) => void) => {
      const listener = (_event: unknown, state: any) => callback(state)
      ipcRenderer.on('auth:changed', listener)
      void ipcRenderer.invoke('auth:subscribe').then(callback)
      return () => { ipcRenderer.removeListener('auth:changed', listener) }
    },
  },
  executionPreferences: {
    read: () => ipcRenderer.invoke('execution-preferences:read'),
    save: (request: unknown) => ipcRenderer.invoke('execution-preferences:save', request),
    importLegacy: (raw: unknown) => ipcRenderer.invoke('execution-preferences:import', raw),
  },
  prompts: {
    read: () => ipcRenderer.invoke('prompts:read'),
    save: (revision: number, prompts: unknown, identity: { hostId: string; epoch: string }) => ipcRenderer.invoke('prompts:save', revision, prompts, identity),
    importLegacy: (prompts: unknown) => ipcRenderer.invoke('prompts:import', prompts),
  },
  storage: {
    get: (key: string) => ipcRenderer.invoke('storage:get', key),
    set: (key: string, value: any) => ipcRenderer.invoke('storage:set', key, value),
    clear: () => ipcRenderer.invoke('storage:clear'),
  },
  secrets: {
    consolidate: () => ipcRenderer.invoke('secrets:consolidate'),
    braveSearch: {
      get: () => ipcRenderer.invoke('secrets:braveSearch:get'),
      has: () => ipcRenderer.invoke('secrets:braveSearch:has'),
      set: (value: string) => ipcRenderer.invoke('secrets:braveSearch:set', value),
      delete: () => ipcRenderer.invoke('secrets:braveSearch:delete'),
    },
  },
  platformInfo: {
    get: () => ipcRenderer.invoke('platform:info'),
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    // Floating window controls
    openFloating: () => ipcRenderer.invoke('window:openFloating'),
    closeFloating: () => ipcRenderer.invoke('window:closeFloating'),
    toggleFloating: () => ipcRenderer.invoke('window:toggleFloating'),
    isFloatingOpen: () => ipcRenderer.invoke('window:isFloatingOpen'),
    // Detached agents window
    openAgents: () => ipcRenderer.invoke('window:openAgents'),
    openInMain: (href: string) => ipcRenderer.invoke('window:openInMain', href),
    // Main window: routes the agents window asked to show. Takes any pending route now
    // (it may have been requested while this window was loading) and on each ping.
    onNavigateRequested: (callback: (href: string) => void) => {
      const take = () => { void ipcRenderer.invoke('window:takeNavigation').then(href => { if (typeof href === 'string') callback(href) }) }
      ipcRenderer.on('window:navigate', take)
      take()
      return () => ipcRenderer.removeListener('window:navigate', take)
    },
    // Detached apps (Task Manager) window. Main window: hand entries over, ask whether it is
    // open, follow it opening/closing, and take the list it hands back when it closes.
    openApps: (handoff: unknown) => ipcRenderer.invoke('apps:open', handoff),
    isAppsOpen: () => ipcRenderer.invoke('apps:isOpen'),
    onAppsWindowChanged: (callback: (open: boolean) => void) => {
      const listener = (_event: unknown, open: unknown) => callback(open === true)
      ipcRenderer.on('apps-window:changed', listener)
      return () => ipcRenderer.removeListener('apps-window:changed', listener)
    },
    takeAppsReturn: () => ipcRenderer.invoke('apps:takeReturn'),
    // Apps window: take queued hand-offs now and on each ping; report the current list.
    onAppsHandoff: (callback: (handoffs: unknown[]) => void) => {
      const take = () => { void ipcRenderer.invoke('apps:takeHandoffs').then(handoffs => { if (Array.isArray(handoffs) && handoffs.length > 0) callback(handoffs) }) }
      ipcRenderer.on('apps-window:handoff', take)
      take()
      return () => ipcRenderer.removeListener('apps-window:handoff', take)
    },
    reportApps: (snapshot: unknown) => ipcRenderer.send('apps:report', snapshot),
    // Compact mode controls
    toggleCompact: () => ipcRenderer.invoke('window:toggleCompact'),
    isCompact: () => ipcRenderer.invoke('window:isCompact'),
    getState: () => ipcRenderer.invoke('window:getState'),
    onStateChanged: (callback: (payload: { isMaximized: boolean; isFullScreen: boolean }) => void) => {
      const listener = (_event: any, payload: { isMaximized: boolean; isFullScreen: boolean }) => callback(payload)
      ipcRenderer.on('window:state-changed', listener)
      return () => ipcRenderer.removeListener('window:state-changed', listener)
    },
  },
  notifications: {
    show: (payload: unknown, options?: { onlyWhenUnfocused?: boolean; force?: boolean }) =>
      ipcRenderer.invoke('notifications:show', payload, options),
    takeActivation: () => ipcRenderer.invoke('notifications:takeActivation'),
    onActivated: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('notifications:activated', listener)
      return () => ipcRenderer.removeListener('notifications:activated', listener)
    },
  },
  theme: {
    update: (themePreference: boolean | 'light' | 'dark' | 'system') =>
      ipcRenderer.invoke('theme:update', themePreference),
  },
  sync: {
    status: () => ipcRenderer.invoke('sync:status'),
  },
  providerModels: {
    openFile: () => ipcRenderer.invoke('provider-models:open-file'),
  },
  networkBinding: {
    read: () => ipcRenderer.invoke('network-binding:read'),
    save: (binding: unknown) => ipcRenderer.invoke('network-binding:save', binding),
  },
  shell: {
    openPath: (path: string) => ipcRenderer.invoke('shell:openPath', path),
    openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  },
  browser: {
    isGuestDevToolsEnabled: () => ipcRenderer.invoke('browser:isGuestDevToolsEnabled'),
    openGuestDevTools: (webContentsId: number) => ipcRenderer.invoke('browser:openGuestDevTools', webContentsId),
  },
  dialog: {
    openFile: (options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
      properties?: ('openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles')[]
    }) => ipcRenderer.invoke('dialog:openFile', options),
    saveFile: (options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
    }) => ipcRenderer.invoke('dialog:saveFile', options),
    selectFolder: (options?: { title?: string; defaultPath?: string }) =>
      ipcRenderer.invoke('dialog:selectFolder', options),
  },
  fs: {
    readFile: (filePath: string, encoding?: BufferEncoding) => ipcRenderer.invoke('fs:readFile', filePath, encoding),
    writeFile: (filePath: string, content: string, encoding?: BufferEncoding) =>
      ipcRenderer.invoke('fs:writeFile', filePath, content, encoding),
    mkdir: (dirPath: string) => ipcRenderer.invoke('fs:mkdir', dirPath),
    stat: (filePath: string) => ipcRenderer.invoke('fs:stat', filePath),
    readFileStream: (
      filePath: string,
      options?: {
        encoding?: BufferEncoding
        highWaterMark?: number
      }
    ) => ipcRenderer.invoke('fs:readFileStream', filePath, options),
    abortReadFileStream: (streamId: string) => ipcRenderer.invoke('fs:abortReadFileStream', streamId),
    onReadFileStreamChunk: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('fs:readFileStream:chunk', listener)
      return () => ipcRenderer.removeListener('fs:readFileStream:chunk', listener)
    },
    onReadFileStreamProgress: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('fs:readFileStream:progress', listener)
      return () => ipcRenderer.removeListener('fs:readFileStream:progress', listener)
    },
    onReadFileStreamEnd: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('fs:readFileStream:end', listener)
      return () => ipcRenderer.removeListener('fs:readFileStream:end', listener)
    },
    onReadFileStreamError: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('fs:readFileStream:error', listener)
      return () => ipcRenderer.removeListener('fs:readFileStream:error', listener)
    },
    onReadFileStreamAborted: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('fs:readFileStream:aborted', listener)
      return () => ipcRenderer.removeListener('fs:readFileStream:aborted', listener)
    },
  },
  logs: {
    appendClientError: (content: string) => ipcRenderer.invoke('logs:appendClientError', content),
    getClientErrorLogPath: () => ipcRenderer.invoke('logs:getClientErrorLogPath'),
  },
  exec: {
    run: (command: string, options?: { cwd?: string; timeout?: number }) =>
      ipcRenderer.invoke('shell:exec', command, options),
  },
  terminal: {
    create: (options?: { cwd?: string; cols?: number; rows?: number; title?: string }) =>
      ipcRenderer.invoke('terminal:create', options),
    write: (sessionId: string, data: string) => ipcRenderer.invoke('terminal:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.invoke('terminal:resize', sessionId, cols, rows),
    kill: (sessionId: string) => ipcRenderer.invoke('terminal:kill', sessionId),
    onData: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('terminal:data', listener)
      return () => ipcRenderer.removeListener('terminal:data', listener)
    },
    onExit: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('terminal:exit', listener)
      return () => ipcRenderer.removeListener('terminal:exit', listener)
    },
  },
  http: {
    request: (options: {
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      timeout?: number
    }) => ipcRenderer.invoke('http:request', options),
  },
  openaiChatGPT: {
    streamStart: (payload: any) => ipcRenderer.invoke('openai:chatgpt:stream-start', payload),
    streamAbort: (streamId: string) => ipcRenderer.invoke('openai:chatgpt:stream-abort', streamId),
    isAuthenticated: () => ipcRenderer.invoke('openai:chatgpt:isAuthenticated'),
    clearTokens: () => ipcRenderer.invoke('openai:chatgpt:clearTokens'),
    usage: () => ipcRenderer.invoke('openai:chatgpt:usage'),
    onStreamEvent: (callback: (payload: any) => void) => {
      const listener = (_event: any, payload: any) => callback(payload)
      ipcRenderer.on('openai:chatgpt:stream-event', listener)
      return () => ipcRenderer.removeListener('openai:chatgpt:stream-event', listener)
    },
  },
  titleBar: {
    setOverlay: (payload: { color?: string; symbolColor?: string; height?: number }) =>
      ipcRenderer.invoke('titlebar:set-overlay', payload),
  },
  customTool: {
    execute: (toolPath: string, args?: Record<string, any>) =>
      ipcRenderer.invoke('customTool:execute', toolPath, args),
    clearCache: (toolPath?: string) => ipcRenderer.invoke('customTool:clearCache', toolPath),
  },
  autoUpdater: {
    check: () => ipcRenderer.invoke('autoUpdater:check'),
    installNow: () => ipcRenderer.invoke('autoUpdater:installNow'),
    openReleasePage: () => ipcRenderer.invoke('autoUpdater:openReleasePage'),
    onChecking: (callback: () => void) => {
      const listener = () => callback()
      ipcRenderer.on('autoUpdater:checking', listener)
      return () => ipcRenderer.removeListener('autoUpdater:checking', listener)
    },
    onUpdateAvailable: (callback: (info: any) => void) => {
      const listener = (_event: any, info: any) => callback(info)
      ipcRenderer.on('autoUpdater:update-available', listener)
      return () => ipcRenderer.removeListener('autoUpdater:update-available', listener)
    },
    onUpdateNotAvailable: (callback: (info: any) => void) => {
      const listener = (_event: any, info: any) => callback(info)
      ipcRenderer.on('autoUpdater:update-not-available', listener)
      return () => ipcRenderer.removeListener('autoUpdater:update-not-available', listener)
    },
    onDownloadProgress: (callback: (progress: any) => void) => {
      const listener = (_event: any, progress: any) => callback(progress)
      ipcRenderer.on('autoUpdater:download-progress', listener)
      return () => ipcRenderer.removeListener('autoUpdater:download-progress', listener)
    },
    onUpdateDownloaded: (callback: (info: any) => void) => {
      const listener = (_event: any, info: any) => callback(info)
      ipcRenderer.on('autoUpdater:update-downloaded', listener)
      return () => ipcRenderer.removeListener('autoUpdater:update-downloaded', listener)
    },
    onError: (callback: (error: string) => void) => {
      const listener = (_event: any, error: string) => callback(error)
      ipcRenderer.on('autoUpdater:error', listener)
      return () => ipcRenderer.removeListener('autoUpdater:error', listener)
    },
  },
  platform: process.platform,
})

// Log that preload script has loaded
console.log('[Electron Preload] Script loaded, electronAPI exposed')
