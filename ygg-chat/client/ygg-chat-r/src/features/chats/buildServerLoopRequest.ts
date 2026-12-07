/**
 * buildServerLoopRequest — pure builder for the headless chat request (Phase 1).
 *
 * Returns the relative headless route `path` (resolved to the local server origin
 * by runServerChatLoop via buildLocalApiUrl) and the JSON `body`. Reuses values
 * already resolved inside the sendMessage/edit/branch thunks, so the shim just
 * forwards its locals.
 *
 * Notes / invariants (see Phase 1 spec):
 * - MUST send provider ('lmstudio'|'zai'|'deepseek'|'openrouterbyok'|'bedrock'|'openaichatgpt'|'claude') and modelName,
 *   or the server silently defaults to openaichatgpt / gpt-5.6-sol.
 * - `content` is the RAW first-turn user text; the server owns the multi-turn loop.
 * - supplemental systemPrompt is intentionally OMITTED: the server assembles the final
 *   prompt from renderer-selected operation-mode baselines + project/conversation prompts.
 *   The baseline fields replace the server defaults rather than double-wrapping them.
 * - attachmentsBase64 is turn-1 only (sent once on the initial request).
 */

import { allowsMaxReasoning, isReasoningLevel, limitReasoningEffort, type ReasoningLevel } from '../../../../../shared/reasoningLevel'
import { newClientId } from '../../helpers/clientId'
import { isClaudeProvider } from '../../../../../shared/claudeProvider'
import type { ContextDirectorySettings } from '../../../../../shared/contextDirectories'

export type ServerLoopOperation = 'send' | 'edit' | 'branch'

export interface ServerLoopToolInput {
  name: string
  description?: string
  inputSchema?: Record<string, any>
  enabled?: boolean
  isMcp?: boolean
  isCustom?: boolean
}

export interface BuildServerLoopRequestParams {
  conversationId: string
  /** send/branch: the raw user text; edit: the new content. */
  content: string
  provider: string
  modelName?: string
  userId?: string | null
  userDisplayName?: string
  /** send: post-compaction parent; branch: parentId; edit: originalMessage.parent_id. */
  parentId?: string | null
  /** branch: the message branched FROM; edit: the message being edited. Required for those ops. */
  messageId?: string | null
  operationMode: 'plan' | 'execute'
  /** Stable combined Chat/Agent baseline (mode is announced in transcript messages). */
  operationModePrompt?: string | null
  /** Legacy request field; new clients send only the combined operationModePrompt. */
  agentModePrompt?: string | null
  /** Baseline inherited by server-owned subagent tool calls. */
  subagentModePrompt?: string | null
  planModeVerbosity?: 'concise' | 'normal' | 'detailed'
  think?: boolean
  reasoningConfig?: unknown
  /** Branch-chosen level, recorded as meta.reasoningLevel; independent of what the model supports. */
  reasoningLevel?: ReasoningLevel
  /** Persisted user preference for reasoning effort in child subagents. */
  subagentReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  imageConfig?: unknown
  rootPath?: string | null
  fullAccess?: boolean
  /** Deferred toggle notice for this conversation, acknowledged after persistence. */
  fullAccessNotificationId?: string
  conversationContext?: string | null
  projectContext?: string | null
  attachmentsBase64?: unknown[] | null
  selectedFiles?: unknown[]
  tools?: ServerLoopToolInput[]
  streamId: string
  /** In-repo config directories to read/write (docs §11.4). Omitted => server defaults. */
  contextDirectories?: ContextDirectorySettings | null
  /** Renderer auto-memory toggle; forwarded verbatim so `false` disables MEMORY.md loading. */
  autoMemoryEnabled?: boolean
  /** Exact lineage currently selected in the renderer; omitted for a new/unselected conversation. */
  currentLineageId?: string | null
  /** Stable idempotency/correlation identity for this operation. Generated when omitted. */
  operationId?: string
  /**
   * Interactive tool-permission policy. Forwarded VERBATIM (never coerced): true =
   * auto-approve; false = server pauses per tool for a permission decision; undefined =
   * server default (auto-approve). The 3 shims pass state.chat.toolAutoApprove (a boolean).
   */
  toolAutoApprove?: boolean
  /** Claude auto mode preference; sent as claudePermissionMode only for Claude with toolAutoApprove off. */
  claudeAutoMode?: boolean
  /** Claude ultracode preference; sent as claudeUltracode only for Claude. */
  claudeUltracode?: boolean
  /** Claude native plan mode; sent as claudePlanMode only for Claude. */
  claudePlanMode?: boolean
  /**
   * Phase 3: opt into the server-owned loop's chat hooks (parity with the renderer's
   * always-on-in-electron hooks). The 3 shims pass isElectronMode. Forwarded verbatim.
   */
  hooksEnabled?: boolean
  /** Passed to hook scripts as lookup.localApiBase; the shims pass getCachedLocalApiBase(). */
  localApiBase?: string | null
  /**
   * The resolved OpenRouter sampling temperature (OpenRouter BYOK).
   * Undefined for lmstudio/zai (resolveOpenRouterTemperature returns undefined), so
   * it is omitted from those bodies — keeping the local-provider request unchanged.
   */
  temperature?: number
  /**
   * Optional priority service tier for Codex and OpenRouter BYOK.
   * Other provider shims omit it, so their request bodies remain unchanged.
   */
  serviceTier?: 'priority'
  /**
   * ChatGPT (openaichatgpt) auth, forwarded from the renderer's getValidTokens() so
   * the server's OpenAiChatgptProvider uses them directly instead of depending on its
   * token-store row. Forwarded only-when-set; the server also parses them from the
   * Authorization / ChatGPT-Account-Id headers, and falls back to its store otherwise.
   */
  accessToken?: string | null
  accountId?: string | null
  /**
   * Auto-compaction / context settings for the server-owned loop. Previously dropped, so the
   * server always applied its defaults (compaction ran even when disabled; the trigger used a
   * per-model default window instead of the selected model's). Forwarded only-when-set:
   * autoCompactionEnabled is sent even when false (that is how the user disables it).
   */
  /** Existing server contract: explicitly create a child instead of ordinary head admission. */
  isBranch?: boolean
  manualCompaction?: boolean
  autoCompactionEnabled?: boolean
  /** The SELECTED model's context window; sizes the compaction trigger (server falls back per-model). */
  contextLength?: number
  /** Compaction trigger threshold %; omitted => server default (85). */
  compactionThresholdPercent?: number
  /** Provider/model/prompt for the summarization pass; null => server uses the current chat provider/model/default prompt. */
  compactionProvider?: string | null
  compactionModelName?: string | null
  compactionSystemPrompt?: string | null
}

export interface ServerLoopRequest {
  path: string
  body: Record<string, unknown>
}

function shapeTools(tools?: ServerLoopToolInput[]): Array<{ name: string; description?: string; inputSchema: Record<string, any> }> | undefined {
  // undefined => caller omitted tools => let the server use its default set.
  // A provided array (even all-disabled -> []) is authoritative: send it verbatim so
  // the server does NOT substitute defaults and auto-run tools the user disabled.
  if (!Array.isArray(tools)) return undefined
  return tools
    .filter(t => t.enabled !== false && !t.isCustom && !t.isMcp && !t.name.startsWith('mcp__'))
    .map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    }))
}

const generateOperationId = newClientId

export function buildServerLoopRequest(operation: ServerLoopOperation, params: BuildServerLoopRequestParams): ServerLoopRequest {
  const { conversationId } = params

  let path: string
  if (operation === 'send') {
    path = `/conversations/${conversationId}/messages`
  } else if (operation === 'branch') {
    if (!params.messageId) throw new Error('branch requires messageId (the message branched from)')
    path = `/conversations/${conversationId}/messages/${params.messageId}/branch`
  } else {
    if (!params.messageId) throw new Error('edit requires messageId (the message being edited)')
    path = `/conversations/${conversationId}/messages/${params.messageId}/edit-branch`
  }

  const tools = shapeTools(params.tools)
  // Resolve against the actual request target (which can differ from the visible composer
  // on historical branches). Keep reasoningLevel as the unclamped branch preference.
  const config = params.reasoningConfig
  const reasoningConfig = config && typeof config === 'object' && 'effort' in config && config.effort === 'max'
    && !allowsMaxReasoning(params.provider, params.modelName)
    ? { ...config, effort: limitReasoningEffort(config.effort, false) }
    : config

  const body: Record<string, unknown> = {
    ...(params.isBranch === true ? { isBranch: true } : {}),
    content: params.content,
    provider: params.provider,
    modelName: params.modelName,
    userId: params.userId ?? null,
    parentId: params.parentId ?? null,
    operationMode: params.operationMode,
    includeOperationModePrompt: true,
    planModeVerbosity: params.planModeVerbosity,
    think: params.think,
    reasoningConfig,
    subagentReasoningEffort: params.subagentReasoningEffort,
    imageConfig: params.imageConfig,
    rootPath: params.rootPath ?? null,
    fullAccess: params.fullAccess === true,
    fullAccessNotificationId: params.fullAccess === true ? params.fullAccessNotificationId : undefined,
    cwd: params.rootPath ?? null,
    conversationContext: params.conversationContext ?? null,
    projectContext: params.projectContext ?? null,
    selectedFiles: params.selectedFiles ?? [],
    attachmentsBase64: params.attachmentsBase64 ?? null,
    streamId: params.streamId,
    operationId: params.operationId ?? generateOperationId(),
    // Forward verbatim (no undefined -> false coercion): drives the server's pause gate.
    toolAutoApprove: params.toolAutoApprove,
    // Allow all wins: auto mode only replaces Ask, so classifier-uncertain calls still prompt.
    ...(params.claudeAutoMode && params.toolAutoApprove === false && isClaudeProvider(params.provider)
      ? { claudePermissionMode: 'auto' as const } : {}),
    ...(params.claudeUltracode && isClaudeProvider(params.provider) ? { claudeUltracode: true } : {}),
    ...(params.claudePlanMode && isClaudeProvider(params.provider) ? { claudePlanMode: true } : {}),
    // Phase 3 hooks: forward verbatim. The server gates on `=== true`, so undefined = off.
    hooksEnabled: params.hooksEnabled,
    localApiBase: params.localApiBase ?? null,
  }
  // Context directory setting + auto-memory toggle (docs §11.4): forward only when set.
  if (params.contextDirectories) body.contextDirectories = params.contextDirectories
  if (typeof params.autoMemoryEnabled === 'boolean') body.autoMemoryEnabled = params.autoMemoryEnabled
  // A lineage is meaningful only when the renderer is continuing an exact selected
  // branch. Omit null/undefined so legacy/new-conversation requests remain compatible.
  if (params.currentLineageId != null) body.lineageId = params.currentLineageId

  // Renderer-local prompt settings are unavailable to the Electron main process. Forward
  // each selected baseline separately so the server can preserve final prompt ordering
  // without appending a second operation-mode prompt.
  if (params.operationModePrompt != null) body.operationModePrompt = params.operationModePrompt
  if (params.agentModePrompt != null) body.agentModePrompt = params.agentModePrompt
  if (params.subagentModePrompt != null) body.subagentModePrompt = params.subagentModePrompt
  const userDisplayName = params.userDisplayName?.trim()
  if (userDisplayName) body.userDisplayName = userDisplayName

  // Send the tools array whenever the caller provided one (even []), so an
  // all-disabled set is respected; omit only when tools were not provided.
  if (tools !== undefined) body.tools = tools

  // Forward these only when set, so no undefined keys
  // reach the body and the lmstudio/zai request stays byte-for-byte unchanged.
  if (typeof params.temperature === 'number') body.temperature = params.temperature
  if (params.serviceTier !== undefined) body.serviceTier = params.serviceTier
  if (isReasoningLevel(params.reasoningLevel)) body.reasoningLevel = params.reasoningLevel
  // OAuth credentials are resolved exclusively by the server.

  // Auto-compaction / context settings: forward only-when-set (server keeps its default when
  // a field is absent). autoCompactionEnabled is sent even when false — that disables it.
  if (params.manualCompaction) body.manualCompaction = true
  if (typeof params.autoCompactionEnabled === 'boolean') body.autoCompactionEnabled = params.autoCompactionEnabled
  if (typeof params.contextLength === 'number') body.contextLength = params.contextLength
  if (typeof params.compactionThresholdPercent === 'number')
    body.compactionThresholdPercent = params.compactionThresholdPercent
  if (params.compactionProvider != null) body.compactionProvider = params.compactionProvider
  if (params.compactionModelName != null) body.compactionModelName = params.compactionModelName
  if (params.compactionSystemPrompt != null) body.compactionSystemPrompt = params.compactionSystemPrompt

  return { path, body }
}
