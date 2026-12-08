import type { ConversationId, ProjectId } from '../../../shared/types'

export const CHAT_SEARCH_ROLES = ['all', 'user', 'assistant'] as const
export type ChatSearchRole = typeof CHAT_SEARCH_ROLES[number]

export interface ChatSearchHit {
  conversation_id: ConversationId
  project_id: ProjectId | null
  conversation_title: string | null
  message_id: string
  message_created_at: string
  role: Exclude<ChatSearchRole, 'all'>
  content: string
}

export interface ChatSearchPage {
  results: ChatSearchHit[]
  nextOffset: number | null
}
