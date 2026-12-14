/** The call capability, SDP, and audio never belong in chat storage. */
export interface VoiceScope { conversationId: string; lineageId: string | null }
export interface VoiceStart extends VoiceScope {
  owner: string
  anchor: string | null
  offer: string
  provider: string
  modelName: string
}
export interface VoiceEntry {
  id: string
  segment: string
  anchor: string | null
  kind: 'start' | 'end' | 'user' | 'assistant' | 'progress' | 'handoff' | 'run' | 'hidden'
  text: string
  streamId?: string
}
export type VoiceUpdate =
  | { type: 'ready'; segment: string; entries: VoiceEntry[] }
  | { type: 'entry'; entry: VoiceEntry }
  | { type: 'partial'; role: 'user' | 'assistant'; text: string }
  | { type: 'delegate'; id: string; text: string }
  | { type: 'executor'; working: boolean }
  | { type: 'connection'; reconnecting: boolean }
  | { type: 'closed'; error?: string }

/** V3 echoes this event on both transports. Its content is never a command. */
export interface VoiceDelegation {
  type: 'delegation'
  target: 'client'
  id: string
  user_bidi_turn_id?: string
}
export function isVoiceDelegation(item: unknown): item is VoiceDelegation {
  if (!item || typeof item !== 'object') return false
  const { type, target, id, user_bidi_turn_id: turn } = item as Partial<VoiceDelegation>
  return type === 'delegation' && target === 'client' && typeof id === 'string' && id.length > 0 && id.length <= 256 &&
    (turn === undefined || (typeof turn === 'string' && turn.length > 0 && turn.length <= 256))
}
