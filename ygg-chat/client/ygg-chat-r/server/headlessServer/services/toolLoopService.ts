import { reportTool, type VoiceProgress } from './voiceContext.js'
import { getAuthManager } from '../../auth/runtime.js'
import type { HeadlessStreamEvent } from '../../../../../shared/headlessApi.js'
import type { ModelRequestMeasurement } from '../../../../../shared/runStatistics.js'
import { MessageRepo } from '../persistence/messageRepo.js'
import { ToolInvocationRepo } from '../persistence/toolInvocationRepo.js'
import { TreeMessageSink, type MessageSink } from './messageSink.js'
import {
  attachPartialOutput,
  type ProviderGenerateInput,
  type ProviderGenerateOutput,
  type ProviderPartialOutput,
  type ProviderToolCall,
  type ProviderToolDefinition,
} from '../providers/providerTypes.js'
import { ProviderRouter, normalizeProviderRoute } from './providerRouter.js'
import { persistWithFallback, type ToolResultPersistencePolicy } from './toolResultPersistenceService.js'
import { sanitizeToolResultContentForModel } from '../providers/toolResultSanitizer.js'
import type { ContextDirectorySettings } from '../../../../../shared/contextDirectories.js'
import {
  LABEL_HOOK_CONTEXT,
  collectLoadedContextPaths,
  foldContextInjectionsForModel,
  renderInjectionEntries,
  toContextInjectionBlock,
  type ContextInjectionEntry,
} from '../../../../../shared/contextInjection.js'
import {
  attachChatErrorCode,
  classifyChatError,
  formatProviderErrorForAssistant,
  getAttachedChatErrorCode,
  isTransientProviderError,
  type FormattedProviderError,
} from '../providers/providerErrorFormatter.js'
import { buildChatErrorEnvelope, type ChatErrorCode } from '../../../../../shared/chatErrors.js'
import { trimHistoryToLatestCompaction, finaliseCompactionContent } from './compactionService.js'
import { compactionInstruction, compactionResumeInstruction, contextUsageAfterCompaction, excludeAbandonedCompactionControls } from '../../../../../shared/compaction.js'
import { calculateBranchContextUsage } from '../../../shared/contextTokenEstimate.js'
import type { BranchContextStatus } from './contextStatusTool.js'
import { assertToolAllowedForOperationMode, filterToolsForOperationMode, requiresAgentMode } from '../../../../../shared/operationModeToolPolicy.js'
import type { OperationModeControl } from './operationModeControl.js'
import { createOperationModeSwitcher, type OperationModeSwitcher } from './operationModeSwitchTool.js'
import {
  extractContextUsageFromBlocks,
  openAIModelContextLength,
  resolveOpenAIContinuationCompaction,
  type ContextUsage,
} from '../../../../../shared/contextUsage.js'

export interface ToolExecutionContext {
  conversationId: string
  messageId: string
  streamId?: string | null
  rootPath?: string | null
  fullAccess?: boolean
  /** Extra conversation roots (conversations.additional_cwds) tools may use besides rootPath. */
  additionalRoots?: string[]
  operationMode?: 'plan' | 'execute'
  provider?: string
  modelName?: string
  autoApprove?: boolean
  autoCompactionEnabled?: boolean
  compactionThresholdPercent?: number
  contextLength?: number
  /** Parent request's service tier, inherited by Codex subagents. */
  serviceTier?: 'priority'
  subagentDefaults?: import('../../../../../shared/hostSubagentPreferences.js').HostSubagentPreferences
  subagentReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  /** Renderer-selected baseline inherited by server-owned child subagents. */
  subagentSystemPrompt?: string | null
  authSessions?: { codex: string }
  timeoutMs?: number
  bashTimeoutMs?: number
  signal?: AbortSignal
  /** Policy-aware executor used by composite tools for each nested call. */
  nestedExecutor?: ToolExecutor
  /** Prevents a batch from re-entering multi_call indirectly through REPL. */
  insideMultiCall?: boolean
  /** REPL's capture policy for calls inside a captured batch, including hook rewrites. */
  assertReplCaptureAllowed?: (call: ProviderToolCall) => void
  /** Host-owned tool allowlist; child REPL writer/private-fallback identity. */
  allowedToolNames?: ReadonlySet<string>
  replOwnerId?: string
  /** Durable execution identity of the currently executing parent tool. */
  parentToolInvocationId?: string | null
  lineageId?: string | null
  /** Run-local meter callback; never uses renderer navigation or another branch. */
  getContextStatus?: () => BranchContextStatus
  /** Run-local `switch_mode` handler; absent unless the run has live mode control. */
  switchOperationMode?: OperationModeSwitcher
  /** In-repo config directory setting of the parent chat (docs §11.4); subagents inherit it. */
  contextDirectories?: ContextDirectorySettings | null
}

export type ToolExecutor = (toolCall: ProviderToolCall, context: ToolExecutionContext) => Promise<any>

export type ToolLoopCompactor = (input: {
  conversationId: string
  parentMessageId: string
  messages: any[]
  provider: string
  modelName: string
  userId?: string | null
  authSessionId?: string
  accessToken?: string | null
  accountId?: string | null
  systemPrompt?: string | null
  signal?: AbortSignal
}) => Promise<{ message: any }>

interface ToolLoopServiceDeps {
  /**
   * Message persistence port. Provide `sink` directly, or `messageRepo` to get
   * the default tree persistence (wrapped in TreeMessageSink). One is required.
   */
  messageRepo?: MessageRepo
  sink?: MessageSink
  providerRouter: ProviderRouter
  executeTool?: ToolExecutor
  toolInvocationRepo?: ToolInvocationRepo
  maxTurns?: number
  persistencePolicy?: Partial<ToolResultPersistencePolicy>
  providerTurnTimeoutMs?: number
  compactBranch?: ToolLoopCompactor
}

export interface ToolLoopRobustnessOptions {
  /** Retry a provider turn once when it comes back empty (no text/tools/image). */
  retryEmptyTurn?: boolean
  /** When tools ran but the loop ends with no visible answer, run one tool-free finalization turn. */
  finalizeOnSilentToolEnd?: boolean
  /** Override the finalization user instruction. */
  finalizationInstruction?: string
  /** Base delay (ms) before an empty-turn retry; jitter is added on top. */
  emptyTurnRetryDelayMs?: number
  /**
   * Retry a provider turn on a TRANSIENT provider error (429 / 408 / 5xx /
   * overloaded / usage-limit / timeout) before persisting the error and failing
   * the turn. The turn counter is not advanced across retries; the error row is
   * persisted only once retries are exhausted. Off by default (main chat opts
   * out); subagents opt in.
   */
  retryProviderError?: boolean
  /** Max provider-error retries before giving up. Default 2 (=> up to 3 total attempts). */
  maxProviderRetries?: number
  /** Base backoff (ms) before a provider-error retry; multiplied by attempt, plus jitter. */
  providerRetryBackoffMs?: number
}

/**
 * Phase 3 chat-hook adapter. Supplied only by the ChatOrchestrator (via a
 * ChatHookSession) when hooks are enabled for the run; absent for subagents/tests,
 * which then behave exactly as before. Implemented in chatHookService.ts.
 */
export interface ToolLoopHooks {
  /** Shared accumulator the executor (Pre/Post/Failure) and the loop (Stop) both push to. */
  hookContext: string[]
  /**
   * Fold the currently-accumulated hook context onto the run's base system prompt.
   * MUST return the base unchanged (possibly null) when nothing is accumulated.
   */
  foldSystemPrompt(baseSystemPrompt: string | null): string | null
  /** Stop hook: returns true to force one more turn on a would-be natural stop. */
  runStop(params: { assistantMessage: any; streamId: string | null; compactionPhase?: 'summarising' }): Promise<boolean>
  /** PreCompact hook (`trigger: auto`), fired before an in-loop compaction. Optional. */
  runPreCompact?(): Promise<void>
  /** SessionStart hook with `source: compact`, fired after an in-loop compaction. Optional. */
  runSessionStart?(source: 'startup' | 'compact'): Promise<void>
}

/**
 * Per-run auto-loaded context source (docs §11.3 decisions 7 and §2.6). Supplied by
 * the ChatOrchestrator when the conversation has a root path; absent for
 * subagents/tests => no lazy loads and no post-compaction re-injection.
 */
export interface ToolLoopContextLoader {
  /** Nested AGENTS.md / CLAUDE.md, path-scoped rules and skills triggered by a tool call. */
  collectLazyInjections(toolCall: ProviderToolCall, alreadyLoaded: ReadonlySet<string>): Promise<ContextInjectionEntry[]>
  /** Launch set re-read from disk plus invoked skill bodies, delivered after a compaction summary. */
  buildPostCompactionInjection(
    historyBeforeCompaction: ReadonlyArray<unknown>
  ): Promise<{ text: string; files: string[]; reason: string } | null>
}

/** Persists a `meta.kind === 'context_injection'` user row and returns the stored message. */
export type ContextInjectionPersister = (input: { parentId: string; text: string; files: string[]; reason: string }) => any

/**
 * Where hook `additionalContext` lands (docs §11.5 rule 3). `transcript` (default)
 * appends it to the tool result / next user turn so the system prompt stays byte-stable
 * and the provider prefix cache holds. `system_prompt` is the legacy per-iteration fold.
 */
export type HookContextPlacement = 'transcript' | 'system_prompt'

export interface ToolLoopRunInput {
  provider: string
  /** Main-run accounting only; excludes tools, hooks, and compaction calls. */
  onModelRequest?: (measurement: ModelRequestMeasurement) => void
  /** Recheck delegation policy before each attempt, including retries and compaction. */
  beforeProviderRequest?: () => void
  operation?: 'send' | 'repeat' | 'branch' | 'edit-branch'
  modelName: string
  conversationId: string
  /** Stable content lineage. Optional so subagent and legacy callers remain unaffected. */
  lineageId?: string | null
  assistantParentId: string | null
  history: any[]
  userContent: string
  systemPrompt?: string | null
  conversationContext?: string | null
  projectContext?: string | null
  think?: boolean
  temperature?: number
  userId?: string | null
  authSessionId?: string
  accessToken?: string | null
  accountId?: string | null
  attachmentsBase64?: any[] | null
  retrigger?: boolean
  executionMode?: 'server' | 'client'
  isBranch?: boolean
  isElectron?: boolean
  imageConfig?: any
  reasoningConfig?: any
  serviceTier?: 'priority'
  promptCacheRetention?: 'in_memory' | '24h'
  tools?: ProviderToolDefinition[]
  /**
   * Optional legacy per-turn definition refresh. Direct MCP definitions are always stripped;
   * manager discovery must not change the provider's tool prefix.
   */
  refreshTools?: (currentTools: ProviderToolDefinition[]) => ProviderToolDefinition[]
  /** Resolved at each safe turn boundary: a call can start or end mid-run. */
  voiceProgress?: () => VoiceProgress | undefined
  streamId?: string | null
  rootPath?: string | null
  fullAccess?: boolean
  /** Extra conversation roots (conversations.additional_cwds) tools may use besides rootPath. */
  additionalRoots?: string[]
  operationMode?: 'plan' | 'execute'
  modeControl?: OperationModeControl
  flushOperationMode?: (parentId: string | null, history: any[]) => any[]
  flushQueuedMessages?: (parentId: string | null, history: any[]) => Promise<{ rows: any[]; delivered: number }>
  closeInputQueue?: () => boolean
  /** @deprecated Mode switches no longer replace the system prompt. */
  agentSystemPrompt?: string | null
  /** Server-owned prompt to switch the current Plan-mode run to Agent mode. */
  requestOperationModeUpgrade?: (toolCall: ProviderToolCall) => Promise<boolean>
  toolTimeoutMs?: number
  bashTimeoutMs?: number
  /** Parent tool-approval policy, forwarded to server-owned subagent calls. */
  toolAutoApprove?: boolean
  /** Reasoning effort to apply to child subagent calls. */
  subagentDefaults?: import('../../../../../shared/hostSubagentPreferences.js').HostSubagentPreferences
  subagentReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  /** Renderer-selected baseline inherited by server-owned child subagents. */
  subagentSystemPrompt?: string | null
  authSessions?: { codex: string }
  autoCompactionEnabled?: boolean
  contextLength?: number
  /** Project/conversation meter prompts. Direct/subagent calls use their runtime prompts. */
  contextMeterPrompts?: unknown[]
  compactionThresholdPercent?: number
  compactionProvider?: string | null
  compactionModelName?: string | null
  compactionSystemPrompt?: string | null
  /** Idle manual compaction uses normal generation and ends after its summary. */
  manualCompaction?: boolean
  /** Per-run turn cap; clamped to [1, service maxTurns]. Defaults to service maxTurns. */
  maxTurns?: number
  /** Abort signal; checked between turns and before each tool, and forwarded to the provider. */
  signal?: AbortSignal
  /** Overrides the codex session / prompt-cache key (turnContext.conversationId). */
  providerSessionId?: string | null
  /** Forwarded to openaichatgpt so commentary text can back-fill an empty final answer. */
  allowCommentaryFallbackText?: boolean
  /** Opt-in robustness behaviors; all default off so main-chat behavior is unchanged. */
  robustness?: ToolLoopRobustnessOptions
  /**
   * Opt-in chat hooks (Phase 3). When present, the loop folds accumulated hook
   * context into each turn's system prompt and runs the Stop hook at a natural stop.
   * Absent (subagents/tests) => no fold, no Stop hook — behavior is unchanged.
   */
  hooks?: ToolLoopHooks
  /** Default `transcript`. See HookContextPlacement. */
  hookContextPlacement?: HookContextPlacement
  /** Auto-loaded context source for lazy loads and compaction re-injection. */
  contextLoader?: ToolLoopContextLoader
  /** Writes the post-compaction context row. Required for re-injection to persist. */
  persistContextInjection?: ContextInjectionPersister
  /** Forwarded to every tool call's ToolExecutionContext. */
  contextDirectories?: ContextDirectorySettings | null
}

export interface ToolLoopRunResult {
  finalAssistantMessage: any
  turnsUsed: number
  anyToolsExecuted: boolean
  providerError?: FormattedProviderError
}

export class ProviderErrorAssistantResponse extends Error {
  readonly assistantMessage: any
  readonly providerError: FormattedProviderError
  readonly turnsUsed: number

  constructor(input: { assistantMessage: any; providerError: FormattedProviderError; turnsUsed: number }) {
    super(input.providerError.originalMessage)
    this.name = 'ProviderErrorAssistantResponse'
    this.assistantMessage = input.assistantMessage
    this.providerError = input.providerError
    this.turnsUsed = input.turnsUsed
  }
}

export class ProviderEmptyResponseError extends Error {
  readonly provider: string
  readonly modelName: string
  readonly turnsUsed: number

  constructor(input: { provider: string; modelName: string; turnsUsed: number }) {
    super('Provider returned an empty response after retry')
    this.name = 'ProviderEmptyResponseError'
    this.provider = input.provider
    this.modelName = input.modelName
    this.turnsUsed = input.turnsUsed
    // Classified at construction so every throw site (the main loop and the
    // finalization turn) carries the code; nothing downstream has to match on
    // `name` or re-parse the message.
    attachChatErrorCode(this, 'provider_empty_response', { provider: input.provider })
  }
}

const DEFAULT_MAX_TURNS = 400
const DEFAULT_PROVIDER_TURN_IDLE_TIMEOUT_MS = 540_000
const EMPTY_TURN_RETRY_BASE_MS = 600
const EMPTY_TURN_RETRY_JITTER_MS = 400
const DEFAULT_MAX_PROVIDER_RETRIES = 2
const DEFAULT_PROVIDER_RETRY_BACKOFF_MS = 750
const PROVIDER_RETRY_JITTER_MS = 400
const DEFAULT_FINALIZATION_INSTRUCTION =
  'Summarize the tool results above and provide the final answer. Do not call tools. Be concise and complete.'
const THINKING_WRAPPER_PATTERN = /<thinking>[\s\S]*?<\/thinking>\s*/gi

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as any).name === 'AbortError'
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const error = new Error('The operation was aborted.')
  ;(error as any).name = 'AbortError'
  return error
}

function stripThinkingWrapper(text: string): string {
  if (!text) return ''
  return text.replace(THINKING_WRAPPER_PATTERN, '').trim()
}

/** Move accumulated hook context out of the shared buffer as injection entries. */
function drainHookContextEntries(hooks: ToolLoopHooks | undefined): ContextInjectionEntry[] {
  if (!hooks || hooks.hookContext.length === 0) return []
  const drained = hooks.hookContext.splice(0)
  return drained
    .map(text => (typeof text === 'string' ? text.trim() : ''))
    .filter(Boolean)
    .map(text => ({ path: '', label: LABEL_HOOK_CONTEXT, text, reason: 'hook' as const }))
}

function parseToolCallArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
}

/** `skill_manager activate` success → the skill body as a `skill` injection entry. */
function extractSkillActivationEntry(toolCall: ProviderToolCall, result: any): ContextInjectionEntry | null {
  if (toolCall.name !== 'skill_manager') return null
  const args = parseToolCallArguments(toolCall.arguments)
  if (args.action !== 'activate') return null
  const skill = result && typeof result === 'object' ? (result as any).skill : null
  if (!skill || typeof skill.instructions !== 'string' || !skill.instructions.trim()) return null
  const name = typeof skill.name === 'string' ? skill.name : 'skill'
  return {
    path: typeof skill.sourcePath === 'string' ? skill.sourcePath : '',
    label: `skill ${name} instructions`,
    text: skill.instructions,
    reason: 'skill',
  }
}

function stripSkillInstructionsForModel(result: any): any {
  const { instructions: _instructions, ...skill } = (result as any).skill
  return { ...(result as object), skill: { ...skill, instructions: '(delivered below as skill instructions)' } }
}

function outputHasImageBlock(output: ProviderGenerateOutput): boolean {
  return Array.isArray(output.contentBlocks) && output.contentBlocks.some(block => block?.type === 'image')
}

/** A turn is "empty" when it yields no tool calls, no image, and no text after stripping reasoning. */
function isEmptyTurnOutput(output: ProviderGenerateOutput): boolean {
  if (Array.isArray(output.toolCalls) && output.toolCalls.length > 0) return false
  if (outputHasImageBlock(output)) return false
  return stripThinkingWrapper(output.content || '').length === 0
}

function abortAwareSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError())
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(makeAbortError())
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Run one provider attempt with an ACTIVITY timeout, not a wall-clock deadline.
 * Each provider event calls `touch`, so a long response may stream for as long as it
 * needs. A genuinely idle attempt is fenced before its child signal is aborted; this
 * prevents a non-cooperative provider from emitting late chunks into a retry/error
 * path. Parent cancellation remains an AbortError and is never reclassified as a
 * provider timeout.
 */
function withIdleTimeoutAndAbort<T>(
  task: (context: { signal: AbortSignal; touch: () => void; isActive: () => boolean }) => Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
  partialOutput?: () => ProviderPartialOutput
): Promise<T> {
  const boundedTimeoutMs = Math.max(1_000, timeoutMs)
  const attemptController = new AbortController()

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      timer = null
      signal?.removeEventListener('abort', onParentAbort)
    }
    const settle = (operation: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      operation()
    }
    const onParentAbort = () => {
      settle(() => {
        attemptController.abort()
        reject(attachPartialOutput(makeAbortError(), partialOutput?.()))
      })
    }
    const armIdleTimer = () => {
      if (settled) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        const timeoutError = attachPartialOutput(
          attachChatErrorCode(new Error(`${label} timed out after ${boundedTimeoutMs}ms of inactivity`), 'provider_timeout'),
          partialOutput?.()
        )
        settle(() => {
          attemptController.abort()
          reject(timeoutError)
        })
      }, boundedTimeoutMs)
    }

    if (signal?.aborted) {
      onParentAbort()
      return
    }

    signal?.addEventListener('abort', onParentAbort, { once: true })
    armIdleTimer()

    let taskPromise: Promise<T>
    try {
      taskPromise = task({
        signal: attemptController.signal,
        touch: armIdleTimer,
        isActive: () => !settled,
      })
    } catch (error) {
      settle(() => reject(attachPartialOutput(error, partialOutput?.())))
      return
    }

    taskPromise.then(
      value => settle(() => resolve(value)),
      error => settle(() => reject(attachPartialOutput(error, partialOutput?.())))
    )
  })
}

function parseJsonArray(value: any): any[] {
  if (!value) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

function approximateTokens(value: unknown): number {
  if (value == null) return 0
  let serialized: string
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    serialized = String(value)
  }
  return Math.ceil(serialized.length / 4)
}

/**
 * Estimate the model-visible token cost of one history message for the compaction
 * projection. Deliberately NOT `approximateTokens(wholeRow)`: a persisted row duplicates
 * its text across `content`, `plain_text_content`, AND `content_blocks`, carries row
 * metadata (ids, children_ids, timestamps, note), and re-escapes the already-stringified
 * `content_blocks` — inflating the estimate several-fold. Count ONE canonical text
 * representation per message, and skip `role:'tool'` entries whose result is already merged
 * into the preceding assistant message's content_blocks. OpenAI uses this estimate for
 * auto-compaction only when there is no usable provider snapshot.
 */
export function estimateHistoryMessageTokens(message: unknown): number {
  if (message == null) return 0
  if (typeof message !== 'object') return approximateTokens(message)
  const msg = message as { role?: unknown; content?: unknown; content_blocks?: unknown }
  // Tool-result entries are also merged into the assistant row's content_blocks — count once.
  if (msg.role === 'tool') return 0
  // content_blocks (when present) is the richest single representation (text + tool_use +
  // tool_result); fall back to `content`. Take the larger so an empty blocks array does not
  // under-count. Estimate content_blocks as its raw string (no whole-row re-escaping).
  const blocks = msg.content_blocks
  const fromBlocks = blocks == null ? 0 : approximateTokens(typeof blocks === 'string' ? blocks : JSON.stringify(blocks))
  const fromContent = approximateTokens(msg.content)
  return Math.max(fromBlocks, fromContent)
}

function projectedReplayTokens(input: ToolLoopRunInput, history: any[]): number {
  return (
    approximateTokens(input.systemPrompt) +
    approximateTokens(input.conversationContext) +
    approximateTokens(input.projectContext) +
    history.reduce((total, message) => total + estimateHistoryMessageTokens(message), 0)
  )
}

function usageFromMessage(message: any): ContextUsage | null {
  const direct = message?.context_usage
  if (direct && typeof direct === 'object' && direct.provider === 'openai') return direct as ContextUsage
  return extractContextUsageFromBlocks(message?.content_blocks)
}

function getToolResultPersistedContent(result: any): any {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  if (Object.prototype.hasOwnProperty.call(result, 'persistedContent')) return result.persistedContent
  if (Object.prototype.hasOwnProperty.call(result, 'displayContent')) return result.displayContent
  return result
}

function getToolResultModelContent(result: any): any {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return getToolResultPersistedContent(result)
  if (Object.prototype.hasOwnProperty.call(result, 'modelContent')) return result.modelContent
  return getToolResultPersistedContent(result)
}

export function toToolResultContent(result: any): string {
  const persistedContent = getToolResultPersistedContent(result)
  if (typeof persistedContent === 'string') return persistedContent
  try {
    // Coalesce undefined -> null so this always returns a string (JSON.stringify(undefined)
    // is the JS value `undefined`, not "null"). Mirrors the renderer's
    // serializeToolResultContent(getToolResultPersistedContent(result)) which does
    // JSON.stringify(content ?? null) — keeps the persisted tool_result block AND the
    // PostToolUse hook payload's tool_result identical across renderer/server.
    return JSON.stringify(persistedContent ?? null)
  } catch {
    return String(persistedContent ?? null)
  }
}

function toModelToolResultContent(content: string, toolName?: string | null): string {
  const sanitized = sanitizeToolResultContentForModel(content, toolName ?? null)
  if (typeof sanitized === 'string') return sanitized
  try {
    return JSON.stringify(sanitized ?? null)
  } catch {
    return String(sanitized)
  }
}

const INCOMPLETE_TOOL_RESULT = 'Tool execution did not complete.'
const TOOL_DENIED_PATTERN = /\bdenied\b|\bdeclin(?:e|ed|es)\b|\brejected by the user\b|\buser cancell?ed\b|\bnot approved\b/
const TOOL_POLICY_PATTERN = /\bagent mode\b|\bplan mode\b|\bchat mode\b|\bnot available in\b|\bnot allowed in\b|operation mode/
const TOOL_TIMEOUT_PATTERN = /\btimed out\b|\btimeout\b|\betimedout\b/
const MCP_TRANSPORT_PATTERN =
  /\b(?:unavailable|unreachable|not connected|disconnected|no such server|failed to (?:connect|start|spawn)|connection (?:closed|refused|reset)|transport|econnrefused|econnreset|enoent|server exited)\b/

/**
 * Which failure was this, in the shared vocabulary?
 *
 * A code attached upstream always wins — `chatHookService` already tags a PreToolUse
 * `deny` as `tool_denied`, and the orchestrator tags a user Deny the same way. The
 * heuristics below only cover errors that reach us as bare prose. The distinction is
 * not cosmetic: a Deny and a Plan-mode block are the tool behaving exactly as
 * configured, and must never be presented (or styled) as a crash.
 */
function classifyToolExecutionErrorCode(error: unknown, toolName?: string | null): ChatErrorCode {
  const attached = getAttachedChatErrorCode(error)
  if (attached) return attached

  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (TOOL_DENIED_PATTERN.test(message)) return 'tool_denied'
  if (TOOL_POLICY_PATTERN.test(message)) return 'tool_blocked_by_policy'
  if (TOOL_TIMEOUT_PATTERN.test(message)) return 'tool_timeout'

  const isMcpTool = typeof toolName === 'string' && toolName.startsWith('mcp__')
  if ((isMcpTool || message.includes('mcp')) && MCP_TRANSPORT_PATTERN.test(message)) return 'mcp_unavailable'

  return 'tool_failed'
}

/** What the MODEL should do next. Deliberately imperative — this is not user prose. */
function toolFailureModelGuidance(code: ChatErrorCode): string {
  switch (code) {
    case 'tool_denied':
      return 'The user declined this tool call. Do NOT call it again. Continue without it, or ask the user how to proceed.'
    case 'tool_blocked_by_policy':
      return 'This tool is not permitted in the current mode. Do NOT call it again. Continue with the tools that are available.'
    case 'tool_timeout':
      return 'This tool exceeded its time budget. Only call it again with a narrower or cheaper input.'
    case 'mcp_unavailable':
      return 'The MCP server backing this tool is unreachable. Do NOT call its tools again in this reply.'
    default:
      return 'This tool call FAILED. Do NOT repeat the identical call — change the arguments or take a different approach.'
  }
}

/**
 * State the failure inside the tool result's TEXT, because no provider on this
 * server puts the `is_error` flag on the wire:
 *
 *  - openRouter rebuilds a `role:'tool'` history entry from a fixed field list
 *    (`normalizeHistoryMessage`), which has no `is_error`;
 *  - lmStudio emits an OpenAI chat-completions `role:'tool'` message, whose schema
 *    has no failure field;
 *  - openaiChatgpt emits a Responses `function_call_output`, likewise;
 *  - hyperRouter reads tool results ONLY out of the assistant row's `content_blocks`
 *    and ignores `role:'tool'` entries entirely.
 *
 * The flag is still set on both carriers (see the call sites) for any consumer that
 * does honour it, but the text is the only channel that survives everywhere. Without
 * it a failure reaches the model as an ordinary string it reads as data, which is why
 * it happily re-issues the identical failing call.
 */
function markToolFailureForModel(content: string, code: ChatErrorCode): string {
  return `[tool_error code=${code}] ${toolFailureModelGuidance(code)}\n\n${content}`
}

/**
 * `assertToolAllowedForOperationMode` lives in shared/ and throws plain Errors.
 * Tag them at the boundary so the catch below does not have to pattern-match prose.
 */
function assertToolAllowedForOperationModeClassified(
  toolCall: ProviderToolCall,
  operationMode: 'plan' | 'execute'
): void {
  try {
    assertToolAllowedForOperationMode(toolCall, operationMode)
  } catch (error) {
    throw error && typeof error === 'object' ? attachChatErrorCode(error, 'tool_blocked_by_policy') : error
  }
}

function normalizeToolCall(raw: any): ProviderToolCall | null {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : null
  if (!id || !name) return null

  return {
    id,
    name,
    arguments: raw.arguments ?? {},
    status: raw.status ?? 'pending',
  }
}

function appendGeneratedBlocks(output: ProviderGenerateOutput): any[] {
  const blocks = Array.isArray(output.contentBlocks) ? [...output.contentBlocks] : []

  const hasTextBlock = blocks.some(block => block?.type === 'text')
  if (output.content && !hasTextBlock) {
    blocks.push({ type: 'text', content: output.content })
  }

  if (output.reasoning && !blocks.some(block => block?.type === 'thinking')) {
    blocks.unshift({ type: 'thinking', content: output.reasoning })
  }

  if (Array.isArray(output.toolCalls)) {
    for (const call of output.toolCalls) {
      if (!call?.id || !call?.name) continue
      const alreadyPresent = blocks.some(block => block?.type === 'tool_use' && block?.id === call.id)
      if (!alreadyPresent) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments,
        })
      }
    }
  }

  return blocks
}

/** Normalized, non-empty partial. Every field is present so callers never re-guard. */
interface NormalizedPartialOutput {
  content: string
  contentBlocks: any[]
  reasoning: string
  toolCalls: ProviderToolCall[]
}

const MAX_PARTIAL_CAUSE_DEPTH = 5

function hasRenderablePartialOutput(error: unknown): boolean {
  return readPartialProviderOutput(error) !== null
}

/**
 * R1(a) -> R1(b): read the text/blocks/reasoning/tool calls a streaming provider had
 * already accumulated when it threw (`error.partialOutput`, set by
 * `attachPartialOutput`).
 *
 * The `cause` chain is walked because a provider throw is not always the object the
 * loop catches: a wrapper (Codex's request layer, a retry shim) can re-throw with the
 * original as `cause`, and the accumulated words must not be lost to that indirection.
 *
 * Returns null when nothing renderable was accumulated — an empty assistant row is
 * noise, and the classified failure is reported either way.
 */
function readPartialProviderOutput(error: unknown): NormalizedPartialOutput | null {
  let node: any = error
  for (let depth = 0; node && depth < MAX_PARTIAL_CAUSE_DEPTH; depth++) {
    if (typeof node === 'object' || typeof node === 'function') {
      const raw = (node as { partialOutput?: unknown }).partialOutput
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const partial = raw as ProviderPartialOutput
        const normalized: NormalizedPartialOutput = {
          content: typeof partial.content === 'string' ? partial.content : '',
          contentBlocks: Array.isArray(partial.contentBlocks) ? partial.contentBlocks : [],
          reasoning: typeof partial.reasoning === 'string' ? partial.reasoning : '',
          toolCalls: Array.isArray(partial.toolCalls) ? partial.toolCalls : [],
        }
        const renderable =
          normalized.content.trim().length > 0 ||
          normalized.reasoning.trim().length > 0 ||
          normalized.contentBlocks.length > 0 ||
          normalized.toolCalls.length > 0
        if (renderable) return normalized
      }
    }
    const next = node && typeof node === 'object' ? node.cause : undefined
    if (!next || next === node) break
    node = next
  }
  return null
}

/**
 * Phase 4: pending -> execute -> tool_result -> continue loop.
 */
export class ToolLoopService {
  private readonly sink: MessageSink
  private readonly providerRouter: ProviderRouter
  private readonly executeTool?: ToolExecutor
  private readonly toolInvocationRepo?: ToolInvocationRepo
  private readonly maxTurns: number
  private readonly persistencePolicy?: Partial<ToolResultPersistencePolicy>
  /** Compatibility input, now interpreted as time with no provider events. */
  private readonly providerTurnIdleTimeoutMs: number

  constructor(deps: ToolLoopServiceDeps) {
    if (deps.sink) {
      this.sink = deps.sink
    } else if (deps.messageRepo) {
      this.sink = new TreeMessageSink({ messageRepo: deps.messageRepo })
    } else {
      throw new Error('ToolLoopService requires either a sink or a messageRepo')
    }
    this.providerRouter = deps.providerRouter
    this.executeTool = deps.executeTool
    this.toolInvocationRepo = deps.toolInvocationRepo
    this.maxTurns = Math.max(1, deps.maxTurns ?? DEFAULT_MAX_TURNS)
    this.persistencePolicy = deps.persistencePolicy
    this.providerTurnIdleTimeoutMs = Math.max(
      5_000,
      deps.providerTurnTimeoutMs ?? DEFAULT_PROVIDER_TURN_IDLE_TIMEOUT_MS
    )
  }

  /**
   * R1(b) — PARTIAL TEXT IS NEVER LOST.
   *
   * Persist whatever the provider had streamed before it threw as an ORDINARY
   * assistant row: normal `content` / `content_blocks`, NO ErrorBlock, no marker,
   * nothing that says "this failed". The explanation is a SEPARATE row the
   * orchestrator writes as a CHILD of this one, so the user keeps the words and gets
   * the reason, and both survive a reload.
   *
   * Returns the persisted row (the id the ErrorBlock row parents onto), or null when
   * the throw carried nothing renderable.
   */
  private persistPartialProviderOutput(params: {
    input: ToolLoopRunInput
    parentId: string | null
    error: unknown
    assistantMeta?: Record<string, unknown>
    emit: (event: HeadlessStreamEvent) => void
  }): any | null {
    const partial = readPartialProviderOutput(params.error)
    if (!partial) return null

    const toolCalls = partial.toolCalls
      .map(normalizeToolCall)
      .filter((call): call is ProviderToolCall => Boolean(call))
    const contentBlocks = appendGeneratedBlocks({
      content: partial.content,
      contentBlocks: partial.contentBlocks,
      reasoning: partial.reasoning || undefined,
      toolCalls,
    })

    try {
      const message = this.sink.persistAssistantMessage({
        conversationId: params.input.conversationId,
        parentId: params.parentId,
        content: partial.content,
        modelName: params.input.modelName,
        contentBlocks,
        thinkingBlock: partial.reasoning || null,
        meta: { ...params.assistantMeta, transcriptPartial: true },
      })
      // The live renderer adopts this row instead of throwing its stream buffer away,
      // and the orchestrator's "last persisted assistant id" tracker (which reads this
      // frame) now points at it — that id is the parent for the ErrorBlock row.
      params.emit({ type: 'assistant_message_persisted', message })
      return message
    } catch (persistError) {
      // Losing the partial is bad; losing the CLASSIFIED FAILURE because saving the
      // partial threw would be worse. Log and fall through to the rethrow.
      console.error('[ToolLoopService] failed to persist partial provider output', persistError)
      return null
    }
  }

  /**
   * Issue one provider turn: build the request, generate (with per-turn timeout
   * and abort), emit stream events, and surface a provider error as a persisted
   * assistant message + ProviderErrorAssistantResponse. Abort errors propagate
   * unwrapped so callers can distinguish cancellation from provider failure.
   */
  private async generateProviderTurn(params: {
    input: ToolLoopRunInput
    history: any[]
    userContent: string
    parentId: string | null
    turn: number
    maxTurns: number
    disableTools: boolean
    emit: (event: HeadlessStreamEvent) => void
    /**
     * Per-turn system prompt (Phase 3 hook fold). When provided (even null), it
     * replaces input.systemPrompt for this turn. Absent => input.systemPrompt as before.
     */
    systemPromptOverride?: string | null
    /**
     * R1(b): the loop's "last persisted assistant id" tracker. Called with the partial
     * row persisted on a mid-stream provider failure so `run`'s own `lastAssistantMessage`
     * agrees with the `assistant_message_persisted` frame the orchestrator tracks.
     */
    recordAssistant?: (message: any) => void
    assistantMeta?: Record<string, unknown>
  }): Promise<ProviderGenerateOutput> {
    const { input, emit, turn, maxTurns } = params
    const providerRoute = normalizeProviderRoute(input.provider)
    const routerWithContextResolver = this.providerRouter as ProviderRouter & {
      resolveContextLength?: (providerName: string, requestedContextLength: number | undefined) => number | undefined
    }
    const resolvedContextLength =
      typeof routerWithContextResolver.resolveContextLength === 'function'
        ? routerWithContextResolver.resolveContextLength(input.provider, input.contextLength)
        : input.contextLength

    const providerInput: ProviderGenerateInput = {
      modelName: input.modelName,
      contextLength: resolvedContextLength,
      systemPrompt: params.systemPromptOverride !== undefined ? params.systemPromptOverride : (input.systemPrompt ?? null),
      // Persisted `context_injection` blocks/rows become model-visible text here and only here.
      history: foldContextInjectionsForModel(params.history),
      userContent: params.userContent,
      userId: input.userId ?? null,
      authSessionId: input.authSessionId,
      accessToken: input.accessToken ?? null,
      accountId: input.accountId ?? null,
      tools: params.disableTools ? undefined : input.tools,
      ...(input.tools?.length === 1 && input.tools[0] === reportTool ? { disableHostedTools: true } : {}),
      think: input.think,
      temperature: input.temperature,
      signal: input.signal,
      turnContext:
        providerRoute === 'openaichatgpt'
          ? {
              conversationId: input.providerSessionId || input.conversationId,
              parentId: params.parentId,
              operation: input.operation,
              conversationContext: input.conversationContext ?? null,
              projectContext: input.projectContext ?? null,
              think: input.think,
              temperature: input.temperature,
              attachmentsBase64: turn === 1 && !params.disableTools ? (input.attachmentsBase64 ?? null) : null,
              retrigger: turn === 1 && !params.disableTools ? input.retrigger : false,
              executionMode: input.executionMode,
              isBranch: input.isBranch,
              isElectron: input.isElectron ?? true,
              imageConfig: input.imageConfig,
              reasoningConfig: input.reasoningConfig,
              serviceTier: input.serviceTier,
              promptCacheRetention: input.promptCacheRetention,
              ...(input.allowCommentaryFallbackText != null
                ? { allowCommentaryFallbackText: input.allowCommentaryFallbackText }
                : {}),
            }
          : null,
    }

    const maxProviderRetries = input.robustness?.retryProviderError
      ? Math.max(0, input.robustness.maxProviderRetries ?? DEFAULT_MAX_PROVIDER_RETRIES)
      : 0

    // Attempt loop for TRANSIENT provider errors (opt-in via robustness). On a
    // retryable failure we back off and re-issue the SAME turn — WITHOUT persisting
    // an error row and WITHOUT advancing the turn counter. The error is persisted
    // and thrown only once retries are exhausted (or immediately when disabled /
    // the error is not transient). for(;;) exits only via return or throw.
    for (let attempt = 1; ; attempt++) {
      input.beforeProviderRequest?.()
      let streamedTextDuringTurn = false
      let streamedReasoningDuringTurn = false
      const streamedPartial: ProviderPartialOutput = {
        content: '',
        reasoning: '',
        contentBlocks: [],
        toolCalls: [],
      }
      let readProviderPartial: (() => ProviderPartialOutput) | undefined
      let output: ProviderGenerateOutput
      let requestStartedAt: number | undefined
      const recordRequest = (outputTokens: number | null) => {
        if (providerRoute === 'openaichatgpt' && requestStartedAt != null) {
          input.onModelRequest?.({ durationMs: performance.now() - requestStartedAt, outputTokens })
        }
      }
      try {
        output = await withIdleTimeoutAndAbort(
          ({ signal: attemptSignal, touch, isActive }) => {
            requestStartedAt = performance.now()
            return this.providerRouter.generate(input.provider, {
              ...providerInput,
              signal: attemptSignal,
              registerPartialOutput: read => { readProviderPartial = read },
            }, event => {
              if (!isActive()) return
              touch()

              if (event?.type === 'chunk' && event.part === 'text' && typeof event.delta === 'string' && event.delta.length > 0) {
                streamedTextDuringTurn = true
                streamedPartial.content = `${streamedPartial.content || ''}${event.delta}`
                streamedPartial.contentBlocks!.push({ type: 'text', content: event.delta })
              }
              if (
                event?.type === 'chunk' &&
                event.part === 'reasoning' &&
                typeof event.delta === 'string' &&
                event.delta.length > 0
              ) {
                streamedReasoningDuringTurn = true
                streamedPartial.reasoning = `${streamedPartial.reasoning || ''}${event.delta}`
                streamedPartial.contentBlocks!.push({ type: 'thinking', content: event.delta })
              }
              if (event?.type === 'chunk' && event.part === 'tool_call') {
                const toolCall = normalizeToolCall(event.toolCall)
                if (toolCall && !streamedPartial.toolCalls!.some(call => call.id === toolCall.id)) {
                  streamedPartial.toolCalls!.push(toolCall)
                  streamedPartial.contentBlocks!.push({
                    type: 'tool_use',
                    id: toolCall.id,
                    name: toolCall.name,
                    input: toolCall.arguments,
                  })
                }
              }
              if (event?.type === 'chunk' && event.part === 'tool_result' && event.toolResult) {
                streamedPartial.contentBlocks!.push({
                  type: 'tool_result',
                  tool_use_id: event.toolResult.tool_use_id,
                  content: event.toolResult.content,
                  is_error: Boolean(event.toolResult.is_error),
                })
              }
              if (event?.type === 'chunk' && event.part === 'image' && event.url) {
                streamedPartial.contentBlocks!.push({
                  type: 'image',
                  url: event.url,
                  mimeType: event.mimeType || 'image/png',
                })
              }
              emit(event)
            })
          },
          this.providerTurnIdleTimeoutMs,
          'The model provider',
          input.signal,
          () => readProviderPartial ? readProviderPartial() : streamedPartial
        )
        const outputTokens = output.raw?.usage?.output_tokens
        recordRequest(typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0 ? outputTokens : null)
      } catch (caughtError) {
        recordRequest(null)
        let error = caughtError
        // Some providers use AbortError for a remote/provider-side "aborted" frame.
        // Only the run's parent signal is authoritative for user cancellation; convert
        // an independent provider abort into a classified provider failure so the
        // orchestrator does not silently mark the whole run as user-aborted.
        if (!input.signal?.aborted && isAbortError(error)) {
          const providerAbort = attachChatErrorCode(
            new Error(error instanceof Error ? error.message : 'The model provider aborted the response'),
            'stream_interrupted',
            { provider: input.provider }
          )
          const partial = readPartialProviderOutput(error)
          error = partial ? attachPartialOutput(providerAbort, partial) : providerAbort
        }

        // Preserve content already shown even when the user cancels. Cancellation is
        // still propagated as AbortError and the orchestrator does not add ErrorBlock.
        if (input.signal?.aborted) {
          const partialAssistantMessage = this.persistPartialProviderOutput({
            input,
            parentId: params.parentId,
            assistantMeta: params.assistantMeta,
            error,
            emit,
          })
          if (partialAssistantMessage) params.recordAssistant?.(partialAssistantMessage)
          throw error
        }

        // Transient failure with retries left and NO visible output: back off and try
        // the same turn again. Once an attempt has streamed renderable content, retrying
        // would append a second answer to the live buffer and force us to discard words
        // the user already saw. Treat that attempt as terminal and persist it below.
        if (
          attempt <= maxProviderRetries &&
          isTransientProviderError(error) &&
          !hasRenderablePartialOutput(error)
        ) {
          // Two frames, one per audience. `tool_loop` is the machine-readable record;
          // `notice` is the user-visible one. The LOOP owns the prose for all three
          // silences it can cause (retrying / max_turns_reached / compacting) and
          // `sseProjection` projects only the `notice` — so the two cannot drift into
          // either showing the backoff twice or, as happened here, not at all.
          emit({
            type: 'tool_loop',
            status: 'provider_retry',
            turn,
            maxTurns,
            attempt,
            maxAttempts: maxProviderRetries,
          })
          emit({
            type: 'notice',
            code: 'retrying',
            message: 'That did not go through. Trying again…',
            attempt,
            maxAttempts: maxProviderRetries,
            lineageId: input.lineageId ?? null,
          })
          const base = input.robustness?.providerRetryBackoffMs ?? DEFAULT_PROVIDER_RETRY_BACKOFF_MS
          // Rejects with AbortError if the run is cancelled mid-backoff -> propagates.
          await abortAwareSleep(base * attempt + Math.floor(Math.random() * PROVIDER_RETRY_JITTER_MS), input.signal)
          continue
        }

        // R1(b): retries are exhausted (or disabled) — this failure is real, so keep
        // whatever the provider already streamed. Persisted BEFORE the rethrow so the
        // row exists by the time the orchestrator writes its ErrorBlock child.
        const partialAssistantMessage = this.persistPartialProviderOutput({
          input,
          parentId: params.parentId,
          assistantMeta: params.assistantMeta,
          error,
          emit,
        })
        if (partialAssistantMessage) params.recordAssistant?.(partialAssistantMessage)

        const providerError = formatProviderErrorForAssistant(error, {
          provider: input.provider,
          modelName: input.modelName,
        })

        // A code attached at the throw site (a turn timeout) is more specific than
        // anything the formatter's prose can be re-parsed into — carry it through.
        const attachedCode = getAttachedChatErrorCode(error)

        if (providerError) {
          // The legacy human prose ("Reason: …", "HTTP status: 429", "Error type:
          // usage_limit_reached") is NO LONGER persisted as an assistant message and no
          // longer streamed as a text chunk. It read as if the MODEL had said it, and it
          // said the same thing as the ErrorBlock row the orchestrator writes for this
          // same failure — exactly ONE assistant row may carry the explanation, and that
          // row is the orchestrator's. The prose survives as `envelope.detail`, which is
          // technical text that is never rendered on its own; `envelope.userMessage`
          // remains the only string a user reads.
          //
          // `assistantMessage` is now the D1 partial (or null when nothing was streamed).
          // The orchestrator parents its ErrorBlock row on `assistantMessage?.id ??
          // lastPersistedAssistantId ?? assistantParentId`, so both cases land correctly.
          const wrapped = new ProviderErrorAssistantResponse({
            assistantMessage: partialAssistantMessage,
            providerError: providerError.envelope
              ? { ...providerError, envelope: { ...providerError.envelope, detail: providerError.message } }
              : providerError,
            turnsUsed: turn,
          })
          throw attachedCode ? attachChatErrorCode(wrapped, attachedCode, { provider: input.provider }) : wrapped
        }

        // No `error` frame here any more. The orchestrator/route owns the single
        // terminal frame for this exception; emitting one here as well produced TWO
        // terminal frames for one failure (and the second one leaked "Continuation
        // generation failed on turn 7/400" into user-facing prose). A notice would be
        // pure noise: this rethrow is immediately followed by the owner's frame,
        // saying the same thing with a proper envelope. Instead, classify the error
        // once, here, so that owner never has to re-parse the message text. Turn
        // context is already on the `tool_loop` frames.
        if (error && typeof error === 'object' && !attachedCode) {
          const envelope = classifyChatError(error, {
            provider: input.provider,
            modelName: input.modelName,
            phase: 'provider',
          })
          attachChatErrorCode(error, envelope.code, envelope)
        }
        throw error
      }

      if (output.contextUsage) {
        emit({ type: 'context_usage', usage: output.contextUsage })
      }
      if (output.reasoning && !streamedReasoningDuringTurn) {
        emit({ type: 'chunk', part: 'reasoning', delta: output.reasoning })
      }
      if (output.content && !streamedTextDuringTurn) {
        emit({ type: 'chunk', part: 'text', delta: output.content })
      }

      return output
    }
  }

  /**
   * One extra tool-free turn that asks the model to summarize prior tool results.
   * Fixes the failure mode where a run ends with tool activity but no visible
   * answer. Empty output here is a hard failure (ProviderEmptyResponseError).
   */
  private async runFinalizationTurn(params: {
    input: ToolLoopRunInput
    history: any[]
    parentId: string | null
    turnsSoFar: number
    maxTurns: number
    anyToolsExecuted: boolean
    emit: (event: HeadlessStreamEvent) => void
    /** Forwarded to generateProviderTurn so an R1(b) partial updates the loop's tracker. */
    recordAssistant?: (message: any) => void
  }): Promise<ToolLoopRunResult> {
    const { input, emit } = params
    const finalizeTurn = params.turnsSoFar + 1
    const instruction = input.robustness?.finalizationInstruction || DEFAULT_FINALIZATION_INSTRUCTION

    emit({ type: 'tool_loop', status: 'finalization_turn', turn: finalizeTurn, maxTurns: params.maxTurns })

    const history = [...params.history, { role: 'user', content: instruction }]
    const output = await this.generateProviderTurn({
      input,
      history,
      userContent: instruction,
      parentId: params.parentId,
      turn: finalizeTurn,
      maxTurns: params.maxTurns,
      disableTools: true,
      emit,
      recordAssistant: params.recordAssistant,
    })

    const contentBlocks = appendGeneratedBlocks({ ...output, toolCalls: [] })
    const assistantMessage = this.sink.persistAssistantMessage({
      conversationId: input.conversationId,
      parentId: params.parentId,
      content: output.content || '',
      modelName: input.modelName,
      contentBlocks,
      contextUsage: output.contextUsage,
      thinkingBlock: output.reasoning ?? null,
    })
    emit({ type: 'assistant_message_persisted', message: assistantMessage })

    if (!stripThinkingWrapper(output.content || '')) {
      throw new ProviderEmptyResponseError({
        provider: input.provider,
        modelName: input.modelName,
        turnsUsed: finalizeTurn,
      })
    }

    emit({ type: 'tool_loop', status: 'turn_completed', turn: finalizeTurn, maxTurns: params.maxTurns, continued: false })
    return {
      finalAssistantMessage: assistantMessage,
      turnsUsed: finalizeTurn,
      anyToolsExecuted: params.anyToolsExecuted,
    }
  }

  async run(input: ToolLoopRunInput, emit: (event: HeadlessStreamEvent) => void): Promise<ToolLoopRunResult> {
    const route = normalizeProviderRoute(input.provider)
    const authSessions = input.authSessions ?? { codex: getAuthManager().snapshot('codex').sessionId ?? 'signed-out' }
    input = { ...input, authSessions, ...(route === 'openaichatgpt' ? { authSessionId: input.authSessionId ?? authSessions.codex } : {}) }
    const maxTurns = Math.max(1, Math.min(input.maxTurns ?? this.maxTurns, this.maxTurns))
    const robustness = input.robustness
    let currentParentId = input.assistantParentId
    let currentUserContent = input.userContent
    // Defend the provider boundary for direct callers as well as ChatOrchestrator.
    // Persistence retains the full branch; model replay begins at its latest summary.
    const activeManualInstruction = input.manualCompaction ? [...(input.history || [])].reverse().find(row => {
      try { return (typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta)?.kind === 'compaction_instruction' } catch { return false }
    })?.id : undefined
    let history = trimHistoryToLatestCompaction(excludeAbandonedCompactionControls(input.history || [], activeManualInstruction))
    let lastAssistantMessage: any = null
    // The loop's "last persisted assistant id" tracker. R1(b): a partial persisted on a
    // mid-stream provider failure must land here too, so this and the
    // `assistant_message_persisted` frame the orchestrator tracks never disagree about
    // which row an ErrorBlock should hang off.
    const recordAssistant = (message: any) => {
      if (message) lastAssistantMessage = message
    }
    let anyToolsExecuted = false
    let activeOperationMode = input.operationMode ?? 'execute'
    const phaseState: { current: { instruction: any; source: any[]; resume: boolean; details: any } | null } = { current: null }
    let latestUsage: ContextUsage | null | undefined
    let manualPending = input.manualCompaction === true
    const persistControl = (content: string, meta: Record<string, unknown>) => {
      if (!this.sink.persistControlMessage) throw attachChatErrorCode(new Error('Compaction persistence is not configured'), 'compaction_failed')
      const row = this.sink.persistControlMessage({ conversationId: input.conversationId, parentId: currentParentId, content, meta })
      history.push(row)
      currentParentId = row.id
      currentUserContent = ''
      emit({ type: 'compaction_control_persisted', message: row, lineageId: input.lineageId ?? null })
      return row
    }
    const beginCompaction = async (turn: number, resume: boolean) => {
      if (phaseState.current) return false
      const replay = contextUsageAfterCompaction(history)
      const router = this.providerRouter as ProviderRouter & { resolveContextLength?: (provider: string, requested?: number) => number | undefined }
      const decision = resolveOpenAIContinuationCompaction({
        providerName: input.provider,
        reportedUsage: latestUsage ?? [...replay].reverse().map(usageFromMessage).find(Boolean),
        projectedTokens: projectedReplayTokens(input, replay),
        contextLength: router.resolveContextLength?.(input.provider, input.contextLength) ?? input.contextLength ??
          (normalizeProviderRoute(input.provider) === 'openaichatgpt' ? openAIModelContextLength(input.modelName) : 128_000),
        enabled: input.autoCompactionEnabled, thresholdPercent: input.compactionThresholdPercent,
      })
      if (!manualPending && !decision.shouldCompact) return false
      if (!history.length) return false
      if (turn + (resume ? 2 : 1) > maxTurns) throw attachChatErrorCode(new Error('Not enough turns remaining for context compaction and continuation'), 'compaction_failed')
      const details = { ...decision, turn, parentMessageId: currentParentId }
      emit({ type: 'context_compaction', status: 'started', ...details })
      await input.hooks?.runPreCompact?.()
      input.signal?.throwIfAborted()
      const existingInstruction = manualPending ? [...history].reverse().find(row => {
        try { return (typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta)?.kind === 'compaction_instruction' } catch { return false }
      }) : null
      const source = existingInstruction ? history.filter(row => row.id !== existingInstruction.id) : [...history]
      const instruction = existingInstruction ?? persistControl(compactionInstruction(input.compactionSystemPrompt), {
        kind: 'compaction_instruction', version: 1, sourceTipId: currentParentId,
        trigger: manualPending ? 'manual' : 'auto', resume,
      })
      currentUserContent = ''
      phaseState.current = { instruction, source, resume, details }
      manualPending = false
      return true
    }
    let deliveredUserInputs = 0
    const flushBoundaryInputs = async () => {
      if (phaseState.current) {
        const rows = input.flushOperationMode?.(currentParentId, history) ?? []
        for (const row of rows) { history.push(row); currentParentId = row.id }
        return 0
      }
      const result = input.flushQueuedMessages
        ? await input.flushQueuedMessages(currentParentId, history)
        : { rows: input.flushOperationMode?.(currentParentId, history) ?? [], delivered: 0 }
      for (const row of result.rows) { history.push(row); currentParentId = row.id }
      if (result.delivered) currentUserContent = '' // already present as first-class history rows
      deliveredUserInputs += result.delivered
      return result.delivered
    }
    // Main chat only: subagents and direct callers have no live mode control to switch.
    const switchOperationMode = input.modeControl
      ? createOperationModeSwitcher({
          control: input.modeControl,
          requestUpgrade: input.requestOperationModeUpgrade,
          userInputCount: () => deliveredUserInputs,
        })
      : undefined
    // Phase 3: true iff the most recent iteration was a natural stop (no tool calls)
    // that a Stop hook forced to continue. Used only at the max-turns boundary to
    // finalize gracefully with the valid persisted answer (parity with the renderer,
    // which exits its while loop at MAX_TURNS and completes) instead of hard-erroring.
    let stopHookForcedContinue = false

    try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      input.signal?.throwIfAborted()
      stopHookForcedContinue = false
      if (input.flushQueuedMessages && turn > 1) await flushBoundaryInputs()
      else {
        const rows = input.flushOperationMode?.(currentParentId, history) ?? []
        for (const row of rows) { history.push(row); currentParentId = row.id }
      }

      if (history.length) await beginCompaction(turn - 1, !manualPending)

      // Phase 3: fold accumulated hook context into this turn's system prompt, then
      // clear the buffer (parity with the renderer's per-iteration fold+clear,
      // chatActions.ts:3217-3225). `undefined` => no hooks => provider gets
      // input.systemPrompt unchanged.
      // Docs §11.5: with the default `transcript` placement the system prompt is never
      // touched — accumulated hook context is drained onto the tool result that follows
      // (or the next user turn), so the provider prefix cache survives every iteration.
      let turnSystemPromptOverride: string | null | undefined
      if (input.hooks && (input.hookContextPlacement ?? 'transcript') === 'system_prompt') {
        turnSystemPromptOverride = input.hooks.foldSystemPrompt(input.systemPrompt ?? null)
        input.hooks.hookContext.length = 0
      }

      emit({
        type: 'tool_loop',
        status: 'turn_started',
        turn,
        maxTurns,
      })

      // Never advertise direct MCP schemas, including legacy callers/refresh hooks.
      // Discovery and execution use the stable mcp_manager schema instead.
      const refreshedTools = input.refreshTools ? input.refreshTools(input.tools ?? []) : input.tools
      input.tools = refreshedTools ? filterToolsForOperationMode(refreshedTools, activeOperationMode) : undefined

      const ordinaryTools = input.tools?.filter(tool => tool.name !== reportTool.name)
      if (input.voiceProgress) input.tools = ordinaryTools
      const voice = phaseState.current ? undefined : input.voiceProgress?.()
      const reportFirst = voice && turn < maxTurns && voice.boundary()
      if (voice) {
        input.tools = reportFirst ? [reportTool] : [...(ordinaryTools ?? []), reportTool]
        if (reportFirst) turnSystemPromptOverride = [turnSystemPromptOverride ?? input.systemPrompt,
          'A voice progress report is due. Call report_progress now with confirmed outcomes, including any completed children and next step. Use only known facts. Normal tools return on your next turn.'].filter(Boolean).join('\n\n')
      }
      const providerModeRevision = input.modeControl?.revision ?? 0
      // Generate the turn, retrying once on an empty response when enabled.
      const assistantMeta = phaseState.current
        ? { compactionId: phaseState.current.instruction.id, compactionPhase: 'summarising' } : undefined
      let output = await this.generateProviderTurn({
        assistantMeta,
        input,
        history,
        userContent: currentUserContent,
        parentId: currentParentId,
        turn,
        maxTurns,
        disableTools: false,
        emit,
        systemPromptOverride: turnSystemPromptOverride,
        recordAssistant,
      })

      if (robustness?.retryEmptyTurn && isEmptyTurnOutput(output)) {
        emit({ type: 'tool_loop', status: 'empty_turn_retry', turn, maxTurns })
        const baseDelay = robustness.emptyTurnRetryDelayMs ?? EMPTY_TURN_RETRY_BASE_MS
        await abortAwareSleep(baseDelay + Math.floor(Math.random() * EMPTY_TURN_RETRY_JITTER_MS), input.signal)
        output = await this.generateProviderTurn({
          assistantMeta,
          input,
          history,
          userContent: currentUserContent,
          parentId: currentParentId,
          turn,
          maxTurns,
          disableTools: false,
          emit,
          systemPromptOverride: turnSystemPromptOverride,
        })
      }

      latestUsage = output.contextUsage ?? latestUsage
      const assistantToolCalls = Array.isArray(output.toolCalls)
        ? output.toolCalls.map(normalizeToolCall).filter((call): call is ProviderToolCall => Boolean(call))
        : []

      // Restore the ordinary dispatch allowlist. One report-only attempt is enough;
      // a provider that declines to call a tool must not strand the user's task.
      if (voice) input.tools = [...(ordinaryTools ?? []), reportTool]
      const assistantContentBlocks = appendGeneratedBlocks({
        ...output,
        toolCalls: assistantToolCalls,
      })
      // Persist a fallback result with every tool call so an abort or process loss can
      // never leave a structurally dangling tool_use. This persisted snapshot is not
      // added to the live model history: successful execution replaces it below using
      // assistantContentBlocks plus the real results.
      const persistedAssistantContentBlocks = assistantToolCalls.length > 0
        ? [
            ...assistantContentBlocks,
            ...assistantToolCalls.map(call => ({
              type: 'tool_result',
              tool_use_id: call.id,
              content: INCOMPLETE_TOOL_RESULT,
              is_error: true,
            })),
          ]
        : assistantContentBlocks

      const assistantMessage = this.sink.persistAssistantMessage({
        conversationId: input.conversationId,
        parentId: currentParentId,
        content: output.content || '',
        modelName: input.modelName,
        contentBlocks: persistedAssistantContentBlocks,
        contextUsage: output.contextUsage,
        thinkingBlock: output.reasoning ?? null,
        meta: assistantMeta,
      })

      lastAssistantMessage = assistantMessage
      // Keep pending fallback results durable but out of active inference context. The
      // next provider turn is reached only after this row is replaced with real results.
      const assistantForHistory = assistantToolCalls.length > 0
        ? { ...assistantMessage, content_blocks: JSON.stringify(assistantContentBlocks) }
        : assistantMessage
      history.push(assistantForHistory)
      const assistantHistoryIndex = history.length - 1
      // Capture this run's meter inputs, not a global/selected UI branch. The callback
      // also survives multi_call context spreading without serializing the transcript.
      const getContextStatus = (): BranchContextStatus => {
        // Earlier calls in this same turn have live tool rows but are not merged
        // into the assistant blocks until the whole batch settles. Include them once.
        const pendingResults = history.slice(assistantHistoryIndex + 1).filter(message => message?.role === 'tool')
        const meter = calculateBranchContextUsage({
          providerName: input.provider,
          messages: [
            ...history.filter(message => message?.role !== 'tool'),
            ...pendingResults.map(message => ({ content_blocks: [{
              type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content,
            }] })),
          ],
          prompts: input.contextMeterPrompts ?? [
            turnSystemPromptOverride ?? input.systemPrompt, input.conversationContext, input.projectContext,
          ],
        })
        const router = this.providerRouter as ProviderRouter & {
          resolveContextLength?: (provider: string, requested: number | undefined) => number | undefined
        }
        const resolvedLimit = router.resolveContextLength?.(input.provider, input.contextLength) ?? input.contextLength
        const totalContextLimit = typeof resolvedLimit === 'number' && Number.isFinite(resolvedLimit) && resolvedLimit > 0
          ? resolvedLimit
          : route === 'openaichatgpt' ? openAIModelContextLength(input.modelName) : 128_000
        const usedTokens = meter.totalContextTokens
        const remainingTokens = Math.max(0, totalContextLimit - usedTokens)
        return {
          conversationId: input.conversationId,
          lineageId: input.lineageId ?? null,
          streamId: input.streamId ?? null,
          messageId: assistantMessage.id,
          provider: input.provider,
          modelName: input.modelName,
          usedTokens,
          totalContextLimit,
          remainingTokens,
          usedPercent: Math.min(100, usedTokens / totalContextLimit * 100),
          remainingPercent: remainingTokens / totalContextLimit * 100,
          source: meter.source,
          recordedAt: meter.reportedUsage?.recordedAt ?? new Date().toISOString(),
        }
      }
      emit({ type: 'assistant_message_persisted', message: assistantForHistory })

      if (!assistantToolCalls.length) {
        if (reportFirst && turn < maxTurns) {
          voice?.acknowledge()
          emit({ type: 'tool_loop', status: 'turn_completed', turn, maxTurns, continued: true })
          currentParentId = assistantMessage.id
          currentUserContent = 'Continue the original task. Normal tools are available again.'
          continue
        }
        // Phase 3 Stop hook (parity with the renderer's shouldContinueFromStopHook,
        // chatActions.ts:3567-3587): on a would-be natural stop, a configured Stop hook
        // may force one more turn. Reuses the existing for-loop — no parallel loop. The
        // just-persisted assistantMessage is already in history; continuing injects an
        // empty user turn parented on it, exactly like the renderer. No-op without hooks.
        if (input.hooks) {
          const forceContinue = await input.hooks.runStop({
            assistantMessage,
            streamId: input.streamId ?? null,
            compactionPhase: phaseState.current ? 'summarising' : undefined,
          })
          if (forceContinue) {
            emit({ type: 'tool_loop', status: 'turn_completed', turn, maxTurns, continued: true })
            currentParentId = assistantMessage.id
            // §11.5 rule 3: Stop-hook output rides on the next user turn.
            const drained = (input.hookContextPlacement ?? 'transcript') === 'transcript' ? drainHookContextEntries(input.hooks) : []
            currentUserContent = drained.length > 0 ? renderInjectionEntries(drained) : ''
            stopHookForcedContinue = true
            continue
          }
        }

        currentParentId = assistantMessage.id
        if (phaseState.current) {
          const phase = phaseState.current
          if (!String(output.content ?? '').trim()) throw attachChatErrorCode(new Error('Compaction returned an empty summary'), 'compaction_failed')
          if (!this.sink.finaliseCompaction) throw attachChatErrorCode(new Error('Compaction persistence is not configured'), 'compaction_failed')
          const during = history.slice(history.findIndex(row => row.id === phase.instruction.id) + 1, -1)
          const update = finaliseCompactionContent(assistantMessage, [...phase.source, ...during], phase.instruction)
          const candidate = { ...assistantMessage, content: update.content, content_blocks: update.contentBlocks, meta: update.meta }
          if (projectedReplayTokens(input, contextUsageAfterCompaction([candidate])) * 100 >= phase.details.contextLength * phase.details.thresholdPercent) {
            throw attachChatErrorCode(new Error('Summary and preserved context exceed the compaction threshold'), 'compaction_failed')
          }
          input.signal?.throwIfAborted()
          const summaryMessage = this.sink.finaliseCompaction(assistantMessage.id, update)
          history = [summaryMessage]
          latestUsage = null
          currentParentId = summaryMessage.id
          lastAssistantMessage = summaryMessage
          emit({ type: 'context_compaction', status: 'completed', ...phase.details, summaryMessage, parentMessageId: summaryMessage.id })
          if (input.contextLoader && input.persistContextInjection) {
            const injection = await input.contextLoader.buildPostCompactionInjection(phase.source)
            input.signal?.throwIfAborted()
            if (injection) {
              const row = input.persistContextInjection({ parentId: currentParentId!, ...injection })
              if (row) {
                history.push(row); currentParentId = row.id
                emit({ type: 'context_injection_persisted', message: row, lineageId: input.lineageId ?? null })
              }
            }
          }
          await input.hooks?.runSessionStart?.('compact')
          input.signal?.throwIfAborted()
          const modeRows = input.flushOperationMode?.(currentParentId, history) ?? []
          for (const row of modeRows) { history.push(row); currentParentId = row.id }
          const compactedTokens = projectedReplayTokens(input, contextUsageAfterCompaction(history))
          if (compactedTokens * 100 >= phase.details.contextLength * phase.details.thresholdPercent) {
            throw attachChatErrorCode(new Error('Compacted context still exceeds the threshold. Reduce preserved context or increase the context limit.'), 'compaction_failed')
          }
          phaseState.current = null
          if (phase.resume) {
            if (turn >= maxTurns) throw attachChatErrorCode(new Error('Compaction completed but no continuation turns remain'), 'compaction_failed')
            persistControl(compactionResumeInstruction(), { kind: 'compaction_resume', compactionId: phase.instruction.id })
            await flushBoundaryInputs()
            continue
          }
          // Manual compaction ends at the summary only when no follow-up is waiting.
          // Intake stays open while summarising; delivery starts after restoration.
          if (turn < maxTurns &&
            (await flushBoundaryInputs() || input.closeInputQueue?.() === false)) continue
          input.closeInputQueue?.()
          return { finalAssistantMessage: summaryMessage, turnsUsed: turn, anyToolsExecuted }
        }
        if (await beginCompaction(turn, false)) continue
        const delivered = turn < maxTurns ? await flushBoundaryInputs() : 0
        if (turn >= maxTurns) {
          const rows = input.flushOperationMode?.(currentParentId, history) ?? []
          for (const row of rows) { history.push(row); currentParentId = row.id }
        }
        if (delivered) {
          emit({ type: 'tool_loop', status: 'turn_completed', turn, maxTurns, continued: true })
          continue
        }
        const strippedText = stripThinkingWrapper(output.content || '')

        // Tools ran but the model gave no visible answer: recover with a summary turn.
        if (!strippedText && robustness?.finalizeOnSilentToolEnd && anyToolsExecuted) {
          const finalized = await this.runFinalizationTurn({
            input, history, parentId: currentParentId, turnsSoFar: turn,
            maxTurns, anyToolsExecuted, emit,
          })
          history.push(finalized.finalAssistantMessage)
          lastAssistantMessage = finalized.finalAssistantMessage
          currentParentId = finalized.finalAssistantMessage.id
          if (turn < maxTurns && (await flushBoundaryInputs() || input.closeInputQueue?.() === false)) continue
          return finalized
        }

        // Provider produced nothing and no tools ever ran: a real failure, not fake success.
        if (!strippedText && robustness?.retryEmptyTurn && !anyToolsExecuted) {
          emit({ type: 'tool_loop', status: 'turn_completed', turn, maxTurns, continued: false })
          throw new ProviderEmptyResponseError({
            provider: input.provider,
            modelName: input.modelName,
            turnsUsed: turn,
          })
        }

        if (turn < maxTurns && input.closeInputQueue?.() === false) continue
        emit({
          type: 'tool_loop',
          status: 'turn_completed',
          turn,
          maxTurns,
          continued: false,
        })

        return {
          finalAssistantMessage: assistantMessage,
          turnsUsed: turn,
          anyToolsExecuted,
        }
      }

      if (!this.executeTool) {
        emit({
          type: 'tool_loop',
          status: 'turn_completed',
          turn,
          maxTurns,
          continued: false,
        })

        return {
          finalAssistantMessage: assistantMessage,
          turnsUsed: turn,
          anyToolsExecuted,
        }
      }

      anyToolsExecuted = true
      const toolResultBlocks: any[] = []
      // The same blocks, but with failures stated in the text. Kept separate so the
      // PERSISTED result (and therefore the tool card, the MCP-app bridge and the
      // hook payload) still shows exactly what the tool said, while the copy replayed
      // to the model says that it failed. See markToolFailureForModel.
      const modelToolResultBlocks: any[] = []

      for (const toolCall of assistantToolCalls) {
        input.signal?.throwIfAborted()
        emit({ type: 'chunk', part: 'tool_call', toolCall })

        // Invocation lifecycle persistence is strict at create time: executing without
        // an ownership record would violate durability. It is enabled only when a
        // stable content lineage is available, preserving subagent/legacy behavior.
        const invocation = input.lineageId && this.toolInvocationRepo
          ? this.toolInvocationRepo.create({
              conversationId: input.conversationId,
              lineageId: input.lineageId,
              runId: input.streamId ?? null,
              toolCallId: toolCall.id,
              assistantMessageId: assistantMessage.id,
              toolName: toolCall.name,
            })
          : null
        emit({
          type: 'tool_execution',
          status: 'started',
          toolCallId: toolCall.id,
          toolInvocationId: invocation?.id,
          lineageId: input.lineageId ?? null,
          toolName: toolCall.name,
        })

        let toolResultContent = ''
        let modelToolResultContent: any = ''
        let toolError = false
        let toolErrorCode: ChatErrorCode | null = null
        /** A `skill_manager activate` body, delivered as a context injection instead of a JSON blob. */
        let skillInjection: ContextInjectionEntry | null = null
        const replNestedCalls: ProviderToolCall[] = []
        const startedAt = Date.now()

        try {
          if (reportFirst && toolCall.name !== reportTool.name && input.voiceProgress?.() === voice && voice.due()) {
            throw new Error('Report voice progress before continuing with other tools.')
          }
          activeOperationMode = input.modeControl?.mode ?? activeOperationMode
          // A manual downgrade blocks this already-issued batch without immediately
          // asking the user to undo their switch. Future model turns can request an upgrade.
          if (input.modeControl && input.modeControl.revision !== providerModeRevision) input.modeControl.assertCanDispatch(toolCall)
          if (requiresAgentMode(toolCall, activeOperationMode)) {
            const upgraded = await input.requestOperationModeUpgrade?.(toolCall)
            if (!upgraded) {
              // The user declined, OR no upgrade handler is wired at all (subagents
              // never wire one, and chatOrchestrator only does when a decisionBroker
              // and streamId exist). Either way: the tool must NOT run, and the run
              // must STAY in plan mode.
              //
              // assertToolAllowedForOperationMode alone is NOT sufficient here — it
              // throws only for CHAT_MODE_BLOCKED_TOOL_NAMES and `mcp__*`, whereas
              // requiresAgentMode is true for anything outside the plan allow list.
              // A tool in neither set (html_renderer, theme_manager, any custom tool)
              // used to fall straight through: it executed AND promoted
              // activeOperationMode to 'execute' for the remainder of the run, with no
              // user consent and no event emitted. Assert first so blocked/mcp tools
              // keep their specific message, then fail closed for everything else.
              assertToolAllowedForOperationModeClassified(toolCall, activeOperationMode)
              throw attachChatErrorCode(
                new Error(
                  `Tool "${toolCall.name}" is not available in Chat Mode. Switch to Agent Mode to run tools that can modify files, system state, or app state.`
                ),
                'tool_blocked_by_policy'
              )
            }
            activeOperationMode = 'execute'
            if (input.modeControl) activeOperationMode = input.modeControl.mode
          }
          input.modeControl?.assertCanDispatch(toolCall)
          assertToolAllowedForOperationModeClassified(toolCall, activeOperationMode)

          const executeNested: ToolExecutor = async (nestedCall, nestedContext) => {
            input.modeControl?.assertCanDispatch(nestedCall)
            const nestedInvocation = input.lineageId && this.toolInvocationRepo
              ? this.toolInvocationRepo.create({
                  conversationId: input.conversationId,
                  lineageId: input.lineageId,
                  runId: input.streamId ?? null,
                  parentToolInvocationId: nestedContext.parentToolInvocationId ?? invocation?.id ?? null,
                  toolCallId: nestedCall.id,
                  assistantMessageId: assistantMessage.id,
                  toolName: nestedCall.name,
                })
              : null
            const nestedStartedAt = Date.now()
            emit({ type: 'tool_execution', status: 'started', toolCallId: nestedCall.id, toolInvocationId: nestedInvocation?.id, lineageId: input.lineageId ?? null, toolName: nestedCall.name })
            try {
              const nestedResult = await this.executeTool!(nestedCall, {
                ...nestedContext,
                parentToolInvocationId: nestedInvocation?.id ?? nestedContext.parentToolInvocationId ?? null,
                lineageId: input.lineageId ?? null,
                nestedExecutor: executeNested,
              })
              nestedInvocation && this.toolInvocationRepo?.finish(nestedInvocation.id, { status: 'completed' })
              emit({ type: 'tool_execution', status: 'completed', toolCallId: nestedCall.id, toolInvocationId: nestedInvocation?.id, lineageId: input.lineageId ?? null, toolName: nestedCall.name, durationMs: Math.max(0, Date.now() - nestedStartedAt) })
              if (toolCall.name === 'repl') replNestedCalls.push(nestedCall)
              return nestedResult
            } catch (error) {
              const aborted = nestedContext.signal?.aborted || isAbortError(error)
              const errorText = aborted ? 'Tool execution aborted' : error instanceof Error ? error.message : String(error)
              nestedInvocation && this.toolInvocationRepo?.finish(nestedInvocation.id, { status: aborted ? 'aborted' : 'failed', error: errorText })
              emit({ type: 'tool_execution', status: aborted ? 'aborted' : 'failed', toolCallId: nestedCall.id, toolInvocationId: nestedInvocation?.id, lineageId: input.lineageId ?? null, toolName: nestedCall.name, durationMs: Math.max(0, Date.now() - nestedStartedAt), error: errorText })
              throw error
            }
          }

          const result = await this.executeTool(toolCall, {
            conversationId: input.conversationId,
            messageId: assistantMessage.id,
            streamId: input.streamId ?? null,
            rootPath: input.rootPath ?? null,
            fullAccess: input.fullAccess === true,
            additionalRoots: input.additionalRoots ?? [],
            operationMode: activeOperationMode,
            provider: input.provider,
            modelName: input.modelName,
            autoApprove: input.toolAutoApprove !== false,
            autoCompactionEnabled: input.autoCompactionEnabled,
            compactionThresholdPercent: input.compactionThresholdPercent,
            contextLength: input.contextLength,
            serviceTier: input.serviceTier,
            subagentReasoningEffort: input.subagentReasoningEffort,
            subagentDefaults: input.subagentDefaults,
            subagentSystemPrompt: input.subagentSystemPrompt ?? null,
            authSessions: input.authSessions,
            timeoutMs: input.toolTimeoutMs,
            bashTimeoutMs: input.bashTimeoutMs,
            signal: input.signal,
            parentToolInvocationId: invocation?.id ?? null,
            lineageId: input.lineageId ?? null,
            nestedExecutor: executeNested,
            allowedToolNames: new Set((input.tools ?? []).map(tool => tool.name)),
            getContextStatus,
            switchOperationMode,
            contextDirectories: input.contextDirectories ?? null,
          })

          toolResultContent = toToolResultContent(result)
          modelToolResultContent = getToolResultModelContent(result)
          toolError = false

          // Docs §5.4: a skill body enters the conversation as a message, not as a tool
          // result blob. The persisted result keeps the full payload for the UI; the copy
          // replayed to the model carries a short acknowledgement and the body rides on the
          // `context_injection` block below (reason `skill`, so compaction can re-attach it).
          skillInjection = extractSkillActivationEntry(toolCall, result)
          if (skillInjection) modelToolResultContent = stripSkillInstructionsForModel(result)

          invocation && this.toolInvocationRepo?.finish(invocation.id, { status: 'completed' })
          emit({
            type: 'tool_execution',
            status: 'completed',
            toolCallId: toolCall.id,
            toolInvocationId: invocation?.id,
            lineageId: input.lineageId ?? null,
            toolName: toolCall.name,
            durationMs: Math.max(0, Date.now() - startedAt),
          })
        } catch (error) {
          // A cancelled tool means the whole run is aborting; close ownership first.
          if (input.signal?.aborted || isAbortError(error)) {
            invocation && this.toolInvocationRepo?.finish(invocation.id, {
              status: 'aborted',
              error: 'Tool execution aborted',
            })
            emit({
              type: 'tool_execution',
              status: 'aborted',
              toolCallId: toolCall.id,
              toolInvocationId: invocation?.id,
              lineageId: input.lineageId ?? null,
              toolName: toolCall.name,
              durationMs: Math.max(0, Date.now() - startedAt),
              error: 'Tool execution aborted',
            })
            throw error
          }
          toolError = true
          // Classify BEFORE the result is built: a Deny and a Plan-mode block are the
          // system working as configured, not a crash, and the code is what lets every
          // downstream reader say so without pattern-matching this message.
          toolErrorCode = classifyToolExecutionErrorCode(error, toolCall.name)
          if (error && typeof error === 'object') attachChatErrorCode(error, toolErrorCode)
          toolResultContent = error instanceof Error ? error.message : String(error)
          modelToolResultContent = markToolFailureForModel(toolResultContent, toolErrorCode)

          invocation && this.toolInvocationRepo?.finish(invocation.id, {
            status: 'failed',
            error: toolResultContent,
          })
          emit({
            type: 'tool_execution',
            status: 'failed',
            toolCallId: toolCall.id,
            toolInvocationId: invocation?.id,
            lineageId: input.lineageId ?? null,
            toolName: toolCall.name,
            durationMs: Math.max(0, Date.now() - startedAt),
            error: toolResultContent,
          })
        }

        // ── Transcript-tail context (docs §11.5 rules 3 and 4) ──
        // Hook additionalContext accumulated around this call, the skill body (when this
        // was `skill_manager activate`), and the lazy loads the touched paths trigger
        // (nested AGENTS.md / CLAUDE.md, path-scoped rules and skills). Each becomes a
        // persisted `context_injection` block beside the tool result; the fold in
        // generateProviderTurn appends their text to the tool result for the model.
        const injectionEntries: ContextInjectionEntry[] = []
        if ((input.hookContextPlacement ?? 'transcript') === 'transcript') {
          injectionEntries.push(...drainHookContextEntries(input.hooks))
        }
        if (skillInjection) injectionEntries.push(skillInjection)
        if (input.contextLoader && !toolError) {
          try {
            const alreadyLoaded = collectLoadedContextPaths(history)
            for (const block of toolResultBlocks) {
              if (block?.type === 'context_injection' && typeof block.path === 'string' && block.path) alreadyLoaded.add(block.path)
            }
            for (const touchedCall of [toolCall, ...replNestedCalls]) {
              const entries = await input.contextLoader.collectLazyInjections(touchedCall, alreadyLoaded)
              injectionEntries.push(...entries)
              for (const entry of entries) if (entry.path) alreadyLoaded.add(entry.path)
            }
          } catch (error) {
            console.warn('[ToolLoop] lazy context load failed', { tool: toolCall.name, error: error instanceof Error ? error.message : String(error) })
          }
        }

        const toolResultBlock = {
          type: 'tool_result',
          tool_use_id: toolCall.id,
          content: toolResultContent,
          is_error: toolError,
          // Additive: WHY it failed, in the shared vocabulary. `is_error` alone cannot
          // distinguish "you declined this" from "this tool crashed", so a Deny used to
          // be styled identically to a crash.
          ...(toolErrorCode ? { error_code: toolErrorCode } : {}),
        }

        toolResultBlocks.push(toolResultBlock)
        modelToolResultBlocks.push(
          toolError ? { ...toolResultBlock, content: markToolFailureForModel(toolResultContent, toolErrorCode!) } : toolResultBlock
        )
        for (const entry of injectionEntries) {
          const block = toContextInjectionBlock(entry, toolCall.id)
          toolResultBlocks.push(block)
          modelToolResultBlocks.push(block)
        }

        emit({
          type: 'chunk',
          part: 'tool_result',
          toolResult: {
            tool_use_id: toolCall.id,
            content: toolResultContent,
            is_error: toolError,
            ...(toolErrorCode ? { error_code: toolErrorCode } : {}),
          },
        })

        history.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toModelToolResultContent(modelToolResultContent, toolCall.name),
          // Set for any consumer that honours it. Every provider in this repo drops it
          // when it serialises a `role:'tool'` entry, which is exactly why the failure
          // is also stated in `content` — see markToolFailureForModel.
          is_error: toolError,
          ...(toolErrorCode ? { error_code: toolErrorCode } : {}),
        } as any)
      }

      if (toolResultBlocks.length > 0) {
        // Build from the provider's original blocks, not the persisted snapshot: that
        // snapshot contains fallback results which this successful update replaces.
        const existingBlocks = assistantContentBlocks
        const updatedBlocks = [...existingBlocks, ...toolResultBlocks]
        const anyToolErrors = toolResultBlocks.some(block => block.is_error)

        // Calls and results live only in `content_blocks` (`tool_use` / `tool_result`).
        // The legacy `tool_calls` column is no longer written; readers fall back to it
        // only for rows that have no blocks.
        const persistResult = await persistWithFallback({
          attemptPersist: async () => {
            const updated = this.sink.updateAssistantToolState(assistantMessage.id, {
              contentBlocks: updatedBlocks,
            })
            if (!updated) {
              throw new Error(`Assistant message missing during tool result persist: ${assistantMessage.id}`)
            }
            return updated
          },
          conversationId: input.conversationId,
          streamId: input.streamId ?? null,
          messageId: assistantMessage.id,
          contextLabel: 'tool_loop',
          policy: this.persistencePolicy,
        })

        // Serialise the fallback row only when the persist actually failed; building it
        // eagerly stringified the blocks on every turn and then threw them away.
        const assistantForContinuation =
          persistResult.result ?? {
            ...assistantMessage,
            content_blocks: JSON.stringify(updatedBlocks),
          }
        lastAssistantMessage = assistantForContinuation
        // openaiChatgpt and lmStudio build their tool outputs from the assistant row's
        // content_blocks (codex even de-dupes the matching `role:'tool'` entry away),
        // and hyperRouter reads ONLY the blocks. So when a tool failed, the copy of the
        // row that is REPLAYED to the model carries the marked blocks; the persisted
        // row, the returned message and the SSE frame keep the tool's own text.
        history[assistantHistoryIndex] = anyToolErrors
          ? { ...assistantForContinuation, content_blocks: JSON.stringify([...existingBlocks, ...modelToolResultBlocks]) }
          : assistantForContinuation

        // Re-emit the merged assistant row (now carrying tool_result blocks) so SSE
        // clients can update the intermediate turn's message in place. The initial
        // assistant_message_persisted at :652 fired BEFORE tools ran, so without this
        // a thin client renders the turn without its tool results until a DB reload.
        // Clients that ignore this event (subagent transcript, mobile UI) are unaffected.
        emit({ type: 'assistant_message_persisted', message: assistantForContinuation })
      }

      // Continue the loop even when all tool calls fail. Before issuing the next
      // provider request, compact at a quiescent boundary where every requested
      // tool has executed exactly once and its result is durable.
      currentParentId = assistantMessage.id
      currentUserContent = ''

      await beginCompaction(turn, true)

      if (turn < maxTurns) await flushBoundaryInputs()
      emit({
        type: 'tool_loop',
        status: 'turn_completed',
        turn,
        maxTurns,
        continued: true,
      })
    }

    } catch (error) {
      if (phaseState.current && !input.signal?.aborted && !isAbortError(error)) {
        emit({ type: 'context_compaction', status: 'failed', ...phaseState.current.details,
          error: error instanceof Error ? error.message : String(error) })
        throw attachChatErrorCode(error instanceof Error ? error : new Error(String(error)), 'compaction_failed')
      }
      throw error
    }

    emit({
      type: 'tool_loop',
      status: 'max_turns_reached',
      turn: maxTurns,
      maxTurns,
      continued: false,
    })
    // Non-terminal on purpose: the branches below may still finalize successfully.
    // The prose comes from the shared table so the notice and the error bubble that
    // may follow it cannot drift apart.
    emit({
      type: 'notice',
      code: 'max_turns_reached',
      message: buildChatErrorEnvelope('max_turns_reached').userMessage,
      attempt: maxTurns,
      maxAttempts: maxTurns,
      lineageId: input.lineageId ?? null,
    })

    if (phaseState.current) throw attachChatErrorCode(new Error('Compaction exhausted its turn budget before completion'), 'compaction_failed')

    // Phase 3: if a Stop hook forced continuation past the turn cap, the last turn was
    // a valid natural stop (no pending tool calls) already persisted. Finalize with it
    // instead of throwing — parity with the renderer, which exits its `while (turnCount
    // < MAX_TURNS)` loop and completes with the last message rather than erroring. The
    // tool-driven max-turns case (marker false) still falls through to the throw below,
    // where the "without a final assistant response without tool calls" wording is accurate.
    if (stopHookForcedContinue && lastAssistantMessage) {
      return {
        finalAssistantMessage: lastAssistantMessage,
        turnsUsed: maxTurns,
        anyToolsExecuted,
      }
    }

    // Recover a silent max-turns exhaustion with a summary turn when enabled.
    if (robustness?.finalizeOnSilentToolEnd && anyToolsExecuted && lastAssistantMessage) {
      return await this.runFinalizationTurn({
        input,
        history,
        parentId: currentParentId,
        turnsSoFar: maxTurns,
        maxTurns,
        anyToolsExecuted,
        emit,
      })
    }

    if (!lastAssistantMessage) {
      throw attachChatErrorCode(new Error('Tool loop ended without an assistant message'), 'internal_error')
    }

    // The message stays as-is (callers and tests match on it); the code is what the
    // orchestrator reads. "max turns (400)" is loop vocabulary and must not reach the
    // bubble — the envelope's own prose does.
    throw attachChatErrorCode(
      new Error(`Tool loop reached max turns (${maxTurns}) without producing a final assistant response without tool calls`),
      'max_turns_reached'
    )
  }
}
