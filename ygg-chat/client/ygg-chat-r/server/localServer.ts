// server/localServer.ts
// Embedded local SQLite server for dual-sync in Electron mode
// This server prefers port 3002 and falls back to available local ports.

import { CLAUDE_SESSION_SCHEMA } from './headlessServer/persistence/claudeSessionRepo.js'
import { HEIMDALL_COLLAPSE_SCHEMA } from './headlessServer/persistence/heimdallCollapseRepo.js'
import { TRANSCRIPT_REVISION_SCHEMA } from './headlessServer/persistence/transcriptRevisionRepo.js'
import { opaqueMutationFence } from './nativeClientFence.js'
import { allowsClientUpgrade } from './clientOriginPolicy.js'
import { DECISION_RECEIPT_SCHEMA, installDecisionReceiptSchema } from './headlessServer/persistence/decisionReceiptRepo.js'
import { TerminalService } from './terminal/terminalService.js'
import { registerTerminalRoutes } from './routes/terminalRoutes.js'
import { OPERATION_RECEIPT_SCHEMA } from './headlessServer/persistence/operationReceiptRepo.js'
import { CLIENT_CHANGE_SCHEMA, installClientChangeSchema } from './clientChangeSchema.js'
import { registerClientChangeRoutes } from './routes/clientChangeRoutes.js'
import { installMessageRevisions } from './messageRevisionSchema.js'
import { claudeBridge } from './tools/claudeBridge.js'
import { stopAuth } from './auth/runtime.js'
import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import cors from 'cors'
import crypto from 'crypto'
import express from 'express'
import fs from 'fs'
import { createRequire as createNodeRequire } from 'module'
import type { AddressInfo } from 'net'
import path from 'path'
import { WebSocket, WebSocketServer } from 'ws'
import { isManagedToolPath } from './utils/managedToolPaths.js'

// Runtime-neutral server graph (Phase 1 server/client separation)
import { watchService } from './headlessServer/services/watchService.js'
import { registerBuiltInTools, type BuiltInToolHandler } from './builtinToolRegistry.js'
import { buildCorsOriginOption } from './corsPolicy.js'
import type { ToolSandboxHost } from './hostCapabilities.js'
import {
  getHostCapabilities,
  getServerDataDir,
  getServerTempDir,
  setHostGatedToolNames,
  tryGetHostCapabilities,
  tryGetServerConfig,
} from './serverHost.js'
import { resolveToolWorkspaceCwd, validateAndResolvePath } from './toolPathPolicy.js'
import { shouldUseUtilityRuntimeForTool } from './toolSandboxPolicy.js'
import { canFallbackToLocalExecution } from './tools/runtime/toolRuntimeSandbox.js'

// Tool imports
// Individual built-in tool handler imports moved to
// server/server/builtinToolRegistry.ts with the registrations.
import { registerHeadlessServerRoutes, stopHeadlessSessions } from './headlessServer/index.js'
import { registerBrowserUiRoutes } from './routes/browserUiRoutes.js'
import { jsonCompressionMiddleware } from './responseCompression.js'
import { setServerInternalOrigin } from './serverHost.js'
import { createProviderModelRegistry } from './providerModelRegistry.js'
import { attachChatErrorCode } from './headlessServer/providers/providerErrorFormatter.js'
import {
  handleLspWebSocketUpgrade,
  initializeLspLocalServer,
  registerLspRoutes,
  shutdownLspLocalServer,
} from './lsp/localServerIntegration.js'
import { registerLocalOperationsRoutes } from './localOperations.js'
import { localAnalyticsWorkerClient } from './localAnalyticsWorkerClient.js'
import { createToolsStatements, initializeToolsSchema, pruneOldTools, registerToolsRoutes } from './localToolsRoutes.js'
import { mcpManager, type McpToolDefinition, type McpToolsChangedEvent } from './mcp/mcpManager.js'
import { toMcpExecutionResult } from './mcp/mcpToolResult.js'
import { registerMcpRoutes } from './mcp/mcpRoutes.js'
import { registerOpenAiOAuthRoutes, startOpenAiOAuthCallbackServer, stopOpenAiOAuth } from './routes/managedOAuthRoutes.js'
import { registerRunStateRoutes } from './routes/runStateRoutes.js'
import { registerSyncStorageRoutes } from './routes/syncStorageRoutes.js'
import { registerHookRoutes } from './routes/hookRoutes.js'
import { HookRunRepo } from './headlessServer/persistence/hookRunRepo.js'
import { configureHookRunTracker } from './hooks/hookRunner.js'
import { registerUndoRoutes } from './routes/undoRoutes.js'
import { registerToolExecutionRoutes } from './routes/toolExecutionRoutes.js'
import { registerAppStoreRoutes } from './routes/appStoreRoutes.js'
import { registerJobRoutes } from './routes/jobRoutes.js'
import { registerAnalyticsRoutes } from './routes/analyticsRoutes.js'
import { registerUserProjectRoutes } from './routes/userProjectRoutes.js'
import { registerNoteSearchRoutes } from './routes/noteSearchRoutes.js'
import { registerConversationRoutes } from './routes/conversationRoutes.js'
import { registerHeimdallCollapseRoutes } from './routes/heimdallCollapseRoutes.js'
import { TOP_LEVEL_PREVIEW_MESSAGES_SQL, TOP_LEVEL_USER_MESSAGES_SQL, TOP_LEVEL_USER_MESSAGE_SEARCH_SCHEMA_SQL } from './topLevelUserMessages.js'
import { NOTE_SEARCH_FTS_SQL, NOTE_SEARCH_TABLES_SQL, rebuildSearchIndexes } from './searchIndexSchema.js'
import { CHAT_MESSAGE_SEARCH_SCHEMA_SQL, rebuildChatMessageSearch } from './chatMessageSearchSchema.js'
import { skillRegistry } from './skills/skillLoader.js'
import { registerSkillRoutes } from './skills/skillRoutes.js'
import { customToolRegistry, type CustomToolsChangedEvent, ToolResult } from './tools/customToolLoader.js'
import { JobFilter, JobOptions, toolOrchestrator } from './tools/orchestrator/index.js'

// validateAndResolvePath and resolveToolWorkspaceCwd moved to
// server/server/toolPathPolicy.ts (imported above) so the server-owned tool
// registry can share them.


// BuiltInToolHandler type moved to electron/server/builtinToolRegistry.ts.

// Registry for built-in tools (initialized in setupServer)
const builtInTools: Map<string, BuiltInToolHandler> = new Map()

let searchNotesForToolRegistry:
  | ((params: { userId: string; query: string; projectId?: string; limit: number }) => Array<Record<string, any>>)
  | null = null
let searchTopLevelUserMessagesForToolRegistry:
  | ((params: { userId: string; query: string; projectId?: string; limit: number }) => Array<Record<string, any>>)
  | null = null

// The out-of-process tool sandbox is a host capability now: Electron supplies
// a UtilityToolRuntimeHost (utilityProcess.fork), standalone supplies a
// NodeToolRuntimeHost (child_process.fork). Assigned during startLocalServer.
let toolSandbox: ToolSandboxHost | null = null
let utilityRuntimeAvailable = false

function getToolRuntimeMode(): 'local' | 'utility' {
  const configured = tryGetServerConfig()?.toolRuntime.mode
  if (configured) return configured
  // Legacy env fallback for code paths that run before host configuration.
  return process.env.YGG_TOOLS_RUNTIME?.trim().toLowerCase() === 'utility' ? 'utility' : 'local'
}

function isUtilityRuntimeFallbackDisabled(): boolean {
  const config = tryGetServerConfig()
  if (config) return !config.toolRuntime.allowInProcessFallback
  const rawValue = process.env.DISABLE_TOOL_RUNTIME_FALLBACK?.trim().toLowerCase()
  if (!rawValue) return false
  return rawValue === '1' || rawValue === 'true' || rawValue === 'yes' || rawValue === 'on'
}

// UTILITY_RUNTIME_TOOL_WHITELIST and shouldUseUtilityRuntimeForTool moved to
// server/server/toolSandboxPolicy.ts (imported above).

function shouldUseUtilityRuntimeForCustomTool(toolName: string): boolean {
  if (getToolRuntimeMode() !== 'utility') return false
  if (!utilityRuntimeAvailable) return false
  if (!customToolRegistry.hasCustomTool(toolName)) return false
  return true
}

// Initialize built-in tools registry. The handlers live in the server-owned
// registry module (server/builtinToolRegistry.ts).
function initializeBuiltInToolRegistry() {
  const capabilities = getHostCapabilities()
  registerBuiltInTools(builtInTools, {
    getStatements: () => statements,
    getSearchNotes: () => searchNotesForToolRegistry,
    getSearchTopLevelUserMessages: () => searchTopLevelUserMessagesForToolRegistry,
    browserEngine: capabilities.browserEngine,
  })
  const gated = new Set<string>()
  if (!capabilities.browserEngine) gated.add('browse_web')
  setHostGatedToolNames(gated)
  console.log(`[LocalServer] Initialized ${builtInTools.size} built-in tools`)
}

function registerMcpToolsWithOrchestrator(mcpTools: McpToolDefinition[] = mcpManager.getAllTools()): number {
  for (const mcpTool of mcpTools) {
    const qualifiedName = mcpTool.qualifiedName || mcpTool.name
    toolOrchestrator.registerTool(qualifiedName, async (args, _options) => {
      try {
        const mcpResult = await mcpManager.callTool(qualifiedName, args)
        // A tool-level failure reported BY a reachable MCP server (isError: true) is a
        // legitimate, model-visible result. Only transport failures reject the job.
        return toMcpExecutionResult(mcpResult)
      } catch (error) {
        console.error(`[LocalServer] MCP tool execution error (${qualifiedName}):`, error)
        throw attachChatErrorCode(
          error instanceof Error ? error : new Error(String(error)),
          'mcp_unavailable'
        )
      }
    })
  }
  console.log(`[LocalServer] Registered ${mcpTools.length} MCP tools with orchestrator`)
  return mcpTools.length
}

let mcpToolsListenerBound = false
function bindMcpToolsLifecycleListener(): void {
  if (mcpToolsListenerBound) return
  mcpToolsListenerBound = true

  mcpManager.on('toolsChanged', (event: McpToolsChangedEvent) => {
    registerMcpToolsWithOrchestrator(event.tools)
    console.log(`[LocalServer] MCP tools changed (${event.serverName}); total=${event.tools.length}`)
  })
}

function registerCustomToolsWithOrchestrator(): number {
  const definitions = customToolRegistry.getDefinitions()
  for (const customToolDef of definitions) {
    toolOrchestrator.registerTool(customToolDef.name, async (args, options) => {
      const sandbox = toolSandbox
      if (sandbox && shouldUseUtilityRuntimeForCustomTool(customToolDef.name)) {
        try {
          return await sandbox.executeTool(customToolDef.name, args, {
            signal: options.signal,
            deadlineMs: options.deadlineMs,
            rootPath: options?.rootPath,
            fullAccess: options.fullAccess === true,
            additionalRoots: options.additionalRoots,
            operationMode: options?.operationMode,
            conversationId: options?.conversationId,
            messageId: options?.messageId,
            streamId: options?.streamId,
          })
        } catch (utilityError) {
          if (isUtilityRuntimeFallbackDisabled() || options.signal?.aborted || !canFallbackToLocalExecution(utilityError)) {
            throw utilityError
          }
          console.warn(
            `[LocalServer] Utility runtime failed for orchestrator custom tool ${customToolDef.name}; falling back to local execution:`,
            utilityError
          )
        }
      }

      return customToolRegistry.executeTool(customToolDef.name, args, {
        cwd: options?.rootPath,
        rootPath: options?.rootPath,
        operationMode: options?.operationMode,
        conversationId: options?.conversationId,
        messageId: options?.messageId,
        streamId: options?.streamId,
      })
    })
  }
  console.log(`[LocalServer] Registered ${definitions.length} custom tools with orchestrator`)
  return definitions.length
}

let customToolsListenerBound = false
function bindCustomToolsLifecycleListener(): void {
  if (customToolsListenerBound) return
  customToolsListenerBound = true

  customToolRegistry.on('toolsChanged', (event: CustomToolsChangedEvent) => {
    registerCustomToolsWithOrchestrator()
    console.log(`[LocalServer] Custom tools changed (${event.reason}); total=${event.totalCount}`)

    const sandbox = toolSandbox
    if (!utilityRuntimeAvailable || !sandbox) {
      return
    }

    void sandbox
      .reloadCustomTools(`local:${event.reason}`)
      .then(result => {
        console.log(
          `[LocalServer] Synced custom tools to utility runtime (${event.reason}); total=${
            result.totalCount ?? event.totalCount
          }; durationMs=${result.durationMs ?? 'n/a'}`
        )
      })
      .catch(error => {
        console.warn(
          `[LocalServer] Failed syncing custom tools to utility runtime (${event.reason}); utility runtime may be temporarily stale:`,
          error
        )
      })
  })
}

// Recreated on every startLocalServer call so a stop/start cycle cannot
// double-register routes on a stale Express app.
let app = express()
let server: any = null
let wss: WebSocketServer | null = null
let db: Database.Database | null = null
let statements: any = {}
let currentDbPath: string | null = null

let sqliteVecAvailable = false
let sqliteVecLoadError: string | null = null

const requireCjs = createNodeRequire(import.meta.url)

const sqliteVecLoadCandidates: Array<{ label: string; loader: () => string }> = [
  {
    label: '@sqlite/vec',
    loader: () => {
      const sqliteVecModule = requireCjs('@sqlite/vec') as any
      if (typeof sqliteVecModule?.getLoadablePath === 'function') {
        const loaded = sqliteVecModule.getLoadablePath()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default?.getLoadablePath === 'function') {
        const loaded = sqliteVecModule.default.getLoadablePath()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.path === 'string') return sqliteVecModule.path
      if (typeof sqliteVecModule?.default?.path === 'string') return sqliteVecModule.default.path
      if (typeof sqliteVecModule?.load === 'function') {
        const loaded = sqliteVecModule.load()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default === 'function') {
        const loaded = sqliteVecModule.default()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default?.load === 'function') {
        const loaded = sqliteVecModule.default.load()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule === 'string') return sqliteVecModule
      throw new Error('Module loaded but no extension path export found')
    },
  },
  {
    label: 'sqlite-vec',
    loader: () => {
      const sqliteVecModule = requireCjs('sqlite-vec') as any
      if (typeof sqliteVecModule?.getLoadablePath === 'function') {
        const loaded = sqliteVecModule.getLoadablePath()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default?.getLoadablePath === 'function') {
        const loaded = sqliteVecModule.default.getLoadablePath()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.path === 'string') return sqliteVecModule.path
      if (typeof sqliteVecModule?.default?.path === 'string') return sqliteVecModule.default.path
      if (typeof sqliteVecModule?.load === 'function') {
        const loaded = sqliteVecModule.load()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default === 'function') {
        const loaded = sqliteVecModule.default()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule?.default?.load === 'function') {
        const loaded = sqliteVecModule.default.load()
        if (typeof loaded === 'string') return loaded
      }
      if (typeof sqliteVecModule === 'string') return sqliteVecModule
      throw new Error('Module loaded but no extension path export found')
    },
  },
]

function resolveSqliteExtensionLoadPath(extensionPath: string): string {
  if (typeof extensionPath !== 'string' || extensionPath.trim().length === 0) {
    return extensionPath
  }

  const trimmed = extensionPath.trim()
  const unpackedCandidate = trimmed.replace(/\.asar([\\/])/i, '.asar.unpacked$1')
  if (unpackedCandidate !== trimmed && fs.existsSync(unpackedCandidate)) {
    return unpackedCandidate
  }

  return trimmed
}

function tryEnableSqliteVec(database: Database.Database): { available: boolean; loadedFrom?: string; error?: string } {
  const failureReasons: string[] = []

  for (const candidate of sqliteVecLoadCandidates) {
    try {
      const rawExtensionPath = candidate.loader()
      const extensionPath = resolveSqliteExtensionLoadPath(rawExtensionPath)
      database.loadExtension(extensionPath)
      return { available: true, loadedFrom: candidate.label }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failureReasons.push(`${candidate.label}: ${reason}`)
      console.debug(`[LocalServer] sqlite-vec candidate ${candidate.label} not available: ${reason}`)
    }
  }

  return {
    available: false,
    error:
      failureReasons.length > 0
        ? `sqlite-vec failed to load (${failureReasons.join(' | ')})`
        : 'sqlite-vec extension package not installed or failed to load',
  }
}

/**
 * A single, run-ONCE schema migration. `up` must be IDEMPOTENT (guard ALTERs with a
 * PRAGMA table_info check, use CREATE ... IF NOT EXISTS) so a crash between applying
 * the DDL and stamping user_version is harmless — the next launch re-runs it as a
 * no-op and then stamps. Never edit or reorder a shipped migration; only APPEND a
 * new one with the next integer version.
 */
interface SchemaMigration {
  version: number
  name: string
  up: (database: Database.Database) => void
}

function createHookRunsSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS hook_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      stream_id TEXT,
      event TEXT NOT NULL,
      message_id TEXT,
      label TEXT NOT NULL,
      configured_command TEXT NOT NULL,
      executed_command TEXT,
      source_file TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('personal','project','local_override')),
      execution_mode TEXT NOT NULL CHECK (execution_mode IN ('sync','async')),
      status TEXT NOT NULL CHECK (status IN ('scheduled','running','succeeded','skipped','failed','timed_out')),
      outcome_code TEXT,
      outcome_summary TEXT,
      cwd TEXT,
      started_at TEXT,
      completed_at TEXT,
      duration_ms INTEGER,
      error_summary TEXT,
      stdout_preview TEXT,
      stderr_preview TEXT,
      log_path TEXT,
      log_fallback INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hook_runs_message_created ON hook_runs(message_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_hook_runs_conversation_created ON hook_runs(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_hook_runs_stream_created ON hook_runs(stream_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_hook_runs_active ON hook_runs(status, updated_at) WHERE status IN ('scheduled','running');
  `)
}

const SCHEMA_MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    name: 'subagent_manager_columns',
    up: database => {
      // subagent_runs gained handle / attempt / last_turn_at (+ the handle & tool_call
      // indexes) for the subagent-manager work. Databases created before it lack the
      // columns; add them, then the indexes. Guarded so it is also a safe no-op on a
      // fresh DB whose CREATE TABLE already declared the columns.
      const columns = database.prepare('PRAGMA table_info(subagent_runs)').all() as { name: string }[]
      const hasColumn = (name: string) => columns.some(column => column.name === name)
      if (!hasColumn('handle')) database.exec('ALTER TABLE subagent_runs ADD COLUMN handle TEXT')
      if (!hasColumn('attempt')) database.exec('ALTER TABLE subagent_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0')
      if (!hasColumn('last_turn_at')) database.exec('ALTER TABLE subagent_runs ADD COLUMN last_turn_at DATETIME')
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_tool_call ON subagent_runs(tool_call_id, created_at) WHERE tool_call_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_subagent_runs_handle ON subagent_runs(handle) WHERE handle IS NOT NULL;
      `)
    },
  },
  {
    version: 2,
    name: 'messages_meta_column',
    up: database => {
      // Generic per-message metadata (JSON object). First key: `kind = 'context_injection'`
      // for auto-loaded instruction files (docs/claude_code_context_loading_rules.md §11.3
      // decision 6). Future identifiers go in here as new keys, not as new columns.
      // Guarded: a fresh DB's CREATE TABLE already declares the column.
      const columns = database.prepare('PRAGMA table_info(messages)').all() as { name: string }[]
      if (!columns.some(column => column.name === 'meta')) database.exec('ALTER TABLE messages ADD COLUMN meta TEXT')
    },
  },
  {
    version: 3,
    name: 'hook_runs',
    up: database => {
      createHookRunsSchema(database)
    },
  },
  {
    version: 4,
    name: 'conversation_additional_cwds',
    up: database => {
      // Keep cwd as the default path; additional roots are a JSON array of strings.
      // NULL means no additional roots for conversations written before this feature.
      const columns = database.prepare('PRAGMA table_info(conversations)').all() as { name: string }[]
      if (!columns.some(column => column.name === 'additional_cwds')) {
        database.exec('ALTER TABLE conversations ADD COLUMN additional_cwds TEXT')
      }
    },
  },
  {
    version: 5,
    name: 'search_index_rowid_rebuild',
    up: database => {
      // Boot used to empty and refill both FTS indexes and recreate their triggers on
      // every launch, and the triggers deleted by message_id (a full FTS scan per row).
      // Rebuild both indexes once, keyed by the base-table rowid, sync note_search_docs
      // without resetting note_updated_at for unchanged notes, and install the current
      // trigger generation. From here on boot only runs CREATE ... IF NOT EXISTS.
      // Idempotent and savepoint-wrapped, so a crash before the stamp is harmless.
      rebuildSearchIndexes(database)
    },
  },
  {
    version: 6,
    name: 'subagent_message_metadata',
    up: database => {
      const columns = database.prepare('PRAGMA table_info(subagent_messages)').all() as { name: string }[]
      if (!columns.some(column => column.name === 'meta')) database.exec('ALTER TABLE subagent_messages ADD COLUMN meta TEXT')
    },
  },
  {
    version: 7,
    name: 'message_revisions',
    up: database => installMessageRevisions(database),
  },
  {
    version: 8,
    name: 'client_change_outbox',
    up: database => installClientChangeSchema(database),
  },
  {
    version: 9,
    name: 'operation_receipts',
    up: database => database.exec(OPERATION_RECEIPT_SCHEMA),
  },
  {
    version: 10,
    name: 'decision_receipts',
    up: database => installDecisionReceiptSchema(database),
  },
  {
    version: 11,
    name: 'decision_receipt_kinds',
    up: database => installDecisionReceiptSchema(database),
  },
  {
    version: 12,
    name: 'claude_branch_sessions',
    up: database => database.exec(CLAUDE_SESSION_SCHEMA),
  },  {
    version: 13,
    name: 'heimdall_collapse_groups',
    // Visual-only Heimdall collapse groups per conversation (CREATE ... IF NOT EXISTS).
    up: database => database.exec(HEIMDALL_COLLAPSE_SCHEMA),
  },
  {
    version: 14,
    name: 'transcript_revisions',
    up: database => database.exec(TRANSCRIPT_REVISION_SCHEMA),
  },
  {
    version: 15,
    name: 'chat_message_search',
    up: database => rebuildChatMessageSearch(database),
  },
]

/**
 * Apply pending schema migrations exactly once each, tracked by SQLite's per-database
 * PRAGMA user_version. Migrations are applied in ascending version order; user_version
 * is stamped only AFTER a migration's `up` succeeds (each `up` is idempotent, so a
 * partial/crashed apply is retried harmlessly next launch). A fresh database — whose
 * CREATE TABLE blocks already match the latest schema — still passes through these as
 * no-ops and gets stamped to the latest version, so fresh and migrated installs
 * converge. Throws if a migration fails (surfacing a real schema problem loudly).
 */
function runSchemaMigrations(database: Database.Database): void {
  const currentVersion = Number(database.pragma('user_version', { simple: true })) || 0
  const targetVersion = SCHEMA_MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0)
  if (currentVersion >= targetVersion) return

  for (const migration of SCHEMA_MIGRATIONS) {
    if (migration.version <= currentVersion) continue
    try {
      migration.up(database)
      // Stamp only after the (idempotent) DDL succeeds — never before.
      database.pragma(`user_version = ${migration.version}`)
      console.log(`[LocalServer] Applied schema migration v${migration.version} (${migration.name})`)
    } catch (error) {
      console.error(`[LocalServer] Schema migration v${migration.version} (${migration.name}) failed:`, error)
      throw error
    }
  }
}

// Checkpoint the WAL into the main file and close. Keeps local-sync.db-wal
// small across restarts; a failed checkpoint must not prevent the close.
function closeLocalDatabase() {
  if (!db) return
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch (error) {
    console.warn('[LocalServer] WAL checkpoint on close failed:', error)
  }
  db.close()
  db = null
}

// Initialize database at specified path
function initializeLocalDatabase(dbPath: string) {
  currentDbPath = dbPath

  // Ensure directory exists
  const dbDir = path.dirname(dbPath)
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true })
  }

  // DEV MODE: Delete old database if it exists to force schema recreation
  // Remove this in production and add proper migrations
  // if (fs.existsSync(dbPath)) {
  //   console.log('[LocalServer] DEV MODE: Deleting old database to recreate with new schema')
  //   fs.unlinkSync(dbPath)
  // }

  db = new Database(dbPath)
  // WAL + synchronous=NORMAL: one append per commit instead of two fsyncs, and
  // readers (analytics worker) no longer block the single writer. journal_mode
  // persists in the file header; synchronous is per connection, so set it on
  // every open. WAL is unavailable on network file systems, so log the fallback.
  const journalMode = db.pragma('journal_mode = WAL', { simple: true })
  if (journalMode !== 'wal') {
    console.warn(`[LocalServer] WAL unavailable, journal_mode=${String(journalMode)}`)
  }
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')

  const sqliteVecStatus = tryEnableSqliteVec(db)
  sqliteVecAvailable = sqliteVecStatus.available
  sqliteVecLoadError = sqliteVecStatus.available ? null : sqliteVecStatus.error || 'unknown error'
  if (sqliteVecAvailable) {
    console.log(`[LocalServer] sqlite-vec enabled (${sqliteVecStatus.loadedFrom || 'unknown loader'})`)
  } else {
    console.warn(`[LocalServer] sqlite-vec unavailable: ${sqliteVecLoadError}`)
  }

  // Create tables (minimal schema for sync operations)
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      user_id TEXT,
      context TEXT,
      system_prompt TEXT,
      cwd TEXT,
      storage_mode TEXT NOT NULL CHECK (storage_mode IN ('cloud','local')) DEFAULT 'cloud',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      user_id TEXT NOT NULL,
      title TEXT,
      model_name TEXT DEFAULT 'unknown',
      system_prompt TEXT,
      conversation_context TEXT,
      research_note TEXT,
      cwd TEXT,
      additional_cwds TEXT,
      storage_mode TEXT NOT NULL CHECK (storage_mode IN ('cloud','local')) DEFAULT 'cloud',
      favorite INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `)

  // Ensure project cwd column exists for older DBs
  try {
    const columns = db.prepare(`PRAGMA table_info(projects)`).all() as { name: string }[]
    const columnNames = new Set(columns.map(col => col.name))
    if (!columnNames.has('cwd')) {
      db.exec(`ALTER TABLE projects ADD COLUMN cwd TEXT`)
    }
  } catch (error) {
    console.warn('[LocalServer] Failed to migrate projects table:', error)
  }

  // Ensure favorite column exists for older DBs
  try {
    const columns = db.prepare(`PRAGMA table_info(conversations)`).all() as { name: string }[]
    const columnNames = new Set(columns.map(col => col.name))
    if (!columnNames.has('favorite')) {
      db.exec(`ALTER TABLE conversations ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0`)
    }
  } catch (error) {
    console.warn('[LocalServer] Failed to migrate conversations table:', error)
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_conversations_user_favorite ON conversations(user_id, favorite);
    CREATE INDEX IF NOT EXISTS idx_conversations_user_title ON conversations(user_id, title);
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS lineages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      parent_lineage_id TEXT,
      forked_from_message_id TEXT,
      root_message_id TEXT,
      head_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','archived')),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_lineage_id) REFERENCES lineages(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS fork_operations (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      source_lineage_id TEXT,
      target_lineage_id TEXT NOT NULL,
      source_message_id TEXT,
      materialized_message_id TEXT,
      operation TEXT NOT NULL DEFAULT 'fork',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','materialized','error')),
      metadata_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (source_lineage_id) REFERENCES lineages(id) ON DELETE SET NULL,
      FOREIGN KEY (target_lineage_id) REFERENCES lineages(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_lineages_conversation_updated ON lineages(conversation_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_lineages_parent ON lineages(parent_lineage_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_lineages_head_message ON lineages(head_message_id) WHERE head_message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_fork_operations_conversation_created ON fork_operations(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_fork_operations_target_status ON fork_operations(target_lineage_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_fork_operations_source_message ON fork_operations(source_message_id) WHERE source_message_id IS NOT NULL;
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0,
      conversation_id TEXT NOT NULL,
      parent_id TEXT,
      lineage_id TEXT,
      children_ids TEXT DEFAULT '[]',
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'ex_agent', 'tool')),
      content TEXT NOT NULL,
      plain_text_content TEXT,
      thinking_block TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      model_name TEXT DEFAULT 'unknown',
      note TEXT,
      note_color TEXT,
      ex_agent_session_id TEXT,
      ex_agent_type TEXT,
      content_blocks TEXT,
      meta TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES messages(id) ON DELETE CASCADE
    )
  `)

  // Ensure note_color column exists for older DBs
  try {
    const messageColumns = db.prepare(`PRAGMA table_info(messages)`).all() as { name: string }[]
    const messageColumnNames = new Set(messageColumns.map(col => col.name))
    if (!messageColumnNames.has('note_color')) {
      db.exec(`ALTER TABLE messages ADD COLUMN note_color TEXT`)
    }
  } catch (error) {
    console.warn('[LocalServer] Failed to migrate messages table:', error)
  }

  createHookRunsSchema(db)

  db.exec(`
    CREATE TABLE IF NOT EXISTS streaming_runs (
      stream_id TEXT PRIMARY KEY,
      conversation_id TEXT,
      lineage_id TEXT,
      parent_message_id TEXT,
      user_message_id TEXT,
      assistant_message_id TEXT,
      final_message_id TEXT,
      stream_type TEXT NOT NULL DEFAULT 'primary' CHECK (stream_type IN ('primary','branch','tool','subagent')),
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','aborted','error')),
      end_reason TEXT CHECK (end_reason IN ('completed','aborted','error','pruned','unknown') OR end_reason IS NULL),
      provider TEXT,
      model_name TEXT,
      operation TEXT,
      source TEXT NOT NULL DEFAULT 'renderer' CHECK (source IN ('renderer','headless','subagent','tool','unknown')),
      root_message_id TEXT,
      origin_message_id TEXT,
      parent_stream_id TEXT,
      tool_call_id TEXT,
      error TEXT,
      metadata_json TEXT,
      started_at DATETIME NOT NULL,
      ended_at DATETIME,
      duration_ms INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_streaming_runs_conversation_started ON streaming_runs(conversation_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_streaming_runs_status_started ON streaming_runs(status, started_at);
    CREATE INDEX IF NOT EXISTS idx_streaming_runs_parent_stream ON streaming_runs(parent_stream_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_streaming_runs_final_message ON streaming_runs(final_message_id);
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_invocations (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      lineage_id TEXT NOT NULL,
      run_id TEXT,
      parent_tool_invocation_id TEXT,
      tool_call_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed','aborted')),
      started_at DATETIME NOT NULL,
      ended_at DATETIME,
      duration_ms INTEGER,
      error TEXT,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (lineage_id) REFERENCES lineages(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_tool_invocation_id) REFERENCES tool_invocations(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tool_invocations_lineage_started ON tool_invocations(lineage_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_tool_invocations_run_started ON tool_invocations(run_id, started_at) WHERE run_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tool_invocations_parent ON tool_invocations(parent_tool_invocation_id, started_at) WHERE parent_tool_invocation_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tool_invocations_status ON tool_invocations(status, started_at);
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      lineage_id TEXT,
      parent_message_id TEXT NOT NULL,
      tool_call_id TEXT,
      prompt TEXT NOT NULL,
      provider TEXT,
      model_name TEXT,
      system_prompt TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      final_response TEXT,
      error TEXT,
      turns_used INTEGER DEFAULT 0,
      tool_calls_used INTEGER DEFAULT 0,
      handle TEXT,
      attempt INTEGER NOT NULL DEFAULT 0,
      last_turn_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS subagent_messages (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
      content TEXT NOT NULL DEFAULT '',
      thinking_block TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      content_blocks TEXT,
      meta TEXT,
      sequence INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (run_id) REFERENCES subagent_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_message_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_conversation ON subagent_runs(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_subagent_messages_run_seq ON subagent_messages(run_id, sequence);
  `)
  // NOTE: the tool_call and handle indexes are created in the idempotent migration
  // block below (after the handle column is guaranteed to exist). They MUST NOT be
  // created here: on a pre-existing subagent_runs table the CREATE TABLE above is a
  // no-op, so this unconditional block would reference the not-yet-added `handle`
  // column and crash initializeLocalDatabase with "no such column: handle".

  // Idempotent migration for databases created by the previous inline schema.
  try {
    for (const tableName of ['messages', 'streaming_runs', 'subagent_runs']) {
      const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[]
      if (!columns.some(column => column.name === 'lineage_id')) {
        db.exec(`ALTER TABLE ${tableName} ADD COLUMN lineage_id TEXT`)
      }
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_lineage_created ON messages(lineage_id, created_at) WHERE lineage_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_streaming_runs_lineage_started ON streaming_runs(lineage_id, started_at) WHERE lineage_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_streaming_runs_lineage_status ON streaming_runs(lineage_id, status);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_lineage_created ON subagent_runs(lineage_id, created_at) WHERE lineage_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_lineage_status ON subagent_runs(lineage_id, status);
    `)
  } catch (error) {
    console.warn('[LocalServer] Failed to migrate content lineage columns:', error)
  }

  // Versioned, run-ONCE schema migrations (tracked by PRAGMA user_version). Runs
  // AFTER the CREATE TABLE ... blocks above so every table exists, and BEFORE the
  // prepared statements below (which reference the migrated columns). See
  // runSchemaMigrations / SCHEMA_MIGRATIONS for the ordered list.
  db.exec(CLIENT_CHANGE_SCHEMA)
  db.exec(OPERATION_RECEIPT_SCHEMA)
  db.exec(DECISION_RECEIPT_SCHEMA)
  db.exec(CLAUDE_SESSION_SCHEMA)
  db.exec(HEIMDALL_COLLAPSE_SCHEMA)
  db.exec(TRANSCRIPT_REVISION_SCHEMA)
  runSchemaMigrations(db)

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('image')),
      mime_type TEXT NOT NULL,
      storage TEXT NOT NULL CHECK (storage IN ('file','url')) DEFAULT 'file',
      url TEXT,
      file_path TEXT,
      width INTEGER,
      height INTEGER,
      size_bytes INTEGER,
      sha256 TEXT UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    )
  `)

  try {
    const attachmentColumns = db.prepare(`PRAGMA table_info(message_attachments)`).all() as { name: string }[]
    const attachmentColumnNames = new Set(attachmentColumns.map(col => col.name))
    if (!attachmentColumnNames.has('short_id')) {
      db.exec(`ALTER TABLE message_attachments ADD COLUMN short_id TEXT`)
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_message_attachments_short_id ON message_attachments(short_id) WHERE short_id IS NOT NULL`)
  } catch (error) {
    console.warn('[LocalServer] Failed to migrate message_attachments table:', error)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_attachment_links (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      attachment_id TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
      FOREIGN KEY (attachment_id) REFERENCES message_attachments(id) ON DELETE CASCADE,
      UNIQUE(message_id, attachment_id)
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_cost (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      approx_cost REAL DEFAULT 0.0,
      api_credit_cost REAL DEFAULT 0.0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    )
  `)

  initializeToolsSchema(db)

  // Create indexes
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_user_id ON conversations(user_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_user_storage_project_updated ON conversations(user_id, storage_mode, project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_parent_id ON messages(parent_id);
    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_top_user_by_conv_created
      ON messages(conversation_id, created_at)
      WHERE parent_id IS NULL AND role = 'user';
  `)

  // Full-text index for top-level user message search (best effort). Create-only:
  // migration v5 backfilled the rows and the triggers keep them current.
  let topLevelMessageFtsAvailable = false
  try {
    db.exec(TOP_LEVEL_USER_MESSAGE_SEARCH_SCHEMA_SQL)
    topLevelMessageFtsAvailable = true
  } catch (ftsError) {
    console.warn(
      '[LocalServer] FTS5 unavailable for top-level message search. Falling back to fuzzy-only search.',
      ftsError
    )
  }

  if (topLevelMessageFtsAvailable) {
    console.log('[LocalServer] Top-level message FTS index ready')
  }

  // Sidebar full-history search; v15 backfills existing rows once.
  db.exec(CHAT_MESSAGE_SEARCH_SCHEMA_SQL)

  // Note search docs + FTS index for per-message notes (best effort). Create-only, same
  // as above; see server/searchIndexSchema.ts and MIGRATIONS.md (v5).
  let noteSearchFtsAvailable = false
  try {
    db.exec(NOTE_SEARCH_TABLES_SQL)

    try {
      const vectorConfigColumns = db.prepare(`PRAGMA table_info(note_search_vector_config)`).all() as { name: string }[]
      const vectorConfigColumnNames = new Set(vectorConfigColumns.map(col => col.name))
      if (!vectorConfigColumnNames.has('embedding_model')) {
        db.exec(`ALTER TABLE note_search_vector_config ADD COLUMN embedding_model TEXT`)
      }
      if (!vectorConfigColumnNames.has('embedding_dimensions')) {
        db.exec(`ALTER TABLE note_search_vector_config ADD COLUMN embedding_dimensions INTEGER`)
      }
      if (!vectorConfigColumnNames.has('vector_table_name')) {
        db.exec(`ALTER TABLE note_search_vector_config ADD COLUMN vector_table_name TEXT`)
      }
      if (!vectorConfigColumnNames.has('updated_at')) {
        db.exec(`ALTER TABLE note_search_vector_config ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`)
      }
    } catch (vectorConfigMigrationError) {
      console.warn('[LocalServer] Failed to migrate note_search_vector_config table:', vectorConfigMigrationError)
    }

    if (sqliteVecAvailable) {
      const configuredDimensionsRow = db.prepare(
        `SELECT embedding_dimensions, vector_table_name FROM note_search_vector_config WHERE id = 1`
      ).get() as { embedding_dimensions?: number | null; vector_table_name?: string | null } | undefined
      const configuredDimensions = Number(configuredDimensionsRow?.embedding_dimensions || 0)
      const vectorTableName =
        typeof configuredDimensionsRow?.vector_table_name === 'string' && configuredDimensionsRow.vector_table_name.trim().length > 0
          ? configuredDimensionsRow.vector_table_name.trim()
          : 'note_search_vec'

      if (configuredDimensions > 0) {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS ${vectorTableName} USING vec0(
            message_id TEXT PRIMARY KEY,
            embedding float[${configuredDimensions}],
            user_id TEXT partition key,
            project_id TEXT,
            storage_mode TEXT,
            conversation_id TEXT,
            note_updated_at TEXT
          );
        `)
      }
    }

    db.exec(NOTE_SEARCH_FTS_SQL)

    noteSearchFtsAvailable = true
  } catch (noteSearchError) {
    console.warn(
      '[LocalServer] Note search schema/FTS unavailable. Falling back to basic note search.',
      noteSearchError
    )
  }

  if (noteSearchFtsAvailable) {
    console.log('[LocalServer] Note search FTS index ready')
  }

  // Triggers to maintain children_ids integrity
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_children_insert AFTER INSERT ON messages
    WHEN NEW.parent_id IS NOT NULL
    BEGIN
      UPDATE messages
      SET children_ids = (
        SELECT CASE
          WHEN children_ids = '[]' OR children_ids = '' THEN '["' || NEW.id || '"]'
          ELSE SUBSTR(children_ids, 1, LENGTH(children_ids)-1) || ',"' || NEW.id || '"]'
        END
        FROM messages WHERE id = NEW.parent_id
      )
      WHERE id = NEW.parent_id;
    END;
  `)

  // Update statements
  statements = {
    // Content lineages (separate from execution/stream runs)
    insertLineage: db.prepare(`
      INSERT INTO lineages (
        id, conversation_id, parent_lineage_id, forked_from_message_id,
        root_message_id, head_message_id, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getLineageById: db.prepare('SELECT * FROM lineages WHERE id = ?'),
    listLineagesByConversation: db.prepare(
      'SELECT * FROM lineages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC'
    ),
    resolveLineageByMessage: db.prepare(`
      SELECT l.* FROM messages m INNER JOIN lineages l ON l.id = m.lineage_id WHERE m.id = ?
    `),
    resolveAncestorLineageByMessage: db.prepare(`
      WITH RECURSIVE ancestors(id, parent_id, lineage_id, depth) AS (
        SELECT id, parent_id, lineage_id, 0 FROM messages WHERE id = ?
        UNION ALL
        SELECT m.id, m.parent_id, m.lineage_id, ancestors.depth + 1
        FROM messages m INNER JOIN ancestors ON m.id = ancestors.parent_id
        WHERE ancestors.depth < 10000
      )
      SELECT l.* FROM ancestors INNER JOIN lineages l ON l.id = ancestors.lineage_id
      WHERE ancestors.lineage_id IS NOT NULL ORDER BY ancestors.depth ASC LIMIT 1
    `),
    attachMessageToLineage: db.prepare(`
      UPDATE messages SET lineage_id = ?
      WHERE id = ?
        AND conversation_id = (SELECT conversation_id FROM lineages WHERE id = ?)
        AND (lineage_id IS NULL OR lineage_id = ?)
    `),
    advanceLineage: db.prepare(`
      UPDATE lineages SET root_message_id = COALESCE(root_message_id, ?), head_message_id = ?,
        status = ?, updated_at = ? WHERE id = ?
    `),
    insertForkOperation: db.prepare(`
      INSERT INTO fork_operations (
        id, conversation_id, source_lineage_id, target_lineage_id, source_message_id,
        materialized_message_id, operation, status, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getForkOperationById: db.prepare('SELECT * FROM fork_operations WHERE id = ?'),
    materializeForkOperation: db.prepare(`
      UPDATE fork_operations SET materialized_message_id = ?, status = 'materialized', updated_at = ?
      WHERE id = ? AND status = 'pending'
    `),
    attachStreamingRunToLineage: db.prepare('UPDATE streaming_runs SET lineage_id = ? WHERE stream_id = ?'),
    attachSubagentRunToLineage: db.prepare('UPDATE subagent_runs SET lineage_id = ? WHERE id = ?'),
    // Latest subagent stream for a tool call — the streamId the transcript viewer
    // subscribes to for live progress (a resume mints a newer row, so DESC LIMIT 1
    // always resolves the current attempt).
    getLatestSubagentStreamIdByToolCall: db.prepare(
      "SELECT stream_id FROM streaming_runs WHERE tool_call_id = ? AND stream_type = 'subagent' ORDER BY started_at DESC LIMIT 1"
    ),

    // Metadata-only execution ownership under stable content lineage.
    insertToolInvocation: db.prepare(`
      INSERT INTO tool_invocations (
        id, conversation_id, lineage_id, run_id, parent_tool_invocation_id,
        tool_call_id, assistant_message_id, tool_name, status, started_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
    `),
    finishToolInvocation: db.prepare(`
      UPDATE tool_invocations SET status = ?, ended_at = ?, duration_ms = ?, error = ?, updated_at = ?
      WHERE id = ? AND status = 'running'
    `),
    getToolInvocationById: db.prepare('SELECT * FROM tool_invocations WHERE id = ?'),
    listToolInvocationsByLineage: db.prepare(
      'SELECT * FROM tool_invocations WHERE lineage_id = ? ORDER BY started_at ASC, id ASC'
    ),

    // Users
    upsertUser: db.prepare(`
        INSERT INTO users (id, username, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET username = excluded.username
      `),

    // Projects
    upsertProject: db.prepare(`
        INSERT INTO projects (id, name, user_id, context, system_prompt, cwd, storage_mode, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          context = excluded.context,
          system_prompt = excluded.system_prompt,
          cwd = excluded.cwd,
          storage_mode = excluded.storage_mode,
          updated_at = excluded.updated_at
      `),
    deleteProject: db.prepare('DELETE FROM projects WHERE id = ?'),
    getProjectById: db.prepare('SELECT * FROM projects WHERE id = ?'),
    getLocalProjects: db.prepare(
      "SELECT * FROM projects WHERE user_id = ? AND storage_mode = 'local' ORDER BY updated_at DESC"
    ),

    // Conversations
    upsertConversation: db.prepare(`
        INSERT INTO conversations (id, project_id, user_id, title, model_name, system_prompt, conversation_context, research_note, cwd, storage_mode, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          model_name = excluded.model_name,
          system_prompt = excluded.system_prompt,
          conversation_context = excluded.conversation_context,
          research_note = excluded.research_note,
          cwd = excluded.cwd,
          storage_mode = excluded.storage_mode,
          updated_at = excluded.updated_at
      `),
    deleteConversation: db.prepare('DELETE FROM conversations WHERE id = ?'),
    getConversationById: db.prepare('SELECT * FROM conversations WHERE id = ?'),
    getAllConversations: db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC'),
    getToolConversationsPage: db.prepare(`
      SELECT id, title, created_at, updated_at FROM conversations
      WHERE (@userId IS NULL OR user_id = @userId)
        AND (@projectId IS NULL OR project_id = @projectId)
        AND (@updatedAfter IS NULL OR julianday(updated_at) >= julianday(@updatedAfter))
        AND (@updatedBefore IS NULL OR julianday(updated_at) < julianday(@updatedBefore))
        AND (@query IS NULL OR title LIKE @query COLLATE NOCASE
          OR replace(replace(replace(lower(title), ' ', ''), '-', ''), '_', '') LIKE @normalizedQuery)
      ORDER BY updated_at DESC, id ASC LIMIT @limit OFFSET @skip
    `),
    countToolTopLevelUserMessages: db.prepare(`SELECT COUNT(*) AS count FROM (${TOP_LEVEL_USER_MESSAGES_SQL})`),
    getLocalConversations: db.prepare(
      "SELECT * FROM conversations WHERE user_id = ? AND storage_mode = 'local' ORDER BY updated_at DESC"
    ),
    getLocalConversationsPaginated: db.prepare(
      "SELECT * FROM conversations WHERE user_id = ? AND storage_mode = 'local' ORDER BY updated_at DESC LIMIT ? OFFSET ?"
    ),
    getLocalConversationsByUserAndProject: db.prepare(
      "SELECT * FROM conversations WHERE user_id = ? AND project_id = ? AND storage_mode = 'local' ORDER BY updated_at DESC"
    ),
    getLocalConversationsByUserAndProjectPaginated: db.prepare(
      "SELECT * FROM conversations WHERE user_id = ? AND project_id = ? AND storage_mode = 'local' ORDER BY updated_at DESC LIMIT ? OFFSET ?"
    ),
    getFavoriteConversations: db.prepare(
      'SELECT * FROM conversations WHERE user_id = ? AND favorite = 1 ORDER BY updated_at DESC'
    ),
    getFavoriteConversationsLimited: db.prepare(
      'SELECT * FROM conversations WHERE user_id = ? AND favorite = 1 ORDER BY updated_at DESC LIMIT ?'
    ),
    searchConversationsByTitle: db.prepare(
      `SELECT * FROM conversations
       WHERE user_id = ?
         AND (
           COALESCE(title, '') LIKE ? COLLATE NOCASE
           OR REPLACE(REPLACE(REPLACE(COALESCE(title, ''), ' ', ''), '-', ''), '_', '') LIKE ? COLLATE NOCASE
         )
       ORDER BY updated_at DESC
       LIMIT ?`
    ),
    searchConversationsByTitleInProject: db.prepare(
      `SELECT * FROM conversations
       WHERE user_id = ?
         AND project_id = ?
         AND (
           COALESCE(title, '') LIKE ? COLLATE NOCASE
           OR REPLACE(REPLACE(REPLACE(COALESCE(title, ''), ' ', ''), '-', ''), '_', '') LIKE ? COLLATE NOCASE
         )
       ORDER BY updated_at DESC
       LIMIT ?`
    ),
    updateConversationResearchNote: db.prepare(
      'UPDATE conversations SET research_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
    ),
    updateConversationCwd: db.prepare('UPDATE conversations SET cwd = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'),
    updateConversationTitle: db.prepare(
      'UPDATE conversations SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
    ),
    updateConversationProjectId: db.prepare(
      'UPDATE conversations SET project_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
    ),
    updateConversationFavorite: db.prepare('UPDATE conversations SET favorite = ? WHERE id = ?'),

    // Messages
    upsertMessage: db.prepare(`
        INSERT INTO messages (id, conversation_id, parent_id, children_ids, role, content, plain_text_content, thinking_block, tool_calls, tool_call_id, model_name, note, note_color, ex_agent_session_id, ex_agent_type, content_blocks, created_at, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          plain_text_content = excluded.plain_text_content,
          thinking_block = excluded.thinking_block,
          tool_calls = excluded.tool_calls,
          tool_call_id = excluded.tool_call_id,
          note = excluded.note,
          note_color = excluded.note_color,
          content_blocks = excluded.content_blocks,
          meta = COALESCE(excluded.meta, messages.meta)
      `),
    deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
    getMessageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
    getMessagesByConversationId: db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC'),
    // Hook lineage walks follow parent_id: no payload columns, no sort.
    getMessageLineageByConversationId: db.prepare('SELECT id, parent_id FROM messages WHERE conversation_id = ?'),
    getTopLevelUserMessagesByConversationId: db.prepare(TOP_LEVEL_USER_MESSAGES_SQL),
    getTopLevelPreviewMessagesByConversationId: db.prepare(TOP_LEVEL_PREVIEW_MESSAGES_SQL),
    getLastMessageByConversationId: db.prepare(
      'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1'
    ),

    // Streaming run lifecycle tracking
    upsertStreamingRun: db.prepare(`
        INSERT INTO streaming_runs (
          stream_id, conversation_id, parent_message_id, user_message_id, assistant_message_id,
          final_message_id, stream_type, status, end_reason, provider, model_name, operation,
          source, root_message_id, origin_message_id, parent_stream_id, tool_call_id, error,
          metadata_json, started_at, ended_at, duration_ms, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(stream_id) DO UPDATE SET
          conversation_id = COALESCE(excluded.conversation_id, streaming_runs.conversation_id),
          parent_message_id = COALESCE(excluded.parent_message_id, streaming_runs.parent_message_id),
          user_message_id = COALESCE(excluded.user_message_id, streaming_runs.user_message_id),
          assistant_message_id = COALESCE(excluded.assistant_message_id, streaming_runs.assistant_message_id),
          final_message_id = COALESCE(excluded.final_message_id, streaming_runs.final_message_id),
          stream_type = excluded.stream_type,
          status = excluded.status,
          end_reason = COALESCE(excluded.end_reason, streaming_runs.end_reason),
          provider = COALESCE(excluded.provider, streaming_runs.provider),
          model_name = COALESCE(excluded.model_name, streaming_runs.model_name),
          operation = COALESCE(excluded.operation, streaming_runs.operation),
          source = excluded.source,
          root_message_id = COALESCE(excluded.root_message_id, streaming_runs.root_message_id),
          origin_message_id = COALESCE(excluded.origin_message_id, streaming_runs.origin_message_id),
          parent_stream_id = COALESCE(excluded.parent_stream_id, streaming_runs.parent_stream_id),
          tool_call_id = COALESCE(excluded.tool_call_id, streaming_runs.tool_call_id),
          error = COALESCE(excluded.error, streaming_runs.error),
          metadata_json = COALESCE(excluded.metadata_json, streaming_runs.metadata_json),
          ended_at = COALESCE(excluded.ended_at, streaming_runs.ended_at),
          duration_ms = COALESCE(excluded.duration_ms, streaming_runs.duration_ms),
          updated_at = excluded.updated_at
      `),
    updateStreamingRun: db.prepare(`
        UPDATE streaming_runs
        SET status = COALESCE(?, status),
            end_reason = COALESCE(?, end_reason),
            assistant_message_id = COALESCE(?, assistant_message_id),
            final_message_id = COALESCE(?, final_message_id),
            user_message_id = COALESCE(?, user_message_id),
            error = ?,
            metadata_json = COALESCE(?, metadata_json),
            ended_at = COALESCE(?, ended_at),
            duration_ms = COALESCE(?, duration_ms),
            updated_at = ?
        WHERE stream_id = ?
      `),
    claimStreamingRun: db.prepare(`UPDATE streaming_runs SET status = 'running', source = 'headless',
      started_at = ?, ended_at = NULL, duration_ms = NULL, end_reason = NULL, error = NULL,
      assistant_message_id = NULL, final_message_id = NULL WHERE stream_id = ? AND source = 'renderer'`),
    getToolCountsByConversation: db.prepare(`SELECT i.run_id, COUNT(*) AS count FROM tool_invocations i
      JOIN streaming_runs r ON r.stream_id = i.run_id WHERE r.conversation_id = ? GROUP BY i.run_id`),
    getStreamingRunById: db.prepare('SELECT * FROM streaming_runs WHERE stream_id = ?'),
    getStreamingRunsByConversationId: db.prepare(
      'SELECT * FROM streaming_runs WHERE conversation_id = ? ORDER BY started_at ASC'
    ),
    getActiveStreamingRuns: db.prepare("SELECT * FROM streaming_runs WHERE status = 'running' ORDER BY started_at ASC"),

    // Subagent runs/transcripts
    upsertSubagentRun: db.prepare(`
        INSERT INTO subagent_runs (id, conversation_id, parent_message_id, tool_call_id, prompt, provider, model_name, system_prompt, status, final_response, error, turns_used, tool_calls_used, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          final_response = excluded.final_response,
          error = excluded.error,
          turns_used = excluded.turns_used,
          tool_calls_used = excluded.tool_calls_used,
          updated_at = excluded.updated_at
      `),
    updateSubagentRun: db.prepare(`
        UPDATE subagent_runs
        SET status = COALESCE(?, status),
            final_response = COALESCE(?, final_response),
            error = ?,
            turns_used = COALESCE(?, turns_used),
            tool_calls_used = COALESCE(?, tool_calls_used),
            updated_at = ?
        WHERE id = ?
      `),
    updateSubagentMessageMetadata: db.prepare('UPDATE subagent_messages SET meta = ? WHERE id = ? AND run_id = ?'),
    finaliseSubagentCompaction: db.prepare('UPDATE subagent_messages SET content = ?, content_blocks = ?, meta = ? WHERE id = ? AND run_id = ?'),
    insertSubagentMessage: db.prepare(`
        INSERT INTO subagent_messages (id, run_id, role, content, thinking_block, tool_calls, tool_call_id, content_blocks, sequence, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          thinking_block = excluded.thinking_block,
          tool_calls = excluded.tool_calls,
          tool_call_id = excluded.tool_call_id,
          content_blocks = excluded.content_blocks
      `),
    getSubagentRunsByConversationId: db.prepare(
      'SELECT * FROM subagent_runs WHERE conversation_id = ? ORDER BY created_at ASC'
    ),
    // The composer refreshes this while work is live. Never load transcripts or full prompt/result bodies here.
    getBranchSubagentSummaries: db.prepare(`
      SELECT id, conversation_id, lineage_id, parent_message_id, tool_call_id, substr(prompt, 1, 240) AS prompt,
             provider, model_name, NULL AS system_prompt, status, NULL AS final_response, substr(error, 1, 240) AS error,
             turns_used, tool_calls_used, handle, attempt, last_turn_at, created_at, updated_at
      FROM subagent_runs WHERE conversation_id = ? AND lineage_id = ? ORDER BY created_at ASC, id ASC
    `),
    getSubagentRunsByParentMessageId: db.prepare(
      'SELECT * FROM subagent_runs WHERE parent_message_id = ? ORDER BY created_at ASC'
    ),
    getSubagentRunById: db.prepare('SELECT * FROM subagent_runs WHERE id = ?'),
    getSubagentRunByHandle: db.prepare('SELECT * FROM subagent_runs WHERE handle = ?'),
    getSubagentRunsByToolCallId: db.prepare(
      'SELECT * FROM subagent_runs WHERE tool_call_id = ? ORDER BY created_at ASC'
    ),
    getSubagentRunsByLineageId: db.prepare(
      'SELECT * FROM subagent_runs WHERE lineage_id = ? ORDER BY created_at ASC'
    ),
    getSubagentRunsByLineageAndStatus: db.prepare(
      'SELECT * FROM subagent_runs WHERE lineage_id = ? AND status = ? ORDER BY created_at ASC'
    ),
    attachSubagentRunHandle: db.prepare('UPDATE subagent_runs SET handle = ? WHERE id = ?'),
    reopenSubagentRun: db.prepare(`
        UPDATE subagent_runs
        SET status = 'running', error = NULL, attempt = attempt + 1, updated_at = ?
        WHERE id = ? AND status IN ('error', 'aborted')
      `),
    getRunningSubagentRuns: db.prepare("SELECT * FROM subagent_runs WHERE status = 'running' ORDER BY created_at ASC"),
    getSubagentMessagesByRunId: db.prepare(
      'SELECT * FROM subagent_messages WHERE run_id = ? ORDER BY sequence ASC, created_at ASC'
    ),
    getNextSubagentMessageSequence: db.prepare(
      'SELECT COALESCE(MAX(sequence), -1) + 1 AS nextSequence FROM subagent_messages WHERE run_id = ?'
    ),

    // Attachments
    upsertAttachment: db.prepare(`
        INSERT INTO message_attachments (id, message_id, kind, mime_type, storage, url, file_path, width, height, size_bytes, sha256, created_at, short_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          url = excluded.url,
          file_path = excluded.file_path,
          short_id = COALESCE(excluded.short_id, message_attachments.short_id)
      `),
    linkAttachment: db.prepare(`
        INSERT OR IGNORE INTO message_attachment_links (id, message_id, attachment_id, created_at)
        VALUES (?, ?, ?, ?)
      `),
    getAttachmentsByMessageId: db.prepare(`
        SELECT ma.*
        FROM message_attachment_links mal
        JOIN message_attachments ma ON ma.id = mal.attachment_id
        WHERE mal.message_id = ?
        ORDER BY ma.created_at ASC
      `),
    getAttachmentById: db.prepare('SELECT * FROM message_attachments WHERE id = ?'),
    getAttachmentBySha256: db.prepare('SELECT * FROM message_attachments WHERE sha256 = ?'),
    getAttachmentByShortId: db.prepare('SELECT * FROM message_attachments WHERE short_id = ?'),

    // Provider Cost
    upsertProviderCost: db.prepare(`
        INSERT INTO provider_cost (id, user_id, message_id, prompt_tokens, completion_tokens, reasoning_tokens, approx_cost, api_credit_cost, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          prompt_tokens = excluded.prompt_tokens,
          completion_tokens = excluded.completion_tokens,
          reasoning_tokens = excluded.reasoning_tokens,
          approx_cost = excluded.approx_cost,
          api_credit_cost = excluded.api_credit_cost
      `),

    // Message updates (for local editing)
    updateMessage: db.prepare('UPDATE messages SET content = ?, note = ?, note_color = ?, content_blocks = ? WHERE id = ?'),
  }

  Object.assign(statements, createToolsStatements(db))
  pruneOldTools(statements)
}



interface ConnectedClient {
  ws: WebSocket
  type: 'extension' | 'frontend'
  id: string
  workspaceName: string | null
  rootPath: string | null
  lastHeartbeat: number
  connectedAt: number
}

const clients = new Set<ConnectedClient>()

// Track extension metadata separately for efficient extension list management
const extensionsMap = new Map<
  string,
  {
    clientId: string
    workspaceName: string | null
    rootPath: string | null
    lastHeartbeat: number
    connectedAt: number
  }
>()

function upsertExtensionMetadata(
  clientId: string,
  data: Partial<{ workspaceName: string | null; rootPath: string | null }>
) {
  const now = Date.now()
  const existing = extensionsMap.get(clientId)
  extensionsMap.set(clientId, {
    clientId,
    workspaceName: data.workspaceName ?? existing?.workspaceName ?? null,
    rootPath: data.rootPath ?? existing?.rootPath ?? null,
    lastHeartbeat: now,
    connectedAt: existing?.connectedAt ?? now,
  })
}

// Broadcast the current extensions overview to all frontend clients
function broadcastExtensionsOverview() {
  const extensionsList = Array.from(extensionsMap.values()).map(ext => ({
    id: ext.clientId,
    workspaceName: ext.workspaceName,
    rootPath: ext.rootPath,
    lastHeartbeat: ext.lastHeartbeat,
    connectedAt: ext.connectedAt,
    isConnected: true,
  }))

  const message = JSON.stringify({
    type: 'extensions_overview',
    data: {
      extensions: extensionsList,
      totalExtensions: extensionsList.length,
      timestamp: new Date().toISOString(),
    },
  })

  clients.forEach(c => {
    if (c.type === 'frontend' && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(message)
    }
  })
}

function initializeWebSocketServer(serverInstance: any) {
  // console.log('[LocalServer] Initializing WebSocket Server on /ide-context')

  wss = new WebSocketServer({ noServer: true })

  serverInstance.on('upgrade', (request: any, socket: any, head: Buffer) => {
    if (!allowsClientUpgrade(request)) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const url = new URL(request.url || '/', 'http://host.invalid')

    if (url.pathname === '/ide-context') {
      wss!.handleUpgrade(request, socket, head, ws => {
        wss!.emit('connection', ws, request)
      })
      return
    }

    if (handleLspWebSocketUpgrade(request, socket, head)) {
      return
    }
  })

  wss.on('connection', (ws, request) => {
    const url = new URL(request.url!, `http://${request.headers.host}`)
    const clientType = url.searchParams.get('type') as 'extension' | 'frontend'
    const clientId = url.searchParams.get('id') || 'anonymous'

    const now = Date.now()

    const client: ConnectedClient = {
      ws,
      type: clientType || 'frontend',
      id: clientId,
      workspaceName: null,
      rootPath: null,
      lastHeartbeat: now,
      connectedAt: now,
    }

    clients.add(client)

    // If this is an extension, track it in the extensions map
    if (client.type === 'extension') {
      upsertExtensionMetadata(client.id, { workspaceName: null, rootPath: null })
      // Broadcast updated extensions list to frontend clients
      broadcastExtensionsOverview()
    }

    // console.log(`[LocalServer] Client connected: ${client.type} (${client.id})`)

    ws.on('message', data => {
      try {
        const message = JSON.parse(data.toString())

        if (message.type === 'ping') {
          client.ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }))
          return // don’t broadcast heartbeat traffic
        }

        // Relay messages from extension to all frontend clients
        if (client.type === 'extension') {
          const outgoing = {
            ...message,
            // Normalize requestId to be present at the top-level if available in data
            requestId: message.requestId ?? message.data?.requestId,
            clientId: client.id,
          }

          // Update extension metadata when workspace info is present
          if (message.type === 'project_state_update' || message.type === 'context_response') {
            const projectState = message.data
            const workspaceInfo = projectState?.workspace
            const name = typeof workspaceInfo === 'string' ? workspaceInfo : (workspaceInfo?.name ?? null)
            const rootPath = typeof workspaceInfo === 'string' ? null : (workspaceInfo?.rootPath ?? null)
            upsertExtensionMetadata(client.id, { workspaceName: name, rootPath })
            broadcastExtensionsOverview()
          }

          clients.forEach(c => {
            if (c.type === 'frontend' && c.ws.readyState === WebSocket.OPEN) {
              c.ws.send(JSON.stringify(outgoing))
            }
          })
        }

        // Handle frontend requests to extension
        if (client.type === 'frontend') {
          if (message.type === 'request_context') {
            const extensionClients = Array.from(clients).filter(
              c => c.type === 'extension' && c.ws.readyState === WebSocket.OPEN
            )

            const targetExtensionId = message.data?.extensionId as string | undefined

            clients.forEach(c => {
              if (c.type === 'extension' && c.ws.readyState === WebSocket.OPEN) {
                if (targetExtensionId && c.id !== targetExtensionId) return
                c.ws.send(
                  JSON.stringify({
                    type: 'request_context',
                    requestId: message.requestId,
                  })
                )
              }
            })

            if (extensionClients.length === 0 || (targetExtensionId && !extensionsMap.has(targetExtensionId))) {
              // No extensions available or selected extension not present: respond with empty context
              client.ws.send(
                JSON.stringify({
                  type: 'context_response',
                  requestId: message.requestId,
                  data: {
                    workspace: { name: null, rootPath: null },
                    openFiles: [],
                    allFiles: [],
                    activeFile: null,
                    currentSelection: null,
                  },
                })
              )
            }
          } else if (message.type === 'request_file_content') {
            const targetExtensionId = message.data?.extensionId as string | undefined

            clients.forEach(c => {
              if (c.type === 'extension' && c.ws.readyState === WebSocket.OPEN) {
                if (targetExtensionId && c.id !== targetExtensionId) return
                c.ws.send(
                  JSON.stringify({
                    type: 'request_file_content',
                    requestId: message.requestId,
                    data: {
                      path: message.data.path,
                    },
                  })
                )
              }
            })
          } else if (message.type === 'subscribe_jobs') {
            // Subscribe to tool orchestrator job events
            toolOrchestrator.subscribe(client.ws)
            client.ws.send(
              JSON.stringify({
                type: 'jobs_subscribed',
                timestamp: new Date().toISOString(),
              })
            )
          } else if (message.type === 'unsubscribe_jobs') {
            // Unsubscribe from tool orchestrator job events
            toolOrchestrator.unsubscribe(client.ws)
            client.ws.send(
              JSON.stringify({
                type: 'jobs_unsubscribed',
                timestamp: new Date().toISOString(),
              })
            )
          }
        }
      } catch (error) {
        console.error('[LocalServer] Failed to parse WebSocket message:', error)
      }
    })

    ws.on('close', () => {
      clients.delete(client)
      if (client.type === 'extension') {
        extensionsMap.delete(client.id)
        broadcastExtensionsOverview()
      }
      // console.log(`[LocalServer] Client disconnected: ${client.type} (${client.id})`)
    })

    ws.on('error', error => {
      console.error(`[LocalServer] WebSocket error for ${client.type}:`, error)
      clients.delete(client)
      if (client.type === 'extension') {
        extensionsMap.delete(client.id)
        broadcastExtensionsOverview()
      }
    })
  })
}

let browserTerminals: TerminalService | null = null

// Setup Express app
function setupServer() {
  const config = tryGetServerConfig()
  const providerModels = createProviderModelRegistry(config?.dataDir)
  const corsPolicy = config?.cors ?? { mode: 'permissive' as const, allowedOrigins: [] }
  app.use(
    cors({
      origin: buildCorsOriginOption(corsPolicy),
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'x-api-key',
        'x-tenant-id',
        'x-tool-name',
        'x-tool-id',
        'x-session-id',
        'x-proxy-admin-key',
        'x-app-store-filename',
      ],
      exposedHeaders: ['Authorization'],
    })
  )
  // Every finite JSON response negotiates gzip and carries an ETag; SSE never uses res.json.
  app.use(jsonCompressionMiddleware)
  app.use('/api', opaqueMutationFence)
  app.use(express.json({ limit: '25mb' }))

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', mode: 'local-sync' })
  })

  if (db) {
    registerToolsRoutes(app, db, statements)
    registerHeadlessServerRoutes(app, { db, statements, orchestrator: toolOrchestrator, providerModels })
    registerClientChangeRoutes(app, db)
  }
  registerLocalOperationsRoutes(app)
  registerSkillRoutes(app)
  registerMcpRoutes(app)
  registerLspRoutes(app)
  browserTerminals = new TerminalService()
  registerTerminalRoutes(app, browserTerminals)

  // OpenAI ChatGPT OAuth endpoints + callback-server lifecycle live in
  // routes/managedOAuthRoutes.ts.
  registerOpenAiOAuthRoutes(app, providerModels)

  // Streaming-run + subagent-run persistence routes live in routes/runStateRoutes.ts.
  registerRunStateRoutes(app, { statements })

  // Sync + local attachment storage routes live in routes/syncStorageRoutes.ts.
  registerSyncStorageRoutes(app, { db: db!, statements, getCurrentDbPath: () => currentDbPath })

  const hookRunRepo = new HookRunRepo({ db: db! })
  configureHookRunTracker(hookRunRepo)
  try {
    const recovered = hookRunRepo.recoverStaleRuns()
    if (recovered > 0) console.warn(`[HookRunner] Recovered ${recovered} interrupted hook run(s)`)
    hookRunRepo.pruneOlderThan(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString())
  } catch (error) {
    console.warn('[HookRunner] Hook-run startup maintenance failed:', error)
  }
  registerHookRoutes(app, { hookRunRepo })

  registerUndoRoutes(app)

  // Custom-tool management routes live in routes/toolExecutionRoutes.ts; execution uses jobRoutes.
  registerToolExecutionRoutes(app)

  // App-store + restart routes live in routes/appStoreRoutes.ts.
  registerAppStoreRoutes(app)

  // Job management routes live in routes/jobRoutes.ts.
  registerJobRoutes(app)

  // [Phase 1] App automation routes moved to electron/headlessServer/routes/appAutomationRoutes.ts.

  // Stats + analytics dashboard routes live in routes/analyticsRoutes.ts.
  registerAnalyticsRoutes(app, { db: db!, getCurrentDbPath: () => currentDbPath })

  // Conversation-meta, user, and project routes live in routes/userProjectRoutes.ts.
  registerUserProjectRoutes(app, { db: db!, statements })

  // Note/conversation search engine + routes live in routes/noteSearchRoutes.ts.
  const noteSearch = registerNoteSearchRoutes(app, {
    db: db!,
    statements,
    getSqliteVecAvailable: () => sqliteVecAvailable,
    getSqliteVecLoadError: () => sqliteVecLoadError,
  })
  searchNotesForToolRegistry = noteSearch.searchNotes
  searchTopLevelUserMessagesForToolRegistry = noteSearch.searchTopLevelUserMessages

  // Conversation + message CRUD routes live in routes/conversationRoutes.ts.
  // Registered after the note-search routes so /search* wins over /:id.
  registerConversationRoutes(app, { db: db!, statements })
  registerHeimdallCollapseRoutes(app, { db: db! })
  registerBrowserUiRoutes(app, tryGetServerConfig()?.browserUiDir)

  // ============================================================================
  // CLAUDE CODE AGENT ENDPOINTS
  // ============================================================================

  // Normalize CC SDK content blocks to ChatMessage format
  // CC SDK uses: { type: 'text', text: string }, { type: 'thinking', thinking: string }
  // ChatMessage expects: { type: 'text', content: string, index: number }, { type: 'thinking', content: string, index: number }
  function normalizeContentBlocksForStorage(blocks: any[]): any[] {
    return blocks.map((block, index) => {
      if (block.type === 'text') {
        return {
          type: 'text',
          index,
          content: block.text || block.content || '',
        }
      } else if (block.type === 'thinking') {
        return {
          type: 'thinking',
          index,
          content: block.thinking || block.content || '',
        }
      } else if (block.type === 'tool_use') {
        return {
          type: 'tool_use',
          index,
          id: block.id,
          name: block.name,
          input: block.input,
        }
      } else if (block.type === 'tool_result') {
        return {
          type: 'tool_result',
          index,
          tool_use_id: block.tool_use_id,
          content: block.content,
          is_error: block.isError || block.is_error || false,
        }
      }
      // Pass through unknown block types with index added
      return { ...block, index }
    })
  }


  // [Phase 0] Duplicate legacy /api/app/* block removed.
  // Canonical app automation routes are defined earlier in setupServer().

  // Start the OAuth callback server (port 1455 by default). Hosts that do not
  // enable OAuth (standalone default) skip the listener entirely.
  const oauthEnabled = tryGetServerConfig()?.oauth.enabled ?? true
  if (oauthEnabled) {
    startOpenAiOAuthCallbackServer()
  } else {
    console.log('[OAuthServer] OAuth callback server disabled by host configuration')
  }
}

export interface LocalServerStartOptions {
  preferredPort?: number
  fallbackPorts?: number[]
  host?: string
  allowEphemeralPort?: boolean
  dbPath?: string
}

export interface LocalServerStartResult {
  port: number
  host: string
  url: string
  dbPath: string
}

function normalizePortCandidate(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`[LocalServer] Invalid ${label}: ${value}`)
  }
  return value
}

function buildPortCandidates(preferredPort: number, fallbackPorts: number[], allowEphemeralPort: boolean): number[] {
  const candidates: number[] = []
  const seen = new Set<number>()

  const addCandidate = (port: number) => {
    if (seen.has(port)) return
    seen.add(port)
    candidates.push(port)
  }

  addCandidate(preferredPort)
  for (const port of fallbackPorts) {
    addCandidate(port)
  }
  if (allowEphemeralPort) {
    addCandidate(0)
  }

  return candidates
}

function getServerAddressInfo(serverInstance: any): AddressInfo {
  const address = serverInstance.address()
  if (!address || typeof address === 'string') {
    throw new Error('[LocalServer] Unable to resolve bound server address')
  }
  return address
}

function listenOnPort(port: number, host: string): Promise<{ serverInstance: any; actualPort: number }> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      candidateServer.removeListener('error', onError)
      candidateServer.removeListener('listening', onListening)
    }

    const onError = (err: NodeJS.ErrnoException) => {
      cleanup()
      reject(err)
    }

    const onListening = () => {
      cleanup()
      try {
        const address = getServerAddressInfo(candidateServer)
        resolve({ serverInstance: candidateServer, actualPort: address.port })
      } catch (error) {
        candidateServer.close(() => {
          reject(error)
        })
      }
    }

    const candidateServer = app.listen(port, host, onListening)
    candidateServer.once('error', onError)
  })
}

// Start the server. Supports legacy signature: startLocalServer(port, dbPath)
export async function startLocalServer(
  optionsOrPort: LocalServerStartOptions | number = 3002,
  legacyDbPath?: string
): Promise<LocalServerStartResult> {
  const defaultDbPath = path.join(process.cwd(), 'data', 'local-sync.db')

  const preferredPort =
    typeof optionsOrPort === 'number'
      ? normalizePortCandidate(optionsOrPort, 'preferred port')
      : normalizePortCandidate(optionsOrPort.preferredPort ?? 3002, 'preferred port')
  const fallbackPortsRaw = typeof optionsOrPort === 'number' ? [] : optionsOrPort.fallbackPorts || []
  const fallbackPorts = fallbackPortsRaw.map((port, index) =>
    normalizePortCandidate(port, `fallback port at index ${index}`)
  )
  const host = typeof optionsOrPort === 'number' ? '127.0.0.1' : optionsOrPort.host || '127.0.0.1'
  const allowEphemeralPort = typeof optionsOrPort === 'number' ? false : (optionsOrPort.allowEphemeralPort ?? false)
  const actualDbPath =
    typeof optionsOrPort === 'number' ? legacyDbPath || defaultDbPath : optionsOrPort.dbPath || defaultDbPath

  if (server && server.listening) {
    const existing = getServerAddressInfo(server)
    return {
      port: existing.port,
      host,
      url: `http://${host}:${existing.port}`,
      dbPath: actualDbPath,
    }
  }

  try {
    // Fail fast when the composition root did not run: every start must go
    // through createYggServer (or a host adapter that configured the host).
    getHostCapabilities()

    // Fresh Express app per start so a stop/start cycle cannot accumulate
    // duplicate middleware/routes on the previous instance.
    app = express()

    initializeLocalDatabase(actualDbPath)
    // Register memory routes and their list-only tool handler before tool registries consume builtInTools.
    setupServer()

    // Initialize tool registries
    initializeBuiltInToolRegistry()
    await customToolRegistry.initialize()

    utilityRuntimeAvailable = false
    toolSandbox = getHostCapabilities().toolSandbox
    if (getToolRuntimeMode() === 'utility') {
      if (!toolSandbox) {
        const message =
          '[LocalServer] Tool runtime mode is "utility" but the host supplied no tool sandbox capability'
        if (isUtilityRuntimeFallbackDisabled()) {
          throw new Error(message)
        }
        console.error(`${message}; falling back to local tools`)
      } else {
        try {
          const customToolsDir = customToolRegistry.getCustomToolsDirectoryPath()
          process.env.YGG_CUSTOM_TOOLS_DIRECTORY = path.dirname(customToolsDir)
        } catch (error) {
          console.warn('[LocalServer] Failed to derive custom tools directory override for utility runtime:', error)
        }

        try {
          await toolSandbox.initialize()
          utilityRuntimeAvailable = true
          console.log('[LocalServer] Utility tool runtime enabled')

          try {
            const syncResult = await toolSandbox.reloadCustomTools('startup_sync')
            console.log(
              `[LocalServer] Utility runtime custom tools startup sync complete; total=${syncResult.totalCount ?? 'unknown'} durationMs=${
                syncResult.durationMs ?? 'n/a'
              }`
            )
          } catch (syncError) {
            console.warn('[LocalServer] Utility runtime custom tools startup sync failed:', syncError)
          }
        } catch (error) {
          utilityRuntimeAvailable = false
          if (isUtilityRuntimeFallbackDisabled()) {
            throw error instanceof Error ? error : new Error(String(error))
          }
          console.error('[LocalServer] Failed to initialize utility tool runtime; falling back to local tools:', error)
        }
      }
    }
    await skillRegistry.initialize()
    await mcpManager.initialize()

    // Initialize tool orchestrator with database and register tools
    toolOrchestrator.initialize(db!)

    if (utilityRuntimeAvailable && toolSandbox) {
      const sandbox = toolSandbox
      for (const [toolName, handler] of builtInTools.entries()) {
        toolOrchestrator.registerTool(toolName, async (args, options) => {
          if (shouldUseUtilityRuntimeForTool(toolName)) {
            try {
              return await sandbox.executeTool(toolName, args, options)
            } catch (utilityError) {
              if (
                isUtilityRuntimeFallbackDisabled() ||
                options.signal?.aborted ||
                !canFallbackToLocalExecution(utilityError)
              ) {
                throw utilityError
              }
              console.warn(
                `[LocalServer] Utility runtime failed for orchestrator tool ${toolName}; falling back to local execution:`,
                utilityError
              )
              return await handler(args, options)
            }
          }
          return await handler(args, options)
        })
      }
      console.log(`[LocalServer] Registered ${builtInTools.size} built-in tools with utility runtime`)
    } else {
      toolOrchestrator.registerTools(builtInTools)
    }

    bindCustomToolsLifecycleListener()
    bindMcpToolsLifecycleListener()

    // Register custom tools with the orchestrator
    registerCustomToolsWithOrchestrator()

    // Register any MCP tools already connected before this local-server start. Later
    // discovery is handled automatically by the manager's toolsChanged event.
    try {
      registerMcpToolsWithOrchestrator()
    } catch (error) {
      console.error(`[LocalServer] Error registering MCP tools:`, error)
    }

    const retryableCodes = new Set(['EADDRINUSE', 'EACCES', 'EPERM'])
    const portCandidates = buildPortCandidates(preferredPort, fallbackPorts, allowEphemeralPort)
    let lastError: Error | null = null

    for (const candidatePort of portCandidates) {
      try {
        const { serverInstance, actualPort } = await listenOnPort(candidatePort, host)
        server = serverInstance
        const internalHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host
        setServerInternalOrigin(`http://${internalHost}:${actualPort}`)

        // Initialize WebSocket Server after HTTP server is running
        initializeWebSocketServer(server)
        initializeLspLocalServer(server)

        const serverUrl = `http://${host}:${actualPort}`
        if (candidatePort !== preferredPort) {
          console.warn(`[LocalServer] Preferred port ${preferredPort} unavailable, using ${actualPort}`)
        }

        return {
          port: actualPort,
          host,
          url: serverUrl,
          dbPath: actualDbPath,
        }
      } catch (error) {
        const err = error as NodeJS.ErrnoException
        lastError = err
        const code = err.code || 'UNKNOWN'
        const portLabel = candidatePort === 0 ? 'ephemeral port' : `port ${candidatePort}`

        if (retryableCodes.has(code)) {
          console.warn(`[LocalServer] Could not bind ${portLabel} (${code}), trying next candidate`)
          continue
        }

        throw error
      }
    }

    const attempted = portCandidates.map(port => (port === 0 ? 'ephemeral' : String(port))).join(', ')
    const message = `[LocalServer] Failed to bind local server after trying: ${attempted}. Last error: ${
      lastError?.message || 'unknown error'
    }`
    throw new Error(message)
  } catch (error) {
    console.error('[LocalServer] Failed to start:', error)
    await stopLocalServer().catch(stopError => {
      console.error('[LocalServer] Cleanup after failed start encountered an error:', stopError)
    })
    throw error
  }
}

// Stop the server
export async function stopLocalServer(): Promise<void> {
  stopHeadlessSessions()
  browserTerminals?.shutdown()
  browserTerminals = null
  // Suppress asynchronous completion delivery before cancelling owned CLI processes.
  watchService.shutdown()
  await claudeBridge.shutdown()
  // Shutdown tool orchestrator first
  localAnalyticsWorkerClient.shutdown()
  toolOrchestrator.shutdown()
  customToolRegistry.shutdown()
  utilityRuntimeAvailable = false
  const sandbox = toolSandbox
  toolSandbox = null
  if (sandbox) {
    await sandbox.shutdown().catch(error => {
      console.error('[LocalServer] Failed to shutdown utility tool runtime:', error)
    })
  }

  // Stop the OAuth cleanup timer and close the callback server
  stopAuth()
  stopOpenAiOAuth()

  return new Promise(resolve => {

    const finalizeWithoutServer = () => {
      closeLocalDatabase()
      currentDbPath = null
      clients.clear()
      extensionsMap.clear()
      wss = null
      resolve()
    }

    const closeIdeContextWebSocketServer = () => {
      if (!wss) return
      wss.close(() => {
        console.log('[LocalServer] WebSocket server closed')
      })
      wss = null
      clients.forEach(client => {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.close()
        }
      })
      clients.clear()
      extensionsMap.clear()
    }

    shutdownLspLocalServer()
      .catch(error => {
        console.error('[LocalServer] Failed to shutdown LSP local server:', error)
      })
      .finally(() => {
        if (server) {
          closeIdeContextWebSocketServer()
          server.close(() => {
            console.log('[LocalServer] Server stopped')
            closeLocalDatabase()
            server = null
            currentDbPath = null
            resolve()
          })
          return
        }

        finalizeWithoutServer()
      })
  })
}

// Export for direct usage
export { app, db }


