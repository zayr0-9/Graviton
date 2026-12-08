import type { ChatSearchHit } from '../../shared/chatSearch'
import { getChatSelectionHref } from '../features/chats/chatSelection'

export function getSearchResultHref(
  result: Pick<ChatSearchHit, 'project_id' | 'conversation_id' | 'message_id'>
): string {
  const target = { projectId: result.project_id, conversationId: result.conversation_id }
  return getChatSelectionHref(result.message_id
    ? { ...target, kind: 'message', messageId: result.message_id }
    : { ...target, kind: 'conversation' })
}
