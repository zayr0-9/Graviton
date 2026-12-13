import type { VoiceEntry } from '../../../../../shared/voice'
import type { MessageRenderRow } from '../../components/ChatMessage/persistedAgentRows'
import { messageRunAttribution, type RunStatisticsFooterData } from './runStatistics'
import type { Message } from './chatTypes'
import { isHiddenCompactionMessage } from './summaryPresentation'
import { isRunSettingsNotification } from '../../../../../shared/accessNotifications'

type Row = { kind: 'transcript'; row: MessageRenderRow } | { kind: 'run_stats'; statistics: RunStatisticsFooterData }

/** Anchor to the last *drawn* row at or before the event. Hidden orchestration
 * messages and settings notices are still valid positions in the branch path. */
export function interleaveVoice(rows: Row[], path: readonly string[], entries: VoiceEntry[]) {
  if (!entries.length) return rows
  const positions = new Map<string, number>()
  rows.forEach((item, index) => {
    if (item.kind !== 'transcript') return
    const row = item.row
    const ids = row.kind === 'message' ? [row.message.id] : row.memberMessageIds
    for (const id of ids) positions.set(String(id), index)
  })
  let previous = -1
  for (const id of path) {
    previous = positions.get(id) ?? previous
    positions.set(id, previous)
  }
  const groups = new Map<number, VoiceEntry[]>()
  for (const entry of entries) {
    const index = entry.anchor === null ? -1 : positions.get(entry.anchor)
    if (index === undefined) continue
    if (!groups.has(index)) groups.set(index, [])
    groups.get(index)!.push(entry)
  }
  const result: (Row | { kind: 'voice'; entry: VoiceEntry })[] = []
  for (let index = -1; index < rows.length; index++) {
    if (index >= 0) result.push(rows[index])
    for (const entry of groups.get(index) ?? []) result.push({ kind: 'voice', entry })
  }
  return result
}

type Run = Pick<VoiceEntry, 'streamId' | 'segment' | 'anchor'>

/** The host's hidden marker trails each saved row by one event on another
 * channel. Apply its rule here too, or agent steps flash in chat first. */
export function liveVoiceRows(messages: readonly Message[], runs: readonly Run[], segment: string, spoken: ReadonlySet<string>) {
  const owned = new Set<string>()
  const starts = new Map<string, string | null>()
  for (const run of runs) if (segment && run.streamId && run.segment === segment) starts.set(run.streamId, run.anchor)
  const open = new Set([...starts].filter(([, anchor]) => !anchor).map(([stream]) => stream))
  for (const row of messages) {
    if (!row || row.id == null) continue
    const id = String(row.id)
    if (row.role === 'user' && typeof row.content === 'string' && spoken.has(row.content)) owned.add(id)
    const run = row.role === 'assistant' ? messageRunAttribution(row) : null
    // Rows saved before the call began stay in chat, as do errors.
    if (run?.kind === 'model_response' && open.has(run.streamId) &&
        !(Array.isArray(row.content_blocks) && row.content_blocks.some((block: any) => block?.type === 'error'))) owned.add(id)
    for (const [stream, anchor] of starts) if (anchor === id) open.add(stream)
  }
  return owned
}

/** One agent, one transcript: every voice-era turn on this branch in order. The
 * run still streaming is drawn from its live preview, so leave its rows out. */
export function orchestratorRows(hidden: ReadonlyMap<string, VoiceEntry>, runs: readonly Run[], messages: readonly Message[], liveId = '') {
  const streams = new Set(runs.map(run => run.streamId))
  const owner = (row: Message) => {
    const run = messageRunAttribution(row)?.streamId
    return hidden.get(String(row.id))?.streamId ?? (run && streams.has(run) ? run : undefined)
  }
  const rows = messages.filter(row => row && row.id != null && !isHiddenCompactionMessage(row))
  return rows.filter((row, index) => {
    const stream = owner(row)
    if (stream) return stream !== liveId
    // A typed prompt stays in chat. Repeat it here so its reply keeps its question.
    const reply = rows[index + 1]
    const next = reply && reply.role !== 'user' ? owner(reply) : undefined
    return row.role === 'user' && !isRunSettingsNotification(row) && !!next && next !== liveId
  }).map(row => ({ key: String(row.id), role: row.role, content: row.content ?? '',
    blocks: Array.isArray(row.content_blocks) ? row.content_blocks : [] }))
}
