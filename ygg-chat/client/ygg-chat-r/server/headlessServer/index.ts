import { VoiceRepo } from './persistence/voiceRepo.js'
import { SubagentRunRepo } from './persistence/subagentRunRepo.js'
import { VoiceSessions } from './services/voiceSession.js'
import { reportTool, voiceCheckKind } from './services/voiceContext.js'
import { registerVoiceRoutes } from './routes/voiceRoutes.js'
import { registerHostAppBridgeRoutes } from '../routes/hostAppBridgeRoutes.js'
import { join } from 'node:path'
import { getServerTempDir } from '../serverHost.js'
import { configureSnapshotScratch, disposeSnapshotScratch } from './services/snapshotPayloadStore.js'
import { DecisionReceiptRepo } from './persistence/decisionReceiptRepo.js'
import { applyHostProviderEnvironment, onHostExecutionPreferencesSaved, readHostExecutionPreferences, readSubagentExclusions } from '../hostExecutionStore.js'
import { RunSnapshotProjector } from './services/runSnapshotProjector.js'
import { OperationReceiptRepo } from './persistence/operationReceiptRepo.js'
import { RunAdmissionService } from './services/runAdmissionService.js'
import { hostEpoch } from '../hostEpoch.js'
import { reconcileHeadlessRuns } from './persistence/reconcileHeadlessRuns.js'
import type Database from 'better-sqlite3'
import type { Express } from 'express'
import { toolOrchestrator as defaultToolOrchestrator } from '../tools/orchestrator/index.js'
import { isBuiltInToolAvailable } from '../serverHost.js'
import { BUILTIN_TOOL_DEFINITIONS } from '../../../../shared/builtinToolDefinitions.js'
import { initializeAuth } from '../auth/runtime.js'
import { ProviderTokenStore } from './providers/tokenStore.js'
import { registerCapabilityRoutes } from './routes/capabilityRoutes.js'
import { registerChatRoutes, launchQueuedSuccessor } from './routes/chatRoutes.js'
import { registerCrudRoutes } from './routes/crudRoutes.js'
import { registerProviderAuthRoutes } from './routes/providerAuthRoutes.js'
import { registerLegacyMobileRedirect } from './routes/legacyMobileRedirect.js'
import { registerHostRuntimeRoutes } from '../routes/hostRuntimeRoutes.js'
import { registerProviderModelRoutes } from '../routes/providerModelRoutes.js'
import { createProviderModelRegistry, type ProviderModelRegistry } from '../providerModelRegistry.js'
import { registerCustomToolsRoutes } from './routes/customToolsRoutes.js'
import { registerCustomToolRpcRoutes } from './routes/customToolRpcRoutes.js'
import { registerEphemeralGenerateRoutes } from './routes/ephemeralGenerateRoutes.js'
import { registerSubagentRoutes } from './routes/subagentRoutes.js'
import { registerTestHarnessRoutes } from './routes/testHarnessRoutes.js'
import { registerGatewayRoutes } from './routes/gatewayRoutes.js'
import { registerLineageRoutes } from './routes/lineageRoutes.js'
import { registerTranscriptRevisionRoutes } from './routes/transcriptRevisionRoutes.js'
import { registerClaudeHookRoutes } from './routes/claudeHookRoutes.js'
import { registerClaudeMcpRoutes } from './routes/claudeMcpRoutes.js'
import { ClaudeMcpControlService } from './services/claudeMcpControl.js'
import { claudeWarmConfigFromEnv } from './services/claudeWarmProcess.js'
import { runHookRequest } from '../hooks/hookRunner.js'
import { ChatOrchestrator } from './services/chatOrchestrator.js'
import { DecisionBroker } from './services/decisionBroker.js'
import { RunSessionRegistry } from './services/runSessionRegistry.js'
import { PARENT_ONLY_TOOLS, subagentToolAllowlist } from '../../../../shared/hostSubagentPreferences.js'
import { SubagentCatalog } from './services/subagentCatalog.js'
import { enabledGravitonTools } from './services/claudeGravitonTools.js'
import { SubagentRunService } from './services/subagentRunService.js'
import { createSubagentDispatchExecutor, createSubagentManagerExecutor } from './services/subagentToolExecutor.js'
import { claudeBridge } from '../tools/claudeBridge.js'
import { withToolAccess } from '../toolAccessContext.js'
import { createWatchExecutor, watchService } from './services/watchService.js'
import { createMultiCallDispatchExecutor } from './services/multiCallExecutor.js'
import {
  HEAVY_COMMAND_MIN_RUN_MS,
  HeavyCommandGate,
  heavyCommandGate,
  isHeavyShellCommand,
  resolveHeavyCommandWorkspace,
} from './services/heavyCommandGate.js'
import { createReplDispatchExecutor } from './services/replExecutor.js'
import { createContextStatusExecutor } from './services/contextStatusTool.js'
import { createOperationModeSwitchExecutor } from './services/operationModeSwitchTool.js'
import { ProviderRouter, isKnownProviderName, normalizeProviderRoute } from './services/providerRouter.js'
import type { ToolExecutor } from './services/toolLoopService.js'

type OrchestratorLike = typeof defaultToolOrchestrator

interface HeadlessServerRouteDeps {
  db: Database.Database
  statements: any
  /**
   * Tool orchestrator owning submit/poll/cancel. The composition root
   * (localServer.ts) injects the instance it registered tools on; the default
   * keeps legacy behavior for tests that register routes directly.
   */
  orchestrator?: OrchestratorLike
  providerModels?: ProviderModelRegistry
}

type InferenceToolDefinition = {
  name: string
  description?: string
  inputSchema?: Record<string, any>
  serverName?: string
  toolName?: string
  ui?: {
    resourceUri?: string
    visibility?: Array<'model' | 'app'>
  }
}

const HEADLESS_RUNTIME_BUILTIN_TOOL_NAMES = new Set([
  'claude_bridge',
  'todo_list',
  'plan_md',
  'fetch_notes',
  'fetch_chats',
  'internalLink',
  'view_image',
  'context_status',
  'revise_transcript',
  'switch_mode',
  'read_file',
  'read_file_continuation',
  'read_files',
  'create_file',
  'edit_file',
  'multi_edit',
  'delete_file',
  'directory',
  'glob',
  'ripgrep',
  'brave_search',
  'browse_web',
  'bash',
  'powershell',
  'html_renderer',
  'theme_manager',
  'custom_tool_manager',
  'mcp_manager',
  'skill_manager',
  'subagent',
  'subagent_manager',
  'watcher',
  'repl',
  'multi_call',
])

// Computed per call: host-gated tools (e.g. browse_web without a browser
// engine) are resolved during server startup, after this module loads.
const getBuiltInInferenceTools = (): InferenceToolDefinition[] =>
  BUILTIN_TOOL_DEFINITIONS.filter(
    tool => HEADLESS_RUNTIME_BUILTIN_TOOL_NAMES.has(tool.name) && isBuiltInToolAvailable(tool.name)
  ).map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }))

const dedupeToolsByName = (tools: InferenceToolDefinition[]): InferenceToolDefinition[] => {
  const byName = new Map<string, InferenceToolDefinition>()
  for (const tool of tools) {
    if (!tool?.name) continue
    if (!byName.has(tool.name)) {
      byName.set(tool.name, tool)
    }
  }
  return Array.from(byName.values())
}

const resolveDefaultInferenceTools = (): InferenceToolDefinition[] => {
  const tools: InferenceToolDefinition[] = getBuiltInInferenceTools()

  // Custom/MCP tools are discovered and invoked only through their managers.
  // Never preload installed tools' descriptions or schemas into model context.

  return dedupeToolsByName(tools)
}

// Resolve against the current host as well as the parent's launch snapshot. An explicit [] stays empty.
export const resolveInferenceToolsByName = (
  names: string[] | undefined
): { tools: InferenceToolDefinition[]; resolvedNames: string[]; unknownNames: string[] } => {
  const { values, repairNeeded } = readHostExecutionPreferences()
  const allowlist = subagentToolAllowlist(values.subagent)
  const available = repairNeeded ? []
    : enabledGravitonTools(getBuiltInInferenceTools(), values.tools).filter(tool =>
      !PARENT_ONLY_TOOLS.has(tool.name) && (!allowlist || allowlist.includes(tool.name)))
  const wanted = new Set(names ?? available.map(tool => tool.name))
  const tools = available.filter(tool => wanted.has(tool.name))
  const resolvedNames = tools.map(tool => tool.name)
  const resolvedSet = new Set(resolvedNames)
  const unknownNames = [...wanted].filter(name => !resolvedSet.has(name))
  return { tools, resolvedNames, unknownNames }
}


const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

export const createOrchestratorToolExecutor = (
  toolOrchestrator: Pick<OrchestratorLike, 'submit' | 'getJob' | 'cancel'>,
  gate: HeavyCommandGate = heavyCommandGate
): ToolExecutor => async (toolCall, context) => {
  const budgetStartedAt = Date.now()
  const requestedTimeout = context.timeoutMs
  const timeoutMs = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.max(1_000, Math.min(requestedTimeout, 600_000))
    : 300_000

  const parsedArguments =
    typeof toolCall.arguments === 'string'
      ? (() => {
          try {
            return JSON.parse(toolCall.arguments)
          } catch {
            return {}
          }
        })()
      : toolCall.arguments ?? {}

  if ((toolCall.name === 'bash' || toolCall.name === 'powershell') && parsedArguments.timeoutMs === undefined && context.bashTimeoutMs !== undefined)
    parsedArguments.timeoutMs = Math.min(180000, Math.max(1000, context.bashTimeoutMs))
  const signal = context.signal
  if (signal?.aborted) {
    const abortError = new Error('Tool execution aborted')
    abortError.name = 'AbortError'
    throw abortError
  }

  // Builds, type checks and test runners in one workspace run one at a time
  // (parallel multi_call batches and concurrent runs included). The wait
  // spends the caller's tool budget, not the shell's own timeout.
  const isShell = toolCall.name === 'bash' || toolCall.name === 'powershell'
  const release = isShell && isHeavyShellCommand(parsedArguments.command)
    ? await gate.acquire(
        resolveHeavyCommandWorkspace(parsedArguments.command, parsedArguments.cwd, context.rootPath),
        parsedArguments.command,
        { signal, waitUntilMs: budgetStartedAt + timeoutMs - HEAVY_COMMAND_MIN_RUN_MS }
      )
    : undefined
  try {
    return await pollOrchestratorJob(toolOrchestrator, toolCall, context, parsedArguments, timeoutMs, budgetStartedAt)
  } finally {
    release?.()
  }
}

async function pollOrchestratorJob(
  toolOrchestrator: Pick<OrchestratorLike, 'submit' | 'getJob' | 'cancel'>,
  toolCall: Parameters<ToolExecutor>[0],
  context: Parameters<ToolExecutor>[1],
  parsedArguments: Record<string, any>,
  timeoutMs: number,
  budgetStartedAt: number
): Promise<unknown> {
  const signal = context.signal
  const job = toolOrchestrator.submit(toolCall.name, parsedArguments, {
    timeoutMs,
    deadlineMs: budgetStartedAt + timeoutMs,
    rootPath: context.rootPath ?? null,
    fullAccess: context.fullAccess === true,
    additionalRoots: context.additionalRoots ?? [],
    operationMode: context.operationMode ?? 'execute',
    conversationId: context.conversationId ?? null,
    messageId: context.messageId ?? null,
    streamId: context.streamId ?? null,
    toolCallId: toolCall.id ?? null,
  })

  const startedAt = budgetStartedAt
  while (true) {
    // Cancel the in-flight job promptly when the run is aborted.
    if (signal?.aborted) {
      toolOrchestrator.cancel(job.id)
      const abortError = new Error('Tool execution aborted')
      abortError.name = 'AbortError'
      throw abortError
    }

    const current = toolOrchestrator.getJob(job.id)
    if (!current) {
      throw new Error(`Tool job disappeared: ${job.id}`)
    }

    if (current.status === 'completed') {
      return current.result
    }

    if (current.status === 'failed') {
      throw new Error(current.error || `Tool execution failed: ${toolCall.name}`)
    }

    if (current.status === 'cancelled') {
      throw new Error(`Tool execution cancelled: ${toolCall.name}`)
    }

    // Read a terminal result before enforcing the polling deadline. Otherwise
    // output completed between the final poll and this deadline is discarded.
    if (Date.now() - startedAt >= timeoutMs) break
    await sleep(100)
  }

  toolOrchestrator.cancel(job.id)
  throw new Error(`Tool execution timed out after ${timeoutMs}ms: ${toolCall.name}`)
}

export function registerHeadlessServerRoutes(app: Express, deps: HeadlessServerRouteDeps): void {
  // Request guard: unknown provider names are rejected with 400 (fully-local plan Q7), and
  // OAuth credential overrides are not a supported local API authentication mode.
  app.use(['/api/conversations', '/api/headless/subagent', '/api/headless/ephemeral', '/api/headless/provider/openai'], (req, res, next) => {
    const requested = req.body?.provider
    if (typeof requested === 'string' && requested.trim() && !isKnownProviderName(requested)) {
      res.status(400).json({ error: `unknown provider "${requested}"`, code: 'unknown_provider' })
      return
    }
    const provider = normalizeProviderRoute(String(requested || 'openaichatgpt'))
    if (provider === 'openaichatgpt' &&
        (req.body?.accessToken || req.body?.access_token || req.body?.refreshToken || req.body?.refresh_token || req.headers['chatgpt-account-id'])) {
      res.status(400).json({ error: 'OAuth credentials are server-owned. Connect the account in Settings instead of supplying tokens.' })
      return
    }
    next()
  })
  const tokenStore = new ProviderTokenStore(deps.db)
  initializeAuth(deps.db)

  const executeToolViaOrchestrator = createOrchestratorToolExecutor(deps.orchestrator ?? defaultToolOrchestrator)

  // Runs outlive their SSE connection (detach/reattach). Always on; the old
  // gateway.resumableRuns opt-out was removed with the cloud gateway flags.
  const resumableRuns = true
  const providerRouter = new ProviderRouter({ tokenStore })
  const voice = new VoiceSessions(new VoiceRepo(deps))
  reaperStops.add(() => voice.close())

  // One shared pause/resume registry across the chat orchestrator (which pauses the
  // loop) and the POST /api/resume route (which resolves the paused decision).
  applyHostProviderEnvironment()
  reconcileHeadlessRuns(deps.db, hostEpoch)
  const decisionBroker = new DecisionBroker(new DecisionReceiptRepo(deps.db))

  // Detach/reattach registry (gateway.resumableRuns, default ON). A chat run's lifetime
  // is owned by its RunSession rather than the SSE socket, so route changes and renderer
  // reloads detach instead of aborting. Explicit false retains the legacy
  // disconnect==abort path and leaves the reaper stopped.
  const operationReceipts = new OperationReceiptRepo(deps.db)
  configureSnapshotScratch(join(getServerTempDir(), 'snapshots'))
  const runSessions = new RunSessionRegistry()
  activeRegistries.add(runSessions)
  const readSnapshotMessage = deps.db.prepare('SELECT * FROM messages WHERE id=? AND conversation_id=?')
  runSessions.setMainSessionFactory(session => {
    const projector = new RunSnapshotProjector(session.snapshotPayloads)
    session.setProjector(event => projector.apply(event))
    session.setTranscriptProvider(() => projector.transcript())
    session.setEventObserver(event => {
      if (event.type === 'message_queue_updated') {
        for (const item of event.snapshot.items) {
          if (item.status === 'delivered' || item.status === 'failed' || item.status === 'cancelled')
            operationReceipts.settleQueue(item.requestId, item.status === 'delivered' ? 'completed' : item.status)
        }
      }
      if (event.type === 'complete' || (event.type === 'error' && event.terminal !== false)) {
        operationReceipts.finishStream(session.streamId, session.signal.aborted ? 'cancelled'
          : event.type === 'complete' && !event.providerError ? 'completed' : 'failed')
      }
    })
    session.setSnapshotProvider(() => {
      // better-sqlite3 reads and capture are synchronous: no mutation can interleave
      // between these exact rows, the decision map and sequence S.
      const referencedIds = projector.referencedMessageIds()
      const rows = referencedIds.map(id => readSnapshotMessage.get(id, session.conversationId)).filter(Boolean) as any[]
      const present = new Set(rows.map(row => row.id))
      const snapshot = projector.snapshot({ epoch: hostEpoch, streamId: session.streamId,
        conversationId: session.conversationId!, stateSeq: session.latestSeq, effectiveConfiguration: session.effectiveConfiguration,
        persisted: rows.map(row => ({ id: row.id, revision: row.revision, row })),
        deletedMessageIds: referencedIds.filter(id => !present.has(id)),
        pendingDecisions: decisionBroker.snapshot(session.streamId).pending })
      return snapshot
    })
  })
  if (resumableRuns) reaperStops.add(runSessions.startReaper())

  registerCrudRoutes(app, deps)
  const providerModels = deps.providerModels ?? createProviderModelRegistry()
  registerProviderAuthRoutes(app, { tokenStore, providerModels })
  registerVoiceRoutes(app, voice, providerRouter, providerModels)
  registerLegacyMobileRedirect(app)
  registerHostRuntimeRoutes(app)
  registerProviderModelRoutes(app, providerModels)
  registerCustomToolsRoutes(app)
  registerCustomToolRpcRoutes(app)
  registerHostAppBridgeRoutes(app)
  registerCapabilityRoutes(app, { getDefaultTools: resolveDefaultInferenceTools })
  registerEphemeralGenerateRoutes(app, { tokenStore })
  registerLineageRoutes(app, deps)
  registerTranscriptRevisionRoutes(app, deps)
  const claudeMcpControl = new ClaudeMcpControlService({ preferences: () => readHostExecutionPreferences().values.claudeMcp })
  activeClaudeMcpControls.add(claudeMcpControl)
  registerClaudeMcpRoutes(app, { control: claudeMcpControl })
  registerClaudeHookRoutes(app, deps)

  // /api/gw/*: the renderer's local data gateway (facade over /api/app/*).
  registerGatewayRoutes(app, { db: deps.db, statements: deps.statements })


  const bridgeExecutor: ToolExecutor = async (call, context) => {
    if (call.name !== 'claude_bridge') return executeToolViaOrchestrator(call, context)
    const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
    if (args?.action !== 'wait' && args?.mode !== 'agent') return executeToolViaOrchestrator(call, context)
    return withToolAccess(context.fullAccess, () => claudeBridge.execute(args, {
      ...context, rootPath: context.rootPath ?? undefined, toolCallId: call.id,
      // This callback cannot be supplied through model arguments or the tool-jobs API.
      agentPolicy: () => {
        const { values, repairNeeded } = readHostExecutionPreferences()
        const parent = context.subagentDefaults
        const enabled = (name: string) => context.allowedToolNames?.has(name) && values.tools[name] !== false
        if (repairNeeded || !parent?.allowClaudeAgent || !parent.orchestratorEnabled || context.replOwnerId ||
            !values.subagent.allowClaudeAgent || !values.subagent.orchestratorEnabled ||
            !['claude_bridge', 'edit_file', 'create_file'].every(enabled)) {
          throw new Error('Claude agent jobs need desktop Settings → Subagent → Allow Claude agent edits and enabled bridge, edit and create tools. Start a new turn after enabling.')
        }
        return { maxTurns: Math.min(parent.maxTurns, values.subagent.maxTurns),
          shell: context.fullAccess === true && context.autoApprove === true && enabled('bash') === true }
      },
      registerWait: (jobId, completion) => watchService.registerBridgeJob(jobId, completion, context,
        deps.statements.getConversationById?.get(context.conversationId)?.project_id ?? null, call.id),
    }), context.additionalRoots)
  }
  const watcherExecutor = createWatchExecutor(bridgeExecutor, watchService,
    id => deps.statements.getConversationById?.get(id)?.project_id ?? null)
  const multiCallToolExecutor = createMultiCallDispatchExecutor(createReplDispatchExecutor(createContextStatusExecutor(
    createOperationModeSwitchExecutor(watcherExecutor))))
  const subagentRunService = new SubagentRunService({
    runRepo: new SubagentRunRepo({ statements: deps.statements, onTerminal: row => voice.child(row) }),
    exclusions: readSubagentExclusions,
    statements: deps.statements,
    tokenStore,
    providerRouter,
    // Child tools use the leaf executor. They can never re-enter the parent
    // subagent dispatcher, preserving the no-nested-subagents invariant.
    toolExecutor: multiCallToolExecutor,
    resolveToolsByName: resolveInferenceToolsByName,

    // Share the chat RunSessionRegistry so background subagent runs publish their
    // stream events to a session the existing GET /api/streams/:streamId route can
    // replay — this is what lets the transcript viewer watch a run live. Gated on
    // resumableRuns (same gate as that route); off => runs just don't stream live.
    runSessions: resumableRuns ? runSessions : undefined,
  })
  // Startup reconciler: any subagent run left 'running' by a previous process
  // crash is an orphan (this fresh process owns no live loop), so flip it to a
  // resumable terminal state now, before anything can read stale 'running' rows.
  try {
    const reconciled = subagentRunService.reconcileOrphanedRuns()
    if (reconciled > 0) console.log(`[subagent] reconciled ${reconciled} orphaned running run(s) -> resumable`)
  } catch (error) {
    console.warn('[subagent] orphaned-run reconciliation failed (continuing):', error)
  }

  // Compose two interceptors ahead of the orchestrator registry:
  //   subagent_manager (global async manager, branch-scoped) -> subagent (legacy
  //   blocking dispatch) -> multiCall/leaf. Both interceptors see the full
  //   ToolExecutionContext (incl. lineageId) that the registry path would drop.
  const catalog = new SubagentCatalog({ registry: providerModels, tokenStore, exclusions: readSubagentExclusions })
  const subagentDispatchExecutor = createSubagentDispatchExecutor({
    catalog,
    leafExecutor: multiCallToolExecutor,
    subagentRunner: subagentRunService,
  })
  const chatToolExecutor = createSubagentManagerExecutor({
    catalog,
    leafExecutor: subagentDispatchExecutor,
    runner: subagentRunService,
    autoWatch: context => Boolean(voice.bound(context.streamId)),
    registerWait: (runId, attempt, completion, context, toolCallId) => watchService.registerSubagentRun(
      runId, attempt, completion, context,
      deps.statements.getConversationById?.get(context.conversationId)?.project_id ?? null, toolCallId),
  })

  registerSubagentRoutes(app, {
    runService: subagentRunService,
    validateTarget: (conversationId: string, parentMessageId: string) => {
      const conversation = deps.statements.getConversationById?.get(conversationId)
      if (!conversation) return { status: 404, error: 'Conversation not found' }
      const parentMessage = deps.statements.getMessageById?.get(parentMessageId)
      if (!parentMessage) return { status: 404, error: 'Parent message not found' }
      return null
    },
  })

  registerTestHarnessRoutes(app, {
    getDefaultTools: resolveDefaultInferenceTools,
  })
  const chatOrchestrator = new ChatOrchestrator({
    ...deps,
    tokenStore,
    providerRouter,
    voice,
    toolExecutor: async (call, context) => {
      const check = voice.bound(context.streamId) && voiceCheckKind(call.name, call.arguments)
      if (check) {
        voice.shell(context.streamId, check, 'running')
        try {
          const result = await chatToolExecutor(call, context)
          voice.shell(context.streamId, check, result?.success === true ? 'succeeded' : result?.success === false ? 'failed' : 'finished, outcome unknown')
          return result
        } catch (error) {
          voice.shell(context.streamId, check, 'stopped or failed')
          throw error
        }
      }
      if (call.name !== reportTool.name) return chatToolExecutor(call, context)
      const session = voice.bound(context.streamId)
      if (!session || session.scope.lineageId !== context.lineageId || context.replOwnerId || !context.allowedToolNames?.has(reportTool.name)) {
        throw new Error('No voice session for this orchestrator.')
      }
      return session.report(typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments)
    },
    defaultToolsProvider: resolveDefaultInferenceTools,
    decisionBroker,
    // Phase 3: in-process chat hooks (fires only when a request sets hooksEnabled).
    hookRunner: runHookRequest,
    claudeNativeMcp: () => readHostExecutionPreferences().values.claudeMcp,
    allowClaudeNativeHooks: () => readHostExecutionPreferences().values.allowClaudeNativeHooks,
    restrictClaudeWorkers: () => readSubagentExclusions().some(rule => rule.provider === 'claude'),
    // Claude CLIs stay open between turns of a branch (GRAVITON_CLAUDE_WARM_IDLE_MS=0 turns it off).
    claudeWarm: claudeWarmConfigFromEnv(),
    // Graviton tools reach Claude as the `graviton` MCP server, following Settings → Tools live.
    claudeGravitonToolStates: () => readHostExecutionPreferences().values.tools,
  })
  voice.onChange = active => {
    chatOrchestrator.gravitonToolsChanged()
    if (!active?.scope.lineageId) return
    // Adopt already-running detached children through the same attempt-keyed
    // watch as an explicit wait. Never invent a new execution or approval scope.
    for (const child of voice.repo.runningChildren(active.scope)) {
      if (!subagentRunService.isActive(child.handle) || !child.toolCallId) continue
      void chatToolExecutor({ name: 'subagent_manager', id: child.toolCallId, arguments: { action: 'wait', handle: child.handle } },
        { ...active.scope, messageId: child.messageId, streamId: child.streamId }).catch(() => {
          console.warn('[voice] Could not attach existing child completion; monitoring terminal status only.')
        })
    }
  }
  activeOrchestrators.add(chatOrchestrator)
  const stopExecutionSettingsWatch = onHostExecutionPreferencesSaved(domains => {
    if (domains.includes('tools')) chatOrchestrator.gravitonToolsChanged()
    if (domains.includes('allowClaudeNativeHooks')) void chatOrchestrator.disposeClaudeSessions().catch(error =>
      console.warn('[ClaudeSession] could not close parked sessions after hook settings changed', error instanceof Error ? error.message : error))
  })
  reaperStops.add(stopExecutionSettingsWatch)
  // Synchronously releases stale 'running' Claude branches, then checkpoints their heads.
  void chatOrchestrator.recoverInterruptedClaudeBranches().catch(error =>
    console.warn('[ClaudeSession] interrupted branch recovery failed', error instanceof Error ? error.message : error))
  if (resumableRuns) {
    watchService.configureContinuation({
      retain: context => chatOrchestrator.retainWatch(context),
      deliver: (event, originStreamId, content) => {
        const result = chatOrchestrator.submitWatchMessage(event.conversationId, event.lineageId, originStreamId, {
          requestId: `watcher:${event.handle}`,
          watcherCompletion: { handle: event.handle, originMessageId: event.messageId,
            ...(event.source ? { source: event.source } : {}),
            ...(event.registrationToolCallId ? { registrationToolCallId: event.registrationToolCallId } : {}) },
          content: content ?? `Watcher completion: ${event.kind} watch ${event.handle} ${event.state}. This is an automated event from the watcher registered in this branch. Continue the original task using available results; inspect them with normal tools as needed.`,
        })
        if (result.restart) {
          launchQueuedSuccessor(chatOrchestrator, runSessions, result.restart)
          return { ...event, delivery: 'restarted', streamId: result.restart.streamId!, parentId: result.restart.parentId }
        }
        if (result.restartStreamId) return { ...event, delivery: 'restarted', streamId: result.restartStreamId }
        return { ...event, delivery: 'queued', streamId: result.snapshot?.streamId }
      },
    })
  }
  registerChatRoutes(app, {
    admissions: new RunAdmissionService({ epoch: hostEpoch, receipts: operationReceipts,
      orchestrator: chatOrchestrator, sessions: runSessions, executionDefaults: () => readHostExecutionPreferences().values }),
    orchestrator: chatOrchestrator,
    decisionBroker,
    runSessions,
    resumableRuns,
    readRunMessages: (conversationId, ids) => ids.map(id => readSnapshotMessage.get(id, conversationId)).filter(Boolean),
  })
}

const activeRegistries = new Set<RunSessionRegistry>()
const activeClaudeMcpControls = new Set<ClaudeMcpControlService>()
const activeOrchestrators = new Set<ChatOrchestrator>()
const reaperStops = new Set<() => void>()
export function stopHeadlessSessions(): void {
  for (const stop of reaperStops) stop()
  reaperStops.clear()
  for (const registry of activeRegistries) registry.disposeAll()
  activeRegistries.clear()
  // Sign-ins keep a Claude CLI (and its OAuth callback listener) open; close them with the host.
  for (const control of activeClaudeMcpControls) control.dispose()
  activeClaudeMcpControls.clear()
  // Parked Claude CLIs end on their own once stdin closes, but close them deliberately.
  for (const orchestrator of activeOrchestrators) void orchestrator.disposeClaudeSessions().catch(() => {})
  activeOrchestrators.clear()
  disposeSnapshotScratch()
}
