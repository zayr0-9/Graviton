import type { ChatState, OperationModeUpgradeRequest, ToolCallPermissionRequest } from './chatTypes'

type PermissionState = Pick<ChatState, 'operationModeUpgradeRequestsByStream' | 'toolPermissionRequestsByStream' | 'transcriptRevisionRequestsByStream'>

export type ToolPermissionDecision = { streamId: string; toolCallId: string } & (
  | { kind: 'upgrade'; request: OperationModeUpgradeRequest }
  | { kind: 'permission' | 'revision'; request: ToolCallPermissionRequest }
)

/** Preserve Chat's priority; parallel tool calls of the same kind remain in arrival order. */
export function buildToolPermissionDecisions(streamId: string, upgrades?: readonly OperationModeUpgradeRequest[],
  revision?: ToolCallPermissionRequest, permissions?: readonly ToolCallPermissionRequest[]): ToolPermissionDecision[] {
  const decisions: ToolPermissionDecision[] = []
  for (const request of upgrades ?? []) {
    if (request.toolCallId) decisions.push({ kind: 'upgrade', request, streamId, toolCallId: request.toolCallId })
  }
  if (revision?.toolCallId) decisions.push({ kind: 'revision', request: revision, streamId, toolCallId: revision.toolCallId })
  for (const request of permissions ?? []) {
    if (request.toolCallId) decisions.push({ kind: 'permission', request, streamId, toolCallId: request.toolCallId })
  }
  return decisions
}

export const selectToolPermissionDecisions = (chat: PermissionState, streamId: string) =>
  buildToolPermissionDecisions(streamId, chat.operationModeUpgradeRequestsByStream[streamId],
    chat.transcriptRevisionRequestsByStream?.[streamId], chat.toolPermissionRequestsByStream[streamId])

export const toolPermissionDecisionKey = ({ streamId, toolCallId, kind }: ToolPermissionDecision) =>
  JSON.stringify([streamId, toolCallId, kind])
