/**
 * The renderer <-> headless server wire contract.
 *
 * Lives in `ygg-chat/shared/` so BOTH sides compile against ONE declaration: the
 * server (electron/tsconfig.json) and the renderer (tsconfig.app.json, which
 * includes `../../shared/**` and aliases it as `@shared/*`). Do not restate these
 * shapes in a client — import them.
 *
 * Import style differs per project and both are correct: the server resolves
 * NodeNext-style and writes the `.js` extension, the renderer resolves
 * bundler-style and writes none.
 */
import type { ChatErrorEnvelope, ChatNoticeCode } from './chatErrors.js'
import type { ContextUsage } from './contextUsage.js'

export type {
  ChatErrorAction,
  ChatErrorActionKind,
  ChatErrorCode,
  ChatErrorEnvelope,
  ChatErrorRecoverability,
  ChatNoticeCode,
} from './chatErrors.js'

import type { WatcherCompletionProvenance } from './watchEvents.js'

export type HeadlessChatOperation = 'send' | 'repeat' | 'branch' | 'edit-branch'

export interface HeadlessMessageRequest {
  /** Internal provenance for a server-generated watcher input. */
  watcherCompletion?: WatcherCompletionProvenance
  operation: HeadlessChatOperation
  conversationId: string
  parentId: string | null
  messageId?: string | null
  content: string
  provider: string
  modelName: string
  userId?: string | null
  accessToken?: string | null
  accountId?: string | null
  systemPrompt?: string | null
  /** Optional renderer-local display label, used as model context rather than identity. */
  userDisplayName?: string
  /** Renderer-selected baseline for the request's current operation mode. */
  operationModePrompt?: string | null
  /** Renderer-selected Agent baseline used when a Plan run upgrades to Agent mode. */
  agentModePrompt?: string | null
  /** Renderer-selected baseline inherited by server-owned subagent tool calls. */
  subagentModePrompt?: string | null
  conversationContext?: string | null
  projectContext?: string | null
  think?: boolean
  temperature?: number
  selectedFiles?: any[]
  attachmentsBase64?: any[] | null
  retrigger?: boolean
  executionMode?: 'server' | 'client'
  isBranch?: boolean
  isElectron?: boolean
  imageConfig?: any
  reasoningConfig?: any
  /** Renderer branch-selected reasoning level, persisted as meta.reasoningLevel. */
  reasoningLevel?: import('./reasoningLevel.js').ReasoningLevel
  serviceTier?: 'priority'
  promptCacheRetention?: 'in_memory' | '24h'
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, any> }>
  rootPath?: string | null
  /** User-selected workspace bypass; does not change approval or operation mode. */
  fullAccess?: boolean
  /** Deferred conversation-scoped toggle notice. Not a live permission update. */
  fullAccessNotificationId?: string
  operationMode?: 'plan' | 'execute'
  includeOperationModePrompt?: boolean
  planModeVerbosity?: 'concise' | 'normal' | 'detailed'
  streamId?: string | null
  /** Stable content-branch identity. Optional for legacy callers; resolved server-side. */
  lineageId?: string | null
  /** Idempotency/audit identity for a fork operation; distinct from streamId. */
  operationId?: string | null
  toolTimeoutMs?: number
  bashTimeoutMs?: number
  /**
   * Interactive tool-permission policy for the server-owned loop.
   * OPTIONAL and undefined-by-default: absence == auto-approve. The loop pauses
   * for a permission decision ONLY when a caller EXPLICITLY sends `false`
   * (the mobile LAN UI never sends it, so it always auto-approves).
   */
  toolAutoApprove?: boolean
  /**
   * Claude provider only. 'auto' runs the CLI in auto mode (a classifier approves
   * routine calls; uncertain ones still reach the approval gate). Sent only when
   * toolAutoApprove is off; absent == 'default'.
   */
  claudePermissionMode?: 'auto'
  /**
   * Claude provider only. Runs the session with ultracode on: Claude may hand work to the
   * Workflow tool, which runs agents as background tasks. Absent == off.
   */
  claudeUltracode?: boolean
  /**
   * Claude provider only. Runs the turn in Claude Code's native plan mode: Claude explores
   * read-only, writes its plan under `.ygg/plans/` and calls ExitPlanMode, which asks the user
   * to approve it. Absent == off.
   */
  claudePlanMode?: boolean
  manualCompaction?: boolean
  autoCompactionEnabled?: boolean
  contextLength?: number
  compactionThresholdPercent?: number
  compactionProvider?: string | null
  compactionModelName?: string | null
  compactionSystemPrompt?: string | null
  /** Reasoning effort forwarded to child subagents spawned by this chat run. */
  subagentDefaults?: import('./hostSubagentPreferences.js').HostSubagentPreferences
  subagentReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  /**
   * Phase 3 opt-in: run the 5 lifecycle chat hooks in the server loop (parity with
   * the renderer's chat hooks). Absent/false == no hooks. Requires the server to have
   * a hookRunner + decisionBroker wired. The mobile LAN UI and subagents never send it.
   */
  hooksEnabled?: boolean
  /**
   * Base URL passed to hook scripts as lookup.localApiBase so a hook can call back into
   * the local API (parity with the renderer's getCachedLocalApiBase()). Absent == null;
   * hooks still run, only callback-style hooks degrade.
   */
  localApiBase?: string | null
  /**
   * In-repo config directory names to read/write (docs/claude_code_context_loading_rules.md
   * §11.4). Absent => server env defaults (`YGG_CONTEXT_DIRECTORIES`), then `.ygg` + `.claude`.
   */
  contextDirectories?: { readDirs: string[]; writeDir: string } | null
  /** Renderer auto-memory toggle. Absent => enabled unless the server env disables it. */
  autoMemoryEnabled?: boolean
}

export interface HeadlessSubagentStreamRequest {
  /** Internal server-inherited session reference; not an OAuth credential. */
  authSessionId?: string
  conversationId: string
  parentMessageId: string
  toolCallId?: string | null
  /** Parent stream id (becomes the subagent run's parent_stream_id); distinct from content lineage. */
  streamId?: string | null
  /** Inherited content-branch ownership. Standalone subagent requests may omit it. */
  lineageId?: string | null
  prompt: string
  /** Additional instructions appended to the saved transcript when resuming a run. */
  resumePrompt?: string
  systemPrompt?: string | null
  provider: string
  modelName: string
  /** Requested tool NAMES; resolved to definitions server-side. `subagent` is always excluded. */
  tools?: string[]
  maxTurns?: number
  temperature?: number
  /** Optional priority service tier for a Codex child run. */
  serviceTier?: 'priority'
  /** Only Codex consumes granular effort. Other adapters may accept a thinking toggle. */
  reasoningEffort?: import('./reasoningLevel.js').ReasoningEffort
  think?: boolean
  operationMode?: 'plan' | 'execute'
  /** Inherited from the parent's toolAutoApprove. When false, only read-only tools run. */
  autoApprove: boolean
  rootPath?: string | null
  /** User-selected workspace bypass; does not change approval or operation mode. */
  fullAccess?: boolean
  /** Parent's extra conversation roots; server-populated, never read from the HTTP body. */
  additionalRoots?: string[]
  userId?: string | null
  accessToken?: string | null
  accountId?: string | null
  toolTimeoutMs?: number
  bashTimeoutMs?: number
  autoCompactionEnabled?: boolean
  contextLength?: number
  compactionThresholdPercent?: number
  /** Inherited from the parent chat request (§11.4). */
  contextDirectories?: { readDirs: string[]; writeDir: string } | null
  /** `<configDir>/agents/<name>.md` definition applied to this run, when any. */
  agentType?: string | null
  /** Graviton tool names removed from the resolved tool set (agent `disallowedTools`). */
  disallowedTools?: string[]
}

export type HeadlessSubagentStreamEvent =
  | HeadlessStreamEvent
  | {
      type: 'started'
      operation: 'subagent'
      subagentRunId: string
      streamId: string
      lineageId?: string | null
      conversationId: string
      parentMessageId: string
      toolCallId?: string | null
      provider: string
      modelName: string
      maxTurns: number
      resolvedToolNames: string[]
    }
  | {
      type: 'complete'
      subagentRunId: string
      lineageId?: string | null
      message?: any
      result: string
      stats: {
        turnsUsed: number
        maxTurns: number
        toolCallsUsed: number
        toolsExecuted: Array<{ name: string; success: boolean }>
      }
    }
  | {
      type: 'error'
      subagentRunId?: string
      lineageId?: string | null
      error: string
      provider?: string
      status?: number
      errorType?: string
      resetAt?: number
      retryExhausted?: boolean
      aborted?: boolean
      envelope?: ChatErrorEnvelope
    }

export interface HeadlessBackgroundTask {
  id: string
  /** The SDK task_type: local_bash, local_agent, local_workflow, monitor, ... */
  kind: string
  description: string
  /** The tool call that launched it; null for tasks a child agent launched. */
  toolUseId: string | null
  /** Latest progress, from the CLI's task_progress events (see `ClaudeBackgroundTask`). */
  activity?: string
  progress?: string
  lastTool?: string
  usage?: { totalTokens: number; toolUses: number; durationMs: number }
}

/** The end of a background shell or Monitor task's output (the CLI keeps the last 8 KiB). */
export interface HeadlessBackgroundTaskOutput {
  output: string
  totalBytes: number
  truncated: boolean
}

export type HeadlessStreamEvent =
  | { type: 'observer_resync_required'; streamId: string }
  | { type: 'event_reference'; streamId: string; reference: import('./snapshotPayload.js').SnapshotPayloadReference }
  | { type: 'snapshot_reference'; streamId: string; reference: import('./snapshotPayload.js').SnapshotPayloadReference }
  | { type: 'child_bootstrap'; snapshot: import('./runProtocol.js').ChildRunBootstrap }
  | { type: 'bootstrap'; snapshot: import('./runProtocol.js').MainRunBootstrap }
  | { type: 'tool_approval_changed'; conversationId: string; lineageId: string; streamId: string; enabled: boolean; message: any }
  | { type: 'decision_settled'; streamId: string; toolCallId: string; outcome: 'resolved' | 'aborted'; revision: number }
  | { type: 'compaction_control_persisted'; message: any; lineageId?: string | null }
  | { type: 'message_queue_updated'; snapshot: import('./queuedMessages.js').MessageQueueSnapshot }
  | { type: 'queued_user_message_persisted'; message: any; requestId: string; streamId: string; lineageId: string | null }
  | {
      type: 'started'
      operation: HeadlessChatOperation
      conversationId: string
      parentId: string | null
      provider: string
      modelName: string
      streamId?: string | null
      lineageId?: string | null
      /** Chat (`plan`) or Agent (`execute`) mode the run starts in. */
      operationMode?: 'plan' | 'execute'
    }
  | { type: 'user_message_persisted'; message: any; lineageId?: string | null }
  | { type: 'operation_mode_changed'; message: any; mode: 'plan' | 'execute'; streamId?: string | null; revision?: number }
  | { type: 'operation_mode_decisions_cleared'; streamId: string; toolCallIds: string[] }
  /**
   * A persisted `meta.kind === 'context_injection'` user row written mid-run (the
   * post-compaction re-injection). Renderers add it to the tree without moving the
   * stream's branch anchor.
   */
  | { type: 'context_injection_persisted'; message: any; lineageId?: string | null }
  | { type: 'provider_routed'; provider: string; modelName: string }
  /**
   * Claude runs only: the non-ambient background tasks keeping the session open (a backgrounded
   * shell, a workflow, a child agent). Replace semantics. `turnActive: false` means Claude finished
   * its turn and the run stays open only for this work; Stop ends the tasks with the run.
   */
  | { type: 'background_tasks'; streamId: string; lineageId?: string | null; turnActive: boolean; tasks: HeadlessBackgroundTask[] }
  | {
      type: 'hook_activity'
      event: string
      messageId: string | null
      runs: Array<{
        id: string
        conversationId: string | null
        streamId: string | null
        event: string
        messageId: string | null
        label: string
        configuredCommand: string
        executedCommand: string | null
        sourceFile: string
        scope: 'personal' | 'project' | 'local_override'
        executionMode: 'sync' | 'async'
        status: 'scheduled' | 'running' | 'succeeded' | 'skipped' | 'failed' | 'timed_out'
        outcomeCode: string | null
        outcomeSummary: string | null
        cwd: string | null
        startedAt: string | null
        completedAt: string | null
        durationMs: number | null
        errorSummary: string | null
        stdoutPreview: string | null
        stderrPreview: string | null
        logPath: string | null
        logFallback: boolean
        createdAt: string
        updatedAt: string
      }>
      lineageId?: string | null
    }
  | {
      type: 'tools_updated'
      tools: Array<{
        name: string
        description?: string
        inputSchema: Record<string, any>
        serverName?: string
        toolName?: string
        ui?: {
          resourceUri?: string
          visibility?: Array<'model' | 'app'>
        }
      }>
    }
  | {
      type: 'tool_loop'
      status:
        | 'turn_started'
        | 'turn_completed'
        | 'max_turns_reached'
        | 'empty_turn_retry'
        | 'finalization_turn'
        | 'provider_retry'
      turn: number
      maxTurns: number
      continued?: boolean
      /** provider_retry only: the 1-based attempt that just failed, and the max retries allowed. */
      attempt?: number
      maxAttempts?: number
    }
  | {
      type: 'tool_execution'
      status: 'started' | 'completed' | 'failed' | 'aborted'
      toolCallId: string
      /** Server-owned execution identity; distinct from the provider toolCallId. */
      toolInvocationId?: string
      lineageId?: string | null
      toolName: string
      durationMs?: number
      error?: string
    }
  | { type: 'chunk'; part: 'text' | 'reasoning'; delta: string }
  | { type: 'chunk'; part: 'image'; url: string; mimeType?: string }
  | { type: 'chunk'; part: 'tool_call'; toolCall: any }
  | { type: 'chunk'; part: 'tool_result'; toolResult: any }
  | { type: 'context_usage'; usage: ContextUsage }
  | {
      type: 'context_compaction'
      status: 'threshold_reached' | 'started' | 'completed' | 'failed'
      turn: number
      reportedTokens: number
      projectedTokens: number
      effectiveTokens: number
      contextLength: number
      thresholdPercent: number
      parentMessageId?: string | null
      summaryMessage?: any
      error?: string
    }
  | { type: 'assistant_message_persisted'; message: any; lineageId?: string | null }
  // ── Phase 0 foundations: additive members for the stateful thin-client loop. ──
  // Emitted only once the server owns the loop (Phase 2+). No current emitter, so
  // existing clients (mobile UI, subagent thin client) are unaffected.
  // The server pauses the loop and asks the renderer to approve a tool call.
  | {
      type: 'permission_required'
      transcriptRevision?: import('./transcriptRevision.js').TranscriptRevisionPreview
      streamId?: string | null
      toolCallId: string
      toolName: string
      toolInput: any
      turn?: number
    }
  // The server pauses the loop and asks the renderer to answer a plan_md clarify.
  | {
      type: 'clarify_required'
      streamId?: string | null
      toolCallId: string
      toolName: string
      questions: any[]
    }
  // The server pauses a Plan-mode run until the user decides whether to enter Agent mode.
  | {
      type: 'operation_mode_upgrade_required'
      streamId?: string | null
      toolCallId: string
      toolName: string
      toolInput: any
    }
  // The server asks the renderer to execute a UI/renderer-bound tool locally.
  | {
      type: 'tool_request'
      streamId?: string | null
      toolCallId: string
      toolName: string
      toolInput: any
    }
  // Non-terminal, user-facing status. A run keeps going after one of these; they
  // exist so a multi-second silence (a provider retry, a resubscribe, an in-loop
  // compaction) has a visible cause instead of looking like a stall. Never
  // persisted as message content.
  | {
      type: 'notice'
      code: ChatNoticeCode
      message: string
      attempt?: number
      maxAttempts?: number
      lineageId?: string | null
    }
  | {
      type: 'complete'
      message: any
      providerError?: boolean
      lineageId?: string | null
      /** Set with `providerError`, so a badged completion carries the same prose as a hard failure. */
      envelope?: ChatErrorEnvelope
      /**
       * Input queued behind this run continues in a successor run (a Claude /compact holds it
       * until its summary exists). Readers attach to `streamId` to follow the conversation.
       */
      continuation?: { streamId: string; parentId: string | null }
    }
  | {
      type: 'error'
      /** Raw/technical text. For logs and `envelope.detail` — never rendered on its own. */
      error: string
      lineageId?: string | null
      provider?: string
      modelName?: string
      retryExhausted?: boolean
      status?: number
      errorType?: string
      resetAt?: number
      assistantMessage?: any
      /**
       * The classified, user-facing form. Optional ONLY for back-compat with the
       * mobile LAN UI and any pre-envelope server; every emitter in this repo sets
       * it, and readers fall back through `normalizeChatErrorEnvelope`.
       */
      envelope?: ChatErrorEnvelope
      /**
       * Does this end the run? Absent means `true` (every pre-existing emitter was
       * terminal). An explicit `false` lets the loop report a failure it recovered from.
       */
      terminal?: boolean
      /**
       * THE TIER-1 / TIER-2 DISCRIMINATOR. Set to the id of the assistant message the
       * server persisted carrying this failure's `ErrorBlock`.
       *
       * Present  => the failure is already durable message content; the renderer MUST
       *             NOT also create a `ChatErrorRecord`, or the user sees two bubbles
       *             for one error.
       * Absent   => the server had nothing to attach the failure to (it happened before
       *             the user message was persisted), so the renderer owns the surface.
       *
       * This is the only reliable signal: the renderer cannot otherwise tell whether an
       * `assistant_message_persisted` frame it saw was an error row or ordinary output.
       */
      persistedErrorMessageId?: string | null
    }

/**
 * Wire envelope for one SSE frame.
 *
 * On the resumable (run-session) path `chatRoutes` splices a monotonic `seq` onto
 * every frame it relays or replays; direct non-resumable writes omit it. `seq` is
 * the reattach cursor — the renderer stores the highest applied value and passes it
 * back as `?fromSeq=` on `GET /api/streams/:streamId`.
 *
 * Written as a distributive conditional so `Framed<A | B>` stays a union of framed
 * members. A plain `(A | B) & { seq?: number }` would not narrow on `type` reliably.
 */
export type Framed<E> = E extends unknown ? E & { seq?: number } : never

/** One frame on a main chat stream, as a client receives it. */
export type HeadlessStreamFrame = Framed<HeadlessStreamEvent>

/** One frame on a subagent stream, as a client receives it. */
export type HeadlessSubagentStreamFrame = Framed<HeadlessSubagentStreamEvent>
