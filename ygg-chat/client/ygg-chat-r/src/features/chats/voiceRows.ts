import type { VoiceEntry } from '../../../../../shared/voice'
import type { MessageRenderRow } from '../../components/ChatMessage/persistedAgentRows'
import type { RunStatisticsFooterData } from './runStatistics'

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
