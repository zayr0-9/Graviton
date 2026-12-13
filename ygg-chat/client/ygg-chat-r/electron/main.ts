import { createNativeHostSessionInstaller } from './nativeHostSession.js'
import { TerminalService } from '../server/terminal/terminalService.js'
import { changesDelegationPermissions, readHostExecutionPreferences, saveHostExecutionPreferences, importHostExecutionPreferences } from '../server/hostExecutionStore.js'
import { getHostPromptStore } from '../server/hostPromptStore.js'
import { ensureProviderModelsFile } from '../server/providerModelRegistry.js'
import { getAuthManager, publicAuthState, disconnectAuth, importLegacyRenderer } from '../server/auth/runtime.js'
import Conf from 'conf'
import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, screen, shell, systemPreferences, Tray, webContents } from 'electron'
import autoUpdaterPkg from 'electron-updater'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { installRendererRecovery, type RendererRecovery } from './rendererRecovery.js'
import { installMainProcessLog } from './mainProcessLog.js'
import { createClientErrorLog, type ClientErrorLog } from './clientErrorLog.js'
import { normalizeShellPath } from './shellPath.js'
import { createExternalLinkOpener, installNavigationGuards } from './externalLinks.js'
import { createQuitConfirmationGuard } from './quitConfirmation.js'
import { customBindingUnavailable, getRendererBindHost, parseHostNetworkBinding, readHostNetworkBinding, resolveHostNetworkBinding } from './hostNetworkBinding.js'
import { ALL_IPV4_BIND_HOST, hostForNetworkBinding, type HostNetworkBindingStatus } from '../../../shared/hostNetworkBinding.js'
import { isLoopbackHost } from '../server/serverConfig.js'
import { createSystemNotifier, type RunNotificationOptions, type RunNotificationPayload } from './systemNotifications.js'
import {
  consolidateSecureSecrets,
  deleteBraveApiKey,
  getBraveApiKey,
  hasBraveApiKey,
  setBraveApiKey,
} from '../server/keytarSecrets.js'
import { mcpManager } from '../server/mcp/mcpManager.js'
import { ensureManagedHooksInitialized } from '../server/hooks/hookStorage.js'
import { buildElectronHostCapabilities, buildElectronServerConfig } from './electronHostAdapter.js'
import { createYggServer, type YggServerHandle } from '../server/createYggServer.js'
import { ensureManagedCustomToolsInitialized } from '../server/tools/customToolLoader.js'
import { ensureManagedThemesInitialized } from '../server/tools/themeManager.js'
import { clampTerminalDimension, resolveTerminalLaunch } from '../server/terminal/terminalLaunch.js'
import { OpenAiChatgptProvider } from '../server/headlessServer/providers/openaiChatgptProvider.js'
import { fetchOpenAIUsageStatus } from '../server/auth/codexUsage.js'

// Destructure autoUpdater from CommonJS module (ESM/CJS interop)
const { autoUpdater } = autoUpdaterPkg

const { openExternalLink } = createExternalLinkOpener({
  platform: process.platform,
  openExternal: url => shell.openExternal(url),
  openPath: target => shell.openPath(normalizeShellPath(target)),
  showDialog: (parent, options) => parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options),
})

// ESM: Get __dirname from import.meta.url
const __dirname = fileURLToPath(new URL('.', import.meta.url))
let mainWindow: BrowserWindow | null = null
let mainRecovery: RendererRecovery | null = null
let floatingWindow: BrowserWindow | null = null
let agentsWindow: BrowserWindow | null = null
let appsWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
const confirmQuit = createQuitConfirmationGuard({
  platform: process.platform,
  isReady: () => app.isReady(),
  confirm: () => {
    const options: Electron.MessageBoxSyncOptions = {
      type: 'question',
      title: 'Quit Graviton?',
      message: 'Are you sure you want to quit Graviton?',
      detail: 'Quitting stops running agents and closes terminal sessions.',
      buttons: ['Cancel', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    // Use an app-modal dialog even when the main window is hidden in the tray.
    return dialog.showMessageBoxSync(options) === 1
  },
})
let compactMode = false
let savedBounds: Electron.Rectangle | null = null
let localServerStarted = false
let localServerHandle: YggServerHandle | null = null
let localServerPort: number | null = null
let localServerUrl: string | null = null
let localServerLanUrl: string | null = null
let localServerError: string | null = null
const installNativeHostSession = createNativeHostSessionInstaller(() => localServerUrl,
  id => id === mainWindow?.webContents.id || id === floatingWindow?.webContents.id || id === agentsWindow?.webContents.id || id === appsWindow?.webContents.id,
  process.platform === 'darwin' ? id => id === mainWindow?.webContents.id : undefined)

const LOCAL_SERVER_PREFERRED_PORT = 3002
const LOCAL_SERVER_FALLBACK_PORTS = Array.from({ length: 13 }, (_, index) => LOCAL_SERVER_PREFERRED_PORT + 1 + index)
const HOST_NETWORK_BINDING_KEY = 'host_network_binding'
let activeNetworkBinding = resolveHostNetworkBinding({ mode: 'loopback' }, {}, [])

function getNetworkBindingStatus(): HostNetworkBindingStatus {
  const saved = readHostNetworkBinding(getFromStore(HOST_NETWORK_BINDING_KEY))
  return {
    saved,
    environmentOverride: activeNetworkBinding.environmentOverride,
    restartRequired: !activeNetworkBinding.environmentOverride && hostForNetworkBinding(saved) !== activeNetworkBinding.bindHost,
    startupWarning: saved.mode === 'custom' && customBindingUnavailable(saved, getAssignedLanIpv4())
      ? activeNetworkBinding.startupWarning
      : null,
  }
}
const LOCAL_SERVER_ALLOW_EPHEMERAL_PORT = true
const BROWSER_SETTINGS_STORAGE_KEY = 'ygg_browser_settings'
const DEFAULT_GUEST_DEVTOOLS_ENABLED = true

// ---------------------------------------------------------------------------
// Local server liveness
//
// `localServerStarted` is a BOOT-TIME boolean: once the server starts it stays
// true even if the HTTP server later dies, so `sync:status` used to report a
// dead server as running forever. The renderer then either hangs on requests or,
// worse, times out `sync:status` and falls back to the hardcoded :3002 — which
// may be a DIFFERENT app instance's server.
//
// So `sync:status` now live-probes `/api/health` (which existed and was called
// from nowhere). The probe is cached for a couple of seconds so a burst of
// `sync:status` calls costs one socket, not N.
// ---------------------------------------------------------------------------
const LOCAL_SERVER_HEALTH_TIMEOUT_MS = 1200
const LOCAL_SERVER_HEALTH_CACHE_TTL_MS = 2000

interface LocalServerHealth {
  /** Our own local server answered `/api/health` correctly. */
  ok: boolean
  /** Something answered, but it is not this instance's local server. */
  foreign: boolean
  error: string | null
}

let cachedLocalServerHealth: LocalServerHealth | null = null
let cachedLocalServerHealthAt = 0
let cachedLocalServerHealthPort: number | null = null
let pendingLocalServerHealthProbe: Promise<LocalServerHealth> | null = null

function requestLocalServerHealth(port: number): Promise<LocalServerHealth> {
  return new Promise<LocalServerHealth>(resolve => {
    let settled = false
    const finish = (result: LocalServerHealth) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/health',
        method: 'GET',
        timeout: LOCAL_SERVER_HEALTH_TIMEOUT_MS,
        headers: { accept: 'application/json' },
      },
      response => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          // The payload is tiny; cap it so a wrong server on this port cannot stream at us.
          if (size >= 8192) return
          chunks.push(chunk)
          size += chunk.length
        })
        response.on('error', (error: Error) => finish({ ok: false, foreign: false, error: error.message }))
        response.on('end', () => {
          if (response.statusCode !== 200) {
            finish({ ok: false, foreign: false, error: `/api/health returned HTTP ${response.statusCode}` })
            return
          }

          let payload: Record<string, unknown> | null = null
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            payload = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
          } catch {
            payload = null
          }

          if (payload?.status !== 'ok' || payload?.mode !== 'local-sync') {
            finish({
              ok: false,
              foreign: true,
              error: `port ${port} is answering, but not as this app's local sync server`,
            })
            return
          }

          // Forward-compatible cross-instance check. `/api/health` does not report the
          // owning pid today; when it does (see the cross-file request), a mismatch means
          // ANOTHER app instance owns this port and writing to it would corrupt its data.
          const reportedPid = typeof payload.pid === 'number' ? payload.pid : null
          if (reportedPid !== null && reportedPid !== process.pid) {
            finish({
              ok: false,
              foreign: true,
              error: `port ${port} is served by another app instance (pid ${reportedPid})`,
            })
            return
          }

          finish({ ok: true, foreign: false, error: null })
        })
      }
    )

    request.on('timeout', () => {
      request.destroy()
      finish({ ok: false, foreign: false, error: `/api/health did not answer within ${LOCAL_SERVER_HEALTH_TIMEOUT_MS}ms` })
    })
    request.on('error', (error: Error) => finish({ ok: false, foreign: false, error: error.message }))
    request.end()
  })
}

async function probeLocalServerHealth(): Promise<LocalServerHealth> {
  if (!localServerStarted || localServerPort == null) {
    return { ok: false, foreign: false, error: localServerError ?? 'Local server has not been started.' }
  }

  const port = localServerPort
  const now = Date.now()

  // Any restart lands on a (possibly) different port — that invalidates the cache
  // without needing to reach into the start/stop paths.
  if (cachedLocalServerHealthPort !== port) {
    cachedLocalServerHealth = null
    cachedLocalServerHealthAt = 0
    cachedLocalServerHealthPort = port
  }

  if (cachedLocalServerHealth && now - cachedLocalServerHealthAt < LOCAL_SERVER_HEALTH_CACHE_TTL_MS) {
    return cachedLocalServerHealth
  }

  if (pendingLocalServerHealthProbe) return pendingLocalServerHealthProbe

  pendingLocalServerHealthProbe = requestLocalServerHealth(port)
    .then(result => {
      cachedLocalServerHealth = result
      cachedLocalServerHealthAt = Date.now()
      cachedLocalServerHealthPort = port
      return result
    })
    .finally(() => {
      pendingLocalServerHealthProbe = null
    })

  return pendingLocalServerHealthProbe
}


function isPrivateIpv4(address: string): boolean {
  if (address.startsWith('10.')) return true
  if (address.startsWith('192.168.')) return true
  if (!address.startsWith('172.')) return false
  const secondOctet = Number(address.split('.')[1])
  return Number.isInteger(secondOctet) && secondOctet >= 16 && secondOctet <= 31
}

function getAssignedLanIpv4(): string[] {
  const interfaces = os.networkInterfaces()
  const candidates: string[] = []

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (!entry || entry.family !== 'IPv4' || entry.internal) continue
      candidates.push(entry.address)
    }
  }

  return candidates
}

function detectPreferredLanIpv4(candidates: readonly string[]): string | null {
  return process.env.YGG_LOCAL_SERVER_LAN_ADVERTISE_HOST?.trim() || candidates.find(isPrivateIpv4) || candidates[0] || null
}
const activeReadStreams = new Map<
  string,
  {
    stream: fs.ReadStream
    sender: Electron.WebContents
    loaded: number
    total: number | null
    aborted: boolean
    abortedSent: boolean
  }
>()

type TerminalSessionRecord = {
  sessionId: string
  sender: Electron.WebContents
  cwd: string
  shell: string
  cols: number
  rows: number
}

const activeTerminalSessions = new Map<string, TerminalSessionRecord>()
const terminalOwners = new Set<number>()
const nativeTerminals = new TerminalService((...args) => getNodePtyModule().spawn(...args), 0)
nativeTerminals.subscribe((owner, type, payload) => {
  const session = activeTerminalSessions.get(payload.sessionId)
  if (!session || owner !== String(session.sender.id)) return
  sendTerminalEvent(session.sender, `terminal:${type}`, payload)
  if (type === 'exit') activeTerminalSessions.delete(payload.sessionId)
})

function getNodePtyModule(): typeof import('node-pty') {
  return require('node-pty') as typeof import('node-pty')
}

function makeTerminalSessionId(): string {
  return `terminal_${Date.now()}_${Math.random().toString(16).slice(2)}`
}


function sendTerminalEvent(sender: Electron.WebContents, channel: string, payload: Record<string, any>): void {
  if (!sender.isDestroyed()) {
    sender.send(channel, payload)
  }
}

function destroyTerminalSession(sessionId: string): boolean {
  const session = activeTerminalSessions.get(sessionId)
  if (!session) return false
  activeTerminalSessions.delete(sessionId)
  try {
    nativeTerminals.kill(String(session.sender.id), sessionId)
  } catch (error) {
    console.warn('[Electron Terminal] Failed to kill session:', error)
  }
  return true
}

function cleanupTerminalSessionsForSender(sender: Electron.WebContents): void {
  const ownedSessionIds: string[] = []

  for (const [sessionId, session] of activeTerminalSessions.entries()) {
    if (session.sender.id === sender.id) {
      ownedSessionIds.push(sessionId)
    }
  }

  for (const sessionId of ownedSessionIds) {
    destroyTerminalSession(sessionId)
  }
}

// Updates come from GitHub Releases (electron-builder bakes the github publish config into
// resources/app-update.yml). macOS builds are unsigned, so Squirrel.Mac cannot install them:
// on macOS we only check and point the user at the release page.
const UPDATE_RELEASES_URL = 'https://github.com/zayr0-9/Graviton/releases'
const MANUAL_UPDATE_INSTALL = process.platform === 'darwin'
let autoUpdaterConfigured = false
let latestUpdateReleaseUrl = UPDATE_RELEASES_URL

// Persist main-process/server console output (e.g. [LineageForkDebug] diagnostics),
// keeping the last 3 days and at most 32 MiB per day.
try {
  installMainProcessLog({ logsDir: path.join(app.getPath('userData'), 'logs') })
} catch (error) {
  console.warn('[Electron] Main process log unavailable:', error)
}

// Renderer telemetry/recovery records share the main log's 3-day retention.
let clientErrorLog: ClientErrorLog | null = null
function getClientErrorLog(): ClientErrorLog {
  clientErrorLog ??= createClientErrorLog({ logsDir: path.join(app.getPath('userData'), 'logs') })
  return clientErrorLog
}

function getClientErrorLogPath(): string {
  return getClientErrorLog().filePath()
}

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false
  return TRUTHY_ENV_VALUES.has(value.trim().toLowerCase())
}

function isEnvDevMode(): boolean {
  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase()
  if (nodeEnv === 'development' || nodeEnv === 'dev') {
    return true
  }

  return isTruthyEnv(process.env.DEBUG) || isTruthyEnv(process.env.ELECTRON_DEVTOOLS)
}

const isNpmElectronRun = (process.env.npm_lifecycle_event || '').trim().toLowerCase() === 'electron'
const hasDebugModeArg = process.argv.includes('--debug-mode')
const isDebugMode = isEnvDevMode() || isNpmElectronRun || hasDebugModeArg
const shouldOpenDetachedDevTools = isDebugMode

// Set App User Model ID for Windows taskbar icon
if (process.platform === 'win32') {
  app.setAppUserModelId('com.graviton.chat')
}

// Use system theme by default for native UI (context menus, dialogs, mica material).
// Renderer can override this via ipc "theme:update".
nativeTheme.themeSource = 'system'


// Persistent storage for session data (initialized async)
let store: any = null
let storeInitialized = false

// In-memory fallback storage
const memoryStore = new Map<string, any>()

// Initialize conf (ESM module)
async function initializeStore() {
  try {
    const configDir = path.join(os.homedir(), '.config', 'ygg-chat-r')
    const configFile = path.join(configDir, 'config.json')

    // Check if config file exists and is corrupted
    if (fs.existsSync(configFile)) {
      try {
        const content = fs.readFileSync(configFile, 'utf-8')
        // Try to parse to validate JSON
        JSON.parse(content)
      } catch (parseError) {
        console.warn('[Electron] Config file corrupted, removing:', configFile)
        try {
          fs.unlinkSync(configFile)
        } catch (unlinkError) {
          console.warn('[Electron] Failed to remove corrupted config file:', unlinkError)
        }
      }
    }

    // Initialize conf (ESM library)
    store = new Conf({
      projectName: 'ygg-chat-r',
      configFileMode: 0o600,
    })
    storeInitialized = true
    console.log('[Electron] Storage initialized successfully (conf)')
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    const errorStack = error instanceof Error ? error.stack : ''
    console.error('[Electron] Failed to initialize conf storage')
    console.error('[Electron] Error message:', errorMsg)
    console.error('[Electron] Error stack:', errorStack)
    console.warn('[Electron] ⚠️  Using in-memory fallback storage')
    console.warn('[Electron] Note: Data will not persist after app restart')
    storeInitialized = true // Mark as initialized even with fallback
  }
}

// Helper functions for storage access with fallback
function getFromStore(key: string): any {
  if (!storeInitialized) {
    console.warn('[Electron] Store not yet initialized')
    return null
  }

  try {
    if (store) {
      return store.get(key)
    } else {
      // Use in-memory fallback
      return memoryStore.get(key) || null
    }
  } catch (error) {
    console.error('[Electron] Error reading from store:', error)
    return memoryStore.get(key) || null
  }
}

function setInStore(key: string, value: any): boolean {
  if (!storeInitialized) {
    console.warn('[Electron] Store not yet initialized')
    return false
  }

  try {
    if (store) {
      store.set(key, value)
      return true
    } else {
      // Use in-memory fallback
      memoryStore.set(key, value)
      return true
    }
  } catch (error) {
    console.error('[Electron] Error writing to store:', error)
    // Fallback to memory
    memoryStore.set(key, value)
    return false
  }
}

function deleteFromStore(key: string): boolean {
  if (!storeInitialized) {
    console.warn('[Electron] Store not yet initialized')
    return false
  }

  try {
    if (store) {
      store.delete(key)
      return true
    } else {
      memoryStore.delete(key)
      return true
    }
  } catch (error) {
    console.error('[Electron] Error deleting from store:', error)
    memoryStore.delete(key)
    return false
  }
}
function clearStore(): boolean {
  if (!storeInitialized) {
    console.warn('[Electron] Store not yet initialized')
    return false
  }

  try {
    if (store) {
      store.clear()
      return true
    } else {
      memoryStore.clear()
      return true
    }
  } catch (error) {
    console.error('[Electron] Error clearing storage:', error)
    memoryStore.clear()
    return false
  }
}

function isGuestBrowserDevToolsEnabled(): boolean {
  if (!storeInitialized) {
    return DEFAULT_GUEST_DEVTOOLS_ENABLED
  }

  try {
    const storedSettings = getFromStore(BROWSER_SETTINGS_STORAGE_KEY)
    if (storedSettings && typeof storedSettings === 'object' && typeof storedSettings.guestDevToolsEnabled === 'boolean') {
      return storedSettings.guestDevToolsEnabled
    }
  } catch (error) {
    console.error('[Electron] Failed to read browser settings from storage:', error)
  }

  return DEFAULT_GUEST_DEVTOOLS_ENABLED
}

function syncLmStudioBaseUrlFromStore(): void {
  try {
    const providerSettings = getFromStore('host_execution_preferences_v1')?.values?.provider ?? getFromStore('ygg_provider_settings')
    const rawValue = typeof providerSettings?.lmStudioBaseUrl === 'string' ? providerSettings.lmStudioBaseUrl.trim() : ''
    if (rawValue) {
      const normalized = rawValue.replace(/\/+$/, '').replace(/\/v1$/i, '')
      process.env.LMSTUDIO_BASE_URL = `${normalized}/v1`
      return
    }
  } catch (error) {
    console.error('[Electron] Failed to sync LM Studio base URL from storage:', error)
  }

  delete process.env.LMSTUDIO_BASE_URL
}

function syncOpenAiChatGptMaxContextFromStore(): void {
  try {
    const providerSettings = getFromStore('host_execution_preferences_v1')?.values?.provider ?? getFromStore('ygg_provider_settings')
    const rawValue = providerSettings?.openAiChatGptMaxContextTokens
    if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
      process.env.YGG_OPENAI_CHATGPT_MAX_CONTEXT_TOKENS = String(Math.floor(rawValue))
      return
    }
  } catch (error) {
    console.error('[Electron] Failed to sync ChatGPT max context from storage:', error)
  }

  delete process.env.YGG_OPENAI_CHATGPT_MAX_CONTEXT_TOKENS
}

function getOpenAiPromptCacheRetentionFromStore(): 'in_memory' | '24h' {
  try {
    const providerSettings = getFromStore('host_execution_preferences_v1')?.values?.provider ?? getFromStore('ygg_provider_settings')
    return providerSettings?.openAiPromptCacheRetention === '24h' ? '24h' : 'in_memory'
  } catch {
    return 'in_memory'
  }
}

// Helper to get icon path

function getIconPath(_isDark?: boolean) {
  const logoFile = process.platform === 'win32' ? 'graviton-dark1.ico' : 'graviton-dark.png'
  const iconBasePath = app.isPackaged ? path.join(__dirname, '../dist-electron/img') : path.join(__dirname, '../public/img')
  const preferredIconPath = path.join(iconBasePath, logoFile)

  if (process.platform === 'win32' && !fs.existsSync(preferredIconPath)) {
    return path.join(iconBasePath, 'graviton-dark.png')
  }

  return preferredIconPath
}

// function applyTitleBarTheme(win: BrowserWindow, isDark?: boolean) {
//   // Only apply overlay on Windows where it's supported and requested, AND ONLY IN PRODUCTION
//   if (process.platform === 'win32' && app.isPackaged) {
//     // Use provided isDark value, or fall back to system preference
//     const useDark = isDark !== undefined ? isDark : nativeTheme.shouldUseDarkColors
//     win.setTitleBarOverlay({
//       color: 'transparent',
//       symbolColor: useDark ? '#f2f4f7' : '#0f172a',
//       height: 35, // Ensure there is a grippable area
//     })
//   }

//   // Update Window Icon
//   const useDark = isDark !== undefined ? isDark : nativeTheme.shouldUseDarkColors
//   win.setIcon(getIconPath(useDark))
// }

// nativeTheme.on('updated', () => {
//   if (mainWindow) applyTitleBarTheme(mainWindow)
// })

function isWindows11(): boolean {
  return process.platform === 'win32' && Number(os.release().split('.')[2] ?? 0) >= 22000
}

function createWindow() {
  const iconPath = getIconPath(nativeTheme.shouldUseDarkColors)
  const isWin11 = isWindows11()

  mainWindow = new BrowserWindow({
    title: 'Graviton',
    icon: iconPath,
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true, // Enable webview for YouTube embeds (fixes Error 153)
      spellcheck: true,
    },
    // Platform-specific title bar settings
    ...(process.platform === 'win32'
      ? {
          frame: false,
          titleBarOverlay: false,
          backgroundMaterial: isWin11 ? 'acrylic' : 'none',
        }
      : process.platform === 'darwin'
        ? {
            titleBarStyle: 'hiddenInset',
            vibrancy: 'under-window',
            visualEffectState: 'active',
          }
        : {
            // Linux needs a frameless transparent window so the renderer can clip
            // the app shell into rounded corners consistently across WMs.
            frame: false,
            transparent: true,
            backgroundColor: '#00000000',
            hasShadow: true,
          }),
    show: false, // Don't show until ready
  })

  const window = mainWindow
  const entryUrl = app.isPackaged
    ? pathToFileURL(path.join(__dirname, '../dist-electron/index.html')).href
    : 'http://localhost:5173/'
  const recovery = installRendererRecovery(window, {
    entryUrl,
    isQuitting: () => isQuitting,
    log: record => getClientErrorLog().append(`${JSON.stringify(record)}\n`),
    logPath: getClientErrorLogPath,
    versions: { app: app.getVersion(), electron: process.versions.electron,
      chrome: process.versions.chrome, platform: process.platform, arch: process.arch },
    showDialog: options => dialog.showMessageBox(window, options),
    changed: () => updateTrayMenu(),
  })
  mainRecovery = recovery
  updateTrayMenu()

  installNativeHostSession(window.webContents.session)

  if (process.platform === 'win32' && isWin11) {
    mainWindow.setBackgroundMaterial('acrylic')
  }

  if (process.platform === 'darwin') {
    mainWindow.setWindowButtonPosition({ x: 14, y: 13 })
  }

  const sendWindowState = () => {
    if (!mainWindow || mainWindow.webContents.isDestroyed()) return
    mainWindow.webContents.send('window:state-changed', {
      isMaximized: mainWindow.isMaximized(),
      isFullScreen: mainWindow.isFullScreen(),
    })
  }

  mainWindow.on('maximize', sendWindowState)
  mainWindow.on('unmaximize', sendWindowState)
  mainWindow.on('enter-full-screen', sendWindowState)
  mainWindow.on('leave-full-screen', sendWindowState)
  mainWindow.webContents.once('did-finish-load', sendWindowState)

  // Never let a link navigate this window or open another Electron window.
  // Web, editor and app links go to the OS; local file links open in their default app.
  installNavigationGuards(window, entryUrl, process.platform, url => openExternalLink(url, window))

  // applyTitleBarTheme(mainWindow)

  // Show window when ready to avoid flicker
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  // Load the app
  // Use app.isPackaged for reliable detection (true when running from installer)
  const isDev = !app.isPackaged

  if (!isDev) {
    mainWindow.setMenu(null) // removes File/Edit/View in production
    mainWindow.removeMenu() // defensive (older Electron versions)
  }

  // The controller handles both navigation errors and rejected load promises.
  // It reloads this same window/session without restarting the embedded server.
  void recovery.load()

  if (shouldOpenDetachedDevTools) {
    // Open detached devtools as soon as possible, then retry once after load for reliability.
    mainWindow.webContents.openDevTools({ mode: 'detach' })
    mainWindow.webContents.once('did-finish-load', () => {
      if (!mainWindow?.webContents.isDevToolsOpened()) {
        mainWindow?.webContents.openDevTools({ mode: 'detach' })
      }
    })
  }

  mainWindow.on('close', event => {
    // In debug/dev mode we want a normal close so each `npm run electron` starts fresh.
    if (!isQuitting && !isDebugMode) {
      event.preventDefault()
      if (!window.webContents.isDestroyed()) window.webContents.send('voice:suspend')
      mainWindow?.hide()
    }
  })

  window.on('closed', () => {
    recovery.dispose()
    if (mainWindow === window) {
      mainWindow = null
      mainRecovery = null
      updateTrayMenu()
    }
  })

  // Custom context menu with spell check
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const menuItems: Electron.MenuItemConstructorOptions[] = []

    // Spell check suggestions
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        menuItems.push({
          label: suggestion,
          click: () => mainWindow?.webContents.replaceMisspelling(suggestion),
        })
      }
      if (params.dictionarySuggestions.length > 0) {
        menuItems.push({ type: 'separator' })
      }
      menuItems.push({
        label: 'Add to Dictionary',
        click: () => mainWindow?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      })
      menuItems.push({ type: 'separator' })
    }

    // Standard edit actions
    menuItems.push(
      { role: 'undo', enabled: params.editFlags.canUndo },
      { role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: params.editFlags.canSelectAll }
    )

    Menu.buildFromTemplate(menuItems).popup()
  })
}

function createTray() {
  if (tray) return

  const iconPath = getIconPath(nativeTheme.shouldUseDarkColors)
  let trayIcon = nativeImage.createFromPath(iconPath)

  if (process.platform === 'darwin') {
    // Menu-bar icons use point dimensions, unlike application/window icons.
    // Keep the full-color app artwork rather than converting it to a monochrome template glyph.
    trayIcon = trayIcon.resize({ width: 18, height: 18 })
  }

  tray = new Tray(trayIcon)
  tray.setToolTip('Graviton')
  tray.on('click', () => {
    if (mainWindow) {
      mainWindow.show()
      mainWindow.focus()
    } else {
      createWindow()
    }
  })

  updateTrayMenu()
}

function updateTrayMenu() {
  if (!tray) return
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open',
      click: () => {
        if (mainWindow) {
          mainWindow.show()
          mainWindow.focus()
        } else {
          createWindow()
        }
      },
    },
    {
      label: 'Recover UI…',
      enabled: mainRecovery?.needsRecovery() ?? false,
      click: () => mainRecovery?.recover(),
    },
    {
      label: 'Quit',
      click: () => {
        app.quit()
      },
    },
  ])
  tray.setContextMenu(contextMenu)
}

// Create a floating popup window (like picture-in-picture)
function createFloatingWindow() {
  if (floatingWindow) {
    floatingWindow.focus()
    return
  }

  const iconPath = getIconPath(nativeTheme.shouldUseDarkColors)

  floatingWindow = new BrowserWindow({
    title: 'Graviton - Floating',
    icon: iconPath,
    width: 600,
    height: 400,
    minWidth: 300,
    minHeight: 200,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    resizable: true,
    skipTaskbar: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true, // Enable webview for YouTube embeds (fixes Error 153)
      spellcheck: true,
    },
  })

  installNativeHostSession(floatingWindow.webContents.session)

  // Set floating level for better visibility over fullscreen apps
  floatingWindow.setAlwaysOnTop(true, 'floating', 1)
  // Make window visible on all workspaces (including fullscreen apps)
  floatingWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // Disable fullscreen to keep it as a floating window
  floatingWindow.setFullScreenable(false)

  // Show window when ready to avoid flicker
  floatingWindow.once('ready-to-show', () => {
    floatingWindow?.show()
  })

  // Load the app - use the same URL as main window
  const isDev = !app.isPackaged

  const floatingEntryUrl = isDev
    ? 'http://localhost:5173/'
    : pathToFileURL(path.join(__dirname, '../dist-electron/index.html')).href
  const floating = floatingWindow
  installNavigationGuards(floating, floatingEntryUrl, process.platform, url => openExternalLink(url, floating))

  if (isDev) {
    floatingWindow.loadURL('http://localhost:5173')
  } else {
    const indexPath = path.join(__dirname, '../dist-electron/index.html')
    floatingWindow.loadFile(indexPath)
  }

  if (shouldOpenDetachedDevTools) {
    floatingWindow.webContents.openDevTools({ mode: 'detach' })
  }

  floatingWindow.on('closed', () => {
    floatingWindow = null
  })

  // Custom context menu with spell check
  floatingWindow.webContents.on('context-menu', (_event, params) => {
    const menuItems: Electron.MenuItemConstructorOptions[] = []

    // Spell check suggestions
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        menuItems.push({
          label: suggestion,
          click: () => floatingWindow?.webContents.replaceMisspelling(suggestion),
        })
      }
      if (params.dictionarySuggestions.length > 0) {
        menuItems.push({ type: 'separator' })
      }
      menuItems.push({
        label: 'Add to Dictionary',
        click: () => floatingWindow?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      })
      menuItems.push({ type: 'separator' })
    }

    // Standard edit actions
    menuItems.push(
      { role: 'undo', enabled: params.editFlags.canUndo },
      { role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: params.editFlags.canSelectAll }
    )

    Menu.buildFromTemplate(menuItems).popup()
  })
}

// Detached windows load the same renderer at a hash route and show one surface.
// Agents window (#/agents-window): the agents pill's expanded view. "Open chat" there is
// handed to the main window (window:openInMain).
// Apps window (#/apps-window): the Task Manager. It takes ownership of the HTML/MCP app
// iframes from the main window (apps:*), which keeps only the entry list meanwhile.
const AGENTS_WINDOW_HASH = '/agents-window'
const APPS_WINDOW_HASH = '/apps-window'
let pendingMainNavigation: string | null = null

type DetachedWindowSpec = { title: string; hash: string; width: number; height: number; webviewTag?: boolean }

/** Focus `existing` if it is open, else create and load a framed detached window. */
function openDetachedWindow(existing: BrowserWindow | null, spec: DetachedWindowSpec): { win: BrowserWindow; created: boolean } {
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return { win: existing, created: false }
  }
  const win = new BrowserWindow({
    title: spec.title,
    icon: getIconPath(nativeTheme.shouldUseDarkColors),
    width: spec.width,
    height: spec.height,
    minWidth: 420,
    minHeight: 320,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111113' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
      ...(spec.webviewTag ? { webviewTag: true } : {}),
    },
  })
  installNativeHostSession(win.webContents.session)
  if (app.isPackaged) { win.setMenu(null); win.removeMenu() }
  const isDev = !app.isPackaged
  const entryUrl = isDev ? 'http://localhost:5173/' : pathToFileURL(path.join(__dirname, '../dist-electron/index.html')).href
  installNavigationGuards(win, entryUrl, process.platform, url => openExternalLink(url, win))
  win.once('ready-to-show', () => win.show())
  if (isDev) void win.loadURL(`http://localhost:5173/#${spec.hash}`)
  else void win.loadFile(path.join(__dirname, '../dist-electron/index.html'), { hash: spec.hash })
  if (shouldOpenDetachedDevTools) win.webContents.openDevTools({ mode: 'detach' })
  // Copy/paste and spelling suggestions (the agents follow-up composer, app inputs).
  win.webContents.on('context-menu', (_event, params) => {
    const items: Electron.MenuItemConstructorOptions[] = []
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5))
        items.push({ label: suggestion, click: () => win.webContents.replaceMisspelling(suggestion) })
      items.push({ label: 'Add to Dictionary', click: () => win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord) })
      items.push({ type: 'separator' })
    }
    items.push(
      { role: 'undo', enabled: params.editFlags.canUndo },
      { role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: params.editFlags.canCut },
      { role: 'copy', enabled: params.editFlags.canCopy },
      { role: 'paste', enabled: params.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: params.editFlags.canSelectAll },
    )
    Menu.buildFromTemplate(items).popup()
  })
  return { win, created: true }
}

function createAgentsWindow() {
  const { win, created } = openDetachedWindow(agentsWindow, { title: 'Graviton - Agents', hash: AGENTS_WINDOW_HASH, width: 1100, height: 760 })
  if (!created) return
  agentsWindow = win
  win.on('closed', () => { if (agentsWindow === win) agentsWindow = null })
}

// Apps window hand-off. A hand-off is the Task Manager entry list (HTML and MCP app entries,
// JSON) plus the app to focus: `replace` hands over the whole list, `merge` adds or updates
// entries. The main window queues hand-offs (apps:open); the apps window takes them on the
// 'apps-window:handoff' ping and on mount. The apps window reports its current list
// (apps:report); when it closes, that list is parked for the main window (apps:takeReturn).
const MAX_APPS_HANDOFF_CHARS = 32 * 1024 * 1024
const MAX_PENDING_APPS_HANDOFFS = 50
type AppsHandoff = { mode: 'replace' | 'merge'; entries: unknown[]; focusKey: string | null }
let pendingAppsHandoffs: AppsHandoff[] = []
let appsWindowSnapshot: AppsHandoff | null = null
let appsReturnSnapshot: AppsHandoff | null = null

function parseAppsHandoff(value: unknown): AppsHandoff | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { mode?: unknown; entries?: unknown; focusKey?: unknown }
  if ((raw.mode !== 'replace' && raw.mode !== 'merge') || !Array.isArray(raw.entries)) return null
  try {
    if (JSON.stringify(raw.entries).length > MAX_APPS_HANDOFF_CHARS) return null
  } catch {
    return null
  }
  const focusKey = typeof raw.focusKey === 'string' && raw.focusKey.length <= 1024 ? raw.focusKey : null
  return { mode: raw.mode, entries: raw.entries, focusKey }
}

const isAppsWindowOpen = () => Boolean(appsWindow && !appsWindow.isDestroyed())

function notifyMainAppsWindow(open: boolean) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('apps-window:changed', open)
}

function createAppsWindow() {
  const { win, created } = openDetachedWindow(appsWindow, { title: 'Graviton - Task Manager', hash: APPS_WINDOW_HASH, width: 1280, height: 860, webviewTag: true })
  if (!created) {
    if (!win.webContents.isLoading()) win.webContents.send('apps-window:handoff')
    return
  }
  appsWindow = win
  appsWindowSnapshot = null
  appsReturnSnapshot = null
  notifyMainAppsWindow(true)
  win.on('closed', () => {
    if (appsWindow !== win) return
    appsWindow = null
    // Prefer the list the window last reported; a window closed before it reported returns
    // its untaken full hand-off, or nothing (the main window then keeps its own list).
    appsReturnSnapshot = appsWindowSnapshot ?? pendingAppsHandoffs.find(handoff => handoff.mode === 'replace') ?? null
    appsWindowSnapshot = null
    pendingAppsHandoffs = []
    notifyMainAppsWindow(false)
  })
}

/** An in-app hash route such as `/chat/p/c/lineage/l?focus=m`; never a URL or another scheme. */
function isAppRoute(href: unknown): href is string {
  return typeof href === 'string' && href.length <= 2048 && href.startsWith('/') && !href.startsWith('//') && !/[\\\s]/.test(href)
}

// Show a route in the main window. The renderer takes it with window:takeNavigation, both
// on this ping and when it mounts, so a main window that is still loading does not miss it.
function openInMainWindow(href: string) {
  pendingMainNavigation = href
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  const target = mainWindow
  if (!target) return
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  if (!target.webContents.isLoading()) target.webContents.send('window:navigate')
}

// Toggle floating window on/off
function toggleFloatingWindow() {
  if (floatingWindow) {
    floatingWindow.close()
    floatingWindow = null
  } else {
    createFloatingWindow()
  }
}

// One app instance: a second launch focuses the existing window.
// In debug mode, allow multiple instances so `npm run electron` always opens its own fresh window.
if (!isDebugMode) {
  const gotTheLock = app.requestSingleInstanceLock()

  if (!gotTheLock) {
    app.quit()
  } else {
    app.on('second-instance', () => {
      // Someone tried to run a second instance, we should focus our window.
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      }
    })
  }
} else {
  console.log('[Electron] Debug mode enabled: single-instance lock disabled')
}

// App lifecycle
app.whenReady().then(async () => {
  app.on('session-created', installNativeHostSession)
  if (!app.isPackaged) process.env.YGG_CLIENT_DEV_ORIGIN = 'http://localhost:5173'
  else delete process.env.YGG_CLIENT_DEV_ORIGIN
  try {
    await initializeStore()
    syncLmStudioBaseUrlFromStore()
    syncOpenAiChatGptMaxContextFromStore()
    process.env.YGG_APP_USER_DATA = app.getPath('userData')
    // themeManager resolves its directories from the injected host context,
    // which createYggServer configures only later in this function. These env
    // overrides (first in its resolution chain, inherited by the tool sandbox
    // child) pin the pre-migration desktop paths for the early init below.
    // Without them a Finder launch (cwd "/") hit the cwd fallback, failed
    // mkdir '/.ygg', and the catch below quit the app.
    process.env.YGG_THEME_DIRECTORY ||= path.join(app.getPath('userData'), '.ygg', 'custom-themes')
    process.env.YGG_THEME_TEMPLATE_DIRECTORY ||= path.join(
      app.isPackaged ? process.resourcesPath : app.getAppPath(),
      '.ygg',
      'custom-themes'
    )
    const managedHooksDirectory = await ensureManagedHooksInitialized()
    console.log(`[Electron] Managed hooks directory ready at: ${managedHooksDirectory}`)
    const managedCustomToolsDirectory = await ensureManagedCustomToolsInitialized()
    console.log(`[Electron] Managed custom tools directory ready at: ${managedCustomToolsDirectory}`)
    try {
      const managedThemesDirectory = await ensureManagedThemesInitialized()
      console.log(`[Electron] Managed themes directory ready at: ${managedThemesDirectory}`)
    } catch (themeInitError) {
      // Theme seeding must never take the whole app down.
      console.warn('[Electron] Managed themes initialization failed (continuing):', themeInitError)
    }

    if (isDebugMode) {
      const debugReasons: string[] = []
      if (isEnvDevMode()) debugReasons.push('NODE_ENV/developer env')
      if (isNpmElectronRun) debugReasons.push('npm_lifecycle_event=electron')
      if (hasDebugModeArg) debugReasons.push('--debug-mode arg')
      console.log(`[Electron] Debug mode enabled (${debugReasons.join(', ') || 'manual'})`)
    }

    // Start the local server on the saved interface (prefer 3002, fallback to other local ports).
    const assignedLanIpv4 = getAssignedLanIpv4()
    activeNetworkBinding = resolveHostNetworkBinding(readHostNetworkBinding(getFromStore(HOST_NETWORK_BINDING_KEY)), {
      host: process.env.YGG_LOCAL_SERVER_HOST,
      allowRemote: process.env.YGG_LOCAL_SERVER_ALLOW_REMOTE,
    }, assignedLanIpv4)
    const { bindHost, startupWarning } = activeNetworkBinding
    const remoteAccess = !isLoopbackHost(bindHost)
    const advertiseHost = (!startupWarning && process.env.YGG_LOCAL_SERVER_ADVERTISE_HOST?.trim()) || getRendererBindHost(bindHost)
    if (startupWarning) console.warn(`[Electron] ${startupWarning}`)
    console.log(`[Electron] Local server bind host: ${bindHost}, advertise host: ${advertiseHost}, remote access: ${remoteAccess}`)
    try {
      // Shared factory (Phase 1 server/client separation): Electron supplies
      // paths/capabilities; the runtime-neutral graph owns everything else.
      localServerHandle = await createYggServer(
        buildElectronServerConfig({
          bindHost,
          allowNonLoopbackBind: remoteAccess,
          preferredPort: LOCAL_SERVER_PREFERRED_PORT,
          fallbackPorts: LOCAL_SERVER_FALLBACK_PORTS,
          allowEphemeralPort: LOCAL_SERVER_ALLOW_EPHEMERAL_PORT,
        }),
        buildElectronHostCapabilities({
          get: key => getFromStore(key),
          set: (key, value) => { if (key.startsWith('managed_auth') && !store) throw new Error('Durable authentication storage is unavailable'); if (!setInStore(key, value)) throw new Error('Settings persistence failed') },
          delete: key => { if (!deleteFromStore(key)) throw new Error('Settings deletion failed') },
        })
      )
      powerMonitor.on('resume', () => { void getAuthManager().check().catch(() => undefined) })
      const endVoice = () => {
        for (const window of BrowserWindow.getAllWindows()) if (!window.webContents.isDestroyed()) window.webContents.send('voice:suspend')
      }
      powerMonitor.on('lock-screen', endVoice)
      powerMonitor.on('suspend', endVoice)
      localServerStarted = true
      localServerPort = localServerHandle.port
      localServerUrl = `http://${advertiseHost}:${localServerHandle.port}`
      const detectedLanHost = !remoteAccess ? null :
        bindHost === ALL_IPV4_BIND_HOST || bindHost === '::' ? detectPreferredLanIpv4(assignedLanIpv4) :
        process.env.YGG_LOCAL_SERVER_LAN_ADVERTISE_HOST?.trim() || getRendererBindHost(bindHost)
      localServerLanUrl = detectedLanHost ? `http://${detectedLanHost}:${localServerHandle.port}` : null
      localServerError = null
      process.env.YGG_LOCAL_SERVER_PORT = String(localServerHandle.port)
      process.env.YGG_LOCAL_SERVER_URL = localServerUrl
      if (localServerLanUrl) {
        process.env.YGG_LOCAL_SERVER_LAN_URL = localServerLanUrl
      } else {
        delete process.env.YGG_LOCAL_SERVER_LAN_URL
      }
      console.log(
        `[Electron] Local sync server started on ${localServerHandle.origin} (renderer endpoint: ${localServerUrl}, lan endpoint: ${localServerLanUrl || 'n/a'})`
      )
    } catch (localServerStartError) {
      console.warn('[Electron] Failed to start local sync server:', localServerStartError)
      console.warn('[Electron] Continuing without local sync - data will not be synced locally')
      localServerStarted = false
      localServerHandle = null
      localServerPort = null
      localServerUrl = null
      localServerLanUrl = null
      delete process.env.YGG_LOCAL_SERVER_PORT
      delete process.env.YGG_LOCAL_SERVER_URL
      delete process.env.YGG_LOCAL_SERVER_LAN_URL
      localServerError =
        localServerStartError instanceof Error
          ? localServerStartError.message
          : `Failed to start local server: ${localServerStartError}`
    }

    // console.log('[Electron] Creating window...')
    createWindow()
    if (!isDebugMode) {
      createTray()
    }
    configureAutoUpdater()
  } catch (error) {
    console.error('[Electron] Failed to start:', error)
    isQuitting = true // Startup failure is not a user-initiated quit.
    app.quit()
  }
})

app.on('window-all-closed', () => {
  if (!isQuitting && !isDebugMode) {
    return
  }
  // Stop local sync server (close() is single-flight and idempotent)
  if (localServerStarted) {
    console.log('[Electron] Stopping local sync server...')
    localServerHandle?.close().catch(err => console.error('[Electron] Error stopping local server:', err))
    localServerHandle = null
    localServerStarted = false
    localServerPort = null
    localServerUrl = null
    localServerLanUrl = null
    delete process.env.YGG_LOCAL_SERVER_PORT
    delete process.env.YGG_LOCAL_SERVER_URL
    delete process.env.YGG_LOCAL_SERVER_LAN_URL
    localServerError = null
  }

  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

// Electron's updater emits this before its quit sequence; never block a restart
// that the user already requested by installing an update.
nativeAutoUpdater.on('before-quit-for-update', () => {
  isQuitting = true
})

app.on('before-quit', event => {
  if (!isQuitting && !confirmQuit()) {
    event.preventDefault()
    return
  }

  isQuitting = true
  nativeTerminals.shutdown()
  for (const sessionId of Array.from(activeTerminalSessions.keys())) {
    destroyTerminalSession(sessionId)
  }
  // Ensure local sync server is stopped (close() is single-flight and idempotent)
  if (localServerStarted) {
    localServerHandle?.close().catch(err => console.error('[Electron] Error stopping local server on quit:', err))
    localServerHandle = null
    localServerStarted = false
    localServerPort = null
    localServerUrl = null
    localServerLanUrl = null
    delete process.env.YGG_LOCAL_SERVER_PORT
    delete process.env.YGG_LOCAL_SERVER_URL
    delete process.env.YGG_LOCAL_SERVER_LAN_URL
    localServerError = null
  }

  if (tray) {
    tray.destroy()
    tray = null
  }
})

// IPC Handlers for Electron-specific features

// IPC that only the trusted main window's main frame may call.
function mainWindowHandle(channel: string, handler: (...args: any[]) => any): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted main window caller')
    return handler(event, ...args)
  })
}
// Only invoked on an explicit call or microphone test, never on settings mount.
mainWindowHandle('voice:request-microphone', async () => {
  if (process.platform !== 'darwin') return 'unsupported'
  const status = systemPreferences.getMediaAccessStatus('microphone')
  if (status !== 'not-determined') return status
  return await systemPreferences.askForMediaAccess('microphone') ? 'granted' : 'denied'
})
mainWindowHandle('provider-models:open-file', async () => {
  const file = await ensureProviderModelsFile(app.getPath('userData'))
  const error = await shell.openPath(file)
  if (error) throw new Error(error)
})
mainWindowHandle('network-binding:read', () => getNetworkBindingStatus())
mainWindowHandle('network-binding:save', (_event, raw: unknown) => {
  try {
    const binding = parseHostNetworkBinding(raw)
    const unavailable = customBindingUnavailable(binding, getAssignedLanIpv4())
    if (unavailable) return { error: unavailable }
    if (!store) return { error: 'Persistent settings storage is unavailable.' }
    store.set(HOST_NETWORK_BINDING_KEY, binding)
    return { status: getNetworkBindingStatus() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Could not save network binding.' }
  }
})
function promptHandle(channel: string, handler: (...args: any[]) => any): void {
  ipcMain.handle(channel, (event, ...args) => {
    const trusted = [mainWindow, floatingWindow, agentsWindow, appsWindow].some(window => window && !window.isDestroyed() && window.webContents === event.sender)
    if (!trusted || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted prompt caller')
    return handler(event, ...args)
  })
}
promptHandle('execution-preferences:read', () => readHostExecutionPreferences())
promptHandle('execution-preferences:save', (event, request) => {
  const child = request?.patch?.subagent
  if (child && event.sender !== mainWindow?.webContents) {
    if (changesDelegationPermissions(child)) {
      throw new Error('Enable delegation permissions in the main Graviton window.')
    }
  }
  if (request?.patch && Object.hasOwn(request.patch, 'allowClaudeNativeHooks') && event.sender !== mainWindow?.webContents) {
    throw new Error('Change Claude Code hook permissions in the main Graviton window.')
  }
  return saveHostExecutionPreferences(request)
})
promptHandle('execution-preferences:import', (event, raw) => event.sender === mainWindow?.webContents ? importHostExecutionPreferences(raw) : readHostExecutionPreferences())
promptHandle('prompts:read', () => getHostPromptStore().snapshot())
promptHandle('prompts:save', (_event, revision: number, prompts: unknown, identity: { hostId: string; epoch: string }) => {
  try { return { snapshot: getHostPromptStore().save(revision, prompts, identity) } }
  catch (error) { return { error: error instanceof Error ? error.message : 'Could not save prompts', conflict: (error as any)?.status === 409 } }
})
promptHandle('prompts:import', (event, prompts: unknown) => {
  if (event.sender !== mainWindow?.webContents) return getHostPromptStore().snapshot()
  return getHostPromptStore().importLegacy(prompts)
})

// OS run-completion notifications. A click focuses the main window and parks the
// payload until the renderer takes it, so a window that is still loading (or one
// created by the click) cannot miss the activation.
let pendingNotificationActivation: RunNotificationPayload | null = null
const systemNotifier = createSystemNotifier({
  isSupported: () => Notification.isSupported(),
  createNotification: options => new Notification(options),
  isAppFocused: () => BrowserWindow.getFocusedWindow() != null,
  activate: payload => {
    pendingNotificationActivation = payload
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    if (process.platform === 'darwin') app.focus({ steal: true })
    if (!mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('notifications:activated')
  },
})
promptHandle('notifications:show', (_event, payload: unknown, options?: RunNotificationOptions) => {
  const safeOptions: RunNotificationOptions = {
    onlyWhenUnfocused: options?.onlyWhenUnfocused === true,
    force: options?.force === true,
  }
  return systemNotifier.show(payload, safeOptions)
})
promptHandle('notifications:takeActivation', event => {
  // Only the main window navigates to the activated run.
  if (event.sender !== mainWindow?.webContents) return null
  const payload = pendingNotificationActivation
  pendingNotificationActivation = null
  return payload
})
// Token-free auth snapshots are also readable by the agents and apps windows, which need the
// local identity to render. Legacy token import stays main-window only.
function authReadHandle(channel: string, handler: (...args: any[]) => any): void {
  ipcMain.handle(channel, (event, ...args) => {
    const trusted = [mainWindow, agentsWindow, appsWindow].some(window => window && !window.isDestroyed() && window.webContents === event.sender)
    if (!trusted || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted auth caller')
    return handler(event, ...args)
  })
}
authReadHandle('auth:status', () => publicAuthState())
// Codex-only legacy localStorage handoff (Q19: delete next release).
authReadHandle('auth:migrate', (event, values) => {
  if (event.sender === mainWindow?.webContents) importLegacyRenderer({ codex: values?.codex })
  return publicAuthState()
})
authReadHandle('auth:check', async () => { await getAuthManager().check(); return publicAuthState() })
let authEventsAttached = false
authReadHandle('auth:subscribe', () => {
  if (!authEventsAttached) {
    authEventsAttached = true
    getAuthManager().subscribe(() => {
      for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send('auth:changed', publicAuthState())
    })
  }
  return publicAuthState()
})

// Storage - Persistent storage using electron-store with fallback
const isAuthStorageKey = (key: string) => !key || ['managed_auth_v1', 'managed_auth_migration_v1', 'auth_session', 'openai_chatgpt_tokens'].some(root => key === root || key.startsWith(`${root}.`) || root.startsWith(`${key}.`))
ipcMain.handle('storage:get', async (_event, key: string) => {
  if (isAuthStorageKey(key)) throw new Error('Use the authentication API')
  // console.log('[Electron IPC] storage:get called for key:', key)

  if (!storeInitialized) {
    console.error('[Electron IPC] Storage not initialized yet')
    return null
  }

  try {
    const value = getFromStore(key)
    // console.log('[Electron IPC] Retrieved value:', value ? 'found' : 'not found')
    return value || null
  } catch (error) {
    console.error('[Electron IPC] Failed to get from storage:', error)
    return null
  }
})

ipcMain.handle('storage:set', async (_event, key: string, value: any) => {
  if (isAuthStorageKey(key)) throw new Error('Use the authentication API')
  if (key === HOST_NETWORK_BINDING_KEY || key.startsWith(`${HOST_NETWORK_BINDING_KEY}.`)) throw new Error('Use the network binding API')
  // console.log('[Electron IPC] storage:set called for key:', key)

  if (!storeInitialized) {
    console.error('[Electron IPC] Storage not initialized yet')
    return { success: false, error: 'Storage not initialized' }
  }

  try {
    if (value === null || value === undefined) {
      // Delete key if value is null/undefined
      const success = deleteFromStore(key)
      if (key === 'ygg_provider_settings') {
        syncLmStudioBaseUrlFromStore()
        syncOpenAiChatGptMaxContextFromStore()
      }
      // console.log('[Electron IPC] Deleted key from storage')
      return { success }
    } else {
      const success = setInStore(key, value)
      if (key === 'ygg_provider_settings') {
        syncLmStudioBaseUrlFromStore()
        syncOpenAiChatGptMaxContextFromStore()
      }
      // console.log('[Electron IPC] Stored successfully')
      return { success }
    }
  } catch (error) {
    console.error('[Electron IPC] Failed to set storage:', error)
    return { success: false, error: String(error) }
  }
})

// Clear all storage (for logout/account switching)
ipcMain.handle('storage:clear', async () => {
  disconnectAuth('codex')
  // console.log('[Electron IPC] storage:clear called - clearing all stored data')

  if (!storeInitialized) {
    console.error('[Electron IPC] Storage not initialized yet')
    return { success: false, error: 'Storage not initialized' }
  }

  try {
    const success = clearStore()
    syncLmStudioBaseUrlFromStore()
    syncOpenAiChatGptMaxContextFromStore()
    return { success }
  } catch (error) {
    console.error('[Electron IPC] Failed to clear storage:', error)
    return { success: false, error: String(error) }
  }
})

mainWindowHandle('secrets:consolidate', async () => {
  try {
    const result = await consolidateSecureSecrets()
    await mcpManager.consolidatePlaintextCredentials()
    return { success: true, ...result }
  } catch {
    // Native enumeration errors must not expose credential payloads over IPC.
    return { success: false, error: 'Credential consolidation did not finish. Original credentials are retained unless their vault copy was verified. Allow Keychain access and retry.' }
  }
})

mainWindowHandle('secrets:braveSearch:get', async () => {
  try {
    const value = await getBraveApiKey()
    return { success: true, value }
  } catch (error) {
    console.error('[Electron IPC] Failed to get Brave API key:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error), value: null }
  }
})

mainWindowHandle('secrets:braveSearch:has', async () => {
  try {
    const configured = await hasBraveApiKey()
    return { success: true, configured }
  } catch (error) {
    console.error('[Electron IPC] Failed to check Brave API key:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error), configured: false }
  }
})

mainWindowHandle('secrets:braveSearch:set', async (_event, value: string) => {
  try {
    if (typeof value !== 'string') throw new Error('Secret value must be a string')
    await setBraveApiKey(value)
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to set Brave API key:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

mainWindowHandle('secrets:braveSearch:delete', async () => {
  try {
    await deleteBraveApiKey()
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to delete Brave API key:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

// Get platform info
ipcMain.handle('platform:info', async () => {
  return {
    platform: process.platform,
    version: app.getVersion(),
    isElectron: true,
  }
})

ipcMain.handle('autoUpdater:check', async () => {
  if (!autoUpdaterConfigured) {
    return { success: false, error: 'Auto-updater not configured' }
  }

  try {
    await autoUpdater.checkForUpdates()
    return { success: true }
  } catch (error) {
    console.error('[Electron] Manual update check failed:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('autoUpdater:openReleasePage', async () => {
  try {
    await shell.openExternal(latestUpdateReleaseUrl)
    return { success: true }
  } catch (error) {
    console.error('[Electron] Failed to open release page:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('autoUpdater:installNow', async () => {
  // console.log('[Electron] User requested immediate update install')
  try {
    // quitAndInstall will close the app and run the installer
    autoUpdater.quitAndInstall(false, true) // isSilent=false, isForceRunAfter=true
    return { success: true }
  } catch (error) {
    console.error('[Electron] Failed to install update:', error)
    return { success: false, error: String(error) }
  }
})

// Open a link with the OS (web, mail, editor and confirmed app links; ChatGPT sign-in).
// Main or floating window main frame only; the shared link policy refuses dangerous schemes.
ipcMain.handle('shell:openExternal', async (event, url: unknown) => {
  const window = [mainWindow, floatingWindow, agentsWindow, appsWindow].find(candidate => candidate && !candidate.isDestroyed() && candidate.webContents === event.sender)
  if (!window || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted link caller')
  const result = await openExternalLink(url, window)
  if (!result.success && !result.cancelled) console.error('[Electron IPC] Failed to open external URL:', result.error)
  return result
})

// Open files in their default application and folders in the system file manager.
ipcMain.handle('shell:openPath', async (_event, path: string) => {
  // console.log('[Electron IPC] Opening path:', path)
  try {
    const result = await shell.openPath(normalizeShellPath(path))
    if (result) {
      // openPath returns empty string on success, error message on failure
      return { success: false, error: result }
    }
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to open path:', error)
    return { success: false, error: String(error) }
  }
})

// Dialogs attach to the window that asked (an app in the detached apps window, not main).
function dialogParent(event: Electron.IpcMainInvokeEvent): BrowserWindow {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow!
}

// File dialog for custom tool widgets
ipcMain.handle(
  'dialog:openFile',
  async (
    event,
    options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
      properties?: ('openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles')[]
    }
  ) => {
    // console.log('[Electron IPC] Opening file dialog with options:', options)
    try {
      const result = await dialog.showOpenDialog(dialogParent(event), {
        title: options?.title || 'Select File',
        defaultPath: options?.defaultPath,
        filters: options?.filters,
        properties: options?.properties || ['openFile'],
      })
      return {
        success: !result.canceled,
        canceled: result.canceled,
        filePaths: result.filePaths,
      }
    } catch (error) {
      console.error('[Electron IPC] Failed to open file dialog:', error)
      return { success: false, error: String(error), filePaths: [] }
    }
  }
)

// Save dialog for custom tool widgets
ipcMain.handle(
  'dialog:saveFile',
  async (
    event,
    options?: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
    }
  ) => {
    // console.log('[Electron IPC] Opening save dialog with options:', options)
    try {
      const result = await dialog.showSaveDialog(dialogParent(event), {
        title: options?.title || 'Save File',
        defaultPath: options?.defaultPath,
        filters: options?.filters,
      })
      return {
        success: !result.canceled,
        canceled: result.canceled,
        filePath: result.filePath,
      }
    } catch (error) {
      console.error('[Electron IPC] Failed to open save dialog:', error)
      return { success: false, error: String(error), filePath: undefined }
    }
  }
)

// Select folder dialog
ipcMain.handle('dialog:selectFolder', async (event, options?: { title?: string; defaultPath?: string }) => {
  // console.log('[Electron IPC] Opening folder selection dialog')
  try {
    const result = await dialog.showOpenDialog(dialogParent(event), {
      title: options?.title || 'Select Folder',
      defaultPath: options?.defaultPath,
      properties: ['openDirectory'],
    })
    return {
      success: !result.canceled,
      path: result.filePaths[0],
    }
  } catch (error) {
    console.error('[Electron IPC] Failed to open folder dialog:', error)
    return { success: false, error: String(error) }
  }
})

// Read file content for custom tool widgets
ipcMain.handle('fs:readFile', async (_event, filePath: string, encoding?: BufferEncoding) => {
  // console.log('[Electron IPC] Reading file:', filePath)
  try {
    const content = fs.readFileSync(filePath, encoding || 'utf-8')
    return { success: true, content }
  } catch (error) {
    console.error('[Electron IPC] Failed to read file:', error)
    return { success: false, error: String(error) }
  }
})

// Stat file for custom tool widgets
ipcMain.handle('fs:stat', async (_event, filePath: string) => {
  // console.log('[Electron IPC] Stating file:', filePath)
  try {
    const stats = await fs.promises.stat(filePath)
    return {
      success: true,
      size: stats.size,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      mtimeMs: stats.mtimeMs,
    }
  } catch (error) {
    console.error('[Electron IPC] Failed to stat file:', error)
    return { success: false, error: String(error) }
  }
})

// Stream file content for custom tool widgets
ipcMain.handle(
  'fs:readFileStream',
  async (
    event,
    filePath: string,
    options?: {
      encoding?: BufferEncoding
      highWaterMark?: number
    }
  ) => {
    // console.log('[Electron IPC] Streaming file:', filePath)
    try {
      const stats = await fs.promises.stat(filePath)
      const total = Number.isFinite(stats.size) ? stats.size : null
      const streamId = `stream_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const stream = fs.createReadStream(filePath, {
        encoding: options?.encoding,
        highWaterMark: options?.highWaterMark,
      })

      const meta = {
        stream,
        sender: event.sender,
        loaded: 0,
        total,
        aborted: false,
        abortedSent: false,
      }
      activeReadStreams.set(streamId, meta)

      const sendToRenderer = (channel: string, payload: Record<string, any>) => {
        if (!meta.sender.isDestroyed()) {
          meta.sender.send(channel, payload)
        }
      }

      stream.on('data', (chunk: Buffer | string) => {
        const chunkSize =
          typeof chunk === 'string' ? Buffer.byteLength(chunk, options?.encoding || 'utf-8') : chunk.length
        meta.loaded += chunkSize
        sendToRenderer('fs:readFileStream:chunk', {
          streamId,
          chunk,
          loaded: meta.loaded,
          total: meta.total,
        })
        sendToRenderer('fs:readFileStream:progress', {
          streamId,
          loaded: meta.loaded,
          total: meta.total,
          percent: meta.total ? (meta.loaded / meta.total) * 100 : null,
        })
      })

      stream.on('end', () => {
        if (!meta.aborted) {
          sendToRenderer('fs:readFileStream:end', {
            streamId,
            loaded: meta.loaded,
            total: meta.total,
          })
        }
        activeReadStreams.delete(streamId)
      })

      stream.on('error', (error: Error) => {
        if (meta.aborted) {
          if (!meta.abortedSent) {
            sendToRenderer('fs:readFileStream:aborted', {
              streamId,
              loaded: meta.loaded,
              total: meta.total,
            })
            meta.abortedSent = true
          }
        } else {
          console.error('[Electron IPC] Stream error:', error)
          sendToRenderer('fs:readFileStream:error', {
            streamId,
            error: error.message,
            loaded: meta.loaded,
            total: meta.total,
          })
        }
        activeReadStreams.delete(streamId)
      })

      return { success: true, streamId, total }
    } catch (error) {
      console.error('[Electron IPC] Failed to stream file:', error)
      return { success: false, error: String(error) }
    }
  }
)

// Abort an active file stream
ipcMain.handle('fs:abortReadFileStream', async (event, streamId: string) => {
  // console.log('[Electron IPC] Aborting file stream:', streamId)
  const meta = activeReadStreams.get(streamId)
  if (!meta || meta.sender.id !== event.sender.id) {
    return { success: false, error: 'Stream not found' }
  }

  meta.aborted = true
  if (!meta.abortedSent && !meta.sender.isDestroyed()) {
    meta.sender.send('fs:readFileStream:aborted', {
      streamId,
      loaded: meta.loaded,
      total: meta.total,
    })
    meta.abortedSent = true
  }
  meta.stream.destroy()
  activeReadStreams.delete(streamId)
  return { success: true }
})

// Write file content for custom tool widgets
ipcMain.handle('fs:writeFile', async (_event, filePath: string, content: string, encoding?: BufferEncoding) => {
  // console.log('[Electron IPC] Writing file:', filePath)
  try {
    // Handle base64 encoding for binary files (e.g., PDFs, images)
    if (encoding === 'base64') {
      fs.writeFileSync(filePath, Buffer.from(content, 'base64'))
    } else {
      fs.writeFileSync(filePath, content, encoding || 'utf-8')
    }
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to write file:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('logs:getClientErrorLogPath', async () => {
  try {
    const filePath = getClientErrorLogPath()
    return { success: true, filePath }
  } catch (error) {
    console.error('[Electron IPC] Failed to resolve client error log path:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('logs:appendClientError', async (_event, content: string) => {
  if (typeof content !== 'string' || content.length === 0) {
    return { success: true }
  }

  try {
    const log = getClientErrorLog()
    log.append(content)
    return { success: true, filePath: log.filePath() }
  } catch (error) {
    console.error('[Electron IPC] Failed to append client error log:', error)
    return { success: false, error: String(error) }
  }
})

// Create directory for custom tool widgets
ipcMain.handle('fs:mkdir', async (_event, dirPath: string) => {
  // console.log('[Electron IPC] Creating directory:', dirPath)
  try {
    fs.mkdirSync(dirPath, { recursive: true })
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to create directory:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle(
  'terminal:create',
  async (
    event,
    options?: {
      cwd?: string
      cols?: number
      rows?: number
      title?: string
    }
  ) => {
    try {
      const created = await nativeTerminals.create(String(event.sender.id), makeTerminalSessionId(), options ?? {})
      const { sessionId, cols, rows, cwd, shell } = created

      const session: TerminalSessionRecord = {
        sessionId,
        sender: event.sender,
        cwd,
        shell,
        cols,
        rows,
      }
      activeTerminalSessions.set(sessionId, session)

      if (!terminalOwners.has(event.sender.id)) {
        terminalOwners.add(event.sender.id)
        event.sender.once('destroyed', () => { cleanupTerminalSessionsForSender(event.sender); terminalOwners.delete(event.sender.id) })
        event.sender.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) cleanupTerminalSessionsForSender(event.sender) })
        event.sender.on('render-process-gone', () => cleanupTerminalSessionsForSender(event.sender))
      }

      if (event.sender.isDestroyed()) { destroyTerminalSession(sessionId); return { success: false, error: 'Terminal view closed' } }
      return created
    } catch (error) {
      console.error('[Electron Terminal] Failed to create terminal session:', error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
)

ipcMain.handle('terminal:write', async (event, sessionId: string, data: string) => {
  const session = activeTerminalSessions.get(sessionId)
  if (!session || session.sender.id !== event.sender.id) {
    return { success: false, error: 'Terminal session not found' }
  }

  try {
    nativeTerminals.write(String(event.sender.id), sessionId, typeof data === 'string' ? data : String(data ?? ''))
    return { success: true }
  } catch (error) {
    console.error('[Electron Terminal] Failed to write to terminal session:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('terminal:resize', async (event, sessionId: string, cols: number, rows: number) => {
  const session = activeTerminalSessions.get(sessionId)
  if (!session || session.sender.id !== event.sender.id) {
    return { success: false, error: 'Terminal session not found' }
  }

  try {
    const nextCols = clampTerminalDimension(cols, session.cols || 120, 20, 400)
    const nextRows = clampTerminalDimension(rows, session.rows || 32, 5, 200)
    session.cols = nextCols
    session.rows = nextRows
    nativeTerminals.resize(String(event.sender.id), sessionId, nextCols, nextRows)
    return { success: true }
  } catch (error) {
    console.error('[Electron Terminal] Failed to resize terminal session:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('terminal:kill', async (event, sessionId: string) => {
  const session = activeTerminalSessions.get(sessionId)
  if (!session || session.sender.id !== event.sender.id) {
    return { success: false, error: 'Terminal session not found' }
  }

  destroyTerminalSession(sessionId)
  return { success: true }
})

// Execute shell command for custom tool widgets
ipcMain.handle('shell:exec', async (_event, command: string, options?: { cwd?: string; timeout?: number }) => {
  // console.log('[Electron IPC] Executing command:', command)
  const { spawn } = require('child_process')

  return new Promise(resolve => {
    const timeout = options?.timeout || 300000 // 5 min default
    let stdout = ''
    let stderr = ''
    let killed = false

    const child = spawn(command, [], {
      shell: true,
      cwd: options?.cwd,
    })

    const timer = setTimeout(() => {
      killed = true
      child.kill('SIGTERM')
    }, timeout)

    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      resolve({
        success: code === 0,
        code,
        stdout,
        stderr,
        killed,
      })
    })

    child.on('error', (err: Error) => {
      clearTimeout(timer)
      resolve({
        success: false,
        error: err.message,
        stdout,
        stderr,
      })
    })
  })
})

// HTTP request handler for custom tool widgets (enables calling local/remote APIs)
ipcMain.handle(
  'http:request',
  async (
    _event,
    options: {
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      timeout?: number
    }
  ) => {
    // console.log('[Electron IPC] HTTP request:', options.method || 'GET', options.url)

    const http = require('http')
    const https = require('https')
    const { URL } = require('url')

    return new Promise(resolve => {
      try {
        const url = new URL(options.url)
        const isHttps = url.protocol === 'https:'
        const lib = isHttps ? https : http

        const timeout = options.timeout || 30000

        const reqOptions = {
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method: options.method || 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...options.headers,
          },
          timeout,
        }

        const req = lib.request(reqOptions, (res: any) => {
          let data = ''

          res.on('data', (chunk: Buffer) => {
            data += chunk.toString()
          })

          res.on('end', () => {
            let parsedData: any = data
            try {
              parsedData = JSON.parse(data)
            } catch {
              // Keep as string if not JSON
            }

            resolve({
              success: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              statusText: res.statusMessage,
              headers: res.headers,
              data: parsedData,
            })
          })
        })

        req.on('error', (err: Error) => {
          console.error('[Electron IPC] HTTP request error:', err)
          resolve({
            success: false,
            error: err.message,
          })
        })

        req.on('timeout', () => {
          req.destroy()
          resolve({
            success: false,
            error: 'Request timeout',
          })
        })

        if (options.body) {
          req.write(options.body)
        }

        req.end()
      } catch (err) {
        console.error('[Electron IPC] HTTP request setup error:', err)
        resolve({
          success: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
  }
)

// Custom tool module execution - runs tool's index.js in Electron's Node.js environment
// This allows custom tools with node_modules to work without user having Node.js installed
const loadedToolModules = new Map<string, any>()

ipcMain.handle(
  'customTool:execute',
  async (
    _event,
    toolPath: string,
    args?: Record<string, any>
  ): Promise<{ success: boolean; result?: any; error?: string }> => {
    console.log('[Electron IPC] Executing custom tool module:', toolPath)

    try {
      // Validate path exists
      if (!fs.existsSync(toolPath)) {
        return { success: false, error: `Tool path does not exist: ${toolPath}` }
      }

      // Determine the entry point
      let entryPoint = toolPath
      const stats = fs.statSync(toolPath)

      if (stats.isDirectory()) {
        // Look for package.json to find main entry
        const packageJsonPath = path.join(toolPath, 'package.json')
        if (fs.existsSync(packageJsonPath)) {
          try {
            const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'))
            entryPoint = path.join(toolPath, packageJson.main || 'index.js')
          } catch {
            entryPoint = path.join(toolPath, 'index.js')
          }
        } else {
          entryPoint = path.join(toolPath, 'index.js')
        }
      }

      if (!fs.existsSync(entryPoint)) {
        return { success: false, error: `Entry point not found: ${entryPoint}` }
      }

      // Clear require cache to allow hot reloading during development
      const resolvedPath = require.resolve(entryPoint)
      if (loadedToolModules.has(resolvedPath)) {
        // Use cached module for performance, but allow cache bust via args
        if (!args?._bustCache) {
          const cachedModule = loadedToolModules.get(resolvedPath)
          if (typeof cachedModule?.execute === 'function') {
            const result = await cachedModule.execute(args || {})
            return { success: true, result }
          }
        }
      }

      // Clear from Node's require cache to get fresh module
      delete require.cache[resolvedPath]

      // Load the tool module using Electron's Node.js runtime
      const toolModule = require(resolvedPath)
      loadedToolModules.set(resolvedPath, toolModule)

      // Check if module exports an execute function
      if (typeof toolModule?.execute !== 'function') {
        return {
          success: false,
          error: `Tool module must export an 'execute' function. Found: ${Object.keys(toolModule || {}).join(', ') || 'nothing'}`,
        }
      }

      // Execute the tool with provided args
      const result = await toolModule.execute(args || {})
      return { success: true, result }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      const errorStack = error instanceof Error ? error.stack : ''
      console.error('[Electron IPC] Custom tool execution failed:', errorMsg)
      console.error('[Electron IPC] Stack:', errorStack)
      return { success: false, error: errorMsg }
    }
  }
)

// Clear a specific tool from cache (for development/hot reload)
ipcMain.handle('customTool:clearCache', async (_event, toolPath?: string) => {
  if (toolPath) {
    const resolvedPath = require.resolve(toolPath)
    loadedToolModules.delete(resolvedPath)
    delete require.cache[resolvedPath]
    return { success: true, cleared: 1 }
  } else {
    const count = loadedToolModules.size
    loadedToolModules.clear()
    // Clear all tool modules from require cache
    Object.keys(require.cache).forEach(key => {
      if (key.includes('custom-tools')) {
        delete require.cache[key]
      }
    })
    return { success: true, cleared: count }
  }
})

ipcMain.handle('browser:isGuestDevToolsEnabled', async () => {
  return isGuestBrowserDevToolsEnabled()
})

ipcMain.handle('browser:openGuestDevTools', async (event, guestWebContentsId: number) => {
  if (!isGuestBrowserDevToolsEnabled()) {
    return { success: false, error: 'Browser DevTools are currently disabled in Settings.' }
  }

  if (!Number.isInteger(guestWebContentsId) || guestWebContentsId <= 0) {
    return { success: false, error: 'A valid guest webContentsId is required.' }
  }

  try {
    const guestContents = webContents.fromId(guestWebContentsId)
    if (!guestContents || guestContents.isDestroyed()) {
      return { success: false, error: 'Browser tab contents were not found.' }
    }

    if (guestContents.getType() !== 'webview') {
      return { success: false, error: 'DevTools can only be opened for embedded browser tabs.' }
    }

    const owningHostId = (guestContents as any).hostWebContents?.id
    if (typeof owningHostId === 'number' && owningHostId !== event.sender.id) {
      return { success: false, error: 'The requested browser tab belongs to a different renderer.' }
    }

    guestContents.openDevTools({ mode: 'detach', activate: true })
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to open browser DevTools.',
    }
  }
})

// Floating window controls
ipcMain.handle('window:openFloating', async () => {
  // console.log('[Electron IPC] Opening floating window')
  try {
    createFloatingWindow()
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to open floating window:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('window:closeFloating', async () => {
  // console.log('[Electron IPC] Closing floating window')
  try {
    if (floatingWindow) {
      floatingWindow.close()
      floatingWindow = null
      return { success: true }
    }
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to close floating window:', error)
    return { success: false, error: String(error) }
  }
})

ipcMain.handle('window:toggleFloating', async () => {
  // console.log('[Electron IPC] Toggling floating window')
  try {
    toggleFloatingWindow()
    return { success: true, isOpen: floatingWindow !== null }
  } catch (error) {
    console.error('[Electron IPC] Failed to toggle floating window:', error)
    return { success: false, error: String(error), isOpen: false }
  }
})

ipcMain.handle('window:isFloatingOpen', async () => {
  return floatingWindow !== null
})

// Detached agents window (main frame of the main window only).
ipcMain.handle('window:openAgents', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return { success: false, error: 'Untrusted caller' }
  try {
    createAgentsWindow()
    return { success: true }
  } catch (error) {
    console.error('[Electron IPC] Failed to open agents window:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

// From the agents window only: focus the main window and show an in-app route there.
ipcMain.handle('window:openInMain', async (event, href: unknown) => {
  if (!agentsWindow || event.sender !== agentsWindow.webContents || event.senderFrame !== event.sender.mainFrame) return { success: false, error: 'Untrusted caller' }
  if (!isAppRoute(href)) return { success: false, error: 'Invalid route' }
  openInMainWindow(href)
  return { success: true }
})

// Apps window: the main window hands its Task Manager over (main frame only).
ipcMain.handle('apps:open', async (event, raw: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return { success: false, error: 'Untrusted caller' }
  const handoff = parseAppsHandoff(raw)
  if (!handoff) return { success: false, error: 'Invalid hand-off' }
  if (handoff.mode === 'replace' || !isAppsWindowOpen()) pendingAppsHandoffs = [handoff]
  else pendingAppsHandoffs = [...pendingAppsHandoffs, handoff].slice(-MAX_PENDING_APPS_HANDOFFS)
  try {
    createAppsWindow()
    return { success: true }
  } catch (error) {
    pendingAppsHandoffs = []
    console.error('[Electron IPC] Failed to open apps window:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('apps:isOpen', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false
  return isAppsWindowOpen()
})

// Apps window: take queued hand-offs. After a reload of the apps window, nothing is queued,
// so it gets back the list it last reported.
ipcMain.handle('apps:takeHandoffs', async event => {
  if (!appsWindow || event.sender !== appsWindow.webContents || event.senderFrame !== event.sender.mainFrame) return []
  if (pendingAppsHandoffs.length > 0) {
    const handoffs = pendingAppsHandoffs
    pendingAppsHandoffs = []
    return handoffs
  }
  return appsWindowSnapshot ? [appsWindowSnapshot] : []
})

// Apps window: its current entry list. A send (not invoke) so it can run during unload.
ipcMain.on('apps:report', (event, raw: unknown) => {
  if (!appsWindow || event.sender !== appsWindow.webContents || event.senderFrame !== event.sender.mainFrame) return
  const handoff = parseAppsHandoff(raw)
  if (handoff) appsWindowSnapshot = { ...handoff, mode: 'replace', focusKey: null }
})

// Main window: take (and clear) the list the closed apps window handed back.
ipcMain.handle('apps:takeReturn', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null
  const snapshot = appsReturnSnapshot
  appsReturnSnapshot = null
  return snapshot
})

// Main window: take (and clear) the route the agents window asked it to show.
ipcMain.handle('window:takeNavigation', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null
  const href = pendingMainNavigation
  pendingMainNavigation = null
  return href
})

// Compact mode controls (uses main window instead of spawning a new one)
ipcMain.handle('window:toggleCompact', async () => {
  // console.log('[Electron IPC] Toggling compact mode')
  try {
    const compact = toggleCompactMode()
    return { success: true, compact }
  } catch (error) {
    console.error('[Electron IPC] Failed to toggle compact mode:', error)
    return { success: false, error: String(error), compact: compactMode }
  }
})

ipcMain.handle('window:isCompact', async () => {
  return compactMode
})

ipcMain.handle('window:getState', async () => {
  return {
    isMaximized: Boolean(mainWindow?.isMaximized()),
    isFullScreen: Boolean(mainWindow?.isFullScreen()),
  }
})

// Local sync server status
//
// `localServerRunning` is a LIVE answer: it is true only when this process's own
// server just answered `/api/health` on the port it is actually bound to. A server
// that died after boot now reports false instead of true-forever.
//
// The port/url are still the last real binding even when the probe fails. That is
// deliberate: nulling them would make the renderer fall back to the hardcoded
// :3002, which is the cross-instance hazard we are trying to close. The renderer
// gates on `localServerRunning` (see `isLocalServerOriginVerified` in utils/api.ts).
ipcMain.handle('sync:status', async () => {
  const health = await probeLocalServerHealth()

  return {
    localServerRunning: health.ok,
    localServerPort,
    localServerUrl,
    localServerLanUrl,
    localServerBindHost: activeNetworkBinding.bindHost,
    localServerExposure: isLoopbackHost(activeNetworkBinding.bindHost) ? 'loopback' : 'trusted-network-unprotected',
    localServerError: health.ok ? null : (health.error ?? localServerError),
    localServerForeign: health.foreign,
  }
})

// Window controls for custom title bar
ipcMain.handle('window:minimize', async () => {
  if (mainWindow) {
    mainWindow.minimize()
  }
})

ipcMain.handle('window:maximize', async () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  }
})

ipcMain.handle('window:close', async () => {
  if (mainWindow) {
    mainWindow.close()
  }
})

// Theme synchronization for native UI + Windows material.
ipcMain.handle('theme:update', async (_event, themePreference?: boolean | 'light' | 'dark' | 'system') => {
  let resolvedThemeSource: 'light' | 'dark' | 'system' = 'system'

  if (themePreference === 'light' || themePreference === 'dark' || themePreference === 'system') {
    resolvedThemeSource = themePreference
  } else if (typeof themePreference === 'boolean') {
    resolvedThemeSource = themePreference ? 'dark' : 'light'
  }

  nativeTheme.themeSource = resolvedThemeSource
})

function configureAutoUpdater() {
  if (autoUpdaterConfigured) {
    return
  }

  if (!app.isPackaged) {
    // console.log('[Electron] Auto-updater skipped: not packaged')
    return
  }

  if (MANUAL_UPDATE_INSTALL) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
  }

  autoUpdaterConfigured = true

  autoUpdater.on('checking-for-update', () => {
    // console.log('[Electron] Checking for updates...')
    mainWindow?.webContents.send('autoUpdater:checking')
  })

  autoUpdater.on('update-available', info => {
    // console.log('[Electron] Update available:', info?.version)
    latestUpdateReleaseUrl = info?.version ? `${UPDATE_RELEASES_URL}/tag/v${info.version}` : UPDATE_RELEASES_URL
    mainWindow?.webContents.send('autoUpdater:update-available', {
      ...info,
      manualInstall: MANUAL_UPDATE_INSTALL,
      releaseUrl: latestUpdateReleaseUrl,
    })
  })

  autoUpdater.on('update-not-available', info => {
    // console.log('[Electron] No updates available')
    mainWindow?.webContents.send('autoUpdater:update-not-available', info)
  })

  autoUpdater.on('download-progress', progressObj => {
    mainWindow?.webContents.send('autoUpdater:download-progress', progressObj)
  })

  autoUpdater.on('update-downloaded', info => {
    // console.log('[Electron] Update downloaded, ready to install')
    mainWindow?.webContents.send('autoUpdater:update-downloaded', info)
    // Don't auto-install - let user choose via modal
  })

  autoUpdater.on('error', error => {
    // console.error('[Electron] Auto-updater error:', error)
    mainWindow?.webContents.send('autoUpdater:error', error ? error.message || String(error) : 'Unknown error')
  })

  setTimeout(() => {
    const check = MANUAL_UPDATE_INSTALL ? autoUpdater.checkForUpdates() : autoUpdater.checkForUpdatesAndNotify()
    check
      .then(result => {
        if (!result?.downloadPromise) {
          console.log('[Electron] No update download triggered')
        }
      })
      .catch(error => {
        console.error('[Electron] Failed to check for updates:', error)
      })
  }, 3000)
}

function enterCompactMode() {
  if (!mainWindow) return

  // Save current bounds to restore later
  savedBounds = mainWindow.getBounds()

  // Remove fullscreen if active and prevent entering fullscreen
  mainWindow.setFullScreen(false)
  mainWindow.setFullScreenable(false)

  // Always on top over fullscreen apps
  mainWindow.setAlwaysOnTop(true, 'floating', 1)
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  // Reduce minimum size constraints for compact mode
  mainWindow.setMinimumSize(280, 200)

  // Compute a compact size and position (bottom-right of primary display)
  const display = screen.getPrimaryDisplay()
  const workArea = display.workArea
  const width = Math.min(Math.max(360, workArea.width * 0.32), 520)
  const height = Math.min(Math.max(480, workArea.height * 0.6), 760)
  const x = Math.floor(workArea.x + workArea.width - width - 16)
  const y = Math.floor(workArea.y + workArea.height - height - 16)

  mainWindow.setBounds({ x, y, width, height })

  compactMode = true
}

function exitCompactMode() {
  if (!mainWindow) return

  // Restore original minimum size constraints
  mainWindow.setMinimumSize(800, 600)

  // Restore previous bounds if available
  if (savedBounds) {
    mainWindow.setBounds(savedBounds)
  }

  mainWindow.setAlwaysOnTop(false)
  mainWindow.setVisibleOnAllWorkspaces(false)
  mainWindow.setFullScreenable(true)

  compactMode = false
}

function toggleCompactMode() {
  if (compactMode) {
    exitCompactMode()
  } else {
    enterCompactMode()
  }
  return compactMode
}

// Electron-side OpenAI ChatGPT streaming bridge. Renderer never receives raw OAuth tokens.
const activeOpenAIStreams = new Map<string, { aborted: boolean; controller: AbortController }>()

function openAIStorageAdapter() {
  return {
    get: (key: string) => getFromStore(key),
    set: (key: string, value: any) => setInStore(key, value),
    delete: (key: string) => deleteFromStore(key),
  }
}

function sendOpenAIStreamEvent(sender: Electron.WebContents, streamId: string, chunk: any): void {
  if (!sender.isDestroyed()) {
    sender.send('openai:chatgpt:stream-event', { streamId, chunk })
  }
}

ipcMain.handle('openai:chatgpt:isAuthenticated', async () => {
  const status = getAuthManager().snapshot('codex').status
  return status === 'ready' || status === 'refreshing'
})

ipcMain.handle('openai:chatgpt:clearTokens', async () => {
  disconnectAuth('codex')
  return { success: true }
})

ipcMain.handle('openai:chatgpt:usage', async () => {
  return fetchOpenAIUsageStatus()
})

ipcMain.handle('openai:chatgpt:stream-start', async (event, payload: any) => {
  const streamId = `openai_${Date.now()}_${Math.random().toString(16).slice(2)}`
  const state = { aborted: false, controller: new AbortController() }
  activeOpenAIStreams.set(streamId, state)

  void (async () => {
    try {
      const provider = new OpenAiChatgptProvider({
        tokenStore: {
          get: () => null,
          getLatest: () => null,
          upsert: () => {},
          delete: () => {},
        } as any,
      })
      const credential = await getAuthManager().resolve('codex')
      const tokens = { accessToken: credential.accessToken, accountId: credential.userId }
      if (!tokens) {
        throw new Error('OpenAI authentication required. Please sign in with your ChatGPT Plus/Pro account.')
      }
      const output = await provider.generate(
        {
          modelName: payload.modelName,
          systemPrompt: payload.systemPrompt || '',
          history: Array.isArray(payload.messages) ? payload.messages : [],
          userContent: '',
          accessToken: tokens.accessToken,
          accountId: tokens.accountId,
          tools: Array.isArray(payload.tools) ? payload.tools.map((tool: any) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema || tool.parameters })) : [],
          signal: state.controller.signal,
          turnContext: {
            conversationId: String(payload.conversationId || ''),
            parentId: payload.parentId ?? null,
            think: payload.think,
            attachmentsBase64: payload.attachmentsBase64 ?? null,
            imageConfig: payload.imageConfig,
            reasoningConfig: payload.reasoningConfig,
            serviceTier: payload.serviceTier,
            promptCacheRetention: payload.promptCacheRetention ?? getOpenAiPromptCacheRetentionFromStore(),
            openaiHostedTools: payload.openaiHostedTools,
            runId: streamId,
            isElectron: true,
          },
        },
        chunk => {
          if (!state.aborted) sendOpenAIStreamEvent(event.sender, streamId, chunk)
        }
      )
      if (!state.aborted) {
        sendOpenAIStreamEvent(event.sender, streamId, {
          type: 'complete',
          message: {
            id: payload.assistantMessageId || streamId,
            conversation_id: payload.conversationId,
            parent_id: payload.parentId ?? null,
            children_ids: [],
            role: 'assistant',
            content: output.content,
            content_plain_text: output.content,
            thinking_block: output.reasoning || '',
            tool_calls: output.toolCalls || [],
            toolCalls: output.toolCalls || [],
            model_name: payload.modelName,
            partial: false,
            created_at: new Date().toISOString(),
            artifacts: [],
            pastedContext: [],
            content_blocks: output.contentBlocks || [],
            context_usage: output.contextUsage || null,
            responses_output_items: output.raw?.responses_output_items,
            generatedImagesDirectoryHint: output.raw?.generatedImagesDirectoryHint,
          },
        })
      }
    } catch (error) {
      if (!state.aborted) {
        console.error('[OpenAIChatGPTBridgeMain] stream failed', {
          streamId,
          error: error instanceof Error ? error.message : String(error),
        })
        sendOpenAIStreamEvent(event.sender, streamId, { type: 'error', error: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      activeOpenAIStreams.delete(streamId)
    }
  })()

  return { success: true, streamId }
})

ipcMain.handle('openai:chatgpt:stream-abort', async (_event, streamId: string) => {
  const state = activeOpenAIStreams.get(streamId)
  if (state) {
    state.aborted = true
    state.controller.abort()
  }
  activeOpenAIStreams.delete(streamId)
  return { success: true }
})
