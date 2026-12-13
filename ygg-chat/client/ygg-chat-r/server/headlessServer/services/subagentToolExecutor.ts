import { resolveProviderRoute } from './providerRouter.js'
import { assertSubagentAllowed, delegationProvider, selectionError, type SubagentCatalog } from './subagentCatalog.js'
import { PARENT_ONLY_TOOLS, subagentToolAllowlist } from '../../../../../shared/hostSubagentPreferences.js'
import { DEFAULT_OPENROUTER_BYOK_MODEL } from '../providers/hyperRouterOpenRouterProvider.js'
import { DEFAULT_DEEPSEEK_MODEL } from '../providers/hyperRouterDeepSeekProvider.js'
import { randomUUID } from 'node:crypto'
import type { HeadlessSubagentStreamRequest } from '../../../../../shared/headlessApi.js'
import type { MessageQueueSnapshot, QueuedMessageView } from '../../../../../shared/queuedMessages.js'
import type { ProviderToolCall } from '../providers/providerTypes.js'
import type { SubagentRunRow, SubagentRunStatus } from '../persistence/subagentRunRepo.js'
import type { ToolExecutionContext, ToolExecutor } from './toolLoopService.js'
import { getHeadlessSubagentModePrompt } from './headlessSystemPrompt.js'
import { resolveToolAliases } from '../../../../../shared/toolNameAliases.js'
import { renderContextSection } from '../../../../../shared/contextInjection.js'
import { getConversationContext } from '../../context/contextSessionRegistry.js'
import { resolveAgentMemoryDirectory, type AgentDefinition } from '../../context/agentsLoader.js'
import { MEMORY_INDEX_FILE, readMemoryIndex } from '../../context/autoMemory.js'
import { tryGetServerConfig } from '../../serverHost.js'

const DEFAULT_SUBAGENT_MODEL = 'gpt-5.6-sol'

export interface ProgrammaticSubagentRunner {
  runForTool(request: HeadlessSubagentStreamRequest, signal: AbortSignal): Promise<string>
}

/**
 * Everything the subagent_manager interceptor needs from the run service. The
 * SubagentRunService implements it; tests provide a fake. spawn/cancel/isActive
 * come from the Phase 1 engine; getRunByHandle/listByLineage are the read side
 * that enforces branch ownership.
 */
export interface SubagentManagerRunner {
  spawnDetached(
    request: HeadlessSubagentStreamRequest
  ): Promise<{ handle: string | null; runId: string; streamId: string }>
  spawnBlocking(
    request: HeadlessSubagentStreamRequest,
    signal: AbortSignal
  ): Promise<{
    handle: string | null
    runId: string
    streamId: string
    status: SubagentRunStatus
    result: string
    error: string | null
  }>
  resumeDetached(
    runId: string,
    request: HeadlessSubagentStreamRequest
  ): Promise<{ handle: string | null; runId: string; streamId: string } | null>
  send(handle: string, message: string, requestId: string): QueuedMessageView | null
  getMessageQueue(handle: string): MessageQueueSnapshot | null
  cancel(handle: string): boolean
  isActive(handle: string): boolean
  waitForTerminal(handle: string, signal?: AbortSignal, expectedAttempt?: number): Promise<SubagentRunRow | null>
  getRunByHandle(handle: string): SubagentRunRow | null
  listByLineage(lineageId: string, status?: SubagentRunStatus): SubagentRunRow[]
}

function parseArguments(toolCall: ProviderToolCall): Record<string, any> {
  if (typeof toolCall.arguments !== 'string') return toolCall.arguments ?? {}
  try {
    const parsed = JSON.parse(toolCall.arguments)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Docs §6.4: everything a `<configDir>/agents/<name>.md` definition contributes to
 * a child run. The body is the subagent system prompt; instruction files (§2) are
 * appended unless `omitClaudeMd`; `skills:` bodies and the agent's own MEMORY.md
 * follow. Built per spawn, so the child's system prompt is stable for one repo and
 * still caches across runs.
 */
async function buildAgentDefinitionParts(
  agent: AgentDefinition | null,
  context: ToolExecutionContext
): Promise<{ systemPromptParts: string[]; tools: string[] | undefined; disallowedTools: string[]; maxTurns?: number }> {
  const loader = getConversationContext(context.conversationId)
  const systemPromptParts: string[] = []
  if (agent) systemPromptParts.push(agent.body)

  if (loader && !(agent?.omitClaudeMd ?? false)) {
    try {
      const launch = await loader.buildLaunchInjection(new Set(), 'session_start')
      if (launch) systemPromptParts.push(launch.text)
    } catch (error) {
      console.warn('[subagent] instruction files skipped', error instanceof Error ? error.message : error)
    }
  }

  if (!agent) return { systemPromptParts, tools: undefined, disallowedTools: [] }

  if (loader && agent.skills.length > 0) {
    for (const name of agent.skills) {
      const skill = await loader.findSkill(name)
      if (!skill || skill.frontmatter.disableModelInvocation) {
        console.debug(`[subagent] agent "${agent.name}" skill "${name}" not preloaded (missing or not model-invocable)`)
        continue
      }
      systemPromptParts.push(renderContextSection(loader.renderSkillEntry(skill, null, `skill ${skill.name}, preloaded for agent ${agent.name}`)))
    }
  }

  const dataDir = tryGetServerConfig()?.dataDir ?? null
  const rootPath = context.rootPath ?? loader?.rootPath ?? null
  if (agent.memory && dataDir && rootPath) {
    const memoryDir = resolveAgentMemoryDirectory(agent, {
      dataDir,
      rootPath,
      writeDir: context.contextDirectories?.writeDir ?? loader?.settings.writeDir ?? '.ygg',
    })
    if (memoryDir) {
      const index = await readMemoryIndex(memoryDir)
      systemPromptParts.push(
        [
          `# Agent memory`,
          `Your persistent memory directory is \`${memoryDir}\`. Keep \`${MEMORY_INDEX_FILE}\` there as a short index (first 200 lines are loaded) and one file per fact beside it.`,
          index ? renderContextSection({ ...index, label: `agent ${agent.name} memory index` }) : `\`${MEMORY_INDEX_FILE}\` does not exist yet.`,
        ].join('\n\n')
      )
    }
  }

  const tools = agent.tools ? resolveToolAliases(agent.tools).names.filter(name => name !== 'subagent' && name !== 'subagent_manager') : undefined
  const disallowedTools = resolveToolAliases(agent.disallowedTools).names
  return { systemPromptParts, tools, disallowedTools, maxTurns: agent.maxTurns }
}

function childTools(context: ToolExecutionContext, ...restrictions: (string[] | undefined)[]) {
  const lists = [subagentToolAllowlist(context.subagentDefaults), ...restrictions,
    context.allowedToolNames && [...context.allowedToolNames]].filter((list): list is string[] => list !== undefined)
  return lists[0]?.filter(name => !PARENT_ONLY_TOOLS.has(name) && lists.every(list => list.includes(name)))
}

async function buildSubagentRequest(toolCall: ProviderToolCall, context: ToolExecutionContext, catalog?: SubagentCatalog): Promise<HeadlessSubagentStreamRequest> {
  const args = parseArguments(toolCall)
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt) throw new Error('Subagent requires a prompt')

  const defaults = context.subagentDefaults
  const managed = defaults?.selectionMode === 'model_managed'
  if (!managed && [args.provider, args.model, args.reasoningEffort].some(value => value !== undefined)) {
    selectionError('user_managed', 'Settings control provider, model and reasoning. Omit these arguments.')
  }
  const parent = context.provider?.trim() || 'openaichatgpt'
  const parentProvider = resolveProviderRoute(parent)
  const requestedProvider = managed ? args.provider : defaults?.defaultProvider || undefined
  // An omitted provider always follows the calling turn, even with an explicit model.
  const provider = delegationProvider(requestedProvider === undefined ? parent : requestedProvider)
  const exclusions = catalog?.exclusions(context) ?? defaults?.exclusions ?? []
  assertSubagentAllowed(exclusions, provider)
  if (provider === 'claude') selectionError('use_claude_bridge', 'Claude Code runs separately. Use claude_bridge start, or select a Graviton provider.')
  const providerDefault = provider === 'lmstudio' ? process.env.LMSTUDIO_MODEL || 'local-model'
    : provider === 'zai' ? process.env.ZAI_MODEL || 'glm-5.1'
    : provider === 'deepseek' ? process.env.DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL
    : provider === 'bedrock' ? process.env.AWS_BEDROCK_MODEL || 'anthropic.claude-3-5-sonnet-20241022-v2:0'
    : provider === 'openrouterbyok' ? DEFAULT_OPENROUTER_BYOK_MODEL
    : DEFAULT_SUBAGENT_MODEL
  const inherited = parentProvider === provider ? context.modelName : undefined
  let selection
  if (managed) {
    if (!catalog) selectionError('catalog_unavailable', 'Model-managed selection requires the host catalog.')
    selection = await catalog.select(provider, args.model === undefined ? inherited : args.model, args.reasoningEffort, context)
  }
  const modelName = selection?.modelName ?? (defaults?.defaultModel || inherited || providerDefault)
  assertSubagentAllowed(exclusions, provider, modelName)

  // Docs §6: an `agent_type` selects a `<configDir>/agents/<name>.md` definition.
  const agentTypeRaw =
    typeof args.agent_type === 'string' ? args.agent_type.trim() : typeof args.agentType === 'string' ? args.agentType.trim() : ''
  const loader = getConversationContext(context.conversationId)
  let agent: AgentDefinition | null = null
  if (agentTypeRaw) {
    agent = loader ? await loader.findAgent(agentTypeRaw) : null
    if (!agent) throw new Error(`Unknown agent type "${agentTypeRaw}". Use a name from the available agent types list, or omit agent_type.`)
  }
  const definition = await buildAgentDefinitionParts(agent, context)

  // Old clients can still narrow the set. They can never enable a disabled tool.
  const legacy = args.orchestratorMode === true ? args.tools : undefined
  for (const list of [legacy, args.excludeTools]) {
    if (list !== undefined && (!Array.isArray(list) || list.length > 200 || list.some(name => typeof name !== 'string' || !name.trim() || name.length > 200))) {
      selectionError('invalid_tools', 'Expected a list of tool names.')
    }
  }
  const tools = childTools(context, definition.tools?.includes('*') ? undefined : definition.tools,
    legacy && [...new Set<string>([...legacy, 'multi_call', 'repl'])])
  const denied = [...definition.disallowedTools, ...resolveToolAliases(args.excludeTools ?? []).names]
  context.signal?.throwIfAborted()
  const requestedSystemPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt.trim() : ''
  const inheritedSystemPrompt =
    typeof context.subagentSystemPrompt === 'string' && context.subagentSystemPrompt.trim()
      ? context.subagentSystemPrompt.trim()
      : getHeadlessSubagentModePrompt()
  const systemPrompt = [inheritedSystemPrompt, ...definition.systemPromptParts, requestedSystemPrompt].filter(Boolean).join('\n\n')

  return {
    agentType: agent?.name ?? null,
    disallowedTools: denied.length ? denied : undefined,
    maxTurns: definition.maxTurns && defaults ? Math.min(definition.maxTurns, defaults.maxTurns) : definition.maxTurns ?? defaults?.maxTurns,
    contextDirectories: context.contextDirectories ?? loader?.settings ?? null,
    conversationId: context.conversationId,
    parentMessageId: context.messageId,
    toolCallId: toolCall.id,
    streamId: context.streamId ?? null,
    // ToolExecutionContext gains lineage at the parent loop boundary. Keep the
    // structural intersection compatible while that additive type lands.
    lineageId: (context as ToolExecutionContext & { lineageId?: string | null }).lineageId ?? null,
    prompt,
    systemPrompt: systemPrompt || null,
    provider,
    authSessionId: provider === 'openaichatgpt' ? context.authSessions?.codex : undefined,
    modelName,
    tools,
    temperature: typeof args.temperature === 'number' ? args.temperature : undefined,
    reasoningEffort: managed ? selection?.reasoningEffort : defaults?.reasoningEffort ?? context.subagentReasoningEffort,
    think: selection?.think,
    serviceTier: provider === 'openaichatgpt' ? context.serviceTier : undefined,
    operationMode: context.operationMode ?? 'execute',
    autoApprove: context.autoApprove !== false,
    rootPath: context.rootPath ?? null,
    fullAccess: context.fullAccess === true,
    additionalRoots: context.additionalRoots ?? [],
    userId: null,
    toolTimeoutMs: context.timeoutMs,
    bashTimeoutMs: context.bashTimeoutMs,
    autoCompactionEnabled: context.autoCompactionEnabled,
    compactionThresholdPercent: context.compactionThresholdPercent,
    contextLength: selection?.contextLength ?? (modelName === inherited ? context.contextLength : undefined),
  }
}

/**
 * Build the request that continues an EXISTING run. Identity (conversation,
 * parent, tool call, lineage, provider, model, system prompt, prompt) comes from
 * the persisted run row so the resume targets the same content ownership; the
 * live context supplies the current permission ceiling. The run service intersects
 * this with the original launch policy saved on the first transcript row.
 */
function buildResumeRequest(run: SubagentRunRow, context: ToolExecutionContext): HeadlessSubagentStreamRequest {
  const provider = run.provider || context.provider || 'openaichatgpt'
  return {
    conversationId: run.conversation_id,
    parentMessageId: run.parent_message_id,
    toolCallId: run.tool_call_id,
    streamId: context.streamId ?? null,
    lineageId: run.lineage_id,
    prompt: run.prompt ?? '',
    systemPrompt: run.system_prompt ?? null,
    provider,
    modelName: run.model_name || context.modelName || DEFAULT_SUBAGENT_MODEL,
    tools: childTools(context),
    maxTurns: context.subagentDefaults?.maxTurns,
    authSessionId: provider === 'openaichatgpt' ? context.authSessions?.codex : undefined,
    reasoningEffort: context.subagentReasoningEffort,
    serviceTier: provider === 'openaichatgpt' ? context.serviceTier : undefined,
    operationMode: context.operationMode ?? 'execute',
    autoApprove: context.autoApprove !== false,
    rootPath: context.rootPath ?? null,
    fullAccess: context.fullAccess === true,
    additionalRoots: context.additionalRoots ?? [],
    userId: null,
    toolTimeoutMs: context.timeoutMs,
    bashTimeoutMs: context.bashTimeoutMs,
    autoCompactionEnabled: context.autoCompactionEnabled,
    compactionThresholdPercent: context.compactionThresholdPercent,
    contextLength: provider === context.provider ? context.contextLength : undefined,
  }
}

/**
 * Intercept the model-visible `subagent` tool before ordinary calls enter the
 * ToolOrchestrator registry. Child runs receive only the leaf executor, which
 * preserves the no-nested-subagents invariant.
 */
export function createSubagentDispatchExecutor(deps: {
  leafExecutor: ToolExecutor
  subagentRunner: ProgrammaticSubagentRunner
  catalog?: SubagentCatalog
}): ToolExecutor {
  return async (toolCall, context) => {
    if (toolCall.name !== 'subagent') return deps.leafExecutor(toolCall, context)

    const signal = context.signal ?? new AbortController().signal
    const request = await buildSubagentRequest(toolCall, context, deps.catalog)
    return deps.subagentRunner.runForTool(request, signal)
  }
}

const VALID_STATUSES: ReadonlySet<SubagentRunStatus> = new Set<SubagentRunStatus>([
  'running',
  'completed',
  'error',
  'aborted',
])

function normalizeStatusFilter(value: unknown): SubagentRunStatus | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim() as SubagentRunStatus
  return VALID_STATUSES.has(trimmed) ? trimmed : undefined
}

function normalizeHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.trim() || null
}

function isResumable(status: string): boolean {
  return status === 'error' || status === 'aborted'
}

/**
 * Branch ownership check. lineage_id is the anchor (distinct per parallel branch,
 * stable across turns/sends/resume); conversation_id is a defensive second gate.
 * A null owner lineage can never own a run — the anchor must be a real branch id,
 * so a legacy/unlineaged caller sees nothing rather than matching null==null.
 */
function ownsRun(run: SubagentRunRow, context: ToolExecutionContext): boolean {
  const owner = context.lineageId ?? null
  return !!owner && run.lineage_id === owner && run.conversation_id === context.conversationId
}

/** Concise, transcript-free view returned to the model for list/status/spawn. */
function toRunView(run: SubagentRunRow, live: boolean): Record<string, any> {
  const view: Record<string, any> = {
    handle: run.handle,
    runId: run.id,
    status: run.status,
    live,
    resumable: isResumable(run.status),
    promptPreview: (run.prompt ?? '').slice(0, 200),
    toolCallId: run.tool_call_id,
    turnsUsed: run.turns_used,
    toolCallsUsed: run.tool_calls_used,
    attempt: run.attempt,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
  }
  if (run.error) view.error = run.error
  if (run.status === 'completed' && run.final_response) view.result = run.final_response
  return view
}

function notOwnedResult(action: string, handle: string): Record<string, any> {
  // Deliberately identical whether the handle is unknown or owned by another
  // branch — a branch must not be able to probe another branch's handles.
  return {
    action,
    handle,
    found: false,
    message: `No sub-agent with handle ${handle} is owned by this branch.`,
  }
}

async function managerSpawn(
  runner: SubagentManagerRunner,
  toolCall: ProviderToolCall,
  context: ToolExecutionContext,
  args: Record<string, any>,
  catalog?: SubagentCatalog
): Promise<Record<string, any>> {
  const request = await buildSubagentRequest(toolCall, context, catalog)
  if (args.blocking === true) {
    const signal = context.signal ?? new AbortController().signal
    const outcome = await runner.spawnBlocking(request, signal)
    const result: Record<string, any> = {
      action: 'spawn',
      blocking: true,
      handle: outcome.handle,
      runId: outcome.runId,
      status: outcome.status,
      resumable: isResumable(outcome.status),
    }
    if (outcome.status === 'completed') result.result = outcome.result
    if (outcome.error) result.error = outcome.error
    return result
  }

  const { handle, runId, streamId } = await runner.spawnDetached(request)
  return {
    action: 'spawn',
    blocking: false,
    handle,
    runId,
    streamId,
    status: 'running',
    message:
      `Sub-agent started in the background with handle ${handle}. ` +
      `Keep working on independent tasks, then call subagent_manager {action:"wait", handle:"${handle}"} ` +
      `when you need its final result. Use status only for a non-blocking progress snapshot.`,
  }
}

function managerList(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>
): Record<string, any> {
  const owner = context.lineageId ?? null
  if (!owner) {
    return { action: 'list', count: 0, subagents: [], note: 'No branch lineage in context; nothing to list.' }
  }
  const statusFilter = normalizeStatusFilter(args.status)
  const runs = runner
    .listByLineage(owner, statusFilter)
    // Defense in depth: lineage is already per-branch, but re-scope by conversation.
    .filter(run => run.conversation_id === context.conversationId)
  return {
    action: 'list',
    count: runs.length,
    ...(statusFilter ? { statusFilter } : {}),
    subagents: runs.map(run => ({ ...toRunView(run, run.handle ? runner.isActive(run.handle) : false),
      messageQueue: run.handle ? runner.getMessageQueue(run.handle) : null })),
  }
}

function managerStatus(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>
): Record<string, any> {
  const handle = normalizeHandle(args.handle)
  if (!handle) throw new Error('subagent_manager status: a handle is required.')
  const run = runner.getRunByHandle(handle)
  if (!run || !ownsRun(run, context)) return notOwnedResult('status', handle)
  return { action: 'status', found: true, subagent: {
    ...toRunView(run, runner.isActive(handle)), messageQueue: runner.getMessageQueue(handle),
  } }
}

type RegisterSubagentWait = (runId: string, attempt: number, completion: Promise<Record<string, any>>,
  context: ToolExecutionContext, toolCallId: string) => Record<string, any>

async function managerWait(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>,
  registerWait?: RegisterSubagentWait,
  toolCallId?: string
): Promise<Record<string, any>> {
  const handle = normalizeHandle(args.handle)
  if (!handle) throw new Error('subagent_manager wait: a handle is required.')
  const run = runner.getRunByHandle(handle)
  if (!run || !ownsRun(run, context)) return notOwnedResult('wait', handle)

  if (registerWait) {
    // Subscribe without the foreground signal: ending the parent turn must not lose delivery.
    const attempt = run.attempt
    const completion = runner.waitForTerminal(handle, undefined, attempt).then(terminal => {
      if (!terminal || !ownsRun(terminal, context) || terminal.id !== run.id || terminal.attempt !== attempt) {
        throw new Error('Subagent attempt unavailable for completion delivery')
      }
      const text = terminal.final_response || terminal.error || ''
      return { handle, attempt: terminal.attempt, content: text.slice(0, 12000), truncated: text.length > 12000,
        job: { id: terminal.id, status: terminal.status, error: terminal.error,
          source: terminal.tool_call_id ? { action: 'spawn', toolCallId: terminal.tool_call_id, messageId: terminal.parent_message_id } : undefined } }
    })
    // Registration can fail closed at capacity; still consume a later lifecycle rejection.
    void completion.catch(() => {})
    const registration = registerWait(run.id, attempt, completion, context, toolCallId!)
    return { action: 'wait', found: true, ...registration, handle, watchHandle: registration.handle, runId: run.id, attempt,
      message: 'Completion watch registered. Do other work or end this turn; the result will be inserted into this branch automatically when autoResume is true. Do not poll.' }
  }
  const terminal = await runner.waitForTerminal(handle, context.signal)
  if (!terminal || !ownsRun(terminal, context)) return notOwnedResult('wait', handle)
  return { action: 'wait', found: true, subagent: {
    ...toRunView(terminal, runner.isActive(handle)), messageQueue: runner.getMessageQueue(handle),
  } }
}

function managerSend(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>
): Record<string, any> {
  const handle = normalizeHandle(args.handle)
  if (!handle) throw new Error('subagent_manager send: a handle is required.')
  const run = runner.getRunByHandle(handle)
  if (!run || !ownsRun(run, context)) return { ...notOwnedResult('send', handle), accepted: false }
  const requestId = args.requestId === undefined ? randomUUID() : args.requestId
  const entry = runner.send(handle, args.message, requestId)
  return {
    action: 'send', handle, found: true, accepted: !!entry,
    ...(entry ? { requestId: entry.requestId, delivery: entry } : { status: run.status }),
    message: entry
      ? `Instructions ${entry.requestId} are ${entry.status}. Delivery occurs at the next safe boundary, not mid-tool or mid-provider turn.`
      : `Sub-agent ${handle} is not accepting messages (terminal, aborting, preparing, or blocking); nothing was sent.`,
  }
}

function managerCancel(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>
): Record<string, any> {
  const handle = normalizeHandle(args.handle)
  if (!handle) throw new Error('subagent_manager cancel: a handle is required.')
  const run = runner.getRunByHandle(handle)
  if (!run || !ownsRun(run, context)) return { ...notOwnedResult('cancel', handle), cancelled: false }
  const cancelled = runner.cancel(handle)
  return {
    action: 'cancel',
    handle,
    cancelled,
    status: cancelled ? 'aborting' : run.status,
    message: cancelled
      ? `Sub-agent ${handle} is being aborted.`
      : `Sub-agent ${handle} is not currently running (status: ${run.status}); nothing to cancel.`,
  }
}

async function managerResume(
  runner: SubagentManagerRunner,
  context: ToolExecutionContext,
  args: Record<string, any>
): Promise<Record<string, any>> {
  const handle = normalizeHandle(args.handle)
  if (!handle) throw new Error('subagent_manager resume: a handle is required.')
  const run = runner.getRunByHandle(handle)
  if (!run || !ownsRun(run, context)) return { ...notOwnedResult('resume', handle), resumed: false }

  // Only a terminated run can resume. running -> already going; completed -> done.
  if (!isResumable(run.status)) {
    return {
      action: 'resume',
      handle,
      resumed: false,
      status: run.status,
      message:
        run.status === 'running'
          ? `Sub-agent ${handle} is already running; wait for it instead of resuming.`
          : `Sub-agent ${handle} already completed; there is nothing to resume.`,
    }
  }

  if (args.prompt !== undefined &&
    (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 200_000)) {
    throw new Error('subagent_manager resume: prompt must be nonblank and at most 200000 characters.')
  }
  const request = buildResumeRequest(run, context)
  request.resumePrompt = args.prompt
  const outcome = await runner.resumeDetached(run.id, request)
  if (!outcome) {
    // Lost the reopen CAS race (another caller resumed it, or it is no longer terminal).
    const latest = runner.getRunByHandle(handle)
    return {
      action: 'resume',
      handle,
      resumed: false,
      status: latest?.status ?? run.status,
      message: `Sub-agent ${handle} could not be resumed because its status changed; use wait if it is running, or status for a snapshot.`,
    }
  }
  return {
    action: 'resume',
    handle,
    runId: outcome.runId,
    streamId: outcome.streamId,
    resumed: true,
    status: 'running',
    message:
      `Sub-agent ${handle} resumed in the background from its saved transcript. ` +
      `Call subagent_manager {action:"wait", handle:"${handle}"} when you need its final result.`,
  }
}

/**
 * Intercept the global `subagent_manager` tool before ordinary calls reach the
 * registry. Every action reads the full ToolExecutionContext (crucially
 * `lineageId`, which an orchestrator-registered handler would drop) so list /
 * status / wait / send / cancel / resume can enforce branch ownership. Non-manager tools —
 * including the legacy `subagent` tool — fall through to the leaf executor
 * (compose this over createSubagentDispatchExecutor). This never runs for a
 * child, so no-nested-subagents holds.
 */
export function createSubagentManagerExecutor(deps: {
  leafExecutor: ToolExecutor
  runner: SubagentManagerRunner
  catalog?: SubagentCatalog
  /** Trusted main-chat watcher registration; omitted for legacy blocking callers. */
  registerWait?: RegisterSubagentWait
  /** Voice orchestrators want detached results even when the model forgets to wait. */
  autoWatch?: (context: ToolExecutionContext) => boolean
}): ToolExecutor {
  return async (toolCall, context) => {
    if (toolCall.name !== 'subagent_manager') return deps.leafExecutor(toolCall, context)

    const args = parseArguments(toolCall)
    const action = typeof args.action === 'string' ? args.action.trim() : ''
    switch (action) {
      case 'providers':
      case 'search_models':
        if (!deps.catalog) selectionError('catalog_unavailable', 'Provider discovery is unavailable.')
        return deps.catalog.discover(args, context)
      case 'spawn':
      case 'resume': {
        const result = action === 'spawn' ? await managerSpawn(deps.runner, toolCall, context, args, deps.catalog)
          : await managerResume(deps.runner, context, args)
        if (result.status === 'running' && result.handle && deps.registerWait && deps.autoWatch?.(context)) {
          try {
            const registration = await managerWait(deps.runner, context, { handle: result.handle }, deps.registerWait, toolCall.id)
            if (registration.autoResume) result.message = 'Completion delivery is already registered. Report the outcome to voice when received.'
          } catch {
            // A registration failure must not turn a successful spawn into a retry.
            result.message = 'Agent started, but automatic delivery failed. Use wait or status with this handle.'
          }
        }
        return result
      }
      case 'list':
        return managerList(deps.runner, context, args)
      case 'status':
        return managerStatus(deps.runner, context, args)
      case 'wait':
        return managerWait(deps.runner, context, args, deps.registerWait, toolCall.id)
      case 'send':
        return managerSend(deps.runner, context, args)
      case 'cancel':
        return managerCancel(deps.runner, context, args)
      default:
        throw new Error(
          `subagent_manager: unknown action "${action || '(missing)'}". Use providers | search_models | spawn | list | status | wait | send | cancel | resume.`
        )
    }
  }
}
