import { createSlice, current, PayloadAction } from '@reduxjs/toolkit'
import { composerApprovalHandoff, composerProvider, loadBranchToolApprovalDrafts, resolveComposerToolApproval, saveBranchToolApprovalDrafts } from './branchToolApproval'
import { loadBranchFastModeDrafts, saveBranchFastModeDrafts } from './branchFastMode'
import { composerFullAccessTarget, type FullAccessSubmission } from './branchFullAccess'
import { loadClaudeUltracodeDrafts, saveClaudeUltracodeDrafts } from './branchUltracode'
import { newClientId } from '../../helpers/clientId'
import { loadBranchReasoningDrafts, saveBranchReasoningDrafts } from './branchReasoning'
import type { ReasoningLevel } from '../../../../../shared/reasoningLevel'
import { loadClaudePlanModeDrafts, saveClaudePlanModeDrafts, withClaudePlanModeDraft } from './branchPlanMode'
import { loadClaudeAutoModeDrafts, saveClaudeAutoModeDrafts, withClaudeAutoModeDraft } from './branchClaudeAutoMode'
import { branchModelKey, branchSettingsTarget, lineageSettingsKey, loadBranchModelDrafts, saveBranchModelDrafts, type BranchModelSelection } from './branchModelSelection'
import { normalizeChatErrorEnvelope } from '../../../../../shared/chatErrors'
import providersList from '../../../../../shared/providers.json'
import { ConversationId, MessageId } from '../../../../../shared/types'
import type { HeadlessBackgroundTask } from '../../../../../shared/headlessApi'
import { type ClaudeToolApproval, loadClaudeToolApprovalDefault, loadDefaultToolAutoApprove } from '../../helpers/toolApprovalSettingsStorage'
import { parseId } from '../../utils/helpers'
import { isStreamContinuationTail } from './streamContinuationTail'
import { canFollowSelectedTip } from './followSelectedTip'

import {
  Attachment,
  ChatErrorRecord,
  ChatState,
  ImageDraft,
  ImageDraftTarget,
  LineageId,
  LineageSelectionPayload,
  Message,
  MessageInput,
  OperationMode,
  SendingStartedPayload,
  StreamChunkPayload,
  StreamCompletedPayload,
  StreamEvent,
  StreamingAbortedPayload,
  StreamState,
  StreamUndoSummary,
  ToolCallPermissionRequest,
  OperationModeUpgradeRequest,
} from './chatTypes'
import { normalizeMeterTicks, recordMeterChunk } from './characterMeter'
import { createEmptyStreamState, DEFAULT_STREAM_ID } from './streamHelpers'
import { chatSelectionRequested, chatSelectionCommitted, chatSelectionFailed, chatSelectionResumed, chatSelectionCancelled, chatSelectionScrollHandled, initialChatSelection } from './chatSelection'
import { buildPathToConversationMessage } from './conversationTree'
import { finalizeChatTree } from './immutableChatTree'
import { canFollowWatchContinuation } from './watchContinuation'
import { operationModeChangeKey } from './operationModeChangeKey'
import toolDefinitions, { ToolDefinition } from './toolDefinitions'
import { isClaudeProvider } from '../../../../../shared/claudeProvider'

// Helper to deep clone tool definitions for mutable Redux state
const cloneTools = (tools: ToolDefinition[]): ToolDefinition[] =>
  tools.map(t => ({
    ...t,
    inputSchema: {
      ...t.inputSchema,
      properties: { ...t.inputSchema.properties },
      required: t.inputSchema.required ? [...t.inputSchema.required] : undefined,
    },
  }))


type ImageDraftsAppendedPayload = ImageDraft[] | { drafts: ImageDraft[]; target?: ImageDraftTarget | null }
type ImageDraftRemovedPayload = number | { index: number; target?: ImageDraftTarget | null }

const DEFAULT_IMAGE_DRAFT_TARGET: ImageDraftTarget = { kind: 'composer' }

const imageDraftTargetsEqual = (
  a: ImageDraftTarget | null | undefined,
  b: ImageDraftTarget | null | undefined
): boolean => {
  if (!a || !b) return !a && !b
  if (a.kind !== b.kind) return false
  if (a.kind === 'composer') return true
  return String(a.messageId) === String((b as { kind: 'branch'; messageId: MessageId }).messageId)
}

const normalizeImageDraftAppendPayload = (
  payload: ImageDraftsAppendedPayload,
  fallbackTarget: ImageDraftTarget | null
): { drafts: ImageDraft[]; target: ImageDraftTarget | null } => {
  if (Array.isArray(payload)) {
    return { drafts: payload, target: fallbackTarget ?? DEFAULT_IMAGE_DRAFT_TARGET }
  }
  return { drafts: payload.drafts, target: payload.target ?? DEFAULT_IMAGE_DRAFT_TARGET }
}

const mergeArtifacts = (existing: string[] | undefined, incoming: string[]): string[] => {
  const merged = Array.isArray(existing) ? [...existing] : []
  const seen = new Set(merged)
  for (const artifact of incoming) {
    if (!seen.has(artifact)) {
      merged.push(artifact)
      seen.add(artifact)
    }
  }
  return merged
}


// Unset leaves claudeToolAutoApprove undefined so Claude follows the shared default.
const claudeToolApprovalState = (value: ClaudeToolApproval | null) => ({
  claudeAutoMode: value === 'auto',
  claudeToolAutoApprove: value === null ? undefined : value === 'allow_all',
})

// Every listed provider is local or the user's own account, so all are selectable (Q6).
const getAvailableProviders = () => Object.values(providersList.providers)

const getInitialProvider = (providers: Array<{ name: string }>) => {
  const stored = localStorage.getItem('currentProvider')
  if (!stored) {
    return null
  }
  return providers.some(provider => provider.name === stored) ? stored : null
}

// Helper function to build path from root to a message
const buildPathToMessage = (messages: Message[], messageId: MessageId): MessageId[] => {
  const path: MessageId[] = []
  let currentId: MessageId | null = messageId
  while (currentId !== null) {
    path.unshift(currentId)
    const message = messages.find(m => m.id === currentId)
    currentId = message?.parent_id ?? null
  }
  return path
}

// Helper to check if a message is on the current branch
const isOnCurrentBranch = (currentPath: MessageId[], messages: Message[], messageId: MessageId): boolean => {
  if (currentPath.length === 0) return true
  const messagePath = buildPathToMessage(messages, messageId)
  // Check if the message's path shares the same prefix as current path
  const minLen = Math.min(currentPath.length, messagePath.length)
  for (let i = 0; i < minLen; i++) {
    if (currentPath[i] !== messagePath[i]) return false
  }
  return true
}

// Helper to keep the visible conversation buffer scoped to the currently selected conversation.
const isMessageForCurrentConversation = (
  state: ChatState,
  message: Pick<Message, 'id' | 'parent_id'> & { conversation_id?: ConversationId | string | null }
): boolean => {
  const currentConversationId = state.conversation.currentConversationId
  if (currentConversationId == null) return true

  if (message.conversation_id != null) {
    return String(message.conversation_id) === String(currentConversationId)
  }

  if (state.conversation.messages.some(existing => String(existing.id) === String(message.id))) {
    return true
  }

  if (message.parent_id != null) {
    return state.conversation.messages.some(existing => String(existing.id) === String(message.parent_id))
  }

  return false
}

/**
 * Identity of a chat error notice for dedupe purposes: (conversationId, streamId,
 * envelope.code). The bucket is already conversation-scoped, so only the stream slot
 * and the code need to appear in the key.
 *
 * This is what stops a resubscribe storm from stacking ten identical bubbles: every
 * reattach re-delivers the same terminal error for the same streamId.
 *
 * `streamId` is null for failures that happened before a stream slot ever existed
 * (the send never got off the ground). Those are keyed by their anchor message
 * instead, so two different sends that both fail with `local_server_unreachable`
 * remain two distinct bubbles rather than collapsing into one attached to the wrong
 * parent.
 */
const chatErrorDedupeKey = (record: ChatErrorRecord): string => {
  const slot = record.streamId != null ? `s:${String(record.streamId)}` : `p:${String(record.parentMessageId ?? '')}`
  return `${slot}|${record.envelope.code}`
}

// Helper to get or create stream state with fallback
const getOrCreateStream = (state: ChatState, streamId: string): StreamState => {
  if (!state.streaming.byId[streamId]) {
    state.streaming.byId[streamId] = createEmptyStreamState('primary')
  }
  return state.streaming.byId[streamId]
}

const makeInitialState = (): ChatState => {
  const availableProviders = getAvailableProviders()

  return {
    providerState: {
      providers: availableProviders,
      currentProvider: getInitialProvider(availableProviders),
      loading: false,
      error: null,
    },
    composition: {
      input: {
        content: '',
        modelOverride: undefined,
      },
      sending: false,
      compacting: false,
      compactingConversationId: null,
      compactingParentMessageId: null,
      compactingLineageId: null,
      compactionSummaryMessageId: null,
      validationError: null,
      draftMessage: null,
      multiReplyCount: 1,
      imageDrafts: [],
      imageDraftTarget: null,
      imagePreparationPending: 0,
      imagePreparationError: null,
      imagePreparationGeneration: 0,
      editingBranch: false,
      optimisticMessage: null,
      optimisticBranchMessage: null,
    },
    // Multi-stream state container
    streaming: {
      activeIds: [],
      byId: {},
      primaryStreamId: null,
      lastCompletedId: null,
    },
    streamUndo: {
      byStreamId: {},
      streamIdsByParentMessageId: {},
      streamIdsByAssistantMessageId: {},
      loadingByConversationId: {},
      restoringByStreamId: {},
      errorByStreamId: {},
    },
    ui: {
      modelSelectorOpen: false,
    },
    selection: initialChatSelection(),
    conversation: {
      currentConversationId: null,
      currentLineageId: null,
      snapshotConversationId: null,
      focusedChatMessageId: null,
      currentPath: [],
      lastViewedTips: {},
      messages: [],
      bookmarked: [],
      excludedMessages: [],
      context: '',
      ccCwd: '',
    },
    heimdall: {
      treeData: null,
      subagentMap: {},
      loading: false,
      error: null,
      compactMode: false,
      lastFetchedAt: null,
      lastConversationId: null,
    },
    initialization: {
      loading: false,
      error: null,
      userId: null,
    },
    selectedNodes: [],
    attachments: {
      byMessage: {},
      backup: {},
    },
    tools: cloneTools(toolDefinitions),
    toolCallPermissionRequest: null,
    operationModeUpgradeRequest: null,
    planClarificationRequest: null,
    toolPermissionRequestsByStream: {},
    operationModeUpgradeRequestsByStream: {},
    planClarificationRequestsByStream: {},
    toolAutoApprove: loadDefaultToolAutoApprove(),
    ...claudeToolApprovalState(loadClaudeToolApprovalDefault()),
    claudeUltracodeDrafts: loadClaudeUltracodeDrafts(),
    branchFullAccessChoices: {},
    claudePlanModeDrafts: loadClaudePlanModeDrafts(),
    claudeAutoModeDrafts: loadClaudeAutoModeDrafts(),
    operationMode: 'plan',
    operationModeChanges: {},
    operationModeDrafts: {},
    branchModelDrafts: loadBranchModelDrafts(),
    branchFastModeDrafts: loadBranchFastModeDrafts(),
    branchReasoningDrafts: loadBranchReasoningDrafts(),
    branchToolApprovalDrafts: loadBranchToolApprovalDrafts(),
    messageQueues: {},
    // Tier-2 failures that have no persisted assistant message to live on. Deliberately
    // NOT inside `streaming.byId`: that slot is pruned 30s after a run ends, and
    // `selectCurrentViewStreamFor` filters on `active` first, so an errored stream slot
    // is unreachable the moment it carries an error.
    errorNotices: {
      byConversationId: {},
    },
  }
}

// Shared by legacy initialization and the central selection transaction.
const MAX_REMEMBERED_VIEWS = 100

/** Remember which branch the conversation was showing before its path is cleared. */
function rememberViewedTip(conversation: ChatState['conversation']) {
  const tip = conversation.currentPath.at(-1)
  if (conversation.currentConversationId == null || tip == null) return
  const tips = conversation.lastViewedTips ?? (conversation.lastViewedTips = {})
  const key = String(conversation.currentConversationId)
  delete tips[key] // reinsert last: insertion order is the eviction order
  tips[key] = tip
  const keys = Object.keys(tips)
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_VIEWS))) delete tips[stale]
}

function setConversationIdentity(state: ChatState, nextConversationId: ConversationId) {
  const changed = state.conversation.currentConversationId != null &&
    String(state.conversation.currentConversationId) !== String(nextConversationId)
  if (changed) rememberViewedTip(state.conversation)
  if (state.conversation.snapshotConversationId != null &&
      String(state.conversation.snapshotConversationId) !== String(nextConversationId)) {
    state.conversation.messages = []
    state.conversation.snapshotConversationId = null
    state.heimdall.treeData = null
    state.heimdall.subagentMap = {}
  }
  if (changed) {
    state.composition.editingBranch = false
    state.composition.branchEditModes = undefined
    state.composition.branchEditMessageId = undefined
    state.composition.branchEditModelSelection = undefined
    state.composition.imageDrafts = []
    state.composition.imageDraftTarget = null
    state.composition.imagePreparationPending = 0
    state.composition.imagePreparationError = null
    state.composition.imagePreparationGeneration = (state.composition.imagePreparationGeneration ?? 0) + 1
    state.conversation.currentLineageId = null
    state.conversation.currentPath = []
    state.conversation.focusedChatMessageId = null
  }
  state.conversation.currentConversationId = nextConversationId
}

/**
 * A stream owns the selected view while no view-changing selection has been committed
 * since its intent was captured. `fallbackRevision` only moves when the resolved view
 * changes, so cancellation, route re-entry and same-view refocus keep ownership.
 */
function streamOwnsSelectedView(state: ChatState, stream: StreamState): boolean {
  return stream.selectionRevision != null && stream.selectionRevision >= (state.selection?.fallbackRevision ?? 0)
}

/**
 * Whether a run's live mode switch should also move the composer's fallback mode. A switch
 * made from the agents pill for another branch of the open conversation must not flip
 * the Chat toggle. Unknown runs keep the old conversation-wide behaviour.
 */
export function streamShowsInView(state: ChatState, streamId?: string | null): boolean {
  const stream = streamId ? state.streaming.byId[streamId] : undefined
  if (!stream) return true
  if (stream.conversationId != null && String(stream.conversationId) !== String(state.conversation.currentConversationId)) return false
  if (state.conversation.currentLineageId && stream.lineage.lineageIdConfirmed) {
    return String(state.conversation.currentLineageId) === String(stream.lineage.lineageId)
  }
  return true
}

function clearCallRequests<T extends { toolCallId?: string }>(requests: Record<string, T[]>, streamId: string, toolCallIds: string[]) {
  const pending = requests[streamId]
  if (!pending) return
  const remaining = pending.filter(request => !request.toolCallId || !toolCallIds.includes(request.toolCallId))
  if (remaining.length === pending.length) return
  if (remaining.length) requests[streamId] = remaining
  else delete requests[streamId]
}

function streamCanAdvanceSelection(state: ChatState, streamId?: string | null, targetMessageId?: MessageId): boolean {
  if (state.selection?.status === 'pending' || state.selection?.status === 'error') {
    const stream = streamId ? state.streaming.byId[streamId] : null
    if (stream && targetMessageId && String(stream.conversationId) === String(state.conversation.currentConversationId)) {
      stream.selectionBlocked = true
    }
    return false
  }
  if (!streamId) return true // Non-stream mutation/repair callers retain their structural policy.
  const stream = state.streaming.byId[streamId]
  if (!stream) return true // Legacy projected actions may precede a reconstructed slot.
  if (stream.bootstrapInstalling && !stream.watchContinuation) return false
  if (stream.followSelectedTip) return canFollowSelectedTip(state, stream, targetMessageId) || selectedTipTrails(state, stream, targetMessageId)
  if (stream.updatePath === false || String(stream.conversationId) !== String(state.conversation.currentConversationId)) return false
  if (stream.watchContinuation) return canFollowWatchContinuation(state, stream, targetMessageId)
  if (streamOwnsSelectedView(state, stream)) return true
  if (state.conversation.currentLineageId && stream.lineage.lineageIdConfirmed) {
    return state.conversation.currentLineageId === stream.lineage.lineageId
  }
  const tip = state.conversation.currentPath.at(-1)
  return (tip != null && [stream.triggerUserMessageId, stream.currentBranchAnchorMessageId,
    stream.liveMessageId, stream.lastCompletedMessageId].some(id => id != null && String(id) === String(tip))) ||
    selectedTipTrails(state, stream, targetMessageId)
}

/**
 * The selected tip is a strict ancestor of `targetMessageId`: the view shows this branch
 * but stopped short of the run's row. Path advancement is otherwise adjacency-based, so
 * one row the path did not adopt (persisted while navigation was unsettled, or after a
 * server-resolved path was read) used to strand the rest of the run. Extending along
 * descendants of the selected tip never rewinds and never crosses to a sibling.
 */
function selectedTipTrails(state: ChatState, stream: StreamState, targetMessageId?: MessageId | null): boolean {
  const tip = state.conversation.currentPath.at(-1)
  if (tip == null || targetMessageId == null || String(tip) === String(targetMessageId)) return false
  return canFollowSelectedTip(state, { ...stream, followSelectedTip: true }, targetMessageId,
    { allowDescendants: true, allowEmpty: false })
}

/** Record that a run persisted a row for the current conversation while selection was unsettled. */
function noteUnsettledAdvance(state: ChatState, streamId?: string | null) {
  const stream = streamId ? state.streaming.byId[streamId] : null
  if (!stream || !state.selection?.requestId || (state.selection.status !== 'pending' && state.selection.status !== 'error') ||
      String(stream.conversationId) !== String(state.conversation.currentConversationId)) return
  stream.advancedDuringSelection = state.selection.requestId
}

/** Only an unambiguous control tail can extend a response; never choose between real branches. */
function extendContinuationTail(state: ChatState, anchor: MessageId): MessageId {
  const seen = new Set(state.conversation.currentPath)
  let tip = anchor
  while (true) {
    const children = state.conversation.messages.filter(row => row.parent_id === tip)
    if (children.length !== 1 || seen.has(children[0].id) || !isStreamContinuationTail(children[0])) break
    tip = children[0].id
    seen.add(tip)
    state.conversation.currentPath.push(tip)
  }
  return tip
}

/**
 * Bring a settled view up to the head of any run it is trailing. Row-time catch-up needs
 * another row to arrive; a run that already finished (or is waiting on a tool) has none,
 * so selection commits and accepted snapshots reconcile here.
 */
function catchUpSelectedPath(state: ChatState) {
  if (state.selection?.status === 'pending' || state.selection?.status === 'error') return
  for (const stream of Object.values(state.streaming.byId)) {
    if (stream.conversationId == null || String(stream.conversationId) !== String(state.conversation.currentConversationId) ||
        (stream.updatePath === false && !stream.followSelectedTip) || stream.watchContinuation || stream.bootstrapInstalling) continue
    // A finished run only counts when it moved during the transaction that just settled;
    // a view chosen after it ended is the user's choice and is never replayed.
    if (!stream.active && (!stream.advancedDuringSelection || stream.advancedDuringSelection !== state.selection?.requestId)) continue
    const target = [stream.finalMessageId, stream.lastCompletedMessageId, stream.currentBranchAnchorMessageId, stream.liveMessageId]
      .filter((id): id is MessageId => id != null && selectedTipTrails(state, stream, id))
      .sort((a, b) => buildPathToMessage(state.conversation.messages, b).length - buildPathToMessage(state.conversation.messages, a).length)[0]
    if (!target) {
      // Already at the run's head. A conversation-only route resolves without a lineage;
      // adopt the run's own, which matches the run to this view whatever its anchors do.
      const tip = state.conversation.currentPath.at(-1)
      if (stream.active && state.conversation.currentLineageId == null && stream.lineage.lineageIdConfirmed && tip != null &&
          [stream.lastCompletedMessageId, stream.finalMessageId].some(id => id != null && String(id) === String(tip))) {
        state.conversation.currentLineageId = stream.lineage.lineageId ?? null
      }
      continue
    }
    state.conversation.currentPath = buildPathToMessage(state.conversation.messages, target)
    extendContinuationTail(state, target)
    if (state.conversation.currentLineageId == null && stream.lineage.lineageIdConfirmed) {
      state.conversation.currentLineageId = stream.lineage.lineageId ?? null
    }
  }
}

/**
 * The initiating client's own run may persist its user row before the client attaches
 * (fast admission, e.g. a Claude Explain fork), so that row arrives in a bootstrap or
 * deferral while navigation is gated. Grant it the authority live `messageBranchCreated`
 * has for the run's own user row: the deepest candidate descending from that row, even on
 * a new fork lineage. Observers, parallel panes and watch continuations never qualify.
 */
function ownedRunSelectionTarget(state: ChatState, stream: StreamState, candidateIds: Iterable<MessageId>): MessageId | null {
  if (stream.followSelectedTip || stream.watchContinuation || stream.updatePath === false ||
      String(stream.conversationId) !== String(state.conversation.currentConversationId) ||
      !streamOwnsSelectedView(state, stream)) return null
  const trigger = stream.triggerUserMessageId
  if (trigger == null) return null
  const byId = new Map(state.conversation.messages.map(message => [String(message.id), message]))
  let best: { id: MessageId; depth: number } | null = null
  for (const candidate of candidateIds) {
    // Complete same-conversation ancestry through the trigger, like canFollowSelectedTip.
    const seen = new Set<string>()
    let reachesTrigger = false
    let id: string | null = String(candidate)
    while (id != null && !seen.has(id)) {
      seen.add(id)
      const row = byId.get(id)
      if (!row || String(row.conversation_id) !== String(stream.conversationId)) break
      if (id === String(trigger)) reachesTrigger = true
      id = row.parent_id == null ? null : String(row.parent_id)
    }
    if (id != null || !reachesTrigger) continue
    if (!best || seen.size > best.depth) best = { id: byId.get(String(candidate))!.id, depth: seen.size }
  }
  return best?.id ?? null
}

/** Select an owned run's target without rewinding a path that already reaches it. */
function selectOwnedRunTarget(state: ChatState, stream: StreamState, target: MessageId) {
  if (state.conversation.currentPath.some(id => String(id) === String(target))) return
  state.conversation.currentPath = buildPathToMessage(state.conversation.messages, target)
  state.conversation.currentLineageId = stream.lineage.lineageIdConfirmed ? stream.lineage.lineageId ?? null : null
}

/**
 * Selection settled on the view that was showing when advances were deferred. Extend
 * the still-selected path along each deferred stream's own persisted descendants only;
 * the deferral is consumed whether or not it finds a structurally valid anchor.
 */
function reconcileDeferredSelectionAdvances(state: ChatState) {
  for (const stream of Object.values(state.streaming.byId)) {
    if (!stream.selectionBlocked) continue
    delete stream.selectionBlocked
    if (String(stream.conversationId) !== String(state.conversation.currentConversationId) ||
        (stream.updatePath === false && !stream.followSelectedTip) || stream.watchContinuation) continue
    const recovery = { allowDescendants: true, allowEmpty: !stream.followSelectedTip && state.conversation.currentPath.length === 0 }
    const candidates = [stream.finalMessageId, stream.lastCompletedMessageId, stream.currentBranchAnchorMessageId]
      .filter((id): id is MessageId => id != null)
    const owned = ownedRunSelectionTarget(state, stream, candidates)
    const anchor = candidates
      .filter(id => canFollowSelectedTip(state, { ...stream, followSelectedTip: true }, id, recovery))
      .sort((a, b) => buildPathToMessage(state.conversation.messages, b).length - buildPathToMessage(state.conversation.messages, a).length)[0] ??
      (owned != null && !state.conversation.currentPath.some(id => String(id) === String(owned)) ? owned : undefined)
    if (!anchor) continue
    state.conversation.currentPath = buildPathToMessage(state.conversation.messages, anchor)
    const tip = extendContinuationTail(state, anchor)
    state.conversation.currentLineageId = stream.lineage.lineageIdConfirmed ? stream.lineage.lineageId ?? null : null
    stream.currentBranchAnchorMessageId = tip
    if (stream.finished) {
      stream.finalMessageId = tip
      stream.messageId = tip
      stream.lastCompletedMessageId = tip
      stream.persistedTurnMessageId = tip
    }
  }
}

/** A different view was chosen; deferred advances must never pull it back. */
function discardDeferredSelectionAdvances(state: ChatState) {
  for (const stream of Object.values(state.streaming.byId)) delete stream.selectionBlocked
}

const initialState: ChatState = makeInitialState()

export const chatSlice = createSlice({
  name: 'chat',
  initialState,
  reducers: {
    characterMeterTickLimitSet: (state, action: PayloadAction<number | null>) => {
      state.ui.characterMeterTickLimit = action.payload == null ? null : normalizeMeterTicks(action.payload)
    },
    branchModelSelected: (state, action: PayloadAction<BranchModelSelection>) => {
      if (state.composition.editingBranch) {
        state.composition.branchEditModelSelection = action.payload
        return
      }
      const { currentConversationId, currentPath, currentLineageId } = state.conversation
      if (!currentConversationId) return
      state.branchModelDrafts ??= {}
      const anchor = currentLineageId ? `lineage:${currentLineageId}` : currentPath.at(-1)
      state.branchModelDrafts[branchModelKey(currentConversationId, anchor)] = action.payload
      saveBranchModelDrafts(state.branchModelDrafts)
    },
    branchFastModeSelected: (state, action: PayloadAction<boolean>) => {
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.fastMode = action.payload
        return
      }
      const { currentConversationId, currentPath, currentLineageId } = state.conversation
      if (!currentConversationId) return
      state.branchFastModeDrafts ??= {}
      const anchor = currentLineageId ? `lineage:${currentLineageId}` : currentPath.at(-1)
      state.branchFastModeDrafts[branchModelKey(currentConversationId, anchor)] = action.payload
      saveBranchFastModeDrafts(state.branchFastModeDrafts)
    },
    branchReasoningSelected: (state, action: PayloadAction<ReasoningLevel>) => {
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.reasoningLevel = action.payload
        return
      }
      const { currentConversationId, currentPath, currentLineageId } = state.conversation
      if (!currentConversationId) return
      state.branchReasoningDrafts ??= {}
      const anchor = currentLineageId ? `lineage:${currentLineageId}` : currentPath.at(-1)
      state.branchReasoningDrafts[branchModelKey(currentConversationId, anchor)] = action.payload
      saveBranchReasoningDrafts(state.branchReasoningDrafts)
    },
    //provider management
    providerSelected: (state, action: PayloadAction<string>) => {
      if (!state.providerState.providers.some(provider => provider.name === action.payload)) {
        return
      }
      state.providerState.currentProvider = action.payload
      localStorage.setItem('currentProvider', action.payload)
    },
    // Composition - validation integrated
    inputChanged: (state, action: PayloadAction<Partial<MessageInput>>) => {
      Object.assign(state.composition.input, action.payload)

      // Immediate validation
      const content = state.composition.input.content.trim()
      if (content.length === 0) {
        state.composition.validationError = null
      } else if (content.length > 1000000) {
        state.composition.validationError = 'Message too long'
      } else {
        state.composition.validationError = null
      }
    },

    inputCleared: state => {
      state.composition.input = initialState.composition.input
      state.composition.validationError = null
      if (!state.composition.imageDraftTarget || state.composition.imageDraftTarget.kind === 'composer') {
        state.composition.imagePreparationGeneration = (state.composition.imagePreparationGeneration ?? 0) + 1
        state.composition.imagePreparationPending = 0
        state.composition.imagePreparationError = null
        state.composition.imageDrafts = []
        state.composition.imageDraftTarget = null
      }
    },

    imageDraftTargetSet: (state, action: PayloadAction<ImageDraftTarget | null>) => {
      if (!imageDraftTargetsEqual(state.composition.imageDraftTarget, action.payload)) {
        state.composition.imageDrafts = []
        state.composition.imagePreparationGeneration = (state.composition.imagePreparationGeneration ?? 0) + 1
        state.composition.imagePreparationPending = 0
        state.composition.imagePreparationError = null
      }
      state.composition.imageDraftTarget = action.payload
    },

    imagePreparationStarted: (state, _action: PayloadAction<{ target: ImageDraftTarget }>) => {
      state.composition.imagePreparationPending = (state.composition.imagePreparationPending ?? 0) + 1
      state.composition.imagePreparationError = null
    },
    imagePreparationFinished: state => {
      state.composition.imagePreparationPending = Math.max(0, (state.composition.imagePreparationPending ?? 0) - 1)
    },
    imagePreparationFailed: (state, action: PayloadAction<{ error: string }>) => {
      state.composition.imagePreparationError = action.payload.error
    },
    imageDraftsAppended: (state, action: PayloadAction<ImageDraftsAppendedPayload>) => {
      const { drafts, target } = normalizeImageDraftAppendPayload(action.payload, state.composition.imageDraftTarget)
      if (!imageDraftTargetsEqual(state.composition.imageDraftTarget, target)) {
        state.composition.imageDrafts = []
        state.composition.imageDraftTarget = target
      }

      const existing = new Set(state.composition.imageDrafts.map(d => d.dataUrl))
      for (const draft of drafts) {
        if (!existing.has(draft.dataUrl)) {
          state.composition.imageDrafts.push(draft)
          existing.add(draft.dataUrl)
        }
      }
    },
    imageDraftsCleared: (state, action: PayloadAction<{ target?: ImageDraftTarget | null } | undefined>) => {
      const target = action.payload?.target
      if (target && !imageDraftTargetsEqual(state.composition.imageDraftTarget, target)) return
      state.composition.imagePreparationGeneration = (state.composition.imagePreparationGeneration ?? 0) + 1
      state.composition.imagePreparationPending = 0
      state.composition.imagePreparationError = null
      state.composition.imageDrafts = []
      state.composition.imageDraftTarget = null
    },
    imageDraftRemoved: (state, action: PayloadAction<ImageDraftRemovedPayload>) => {
      const payload = action.payload
      const index = typeof payload === 'number' ? payload : payload.index
      const target = typeof payload === 'number' ? undefined : payload.target
      if (target && !imageDraftTargetsEqual(state.composition.imageDraftTarget, target)) return
      if (index >= 0 && index < state.composition.imageDrafts.length) {
        state.composition.imageDrafts.splice(index, 1)
      }
      if (state.composition.imageDrafts.length === 0 && !state.composition.imagePreparationPending) {
        state.composition.imageDraftTarget = null
      }
    },

    // Branch editing flag
    editingBranchSet: (state, action: PayloadAction<boolean>) => {
      state.composition.editingBranch = action.payload
      state.composition.branchEditModes = undefined
      state.composition.branchEditMessageId = undefined
      state.composition.branchEditModelSelection = undefined
    },
    branchEditMessageSelected: (state, action: PayloadAction<MessageId>) => {
      state.composition.branchEditMessageId = action.payload
    },
    branchEditOperationModeSelected: (state, action: PayloadAction<OperationMode>) => {
      if (!state.composition.editingBranch) return
      state.composition.branchEditModes ??= {}
      state.composition.branchEditModes.operationMode = action.payload
    },

    compactingStarted: (state, action: PayloadAction<{ conversationId?: ConversationId | null; parentMessageId?: MessageId | null } | undefined>) => {
      state.composition.compacting = true
      state.composition.compactionSummaryMessageId = null
      state.composition.compactingConversationId =
        action.payload?.conversationId ?? state.conversation.currentConversationId ?? null
      state.composition.compactingParentMessageId = action.payload?.parentMessageId ?? null
      // Only capture the selected lineage when this request belongs to its path.
      // Pre-branch compaction can target a different structural anchor.
      state.composition.compactingLineageId =
        String(state.composition.compactingConversationId) === String(state.conversation.currentConversationId) &&
        state.conversation.currentPath.some(id => String(id) === String(state.composition.compactingParentMessageId))
          ? state.conversation.currentLineageId
          : null
    },

    compactionSummaryPersisted: (state, action: PayloadAction<{ conversationId: ConversationId; parentMessageId: MessageId; messageId: MessageId }>) => {
      if (String(state.composition.compactingConversationId) !== String(action.payload.conversationId) ||
        String(state.composition.compactingParentMessageId) !== String(action.payload.parentMessageId)) return
      state.composition.compactionSummaryMessageId = action.payload.messageId
    },

    compactingFinished: state => {
      state.composition.compacting = false
      state.composition.compactingConversationId = null
      state.composition.compactingParentMessageId = null
      state.composition.compactingLineageId = null
    },

    streamBootstrapReset: (state, action: PayloadAction<{ streamId: string; conversationId: string }>) => {
      const { streamId, conversationId } = action.payload
      const previous = state.streaming.byId[streamId]
      // An existing slot keeps its policy verbatim. Edit/branch thunks leave `updatePath`
      // unset (= may advance); coercing that to false stopped the run's own view from ever
      // following it again after a mid-run rebootstrap. Only an unknown slot is passive.
      state.streaming.byId[streamId] = { ...createEmptyStreamState(previous?.streamType ?? 'branch'),
        active: true, status: 'active', conversationId, bootstrapInstalling: true,
        characterMeter: previous?.characterMeter,
        selectionRevision: previous?.selectionRevision ?? -1,
        updatePath: previous ? previous.updatePath : false, watchContinuation: previous?.watchContinuation,
        followSelectedTip: previous?.followSelectedTip }
      if (!state.streaming.activeIds.includes(streamId)) state.streaming.activeIds.push(streamId)
    },

    streamBootstrapReconciled: (state, action: PayloadAction<{ streamId: string; messageIds: string[] }>) => {
      const stream = state.streaming.byId[action.payload.streamId]
      if (!stream) return
      stream.bootstrapInstalling = false
      // Snapshot events are compact, not a complete turn journal. Catch up only
      // along descendants of the still-selected tip, never through a sibling.
      if (stream.watchContinuation || (!stream.followSelectedTip && stream.updatePath === false)) return
      if (state.selection.status === 'pending' || state.selection.status === 'error') stream.selectionBlocked = true
      else {
        // The initiator's own fork can predate attach; adjacency would never reach it.
        const owned = ownedRunSelectionTarget(state, stream, action.payload.messageIds)
        if (owned != null) selectOwnedRunTarget(state, stream, owned)
      }
      const allowEmpty = !stream.followSelectedTip && streamOwnsSelectedView(state, stream)
      for (const id of action.payload.messageIds) {
        if (canFollowSelectedTip(state, { ...stream, followSelectedTip: true }, id,
          { allowDescendants: true, allowEmpty })) {
          state.conversation.currentPath = buildPathToMessage(state.conversation.messages, id)
        }
      }
      // Completion was replayed while navigation was gated. Preserve its durable
      // continuation tail for snapshot protection and the next-send anchor too.
      const path = state.conversation.currentPath
      const at = stream.finalMessageId ? path.indexOf(stream.finalMessageId) : -1
      if (stream.finished && at >= 0 && path.slice(at + 1).every(id =>
        isStreamContinuationTail(state.conversation.messages.find(message => message.id === id)))) {
        const head = path.at(-1)!
        stream.messageId = head
        stream.lastCompletedMessageId = head
        stream.persistedTurnMessageId = head
        stream.finalMessageId = head
        stream.currentBranchAnchorMessageId = head
      }
    },

    sendingStarted: (state, action: PayloadAction<SendingStartedPayload | undefined>) => {
      const streamId = action.payload?.streamId ?? DEFAULT_STREAM_ID
      const streamType = action.payload?.streamType ?? 'primary'
      const conversationId = action.payload?.conversationId ?? state.conversation.currentConversationId ?? null
      const lineage = action.payload?.lineage ?? {}

      // Create new stream state
      state.streaming.byId[streamId] = {
        ...createEmptyStreamState(streamType, lineage),
        active: true,
        status: 'active',
        conversationId,
        selectionRevision: action.payload?.selectionRevision ?? state.selection?.revision ?? 0,
        updatePath: action.payload?.updatePath,
        watchContinuation: action.payload?.watchContinuation,
        followSelectedTip: action.payload?.followSelectedTip,
      }

      // Add to active list (dedupe)
      if (!state.streaming.activeIds.includes(streamId)) {
        state.streaming.activeIds.push(streamId)
      }

      // Set as primary if it's the main stream
      if (streamType === 'primary') {
        state.streaming.primaryStreamId = streamId
      }

      // Legacy: Keep composition.sending in sync for primary streams
      if (streamType === 'primary') {
        state.composition.sending = true
        if (!action.payload?.preserveDrafts) state.composition.input.content = ''
      }

      if (!action.payload?.preserveDrafts && streamType === 'primary') {
        if (!state.composition.imageDraftTarget || state.composition.imageDraftTarget.kind === 'composer') {
          state.composition.imageDrafts = []
          state.composition.imageDraftTarget = null
        }
      } else if (!action.payload?.preserveDrafts && streamType === 'branch') {
        if (!state.composition.imageDraftTarget || state.composition.imageDraftTarget.kind === 'branch') {
          state.composition.imageDrafts = []
          state.composition.imageDraftTarget = null
        }
      }
    },

    sendingCompleted: (state, action: PayloadAction<{ streamId: string } | undefined>) => {
      const streamId = action.payload?.streamId ?? DEFAULT_STREAM_ID
      const stream = state.streaming.byId[streamId]

      if (stream) {
        // Read before the status is overwritten below.
        const endedInError = stream.status === 'error'

        stream.active = false
        stream.status = 'completed'
        stream.finished = true
        stream.liveMessageId = null
        stream.finalMessageId = stream.messageId
        stream.streamingMessageId = null
        // A user Stop dispatches streamingAborted and THEN this, so without clearing, the
        // slot ended up {status:'completed', finished:true, error:'Generation aborted'} and
        // useRunningAgentStreams' `hasError: Boolean(stream.error)` painted a clean Stop as
        // a red error dot. Genuine failures are exempt: the error chunk sets status='error'
        // and is dispatched AFTER sendingCompleted (see the ordering note in sseProjection),
        // so this only ever clears a non-error terminal state.
        if (!endedInError) {
          stream.error = null
        }

        // Remove from active list
        state.streaming.activeIds = state.streaming.activeIds.filter(id => id !== streamId)

        // Legacy sync for primary streams
        if (stream.streamType === 'primary') {
          state.composition.sending = false
          // A failed send is dispatched through here too (handleServerLoopFailure calls
          // sendingCompleted on EVERY failure), and the recovery path puts the typed text
          // back in the composer. Clearing the drafts unconditionally meant the words came
          // back but the attachments the user picked did not — silently, with no way to
          // recover them. A run that ended in error keeps its drafts for the retry.
          // Drafts now may belong to a follow-up typed during this run. They are
          // consumed at submission, never by completion of an earlier message.
        }

        // Clear primary if this was the primary stream
        if (state.streaming.primaryStreamId === streamId) {
          state.streaming.primaryStreamId = null
        }
      } else {
        // Fallback for backward compatibility when no stream exists
        state.composition.sending = false
        state.composition.imageDrafts = []
        state.composition.imageDraftTarget = null
      }
    },

    streamingAborted: (state, action: PayloadAction<StreamingAbortedPayload | undefined>) => {
      const streamId = action.payload?.streamId ?? DEFAULT_STREAM_ID
      // A user Stop is not an error. Only an explicitly supplied reason (an abort the
      // user did NOT ask for) sets `stream.error`; the bare Stop path leaves it null so
      // the run-status dot stays neutral.
      const error = action.payload?.error ?? null
      const stream = state.streaming.byId[streamId]

      if (stream) {
        stream.active = false
        stream.status = 'aborting'
        stream.error = error
        stream.liveMessageId = null
        stream.streamingMessageId = null

        // Remove from active list
        state.streaming.activeIds = state.streaming.activeIds.filter(id => id !== streamId)

        // Legacy sync for primary streams
        if (stream.streamType === 'primary') {
          state.composition.sending = false
        }

        // Clear primary if this was the primary stream
        if (state.streaming.primaryStreamId === streamId) {
          state.streaming.primaryStreamId = null
        }
      } else {
        // Fallback for backward compatibility
        state.composition.sending = false
      }
    },

    // Abort all active streams at once
    allStreamsAborted: state => {
      for (const streamId of state.streaming.activeIds) {
        const stream = state.streaming.byId[streamId]
        if (stream) {
          stream.active = false
          stream.status = 'aborting'
          // "Stop all" is a user action, not a failure. See streamingAborted.
          stream.error = null
          stream.liveMessageId = null
          stream.streamingMessageId = null
        }
      }
      state.streaming.activeIds = []
      state.streaming.primaryStreamId = null
      state.composition.sending = false
    },

    // Streaming - optimized buffer management with sequential event logging
    // Supports both legacy (StreamChunk) and new (StreamChunkPayload with streamId) formats
    streamChunkReceived: (state, action: PayloadAction<StreamChunkPayload | any>) => {
      // Handle both old format (just chunk) and new format (with streamId)
      const hasStreamId = action.payload && 'streamId' in action.payload && 'chunk' in action.payload
      const streamId = hasStreamId ? action.payload.streamId : DEFAULT_STREAM_ID
      const chunk = hasStreamId ? action.payload.chunk : action.payload

      // Get or create the target stream
      const stream = getOrCreateStream(state, streamId)

      if (chunk.type !== 'reset' && chunk.type !== 'error' && !stream.active) {
        // Late chunks can arrive after abort/completion. Do not let them mutate
        // visible branch state after the stream has left the in-flight set.
        // 'error' is exempt: the send/edit/branch thunks dispatch sendingCompleted (which sets
        // active=false) BEFORE the error chunk on a client-side failure, so without this exemption
        // the error was silently swallowed and a dropped stream looked like a clean completion.
        stream.suppressedEventCount = (stream.suppressedEventCount ?? 0) + 1
        return
      }

      if (state.ui.characterMeterTickLimit != null && stream.compactionStatus !== 'started' && !stream.bootstrapInstalling) {
        recordMeterChunk(stream, chunk, state.ui.characterMeterTickLimit)
      }
      if (chunk.type === 'reset') {
        stream.characterMeter = undefined
        stream.status = stream.active ? 'active' : 'idle'
        stream.buffer = ''
        stream.thinkingBuffer = ''
        stream.toolCalls = []
        stream.events = []
        stream.error = null
        stream.messageId = null
        stream.currentBranchAnchorMessageId = stream.triggerUserMessageId ?? stream.lineage.originMessageId ?? stream.lineage.rootMessageId ?? null
        stream.liveMessageId = null
        stream.lastCompletedMessageId = null
        stream.persistedTurnMessageId = null
        stream.finalMessageId = null
        stream.streamingMessageId = null
        return
      }

      if (chunk.type === 'generation_started') {
        stream.active = true
        stream.status = 'active'
        stream.error = null
        stream.liveMessageId = chunk.messageId || null
        stream.streamingMessageId = chunk.messageId || null
        if (chunk.messageId) {
          stream.currentBranchAnchorMessageId = chunk.messageId
        }
        // Keep messageId/lastCompletedMessageId as branch anchors, but the new
        // buffers no longer belong to that persisted row (even without a live ID).
        stream.persistedTurnMessageId = null
        // Clear previous turn's transient render buffers for the new live answer.
        stream.events = []
        stream.buffer = ''
        stream.thinkingBuffer = ''
        stream.toolCalls = []
      } else if (chunk.type === 'chunk') {
        // Compaction has its own animation. Canonical persisted rows retain the full
        // response; transient model text/reasoning/tools must not enter live bubbles.
        if (stream.compactionStatus === 'started') return
        if (chunk.part === 'reasoning') {
          const delta = chunk.delta ?? chunk.content ?? ''
          if (delta) {
            stream.thinkingBuffer += delta
            // Coalesce consecutive reasoning deltas into the last reasoning event instead of
            // pushing one object per token (Immer copies the events array on every push).
            const lastEvent = stream.events[stream.events.length - 1]
            if (lastEvent && lastEvent.type === 'reasoning') {
              lastEvent.delta = (lastEvent.delta ?? '') + delta
            } else {
              stream.events.push({ type: 'reasoning', delta })
            }
          }
        } else if (chunk.part === 'tool_call') {
          // Handle structured tool call data (supports both legacy and new formats)
          if (chunk.toolCall) {
            const existingIndex = stream.toolCalls.findIndex(tc => tc.id === chunk.toolCall!.id)
            if (existingIndex >= 0) {
              stream.toolCalls[existingIndex] = chunk.toolCall
            } else {
              stream.toolCalls.push(chunk.toolCall)
            }

            const existingEventIndex = stream.events.findIndex(
              e => e.type === 'tool_call' && e.toolCall?.id === chunk.toolCall!.id
            )

            if (existingEventIndex >= 0) {
              stream.events[existingEventIndex].toolCall = chunk.toolCall
            } else {
              stream.events.push({
                type: 'tool_call',
                toolCall: chunk.toolCall,
                complete: true,
              })
            }
          }
        } else if (chunk.part === 'tool_result') {
          // Handle tool result events during streaming. Upsert instead of ignoring
          // duplicates so a final/updated result replaces any earlier placeholder
          // and becomes visible immediately in Chat.tsx.
          if (chunk.toolResult) {
            const existingEventIndex = stream.events.findIndex(
              e => e.type === 'tool_result' && e.toolResult?.tool_use_id === chunk.toolResult!.tool_use_id
            )

            const nextToolResultEvent = {
              type: 'tool_result' as const,
              toolResult: chunk.toolResult,
              complete: true,
            }

            if (existingEventIndex >= 0) {
              stream.events[existingEventIndex] = nextToolResultEvent
            } else {
              stream.events.push(nextToolResultEvent)
            }
          }
        } else if (chunk.part === 'image') {
          // Handle image events from image generation models
          // Check for duplicates before adding
          const imageExists = stream.events.some(e => e.type === 'image' && e.url === chunk.url)

          if (!imageExists) {
            stream.events.push({
              type: 'image',
              url: chunk.url,
              mimeType: chunk.mimeType || 'image/png',
              complete: true,
            })
          }
        } else {
          const delta = chunk.delta ?? chunk.content ?? ''
          if (delta) {
            stream.buffer += delta
            // Coalesce consecutive text deltas into the last text event instead of pushing one
            // object per token. Immer copies the events array on every push, so per-token pushes
            // are O(n^2) over a long response; a run of text is now O(1) amortized and keeps the
            // events array (and the streamEvents prop) small. Empty deltas are dropped so the
            // process/text streaming booleans in Chat.tsx cannot diverge on whitespace.
            const lastEvent = stream.events[stream.events.length - 1]
            if (lastEvent && lastEvent.type === 'text') {
              lastEvent.delta = (lastEvent.delta ?? '') + delta
            } else {
              stream.events.push({ type: 'text', delta })
            }
          }
        }
      } else if (chunk.type === 'tool_call') {
        if (stream.compactionStatus === 'started') return
        // Handle legacy tool_call format (chunk.type === 'tool_call' directly)
        if (chunk.toolCall) {
          const existingIndex = stream.toolCalls.findIndex(tc => tc.id === chunk.toolCall!.id)
          if (existingIndex >= 0) {
            stream.toolCalls[existingIndex] = chunk.toolCall
          } else {
            stream.toolCalls.push(chunk.toolCall)
          }

          const existingEventIndex = stream.events.findIndex(
            e => e.type === 'tool_call' && e.toolCall?.id === chunk.toolCall!.id
          )

          if (existingEventIndex >= 0) {
            stream.events[existingEventIndex].toolCall = chunk.toolCall
          } else {
            stream.events.push({
              type: 'tool_call',
              toolCall: chunk.toolCall,
              complete: true,
            })
          }
        }
      } else if (chunk.type === 'complete') {
        const completedMessageId = chunk.message?.id || null
        // A row that already has children is not the run's head: the host re-persists an
        // earlier row in place (a late tool result, or a background task's progress on the
        // call that launched it, about once a second). Its row is upserted by `messageAdded`;
        // moving the anchors back to it detached the run from the view showing its head.
        // The first row after a (re)start is always adopted: a replay opens with one.
        const children = (chunk.message as any)?.children_ids
        if (completedMessageId && Array.isArray(children) && children.length > 0 &&
            stream.lastCompletedMessageId != null && stream.currentBranchAnchorMessageId != null &&
            String(stream.currentBranchAnchorMessageId) !== String(completedMessageId)) return
        stream.messageId = completedMessageId
        stream.lastCompletedMessageId = completedMessageId
        stream.persistedTurnMessageId = completedMessageId
        if (completedMessageId) {
          stream.branchAnchorMessageId = completedMessageId
          stream.currentBranchAnchorMessageId = completedMessageId
        }
        stream.liveMessageId = null
        stream.streamingMessageId = null
        const completedMessage = chunk.message as any
        const hasToolCalls =
          (Array.isArray(completedMessage?.tool_calls) && completedMessage.tool_calls.length > 0) ||
          (Array.isArray(completedMessage?.content_blocks) &&
            completedMessage.content_blocks.some((block: any) => block?.type === 'tool_use'))
        stream.status = hasToolCalls ? 'waiting_for_tool' : 'active'
        // Do NOT set active=false here. Wait for explicit streamCompleted action.
        // This is crucial for multi-turn loops where 'complete' chunks arrive per turn.
      } else if (chunk.type === 'notice') {
        // Non-terminal status ("Reconnecting…", "Retrying 2 of 3"). Never persisted and
        // never touches `error`/`status`/`active` — it exists purely so a multi-second
        // silence has a visible cause, in order among the streamed content.
        const noticeCode = chunk.code ?? chunk.noticeCode
        if (noticeCode) {
          const noticeEvent: StreamEvent = {
            type: 'notice',
            noticeCode,
            content: chunk.message ?? chunk.content ?? '',
            complete: true,
          }
          if (typeof chunk.attempt === 'number') noticeEvent.attempt = chunk.attempt
          if (typeof chunk.maxAttempts === 'number') noticeEvent.maxAttempts = chunk.maxAttempts

          // Replace a trailing notice of the same code instead of stacking
          // "Reconnecting… Reconnecting… Reconnecting…" down the transcript.
          const lastEvent = stream.events[stream.events.length - 1]
          if (lastEvent && lastEvent.type === 'notice' && lastEvent.noticeCode === noticeCode) {
            stream.events[stream.events.length - 1] = noticeEvent
          } else {
            stream.events.push(noticeEvent)
          }
        }
      } else if (chunk.type === 'error') {
        // Only `envelope.userMessage` is ever rendered. Any raw `Error.message` on the
        // chunk goes to `detail`, behind a disclosure — it leaks loop vocabulary,
        // lineage ids and stack text. normalizeChatErrorEnvelope always returns a
        // complete envelope, so an older server that sends `{type:'error'}` with no
        // envelope still produces a renderable bubble.
        const rawDetail = typeof chunk.error === 'string' && chunk.error.trim() ? chunk.error : undefined
        const envelope = normalizeChatErrorEnvelope(chunk.errorEnvelope ?? chunk.envelope, rawDetail)

        // Contract: `terminal` absent === true.
        const terminal = chunk.terminal !== false

        // Log the failure in order among the streamed content so a live error is visible
        // where it happened rather than only after the run tears down. Guard against a
        // resubscribe re-delivering the identical terminal error.
        const lastEvent = stream.events[stream.events.length - 1]
        const isRepeatOfLastError =
          lastEvent && lastEvent.type === 'error' && lastEvent.errorEnvelope?.code === envelope.code
        if (!isRepeatOfLastError) {
          stream.events.push({ type: 'error', errorEnvelope: envelope, complete: true })
        }

        if (terminal) {
          stream.error = envelope.userMessage
          stream.status = 'error'
          stream.active = false
          stream.liveMessageId = null
          stream.streamingMessageId = null

          // Remove from active list
          state.streaming.activeIds = state.streaming.activeIds.filter(id => id !== streamId)

          // Clear primary if this was the primary stream
          if (state.streaming.primaryStreamId === streamId) {
            state.streaming.primaryStreamId = null
          }
        }
      }
    },

    streamCompleted: (state, action: PayloadAction<StreamCompletedPayload | { messageId: MessageId }>) => {
      // Handle both old format (just messageId) and new format (with streamId and updatePath)
      const hasStreamId = 'streamId' in action.payload
      const streamId = hasStreamId ? (action.payload as StreamCompletedPayload).streamId : DEFAULT_STREAM_ID
      let messageId = action.payload.messageId
      // Restored context, compaction controls and settings notices can follow the
      // final assistant row. Keep that durable head as the next-send parent.
      const selectedPath = state.conversation.currentPath
      const finalIndex = selectedPath.indexOf(messageId)
      if (finalIndex >= 0 && selectedPath.slice(finalIndex + 1).every(id => {
        const row = state.conversation.messages.find(message => message.id === id)
        return isStreamContinuationTail(row)
      })) {
        messageId = selectedPath[selectedPath.length - 1] ?? messageId
      }
      const updatePath = hasStreamId ? ((action.payload as StreamCompletedPayload).updatePath ?? true) : true

      const stream = state.streaming.byId[streamId]

      if (stream) {
        // Mark stream as complete
        stream.active = false
        stream.status = 'completed'
        stream.finished = true
        stream.backgroundTasks = undefined
        stream.backgroundTurnIdle = undefined
        stream.messageId = messageId
        stream.lastCompletedMessageId = messageId
        stream.persistedTurnMessageId = messageId
        stream.finalMessageId = messageId
        stream.currentBranchAnchorMessageId = messageId
        stream.liveMessageId = null
        stream.streamingMessageId = null

        // Remove from active list
        state.streaming.activeIds = state.streaming.activeIds.filter(id => id !== streamId)

        // Update last completed
        state.streaming.lastCompletedId = streamId

        // CRITICAL: Only update currentPath if explicitly requested AND conditions are met
        if ((updatePath || stream.followSelectedTip) && streamCanAdvanceSelection(state, streamId, messageId)) {
          const shouldUpdatePath =
            state.conversation.currentPath.length === 0 ||
            isOnCurrentBranch(state.conversation.currentPath, state.conversation.messages, messageId)

          if (shouldUpdatePath) {
            const exists = state.conversation.messages.some(m => m.id === messageId)
            if (exists) {
              state.conversation.currentPath = buildPathToMessage(state.conversation.messages, messageId)
            }
          }
        }

        // Clear primary if this was the primary stream
        if (state.streaming.primaryStreamId === streamId) {
          state.streaming.primaryStreamId = null
        }

        // Legacy: Keep composition.sending in sync for primary streams
        if (stream.streamType === 'primary') {
          state.composition.sending = false
        }
      } else {
        // Fallback for backward compatibility when using old format without stream
        const exists = state.conversation.messages.some(m => m.id === messageId)
        if (exists && updatePath) {
          state.conversation.currentPath = buildPathToMessage(state.conversation.messages, messageId)
        }
        state.composition.sending = false
      }
    },

    // Garbage collection: remove a finished stream from byId.
    // INVARIANT: this must never touch `state.errorNotices`. That is the entire reason
    // error notices live outside `streaming.byId` — the slot is pruned 30s after a run
    // ends, and an error the user has not seen or dismissed must outlive it.
    streamPruned: (state, action: PayloadAction<{ streamId: string }>) => {
      const { streamId } = action.payload

      // Remove from byId
      delete state.streaming.byId[streamId]

      // Clean up activeIds (should already be removed, but safety)
      state.streaming.activeIds = state.streaming.activeIds.filter(id => id !== streamId)

      // Clear lastCompletedId if it matches
      if (state.streaming.lastCompletedId === streamId) {
        state.streaming.lastCompletedId = null
      }
    },

    streamBackgroundTasksUpdated: (
      state,
      action: PayloadAction<{ streamId: string; turnActive: boolean; tasks: HeadlessBackgroundTask[] }>
    ) => {
      const stream = state.streaming.byId[action.payload.streamId]
      if (!stream || stream.finished) return
      stream.backgroundTasks = action.payload.tasks
      stream.backgroundTurnIdle = !action.payload.turnActive && action.payload.tasks.length > 0
    },

    streamCompactionUpdated: (
      state,
      action: PayloadAction<{ streamId: string; status: 'started' | 'completed' | 'failed' }>
    ) => {
      const stream = state.streaming.byId[action.payload.streamId]
      if (stream) {
        stream.compactionStatus = action.payload.status
        // Clear at both boundaries, including failure, so summary text cannot flash
        // after the animation stops. Preserve anchors, decisions and error events.
        stream.buffer = ''
        stream.thinkingBuffer = ''
        stream.toolCalls = []
        stream.events = stream.events.filter(event => event.type === 'error')
      }
    },

    // Update stream lineage after getting target parent ID
    // This is called when we know the actual parent of the streaming message
    streamLineageUpdated: (
      state,
      action: PayloadAction<{
        streamId: string
        lineageId?: LineageId | null
        targetParentId?: MessageId | null
        originMessageId?: MessageId | null
        rootMessageId?: MessageId | null
        branchAnchorMessageId?: MessageId | null
        triggerUserMessageId?: MessageId | null
        currentBranchAnchorMessageId?: MessageId | null
      }>
    ) => {
      const {
        streamId,
        lineageId,
        targetParentId,
        originMessageId,
        rootMessageId,
        branchAnchorMessageId,
        triggerUserMessageId,
        currentBranchAnchorMessageId,
      } = action.payload
      const stream = state.streaming.byId[streamId]
      if (stream) {
        if (lineageId !== undefined) {
          const previousStreamLineageId = stream.lineage.lineageId
          const currentPathIds = new Set(state.conversation.currentPath.map(id => String(id)))
          const streamBelongsToCurrentPath =
            currentPathIds.size === 0 ||
            [
              stream.lineage.rootMessageId,
              stream.lineage.originMessageId,
              stream.branchAnchorMessageId,
              stream.currentBranchAnchorMessageId,
            ].some(id => id != null && currentPathIds.has(String(id)))
          const streamOwnsSelection = state.conversation.currentLineageId != null
            ? previousStreamLineageId != null &&
              String(previousStreamLineageId) === String(state.conversation.currentLineageId)
            : streamBelongsToCurrentPath

          stream.lineage.lineageId = lineageId ?? undefined
          stream.lineage.lineageIdConfirmed = Boolean(lineageId)
          if (
            lineageId &&
            stream.conversationId === state.conversation.currentConversationId &&
            streamOwnsSelection && streamCanAdvanceSelection(state, streamId)
          ) {
            // A stream may continue in the background after the user selects another
            // branch. Keep its exact identity stream-local unless it still represents
            // the selected lineage/path; otherwise a late event can pair lineage C with
            // a source message on B and make a valid fork fail server membership checks.
            state.conversation.currentLineageId = lineageId
          }
        }
        if (originMessageId !== undefined) {
          stream.lineage.originMessageId = originMessageId ?? undefined
        }
        const nextTriggerUserMessageId = triggerUserMessageId !== undefined ? triggerUserMessageId : undefined
        if (nextTriggerUserMessageId !== undefined) {
          stream.triggerUserMessageId = nextTriggerUserMessageId ?? null
        } else if (!stream.triggerUserMessageId && originMessageId !== undefined) {
          stream.triggerUserMessageId = originMessageId ?? null
        }
        const nextRootMessageId = rootMessageId !== undefined ? rootMessageId : targetParentId
        if (nextRootMessageId !== undefined) {
          stream.lineage.rootMessageId = nextRootMessageId ?? undefined
        }
        const nextBranchAnchorMessageId = branchAnchorMessageId !== undefined ? branchAnchorMessageId : targetParentId
        if (nextBranchAnchorMessageId !== undefined) {
          stream.branchAnchorMessageId = nextBranchAnchorMessageId ?? null
        }
        const nextCurrentBranchAnchorMessageId =
          currentBranchAnchorMessageId !== undefined ? currentBranchAnchorMessageId : nextBranchAnchorMessageId
        if (nextCurrentBranchAnchorMessageId !== undefined) {
          stream.currentBranchAnchorMessageId = nextCurrentBranchAnchorMessageId ?? null
        }
      }
    },

    streamUndoConversationLoadingSet: (
      state,
      action: PayloadAction<{ conversationId: string; loading: boolean }>
    ) => {
      state.streamUndo.loadingByConversationId[action.payload.conversationId] = action.payload.loading
    },

    streamUndoSummariesReceived: (
      state,
      action: PayloadAction<{ conversationId?: string | null; summaries: StreamUndoSummary[] }>
    ) => {
      const { conversationId, summaries } = action.payload
      if (conversationId) {
        for (const [streamId, summary] of Object.entries(state.streamUndo.byStreamId)) {
          if (String(summary.conversationId) === String(conversationId)) {
            delete state.streamUndo.byStreamId[streamId]
          }
        }
      }
      for (const summary of summaries) {
        state.streamUndo.byStreamId[summary.streamId] = summary
      }
      const index: Record<string, string[]> = {}
      const assistantIndex: Record<string, string[]> = {}
      for (const summary of Object.values(state.streamUndo.byStreamId)) {
        if (summary.status !== 'available' && summary.status !== 'restoring') continue
        if (summary.parentMessageId) {
          const key = String(summary.parentMessageId)
          index[key] = index[key] ?? []
          if (!index[key].includes(summary.streamId)) index[key].push(summary.streamId)
        }
        if (summary.assistantMessageId) {
          const key = String(summary.assistantMessageId)
          assistantIndex[key] = assistantIndex[key] ?? []
          if (!assistantIndex[key].includes(summary.streamId)) assistantIndex[key].push(summary.streamId)
        }
      }
      state.streamUndo.streamIdsByParentMessageId = index
      state.streamUndo.streamIdsByAssistantMessageId = assistantIndex
    },

    streamUndoRestoringSet: (state, action: PayloadAction<{ streamId: string; restoring: boolean }>) => {
      state.streamUndo.restoringByStreamId[action.payload.streamId] = action.payload.restoring
    },

    streamUndoErrorSet: (state, action: PayloadAction<{ streamId: string; error: string | null }>) => {
      state.streamUndo.errorByStreamId[action.payload.streamId] = action.payload.error
    },

    // UI - minimal
    modelSelectorToggled: state => {
      state.ui.modelSelectorOpen = !state.ui.modelSelectorOpen
    },

    conversationSet: (state, action: PayloadAction<ConversationId>) => {
      setConversationIdentity(state, action.payload)
    },

    // Select conversation, exact lineage, visible path, and focus as one render-safe transition.
    lineageSelected: (state, action: PayloadAction<LineageSelectionPayload>) => {
      const { conversationId, lineageId, path, focus } = action.payload
      setConversationIdentity(state, conversationId)
      state.composition.editingBranch = false
      state.composition.branchEditModes = undefined
      state.composition.branchEditMessageId = undefined
      state.composition.branchEditModelSelection = undefined
      state.conversation.currentLineageId = lineageId
      state.conversation.currentPath = path
      state.conversation.focusedChatMessageId = focus
    },

    conversationCleared: state => {
      state.composition.editingBranch = false
      state.composition.branchEditModes = undefined
      state.composition.branchEditMessageId = undefined
      state.composition.branchEditModelSelection = undefined
      state.composition.imageDrafts = []
      state.composition.imageDraftTarget = null
      state.composition.imagePreparationPending = 0
      state.composition.imagePreparationError = null
      state.composition.imagePreparationGeneration = (state.composition.imagePreparationGeneration ?? 0) + 1
      rememberViewedTip(state.conversation)
      state.conversation.currentConversationId = null
      state.conversation.currentLineageId = null
      state.conversation.snapshotConversationId = null
      state.conversation.messages = []
      state.conversation.currentPath = []
      state.conversation.focusedChatMessageId = null
      state.conversation.ccCwd = ''
    },

    nodesSelected: (state, action: PayloadAction<MessageId[]>) => {
      state.selectedNodes = action.payload
    },

    focusedChatMessageSet: (state, action: PayloadAction<MessageId>) => {
      state.conversation.focusedChatMessageId = action.payload
    },

    messageAdded: (state, action: PayloadAction<Message>) => {
      const m = action.payload
      if (!isMessageForCurrentConversation(state, m)) {
        return
      }

      const existing = state.conversation.messages.findIndex(x => x.id === m.id)
      if (existing >= 0) {
        const previous = state.conversation.messages[existing]
        if (typeof previous.revision === 'number' && typeof m.revision === 'number' && previous.revision > m.revision) return
        const byRunId = new Map((previous.hook_runs || []).map(run => [run.id, run]))
        for (const run of m.hook_runs || []) {
          const prior = byRunId.get(run.id)
          if (!prior || new Date(run.updatedAt).getTime() >= new Date(prior.updatedAt).getTime()) byRunId.set(run.id, run)
        }
        state.conversation.messages[existing] = {
          ...m,
          ...(byRunId.size > 0 ? { hook_runs: Array.from(byRunId.values()) } : {}),
        }
      } else {
        state.conversation.messages.push(m)
      }
    },

    messagesCleared: state => {
      state.conversation.messages = []
    },

    hookActivityUpdated: (state, action: PayloadAction<{ messageId: MessageId; runs: import('./chatTypes').HookRunRecord[] }>) => {
      const message = state.conversation.messages.find(item => String(item.id) === String(action.payload.messageId))
      if (!message) return
      const byId = new Map((message.hook_runs || []).map(run => [run.id, run]))
      for (const run of action.payload.runs) {
        const previous = byId.get(run.id)
        if (!previous || new Date(run.updatedAt).getTime() >= new Date(previous.updatedAt).getTime()) byId.set(run.id, run)
      }
      message.hook_runs = Array.from(byId.values())
    },

    hookActivityReconciled: (state, action: PayloadAction<{ messageId: MessageId; runs: import('./chatTypes').HookRunRecord[] }>) => {
      const message = state.conversation.messages.find(item => String(item.id) === String(action.payload.messageId))
      if (!message) return
      message.hook_runs = action.payload.runs
    },

    messageUpdated: (
      state,
      action: PayloadAction<{ id: MessageId; content?: string; note?: string; note_color?: string | null; content_blocks?: any }>
    ) => {
      const { id, content, note, note_color, content_blocks } = action.payload
      const msg = state.conversation.messages.find(m => m.id === id)
      if (msg) {
        if (content !== undefined) msg.content = content
        if (note !== undefined) msg.note = note
        if (note_color !== undefined) msg.note_color = note_color
        if (content_blocks) msg.content_blocks = content_blocks
      }
    },

    /** Installs full bodies for rows a branch read shipped compacted. Unknown, already full or newer rows are left alone. */
    messageBodiesHydrated: (state, action: PayloadAction<{ conversationId: ConversationId; messages: Message[] }>) => {
      if (String(state.conversation.currentConversationId ?? '') !== String(action.payload.conversationId)) return
      const incoming = new Map(action.payload.messages.map(message => [String(message.id), message]))
      state.conversation.messages = state.conversation.messages.map(existing => {
        const fetched = incoming.get(String(existing.id))
        if (!fetched || !existing.body_omitted) return existing
        if (typeof existing.revision === 'number' && typeof fetched.revision === 'number' && fetched.revision < existing.revision) return existing
        const row: Message = {
          ...existing,
          ...fetched,
          artifacts: existing.artifacts?.length ? existing.artifacts : fetched.artifacts ?? [],
          pastedContext: existing.pastedContext?.length ? existing.pastedContext : fetched.pastedContext ?? [],
        }
        delete row.body_omitted
        delete row.body_omitted_chars
        return row
      })
    },

    messageDeleted: (state, action: PayloadAction<MessageId>) => {
      const id = action.payload
      const deleted = new Set<MessageId>([id])
      const children = new Map<MessageId, MessageId[]>()
      for (const message of state.conversation.messages) {
        if (message.parent_id == null) continue
        const siblings = children.get(message.parent_id) ?? []
        siblings.push(message.id)
        children.set(message.parent_id, siblings)
      }
      const pending = [id]
      while (pending.length) {
        for (const child of children.get(pending.pop()!) ?? []) {
          if (!deleted.has(child)) { deleted.add(child); pending.push(child) }
        }
      }
      state.conversation.messages = state.conversation.messages.filter(m => !deleted.has(m.id))
      for (const message of state.conversation.messages) message.children_ids = message.children_ids.filter(child => !deleted.has(child))
      const position = state.conversation.currentPath.findIndex(value => deleted.has(value))
      if (position >= 0) state.conversation.currentPath = state.conversation.currentPath.slice(0, position)
      if (!state.conversation.messages.length) state.conversation.currentLineageId = null
      if (state.conversation.focusedChatMessageId != null && deleted.has(state.conversation.focusedChatMessageId)) state.conversation.focusedChatMessageId = null
    },

    messagesLoaded: (state, action: PayloadAction<Message[]>) => {
      // Preserve already-loaded artifacts when a refetch returns messages before
      // attachment hydration completes (common in local mode right after branch/send).
      const existingArtifactsById = new Map<MessageId, string[]>()
      for (const message of state.conversation.messages) {
        if (Array.isArray(message.artifacts) && message.artifacts.length > 0) {
          existingArtifactsById.set(message.id, message.artifacts)
        }
      }

      state.conversation.messages = action.payload.map(message => {
        const hasIncomingArtifacts = Array.isArray(message.artifacts) && message.artifacts.length > 0
        if (hasIncomingArtifacts) return message

        const messageWithAttachmentMeta = message as Message & {
          has_attachments?: boolean
          attachments_count?: number
        }
        const explicitlyNoAttachments =
          messageWithAttachmentMeta.has_attachments === false ||
          (typeof messageWithAttachmentMeta.attachments_count === 'number' &&
            messageWithAttachmentMeta.attachments_count === 0)
        if (explicitlyNoAttachments) return message

        const preservedArtifacts = existingArtifactsById.get(message.id)
        if (!preservedArtifacts || preservedArtifacts.length === 0) return message

        return {
          ...message,
          artifacts: preservedArtifacts,
        }
      })

      // If the conversation becomes empty, clear the currentPath to avoid stale selection
      if (!state.conversation.messages || state.conversation.messages.length === 0) {
        state.conversation.currentLineageId = null
        state.conversation.currentPath = []
      } else {
        const validIds = new Set(state.conversation.messages.map(m => m.id))
        const cleanedPath = state.conversation.currentPath.filter(id => validIds.has(id))

        // Only update if the path actually changed (to avoid unnecessary re-renders)
        if (cleanedPath.length !== state.conversation.currentPath.length) {
          state.conversation.currentLineageId = null
          state.conversation.currentPath = cleanedPath
        }
      }
    },

    conversationSnapshotApplied: {
      prepare: (payload: { conversationId: ConversationId; messages: Message[]; tree: ChatState['heimdall']['treeData'] }) =>
        ({ payload: { ...payload, tree: finalizeChatTree(payload.tree) } }),
      reducer: (state, action: PayloadAction<{
        conversationId: ConversationId
        messages: Message[]
        tree: ChatState['heimdall']['treeData']
      }>) => {
        if (String(state.conversation.currentConversationId ?? '') !== String(action.payload.conversationId)) return

        const existingArtifactsById = new Map<string, string[]>()
        for (const message of state.conversation.messages) {
          if (message.artifacts?.length) existingArtifactsById.set(String(message.id), message.artifacts)
        }
        state.conversation.snapshotConversationId = action.payload.conversationId
        state.conversation.messages = action.payload.messages.map(message => {
          if (message.artifacts?.length) return message
          const attachmentMeta = message as Message & { has_attachments?: boolean; attachments_count?: number }
          if (attachmentMeta.has_attachments === false || attachmentMeta.attachments_count === 0) return message
          const artifacts = existingArtifactsById.get(String(message.id))
          return artifacts?.length ? { ...message, artifacts } : message
        })

        const previousTip = state.conversation.currentPath.at(-1)
        state.conversation.currentPath = previousTip == null
          ? []
          : buildPathToConversationMessage(state.conversation.messages, String(previousTip))
        // A terminal/host-change refresh is the last chance to adopt a finished run's row.
        catchUpSelectedPath(state)
        state.heimdall.treeData = finalizeChatTree(action.payload.tree)
        state.heimdall.subagentMap = {}
        state.heimdall.loading = false
        state.heimdall.error = null
      },
    },

    // Branching support
    messageBranchCreated: (state, action: PayloadAction<{ newMessage: Message; streamId?: string; updatePath?: boolean }>) => {
      const { newMessage } = action.payload
      if (!isMessageForCurrentConversation(state, newMessage)) {
        return
      }
      noteUnsettledAdvance(state, action.payload.streamId)

      const normalizeIds = (ids: any): MessageId[] => {
        if (Array.isArray(ids)) return ids as MessageId[]
        if (typeof ids === 'string') return ids.split(',').map(id => parseId(id))
        return []
      }

      const parentMessage = state.conversation.messages.find(m => m.id === newMessage.parent_id)
      if (parentMessage) {
        parentMessage.children_ids = normalizeIds(parentMessage.children_ids)
        if (!parentMessage.children_ids.includes(newMessage.id)) {
          parentMessage.children_ids.push(newMessage.id)
        }
      }

      // Auto-navigate current path to new branch by building complete path from root
      // This ensures we switch cleanly to the new branch without leftover messages
      const buildPathToMessage = (messageId: MessageId): MessageId[] => {
        const path: MessageId[] = []
        let currentId: MessageId | null = messageId

        // Walk up the parent chain to build the complete path
        while (currentId !== null) {
          path.unshift(currentId)
          const message = state.conversation.messages.find(m => m.id === currentId)
          currentId = message?.parent_id ?? null
        }

        return path
      }

      // Only auto-navigate if:
      // 1. It's a user message (user initiated a new branch)
      // 2. OR we are currently at the parent of the new message (extending current view)
      // 3. OR the current path is empty
      const currentTip =
        state.conversation.currentPath.length > 0
          ? state.conversation.currentPath[state.conversation.currentPath.length - 1]
          : null

      const existingIndex = state.conversation.currentPath.indexOf(newMessage.id)
      const preservesModeTail = existingIndex >= 0 && existingIndex < state.conversation.currentPath.length - 1 &&
        state.conversation.currentPath.slice(existingIndex + 1).every(id => {
          const row = state.conversation.messages.find(message => message.id === id)
          return isStreamContinuationTail(row)
        })
      // User rows alone are not navigation authority for passive observers:
      // streamCanAdvanceSelection below still requires selected-tip adjacency.
      const stream = action.payload.streamId ? state.streaming.byId[action.payload.streamId] : null
      const shouldSwitch = !preservesModeTail && (
        newMessage.role === 'user' || state.conversation.currentPath.length === 0 || currentTip === newMessage.parent_id ||
        Boolean(stream?.watchContinuation) ||
        // The view is on this branch but missed an earlier row of the run: catch up.
        Boolean(stream && existingIndex < 0 && selectedTipTrails(state, stream, newMessage.id))
      )

      if (shouldSwitch && (action.payload.updatePath !== false || stream?.followSelectedTip) && streamCanAdvanceSelection(state, action.payload.streamId, newMessage.id)) {
        if (!stream?.followSelectedTip || state.conversation.currentLineageId == null)
          state.conversation.currentLineageId = stream?.lineage.lineageIdConfirmed ? stream.lineage.lineageId ?? null : null
        state.conversation.currentPath = buildPathToMessage(newMessage.id)
      }
    },

    // Set current path for navigation through branches
    conversationPathSet: (state, action: PayloadAction<MessageId[]>) => {
      state.conversation.currentLineageId = null
      state.conversation.currentPath = action.payload
      if (state.selection.scroll?.focus != null && !action.payload.includes(state.selection.scroll.focus)) {
        state.selection.scroll = null
      }
    },

    // Set selected node path (string IDs from Heimdall)
    selectedNodePathSet: (state, action: PayloadAction<string[]>) => {
      // Convert string IDs to proper format based on environment
      const parsedPath = action.payload
        .filter(id => id !== 'empty' && id !== '' && id !== 'root') // Filter out empty/default/synthetic root nodes
        .map(id => parseId(id))
        .filter(id => (typeof id === 'number' && !isNaN(id)) || typeof id === 'string') // Filter out invalid IDs
      state.conversation.currentLineageId = null
      state.conversation.currentPath = parsedPath
    },

    ccCwdSet: (state, action: PayloadAction<string>) => {
      state.conversation.ccCwd = action.payload
    },

    /* Heimdall tree reducers */
    heimdallLoadingStarted: state => {
      state.heimdall.loading = true
      state.heimdall.error = null
    },
    heimdallDataLoaded: {
      prepare: (payload: { treeData: ChatState['heimdall']['treeData']; subagentMap?: Record<string, any[]> }) =>
        ({ payload: { ...payload, treeData: finalizeChatTree(payload.treeData) } }),
      reducer: (state, action: PayloadAction<{ treeData: ChatState['heimdall']['treeData']; subagentMap?: Record<string, any[]> }>) => {
        state.heimdall.treeData = finalizeChatTree(action.payload.treeData)
        state.heimdall.subagentMap = action.payload.subagentMap ?? {}
        state.heimdall.loading = false
        state.heimdall.error = null
      },
    },
    heimdallError: (state, action: PayloadAction<string>) => {
      state.heimdall.error = action.payload
      state.heimdall.loading = false
    },
    heimdallCompactModeToggled: state => {
      state.heimdall.compactMode = !state.heimdall.compactMode
    },

    /* Initialization reducers */
    initializationStarted: state => {
      state.initialization.loading = true
      state.initialization.error = null
    },
    initializationCompleted: (state, action: PayloadAction<{ userId: string; conversationId: ConversationId }>) => {
      state.initialization.loading = false
      state.initialization.userId = action.payload.userId
      if (
        state.conversation.currentConversationId != null &&
        String(state.conversation.currentConversationId) !== String(action.payload.conversationId)
      ) {
        state.conversation.currentLineageId = null
        state.conversation.currentPath = []
        state.conversation.focusedChatMessageId = null
      }
      state.conversation.currentConversationId = action.payload.conversationId
    },
    initializationError: (state, action: PayloadAction<string>) => {
      state.initialization.loading = false
      state.initialization.error = action.payload
    },
    multiReplyCountSet: (state, action: PayloadAction<number>) => {
      state.composition.multiReplyCount = action.payload
    },

    /* Optimistic message reducers (web mode only) */
    optimisticMessageSet: (state, action: PayloadAction<Message>) => {
      state.composition.optimisticMessage = action.payload
    },
    optimisticMessageCleared: state => {
      state.composition.optimisticMessage = null
    },
    optimisticBranchMessageSet: (state, action: PayloadAction<Message>) => {
      state.composition.optimisticBranchMessage = action.payload
    },
    optimisticBranchMessageCleared: state => {
      state.composition.optimisticBranchMessage = null
    },

    /* Attachment reducers */
    attachmentsSetForMessage: (state, action: PayloadAction<{ messageId: MessageId; attachments: Attachment[] }>) => {
      const { messageId, attachments } = action.payload
      state.attachments.byMessage[String(messageId)] = attachments
    },
    attachmentUpsertedForMessage: (state, action: PayloadAction<{ messageId: MessageId; attachment: Attachment }>) => {
      const { messageId, attachment } = action.payload
      const key = String(messageId)
      const arr = state.attachments.byMessage[key] || []
      const idx = arr.findIndex(a => a.id === attachment.id)
      if (idx >= 0) {
        arr[idx] = attachment
      } else {
        arr.push(attachment)
      }
      state.attachments.byMessage[key] = arr
    },
    attachmentsClearedForMessage: (state, action: PayloadAction<MessageId>) => {
      const messageId = action.payload
      state.attachments.byMessage[String(messageId)] = []
    },
    // When editing a branch, allow removing an artifact image while backing it up for potential restore
    messageArtifactDeleted: (state, action: PayloadAction<{ messageId: MessageId; index: number }>) => {
      const { messageId, index } = action.payload
      const msg = state.conversation.messages.find(m => m.id === messageId)
      if (!msg || !Array.isArray(msg.artifacts)) return
      if (index < 0 || index >= msg.artifacts.length) return
      const removed = msg.artifacts.splice(index, 1)[0]
      const key = String(messageId)
      if (!state.attachments.backup[key]) state.attachments.backup[key] = []
      // Store removed artifact (base64) in backup bucket for this message
      state.attachments.backup[key].push(removed)
    },
    // Restore backed up artifacts to the message (used on cancel)
    messageArtifactsRestoreFromBackup: (state, action: PayloadAction<{ messageId: MessageId }>) => {
      const { messageId } = action.payload
      const key = String(messageId)
      const backup = state.attachments.backup[key]
      if (!backup || backup.length === 0) return
      const msg = state.conversation.messages.find(m => m.id === messageId)
      if (!msg) return
      const current = Array.isArray(msg.artifacts) ? msg.artifacts : []
      msg.artifacts = [...current, ...backup]
      state.attachments.backup[key] = []
    },
    // Clear backup explicitly (used after creating branch)
    messageArtifactsBackupCleared: (state, action: PayloadAction<{ messageId: MessageId }>) => {
      const { messageId } = action.payload
      state.attachments.backup[String(messageId)] = []
    },
    // Update a message's artifacts (e.g., after fetching attachments)
    messageArtifactsSet: (state, action: PayloadAction<{ messageId: MessageId; artifacts: string[] }>) => {
      const { messageId, artifacts } = action.payload
      const msg = state.conversation.messages.find(m => m.id === messageId)
      if (msg) {
        msg.artifacts = mergeArtifacts(msg.artifacts, artifacts)
      }
    },
    // Append artifacts to a message (e.g., when user adds image drafts)
    messageArtifactsAppended: (state, action: PayloadAction<{ messageId: MessageId; artifacts: string[] }>) => {
      const { messageId, artifacts } = action.payload
      const msg = state.conversation.messages.find(m => m.id === messageId)
      if (msg) {
        msg.artifacts = mergeArtifacts(msg.artifacts, artifacts)
      }
    },

    // Tools management
    toolsLoaded: (state, action: PayloadAction<any[]>) => {
      state.tools = cloneTools(action.payload)
    },
    toolsError: (_state, action: PayloadAction<string>) => {
      console.error('Tools error:', action.payload)
    },
    toolEnabledUpdated: (state, action: PayloadAction<{ toolName: string; enabled: boolean }>) => {
      const tool = state.tools.find(t => t.name === action.payload.toolName)
      if (tool) {
        tool.enabled = action.payload.enabled
      }
    },
    // Set entire tools array (used when merging with custom tools)
    setTools: (state, action: PayloadAction<ToolDefinition[]>) => {
      state.tools = cloneTools(action.payload)
    },

    toolPermissionRequested: (state, action: PayloadAction<ToolCallPermissionRequest>) => {
      if (action.payload.transcriptRevision && action.payload.streamId) {
        state.transcriptRevisionRequestsByStream ??= {}
        state.transcriptRevisionRequestsByStream[action.payload.streamId] = action.payload
        return
      }
      state.toolCallPermissionRequest = action.payload
      if (action.payload.streamId) {
        const pending = state.toolPermissionRequestsByStream[action.payload.streamId] ??= []
        const index = pending.findIndex(request => request.toolCallId === action.payload.toolCallId)
        if (index < 0) pending.push(action.payload)
        else pending[index] = action.payload
      }
    },

    toolPermissionResponded: state => {
      state.toolCallPermissionRequest = null
    },

    toolPermissionRespondedForStream: (state, action: PayloadAction<string>) => {
      delete state.toolPermissionRequestsByStream[action.payload]
      if (state.toolCallPermissionRequest?.streamId === action.payload) state.toolCallPermissionRequest = null
    },

    operationModeUpgradeRequested: (state, action: PayloadAction<OperationModeUpgradeRequest>) => {
      state.operationModeUpgradeRequest = action.payload
      if (action.payload.streamId) {
        const pending = state.operationModeUpgradeRequestsByStream[action.payload.streamId] ??= []
        const index = pending.findIndex(request => request.toolCallId === action.payload.toolCallId)
        if (index < 0) pending.push(action.payload)
        else pending[index] = action.payload
      }
    },

    operationModeUpgradeResponded: state => {
      state.operationModeUpgradeRequest = null
    },

    operationModeUpgradeRespondedForStream: (state, action: PayloadAction<string>) => {
      delete state.operationModeUpgradeRequestsByStream[action.payload]
      if (state.operationModeUpgradeRequest?.streamId === action.payload) state.operationModeUpgradeRequest = null
    },

    planClarificationRequested: (state, action: PayloadAction<import('./planToolTypes').PlanClarificationRequest>) => {
      state.planClarificationRequest = action.payload
      if (action.payload.streamId) state.planClarificationRequestsByStream[action.payload.streamId] = action.payload
    },

    planClarificationResponded: state => {
      state.planClarificationRequest = null
    },

    planClarificationRespondedForStream: (state, action: PayloadAction<string>) => {
      delete state.planClarificationRequestsByStream[action.payload]
      if (state.planClarificationRequest?.streamId === action.payload) state.planClarificationRequest = null
    },

    decisionSettled: (state, action: PayloadAction<{
      streamId: string; toolCallId: string; kind?: 'permission' | 'revision' | 'upgrade'
    }>) => {
      const { streamId, toolCallId, kind } = action.payload
      // An HTTP acknowledgement may lag the next phase of the very same call (upgrade → permission).
      if ((!kind || kind === 'revision') && state.transcriptRevisionRequestsByStream?.[streamId]?.toolCallId === toolCallId) {
        delete state.transcriptRevisionRequestsByStream[streamId]
      }
      if (!kind || kind === 'permission') {
        clearCallRequests(state.toolPermissionRequestsByStream, streamId, [toolCallId])
        if (state.toolCallPermissionRequest?.streamId === streamId && state.toolCallPermissionRequest.toolCallId === toolCallId) state.toolCallPermissionRequest = null
      }
      if (!kind || kind === 'upgrade') {
        clearCallRequests(state.operationModeUpgradeRequestsByStream, streamId, [toolCallId])
        if (state.operationModeUpgradeRequest?.streamId === streamId && state.operationModeUpgradeRequest.toolCallId === toolCallId) state.operationModeUpgradeRequest = null
      }
      if (!kind) {
        if (state.planClarificationRequestsByStream[streamId]?.toolCallId === toolCallId) delete state.planClarificationRequestsByStream[streamId]
        if (state.planClarificationRequest?.streamId === streamId && state.planClarificationRequest.toolCallId === toolCallId) state.planClarificationRequest = null
      }
    },

    decisionRequestsClearedForStream: (state, action: PayloadAction<string>) => {
      const streamId = action.payload
      for (const [key, change] of Object.entries(state.operationModeChanges ?? {})) {
        if (change.streamId === streamId) delete state.operationModeChanges[key]
      }
      delete state.toolPermissionRequestsByStream[streamId]
      if (state.transcriptRevisionRequestsByStream) delete state.transcriptRevisionRequestsByStream[streamId]
      delete state.operationModeUpgradeRequestsByStream[streamId]
      delete state.planClarificationRequestsByStream[streamId]
      if (state.toolCallPermissionRequest?.streamId === streamId) state.toolCallPermissionRequest = null
      if (state.operationModeUpgradeRequest?.streamId === streamId) state.operationModeUpgradeRequest = null
      if (state.planClarificationRequest?.streamId === streamId) state.planClarificationRequest = null
    },

    hostToolApprovalDefaultReceived: (state, action: PayloadAction<boolean>) => {
      if (!state.toolAutoApproveOverridden) state.toolAutoApprove = action.payload
    },
    toolAutoApproveEnabled: state => {
      state.toolAutoApproveOverridden = true
      state.toolAutoApprove = true
    },

    toolAutoApproveDisabled: state => {
      state.toolAutoApproveOverridden = true
      state.toolAutoApprove = false
    },

    // Auto mode belongs to the branch, like plan mode: the choice is kept at the selected tip (or the
    // edit being composed). With no conversation yet it sets the session's launch default, which a
    // branch with no recorded choice follows (the saved default comes from Settings).
    claudeAutoModeSet: (state, action: PayloadAction<boolean>) => {
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.claudeAutoMode = action.payload
        return
      }
      const { currentConversationId, currentPath } = state.conversation
      if (!currentConversationId) {
        state.claudeAutoMode = action.payload
        return
      }
      state.claudeAutoModeDrafts = withClaudeAutoModeDraft(state.claudeAutoModeDrafts,
        branchModelKey(currentConversationId, currentPath.at(-1) ?? null), action.payload)
      saveClaudeAutoModeDrafts(state.claudeAutoModeDrafts)
    },

    claudeToolApprovalDefaultApplied: (state, action: PayloadAction<ClaudeToolApproval>) => {
      Object.assign(state, claudeToolApprovalState(action.payload))
    },

    claudeUltracodeSet: (state, action: PayloadAction<boolean>) => {
      if (state.selection?.status === 'pending' || state.selection?.status === 'error') return
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.claudeUltracode = action.payload
        return
      }
      const { key, mismatch } = branchSettingsTarget(state)
      if (key == null || mismatch) return
      state.claudeUltracodeDrafts ??= {}
      state.claudeUltracodeDrafts[key] = action.payload
      saveClaudeUltracodeDrafts(state.claudeUltracodeDrafts)
    },

    branchFullAccessSelected: {
      prepare(enabled: boolean) {
        return { payload: { fullAccess: enabled, fullAccessNotificationId: enabled ? newClientId() : undefined } }
      },
      reducer(state, action: PayloadAction<FullAccessSubmission>) {
        if (state.selection?.status === 'pending' || state.selection?.status === 'error' ||
          state.conversation.currentConversationId == null || isClaudeProvider(composerProvider(state))) return
        if (state.composition.editingBranch) {
          state.composition.branchEditModes ??= {}
          state.composition.branchEditModes.fullAccess = action.payload
          return
        }
        const key = composerFullAccessTarget(state)
        if (key == null) return
        state.branchFullAccessChoices ??= {}
        state.branchFullAccessChoices[key] = action.payload
      },
    },

    // A first send, provider handoff or edit can acquire a new lineage. Only move the
    // exact submitted opt-in; a toggle/navigation while the request was in flight must win.
    branchFullAccessRunStarted: (state, action: PayloadAction<{
      conversationId: string; lineageId: string; sourceKey: string | null; requestId: string
    }>) => {
      const { conversationId, lineageId, sourceKey, requestId } = action.payload
      const key = lineageSettingsKey(conversationId, lineageId)
      state.branchFullAccessChoices ??= {}
      if (sourceKey !== null) {
        if (sourceKey === key || state.branchFullAccessChoices[sourceKey]?.fullAccessNotificationId !== requestId) return
        delete state.branchFullAccessChoices[sourceKey]
      }
      state.branchFullAccessChoices[key] ??= { fullAccess: true, fullAccessNotificationId: requestId }
    },

    branchFullAccessNoticePersisted: (state, action: PayloadAction<string>) => {
      // Request IDs are unique to an opt-in. Late acknowledgements cannot clear another choice.
      for (const access of Object.values(state.branchFullAccessChoices ?? {})) {
        if (access.fullAccessNotificationId === action.payload) {
          delete access.fullAccessNotificationId
          break
        }
      }
    },

    // Plan mode belongs to the branch: the choice is kept at the selected tip (or the edit being
    // composed), and resolveBranchPlanMode reads it back when the user returns to that branch.
    claudePlanModeSelected: (state, action: PayloadAction<boolean>) => {
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.claudePlanMode = action.payload
        return
      }
      const { currentConversationId, currentPath } = state.conversation
      if (!currentConversationId) return
      state.claudePlanModeDrafts = withClaudePlanModeDraft(state.claudePlanModeDrafts,
        branchModelKey(currentConversationId, currentPath.at(-1) ?? null), action.payload)
      saveClaudePlanModeDrafts(state.claudePlanModeDrafts)
    },

    branchToolApprovalSelected: (state, action: PayloadAction<{
      enabled: boolean; conversationId: ConversationId; lineageId?: LineageId | null; parentId?: MessageId | null
    }>) => {
      const { enabled, conversationId, lineageId, parentId } = action.payload
      state.branchToolApprovalDrafts ??= {}
      const anchor = lineageId ? `lineage:${lineageId}` : parentId
      state.branchToolApprovalDrafts[branchModelKey(conversationId, anchor)] = enabled
      saveBranchToolApprovalDrafts(state.branchToolApprovalDrafts)
    },

    toolAutoApproveToggled: state => {
      const enabled = !resolveComposerToolApproval(state)
      if (state.composition.editingBranch) {
        state.composition.branchEditModes ??= {}
        state.composition.branchEditModes.toolAutoApprove = enabled
        return
      }
      const { currentConversationId, currentLineageId, currentPath } = state.conversation
      if (!currentConversationId) {
        if (isClaudeProvider(composerProvider(state))) {
          state.claudeToolAutoApprove = enabled
          return
        }
        state.toolAutoApproveOverridden = true
        state.toolAutoApprove = enabled
        return
      }
      state.branchToolApprovalDrafts ??= {}
      const handoff = composerApprovalHandoff(state)
      const anchor = handoff ? `handoff:${handoff.id}` : currentLineageId ? `lineage:${currentLineageId}` : currentPath.at(-1)
      state.branchToolApprovalDrafts[branchModelKey(currentConversationId, anchor)] = enabled
      saveBranchToolApprovalDrafts(state.branchToolApprovalDrafts)
    },

    operationModeDecisionsCleared: (state, action: PayloadAction<{ streamId: string; toolCallIds: string[] }>) => {
      const { streamId, toolCallIds } = action.payload
      clearCallRequests(state.toolPermissionRequestsByStream, streamId, toolCallIds)
      clearCallRequests(state.operationModeUpgradeRequestsByStream, streamId, toolCallIds)
      const permission = state.toolCallPermissionRequest
      if (permission?.streamId === streamId && permission.toolCallId && toolCallIds.includes(permission.toolCallId)) state.toolCallPermissionRequest = null
      const upgrade = state.operationModeUpgradeRequest
      if (upgrade?.streamId === streamId && upgrade.toolCallId && toolCallIds.includes(upgrade.toolCallId)) state.operationModeUpgradeRequest = null
    },

    messageQueueUpdated: (state, action: PayloadAction<import('../../../../../shared/queuedMessages').MessageQueueSnapshot>) => {
      state.messageQueues ??= {}
      const old = state.messageQueues[action.payload.streamId]
      if (!old || action.payload.revision >= old.revision) state.messageQueues[action.payload.streamId] = action.payload
    },

    queuedMessageInserted: (state, action: PayloadAction<{ message: Message; streamId: string; updatePath?: boolean }>) => {
      const { message, streamId } = action.payload
      if (!isMessageForCurrentConversation(state, message)) return
      noteUnsettledAdvance(state, streamId)
      const parent = state.conversation.messages.find(row => row.id === message.parent_id)
      if (parent && !parent.children_ids.includes(message.id)) parent.children_ids.push(message.id)
      const tip = state.conversation.currentPath.at(-1)
      const nextPath = buildPathToMessage(state.conversation.messages, message.id)
      if ((action.payload.updatePath !== false || state.streaming.byId[streamId]?.followSelectedTip) && streamCanAdvanceSelection(state, streamId, message.id) && (!tip || nextPath.includes(tip))) {
        state.conversation.currentPath = nextPath
      }
      const stream = state.streaming.byId[streamId]
      if (stream) stream.currentBranchAnchorMessageId = message.id
    },

    operationModeDraftSet: (state, action: PayloadAction<{
      conversationId: ConversationId; parentId: MessageId | null; mode: OperationMode
    }>) => {
      const { conversationId, parentId, mode } = action.payload
      state.operationModeDrafts ??= {}
      state.operationModeDrafts[JSON.stringify([String(conversationId), parentId == null ? null : String(parentId)])] = mode
    },

    operationModeChangeRequested: (state, action: PayloadAction<{
      conversationId: ConversationId; mode: OperationMode; requestId: string; streamId?: string | null
    }>) => {
      const { conversationId, ...change } = action.payload
      state.operationModeChanges ??= {}
      state.operationModeChanges[operationModeChangeKey(conversationId, change.streamId)] = { ...change, status: 'requesting' }
    },

    operationModeChangeAccepted: (state, action: PayloadAction<{
      conversationId: ConversationId; mode: OperationMode; requestId: string; streamId?: string | null
    }>) => {
      const { conversationId, mode, requestId, streamId } = action.payload
      const pending = state.operationModeChanges?.[operationModeChangeKey(conversationId, streamId)]
      // An SSE notification can arrive before the HTTP acknowledgement.
      if (!pending || pending.requestId !== requestId) return
      pending.status = 'pending'
      const stream = streamId ? state.streaming.byId[streamId] : undefined
      if (stream) stream.operationMode = mode
      if (String(state.conversation.currentConversationId) === String(conversationId) && streamShowsInView(state, streamId)) {
        state.operationMode = mode
      }
    },

    operationModeChangeFailed: (state, action: PayloadAction<{ conversationId: ConversationId; requestId: string; streamId?: string | null }>) => {
      const key = operationModeChangeKey(action.payload.conversationId, action.payload.streamId)
      if (state.operationModeChanges?.[key]?.requestId === action.payload.requestId) {
        delete state.operationModeChanges[key]
      }
    },

    streamProviderObserved: (state, action: PayloadAction<{ streamId: string; provider: string }>) => {
      const stream = state.streaming.byId[action.payload.streamId]
      if (stream) stream.provider = action.payload.provider
    },

    /** The mode a run executes in, as reported by its `started` event. */
    streamOperationModeObserved: (state, action: PayloadAction<{ streamId: string; mode: OperationMode }>) => {
      const stream = state.streaming.byId[action.payload.streamId]
      if (stream) stream.operationMode = action.payload.mode
    },

    operationModeNotificationReceived: (state, action: PayloadAction<{
      message: Message; mode: OperationMode; streamId?: string | null; updatePath?: boolean
    }>) => {
      const { message, mode, streamId, updatePath } = action.payload
      const key = operationModeChangeKey(message.conversation_id, streamId)
      const pending = state.operationModeChanges?.[key]
      const matchesPending = pending?.mode === mode && (!pending.streamId || pending.streamId === streamId)
      if (matchesPending) delete state.operationModeChanges[key]
      const observed = streamId ? state.streaming.byId[streamId] : undefined
      if (observed) observed.operationMode = mode
      if (!isMessageForCurrentConversation(state, message)) return
      noteUnsettledAdvance(state, streamId)

      const parent = state.conversation.messages.find(m => m.id === message.parent_id)
      if (parent) {
        const children = Array.isArray(parent.children_ids) ? parent.children_ids : []
        if (!children.includes(message.id)) parent.children_ids = [...children, message.id]
      }
      const path = state.conversation.currentPath
      const tip = path[path.length - 1] ?? null
      // A notification on a background branch must not steal the selected path.
      if ((updatePath !== false || (streamId && state.streaming.byId[streamId]?.followSelectedTip)) && streamCanAdvanceSelection(state, streamId, message.id) && (tip === message.parent_id || path.length === 0)) {
        state.conversation.currentPath = buildPathToMessage(state.conversation.messages, message.id)
        state.operationMode = mode
      } else if (matchesPending && streamShowsInView(state, streamId)) {
        state.operationMode = mode
      }
      if (streamId) {
        const stream = state.streaming.byId[streamId]
        if (stream) stream.currentBranchAnchorMessageId = message.id
      }
    },

    operationModeSet: (state, action: PayloadAction<OperationMode>) => {
      state.operationMode = action.payload
    },

    operationModeToggled: state => {
      state.operationMode = state.operationMode === 'plan' ? 'execute' : 'plan'
    },

    /* Chat error notice reducers (tier 2: failures with no persisted message to live on) */

    chatErrorRecorded: (state, action: PayloadAction<ChatErrorRecord>) => {
      const record = action.payload
      const key = String(record.conversationId)
      const bucket = state.errorNotices.byConversationId[key] ?? []

      // Dedupe on (conversationId, streamId, envelope.code). Dismissed records still
      // count: a reattach storm must not resurrect a bubble the user already closed.
      const dedupeKey = chatErrorDedupeKey(record)
      if (bucket.some(existing => chatErrorDedupeKey(existing) === dedupeKey)) return

      bucket.push(record)
      state.errorNotices.byConversationId[key] = bucket
    },

    chatErrorDismissed: (state, action: PayloadAction<{ conversationId: ConversationId; id: string }>) => {
      const { conversationId, id } = action.payload
      const bucket = state.errorNotices.byConversationId[String(conversationId)]
      if (!bucket) return
      // Mark rather than remove, so the dedupe above keeps the bubble closed.
      const record = bucket.find(entry => entry.id === id)
      if (record) record.dismissed = true
    },

    // A later successful send to the same parent means the recorded failure is stale.
    // Removed outright (not dismissed): the run it described no longer represents state.
    /**
     * A successful send supersedes the failures that came before it.
     *
     * `parentMessageId` is nullable on BOTH sides on purpose. A failure that happened
     * before anything was persisted — the server being down, an unauthenticated provider,
     * the first message of a conversation — has no parent to anchor to. The previous
     * version explicitly RETAINED those (`entry.parentMessageId == null || …`), so an
     * unanchored bubble could never be cleared by anything: the user signed in, the next
     * message streamed perfectly, and the stale "Try again" was still sitting there.
     * Unanchored records are exactly the ones a later success disproves, so they go.
     */
    chatErrorsClearedForParent: (
      state,
      action: PayloadAction<{ conversationId: ConversationId; parentMessageId: MessageId | null }>
    ) => {
      const { conversationId, parentMessageId } = action.payload
      const key = String(conversationId)
      const bucket = state.errorNotices.byConversationId[key]
      if (!bucket || bucket.length === 0) return

      const parentKey = parentMessageId == null ? null : String(parentMessageId)
      const remaining = bucket.filter(entry => {
        if (entry.parentMessageId == null) return false
        if (parentKey == null) return true
        return String(entry.parentMessageId) !== parentKey
      })
      if (remaining.length === bucket.length) return

      if (remaining.length === 0) delete state.errorNotices.byConversationId[key]
      else state.errorNotices.byConversationId[key] = remaining
    },

    chatErrorsSuperseded: (state, action: PayloadAction<{
      conversationId: ConversationId
      streamId: string
      lineageId: string | null
      path: MessageId[]
    }>) => {
      const { conversationId, streamId, lineageId, path } = action.payload
      const bucket = state.errorNotices.byConversationId[String(conversationId)]
      if (!bucket) return
      const pathIds = new Set(path.map(String))
      for (const record of bucket) {
        if (
          record.streamId === streamId ||
          (lineageId != null && record.lineageId === lineageId) ||
          (record.parentMessageId != null && pathIds.has(String(record.parentMessageId))) ||
          (record.parentMessageId == null && record.lineageId == null)
        ) {
          // Keep the dedupe tombstone so delayed reattach failures cannot revive the notice.
          record.dismissed = true
        }
      }
    },

    chatReattachErrorCleared: (state, action: PayloadAction<{ conversationId: ConversationId; streamId: string }>) => {
      const key = String(action.payload.conversationId)
      const bucket = state.errorNotices.byConversationId[key]
      if (bucket) state.errorNotices.byConversationId[key] = bucket.filter(record =>
        record.streamId !== action.payload.streamId || record.envelope.code !== 'run_expired')
    },

    chatErrorsClearedForConversation: (state, action: PayloadAction<ConversationId>) => {
      delete state.errorNotices.byConversationId[String(action.payload)]
    },

    // Resets the chat VIEW. Server-owned runs outlive the page that started them and their
    // module-level readers keep projecting into these slots; dropping the slots left every
    // later chunk suppressed and the run unreachable from Chat (no reader-less reattach).
    stateReset: draft => {
      const state = current(draft)
      const next = makeInitialState()
      next.ui.characterMeterTickLimit = state.ui.characterMeterTickLimit
      next.streaming = {
        ...state.streaming,
        byId: Object.fromEntries(Object.entries(state.streaming.byId).map(([id, stream]) => {
          const { selectionBlocked: _deferred, ...kept } = stream
          return [id, kept]
        })),
      }
      next.toolPermissionRequestsByStream = state.toolPermissionRequestsByStream
      next.transcriptRevisionRequestsByStream = state.transcriptRevisionRequestsByStream
      next.operationModeUpgradeRequestsByStream = state.operationModeUpgradeRequestsByStream
      next.planClarificationRequestsByStream = state.planClarificationRequestsByStream
      next.messageQueues = state.messageQueues
      next.branchFullAccessChoices = state.branchFullAccessChoices
      next.operationModeChanges = state.operationModeChanges
      next.errorNotices = state.errorNotices
      next.composition.sending = state.composition.sending
      next.composition.compacting = state.composition.compacting
      next.composition.compactingConversationId = state.composition.compactingConversationId
      next.composition.compactingParentMessageId = state.composition.compactingParentMessageId
      next.composition.compactingLineageId = state.composition.compactingLineageId
      // Revisions stay monotonic so surviving streams cannot read as owners of a new view.
      const revision = (state.selection?.revision ?? 0) + 1
      next.selection = { ...initialChatSelection(), revision, fallbackRevision: revision }
      const viewed = { ...state.conversation, lastViewedTips: { ...state.conversation.lastViewedTips } }
      rememberViewedTip(viewed)
      next.conversation.lastViewedTips = viewed.lastViewedTips
      return next
    },
  },
  extraReducers: builder => {
    builder
      .addCase(chatSelectionRequested, (state, { payload }) => {
        state.composition.editingBranch = false
        state.composition.branchEditModes = undefined
        state.composition.branchEditMessageId = undefined
        state.composition.branchEditModelSelection = undefined
        const conversationChanged = String(state.conversation.currentConversationId) !== String(payload.target.conversationId)
        if (conversationChanged) discardDeferredSelectionAdvances(state)
        setConversationIdentity(state, payload.target.conversationId)
        state.selection = {
          fallbackRevision: conversationChanged ? (state.selection?.revision ?? 0) + 1 : state.selection?.fallbackRevision ?? 0,
          revision: (state.selection?.revision ?? 0) + 1,
          requestId: payload.requestId, target: payload.target, source: payload.source,
          status: 'pending', error: null, scroll: null,
        }
      })
      .addCase(chatSelectionCommitted, (state, { payload }) => {
        if (state.selection.requestId !== payload.requestId || state.selection.status !== 'pending' ||
            String(state.conversation.currentConversationId) !== String(payload.conversationId)) return
        const sameView = state.conversation.currentLineageId === payload.lineageId &&
          state.conversation.currentPath.length === payload.path.length &&
          state.conversation.currentPath.every((id, index) => String(id) === String(payload.path[index]))
        // Same-view focus is a new scroll intent, not a transfer away from an unmaterialized send.
        if (!sameView) state.selection.fallbackRevision = state.selection.revision
        state.conversation.currentLineageId = payload.lineageId
        state.conversation.currentPath = payload.path
        state.conversation.focusedChatMessageId = payload.focus
        state.selection.status = 'ready'
        // Persistence can finish while navigation is unsettled. A different view must
        // never be pulled back; the same view catches up its deferred advances.
        if (sameView) reconcileDeferredSelectionAdvances(state)
        else discardDeferredSelectionAdvances(state)
        // A resolved path can already be behind a live run (a lineage path is read from the
        // host before this commit). Forward along the selected tip only; never back or across.
        catchUpSelectedPath(state)
        state.selection.error = payload.error ?? null
        state.selection.scroll = payload.scrollMode === 'none' ? null : {
          requestId: payload.requestId, focus: payload.focus,
          mode: payload.scrollMode ?? (payload.focus == null ? 'latest' : 'focus'),
        }
      })
      .addCase(chatSelectionFailed, (state, { payload }) => {
        if (state.selection.requestId !== payload.requestId || state.selection.status !== 'pending') return
        state.selection.status = 'error'
        state.selection.error = payload.error
      })
      .addCase(chatSelectionResumed, (state, { payload }) => {
        if (state.selection.requestId !== payload.requestId || state.selection.status !== 'error') return
        state.selection.status = 'pending'
        state.selection.error = null
      })
      .addCase(chatSelectionCancelled, state => {
        // Cancellation invalidates in-flight intents (new revision) but selects no other
        // view: the retained path stays owned and catches up what the transaction deferred.
        const revision = (state.selection?.revision ?? 0) + 1
        state.selection = { ...initialChatSelection(), revision, fallbackRevision: state.selection?.fallbackRevision ?? 0 }
        reconcileDeferredSelectionAdvances(state)
        catchUpSelectedPath(state)
      })
      .addCase(chatSelectionScrollHandled, (state, { payload }) => {
        if (state.selection.scroll?.requestId === payload) state.selection.scroll = null
      })
  },
})

export const chatSliceActions = chatSlice.actions
export default chatSlice.reducer
