import type { ContextUsage } from './contextUsage'
import type { ReasoningEffort } from './reasoningLevel'

// This file contains types shared between client and server

// UUID-based ID types
export type MessageId = string
export type ConversationId = string
export type ProjectId = string

export type StorageMode = 'cloud' | 'local'

export interface ToolInputSchema {
  type: 'object'
  properties: Record<string, any>
  required?: string[]
}

export interface ToolDefinition {
  name: string
  enabled: boolean
  description: string
  inputSchema: ToolInputSchema
  isMcp?: boolean
  mcpServerName?: string
  mcpToolName?: string
  mcpUi?: {
    resourceUri?: string
    visibility?: Array<'model' | 'app'>
  }
}

export interface SelectedFileContent {
  path: string
  relativePath: string
  name?: string
  contents: string
  contentLength: number
  requestId?: number
}

export interface BaseMessage {
  /** Host SQLite revision; absent for unmirrored cloud/optimistic rows. */
  revision?: number | null
  id: MessageId
  conversation_id: ConversationId
  role: 'user' | 'assistant' | 'system' | 'ex_agent' | 'tool'
  thinking_block?: string
  // tool_calls can be a JSON string (SQLite) or a parsed object/array
  // Frontend handles both formats transparently
  tool_calls?: string | any
  // tool_call_id links tool messages back to the assistant's tool_use block
  tool_call_id?: string | null
  // content_blocks can be a JSON string (SQLite) or a parsed object/array
  // Structured content with thinking, tool_use, tool_result, text blocks
  content_blocks?: string | any
  /** Latest OpenAI/Codex provider-reported context snapshot for this assistant turn. */
  context_usage?: ContextUsage | string | null
  content: string
  content_plain_text: string
  parent_id?: MessageId | null
  lineage_id?: string | null
  children_ids: MessageId[]
  created_at: string // ISO timestamp, consistent naming
  updated_at?: string
  model_name: string
  partial: boolean
  // Optional metadata for optimized attachment fetching
  has_attachments?: boolean
  attachments_count?: number
  /** Set by a branch read for rows outside its window: large block payloads were dropped and hydrate on demand. */
  body_omitted?: boolean
  /** Serialised block characters the host dropped from this row. */
  body_omitted_chars?: number
  note?: string
  note_color?: string | null
  // External agent fields (for Claude Code, etc.)
  ex_agent_session_id?: string | null
  ex_agent_type?: string | null
  /**
   * Generic metadata record (JSON string on a SQLite row, object once normalised).
   * `kind: 'context_injection'` marks an auto-loaded instruction-file message.
   */
  meta?: string | Record<string, unknown> | null
}

export interface ImageConfig {
  aspectRatio?: '1:1' | '2:3' | '3:2' | '3:4' | '4:3' | '4:5' | '5:4' | '9:16' | '16:9' | '21:9'
  imageSize?: '1K' | '2K' | '4K'
}

export type OpenAIServiceTier = 'priority'

export interface ReasoningConfig {
  effort: ReasoningEffort
}

export interface SendMessageRequest {
  content: string
  messages?: any[]
  modelName?: string
  parentId?: string
  provider?: string
  systemPrompt?: string
  conversationContext?: string | null
  projectContext?: string | null
  think?: boolean
  temperature?: number
  selectedFiles?: any[]
  retrigger?: boolean
  executionMode?: 'server' | 'client'
  isBranch?: boolean
  attachmentsBase64?: any[]
  isElectron?: boolean
  imageConfig?: ImageConfig
  reasoningConfig?: ReasoningConfig
  serviceTier?: OpenAIServiceTier
  tools?: ToolDefinition[]
}

export interface BaseModel {
  // Basic identification
  id: string
  name: string
  displayName: string
  version: string
  description: string

  // Context and limits
  contextLength: number
  maxCompletionTokens: number
  inputTokenLimit: number
  outputTokenLimit: number

  // Pricing
  promptCost: number
  completionCost: number
  requestCost: number

  // Capabilities
  thinking: boolean
  supportsImages: boolean
  supportsWebSearch: boolean
  supportsStructuredOutputs: boolean

  // Modality support - arrays to handle multiple modalities
  inputModalities: string[] // e.g., ['text', 'image'] or ['text']
  outputModalities: string[] // e.g., ['text'] or ['text', 'image']

  // Key parameters with defaults
  defaultTemperature: number | null
  defaultTopP: number | null
  defaultFrequencyPenalty: number | null

  // Provider info
  topProviderContextLength: number | null

  // Free tier eligibility (for UI to disable selection for free users)
}

export interface Project {
  id: ProjectId
  name: string
  created_at: string
  updated_at: string
  context: string
  system_prompt: string
  storage_mode?: StorageMode
  cwd?: string | null
}

export interface ProjectWithLatestConversation extends Project {
  latest_conversation_updated_at: string | null
}

export interface ConversationRecord {
  id: ConversationId
  user_id: string
  project_id?: ProjectId | null
  title: string | null
  model_name: string
  system_prompt: string | null
  conversation_context: string | null
  research_note: string | null
  cwd?: string | null
  /** JSON array of extra working directories (local column); NULL means none. */
  additional_cwds?: string | null
  favorite?: number
  created_at: string
  updated_at: string
  storage_mode?: StorageMode
}

export interface ChatSession {
  id: string
  title: string
  createdAt: Date
  updatedAt: Date
  messageCount: number
}

export interface ChatRequest {
  message: string
  chatId?: string
  model?: string
}

export interface ChatResponse {
  message: BaseMessage
  chatId: string
}

export interface ErrorResponse {
  error: boolean
  message?: string
}

// Linked file content metadata saved per message
export interface MessageFileContent {
  id: MessageId
  message_id: MessageId
  file_name: string
  file_path?: string | null
  relative_path?: string | null
  created_at: string
}

// ── Subagent runs ─────────────────────────────────────────────────────────────
// One canonical shape for a persisted subagent run + its transcript, shared by the
// headless server repo (electron/headlessServer/persistence/subagentRunRepo.ts,
// which re-exports these) and the renderer's transcript viewer so the two cannot
// drift. `messages` is populated by the by-tool-call viewer read; list/status reads
// omit it.
export type SubagentRunStatus = 'running' | 'completed' | 'error' | 'aborted'
export type SubagentMessageRole = 'user' | 'assistant' | 'tool' | 'system'

export interface SubagentMessageRow {
  meta?: string | Record<string, unknown> | null
  id: string
  run_id: string
  role: string
  content: string
  thinking_block: string | null
  tool_calls: any
  tool_call_id: string | null
  content_blocks: any
  sequence: number
  created_at: string
}

export interface SubagentRunRow {
  id: string
  conversation_id: string
  lineage_id: string | null
  parent_message_id: string
  tool_call_id: string | null
  prompt: string
  provider: string | null
  model_name: string | null
  system_prompt: string | null
  status: string
  final_response: string | null
  error: string | null
  turns_used: number
  tool_calls_used: number
  handle: string | null
  attempt: number
  last_turn_at: string | null
  created_at: string
  updated_at: string
  messages?: SubagentMessageRow[]
}
