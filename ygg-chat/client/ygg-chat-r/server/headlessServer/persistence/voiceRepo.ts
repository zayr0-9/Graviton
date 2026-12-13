import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { VoiceEntry, VoiceScope } from '../../../../../shared/voice.js'
import { MessageRepo } from './messageRepo.js'
import { LineageRepo } from './lineageRepo.js'
import { VoiceError } from '../services/liveVoice.js'

type Checkpoint = { segment: string; anchor: string | null; summary: string; created: number }

/** Calls stay outside the message tree. Only an explicit fork needs a durable source root. */
export class VoiceRepo {
  private readonly messages: MessageRepo
  private readonly branches: LineageRepo
  private readonly db: Database.Database
  constructor(deps: { db: Database.Database; statements: any }) {
    this.db = deps.db
    this.messages = new MessageRepo(deps)
    this.branches = new LineageRepo(deps)
    this.db.exec(`CREATE TABLE IF NOT EXISTS voice_segments (
      segment TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      lineage TEXT REFERENCES lineages(id) ON DELETE CASCADE, anchor TEXT REFERENCES messages(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS voice_by_branch ON voice_segments(conversation,lineage,created);
      CREATE TABLE IF NOT EXISTS voice_entries (
      id TEXT PRIMARY KEY, segment TEXT NOT NULL REFERENCES voice_segments(segment) ON DELETE CASCADE,
      anchor TEXT REFERENCES messages(id) ON DELETE CASCADE, kind TEXT NOT NULL, text TEXT NOT NULL,
      streamId TEXT, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS voice_by_segment ON voice_entries(segment);`)
  }

  hasHistory(conversationId: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM voice_segments WHERE conversation=? LIMIT 1').get(conversationId))
  }

  snapshot(scope: VoiceScope, idsOnly = false) {
    const { conversationId, lineageId } = scope
    if (!lineageId) {
      if (!this.db.prepare('SELECT id FROM conversations WHERE id=?').get(conversationId) ||
          this.db.prepare('SELECT 1 FROM messages WHERE conversation_id=? LIMIT 1').get(conversationId)) {
        throw new VoiceError('Select the current branch before starting voice.')
      }
      return { head: null, path: [] as any[] }
    }
    const detail = this.branches.getDetail(conversationId, lineageId, idsOnly)
    if (!detail || detail.status !== 'active') throw new VoiceError('Voice branch is no longer available.')
    return { head: detail.head_message_id, path: idsOnly ? detail.pathMessageIds.map(id => ({ id })) : detail.path }
  }

  head(scope: VoiceScope) {
    if (!scope.lineageId) return null
    const row = this.branches.get(scope.lineageId)
    if (!row || row.conversation_id !== scope.conversationId || row.status !== 'active') throw new VoiceError('Voice branch closed.')
    return row.head_message_id
  }

  active(scope: VoiceScope) {
    return this.db.prepare(`SELECT stream_id AS id,model_name AS model FROM streaming_runs WHERE conversation_id=?
      AND lineage_id=? AND source='headless' AND status='running' AND stream_type!='subagent'`).all(scope.conversationId, scope.lineageId) as { id: string; model: string }[]
  }

  runningChildren(scope: VoiceScope) {
    return this.db.prepare(`SELECT child.handle, child.parent_message_id AS messageId, child.tool_call_id AS toolCallId,
        run.parent_stream_id AS streamId FROM streaming_runs run JOIN subagent_runs child
        ON child.id=json_extract(run.metadata_json, '$.subagent_run_id') AND child.lineage_id=run.lineage_id
        AND child.conversation_id=run.conversation_id
        WHERE run.conversation_id=? AND run.lineage_id=? AND run.source='subagent' AND run.status='running'
        AND child.status='running' AND child.handle IS NOT NULL AND run.parent_stream_id IS NOT NULL AND json_valid(run.metadata_json)`)
      .all(scope.conversationId, scope.lineageId) as { handle: string; messageId: string; toolCallId: string; streamId: string }[]
  }

  // Give an otherwise voice-only chat a navigable original arm before the
  // normal explicit branch send creates its sibling. Never replay speech as work.
  preserveRoot(conversationId: string, entryId: string) {
    this.messages.transaction(() => {
      const scope = { conversationId, lineageId: null }
      const { path } = this.snapshot(scope)
      const first = this.history(scope, path).entries.find(row => row.kind === 'user')
      if (!first || first.id !== entryId || first.anchor) throw new VoiceError('Voice branch changed. Reload and try again.')
      const root = this.messages.createMessage({ conversationId, parentId: null, role: 'user', content: first.text,
        contentBlocks: [{ type: 'text', index: 0, content: first.text, excludeFromContext: true }], meta: { voiceEntry: entryId } })
      const line = this.branches.createRoot({ conversationId, rootMessageId: root.id })
      if (!this.adoptEmpty(conversationId, line.id)) throw new VoiceError('Could not preserve voice history.')
      this.append(first.segment, root.id, 'hidden', '')
    })
  }

  adoptEmpty(conversationId: string, lineageId: string) {
    const line = this.branches.get(lineageId)
    if (!line || line.conversation_id !== conversationId || line.parent_lineage_id || !line.root_message_id) return false
    this.db.prepare('UPDATE voice_segments SET lineage=? WHERE conversation=? AND lineage IS NULL').run(lineageId, conversationId)
    return true
  }

  history(scope: VoiceScope, path: any[]) {
    const ids = new Set(path.map(row => row.id))
    const entries: VoiceEntry[] = []
    let checkpoint: Checkpoint | undefined
    // Follow explicit ancestors only. Inherited observations must predate the fork
    // AND belong to the shared prefix (including a fork made from a past turn).
    let lineage = scope.lineageId
    let until = Infinity
    const visited = new Set<string | null>()
    const read = this.db.prepare('SELECT * FROM voice_segments WHERE conversation=? AND lineage IS ? ORDER BY rowid DESC')
    const events = this.db.prepare('SELECT * FROM voice_entries WHERE segment=? ORDER BY rowid')
    while (!visited.has(lineage)) {
      visited.add(lineage)
      const segments = read.all(scope.conversationId, lineage) as Checkpoint[]
      for (const item of segments) {
        if (item.created >= until || (item.anchor && !ids.has(item.anchor))) continue
        checkpoint ??= item
        const rows = events.all(item.segment) as (VoiceEntry & { created: number })[]
        entries.unshift(...rows.filter(row => row.created < until && (!row.anchor || ids.has(row.anchor))))
      }
      const branch = lineage && this.branches.get(lineage)
      if (!branch || !branch.parent_lineage_id || branch.conversation_id !== scope.conversationId) break
      const forkIndex = path.findIndex(row => row.id === branch.forked_from_message_id)
      if (forkIndex < 0) break
      for (const row of path.slice(forkIndex + 1)) ids.delete(row.id)
      until = Math.min(until, Date.parse(branch.created_at))
      lineage = branch.parent_lineage_id
    }
    return { entries, checkpoint }
  }

  begin(scope: VoiceScope, segment: string, anchor: string | null, summary: string) {
    this.db.prepare('INSERT INTO voice_segments(segment,conversation,lineage,anchor,summary,created) VALUES (?,?,?,?,?,?)')
      .run(segment, scope.conversationId, scope.lineageId, anchor, summary, Date.now())
  }

  append(segment: string, anchor: string | null, kind: VoiceEntry['kind'], text: string, streamId?: string): VoiceEntry {
    const id = randomUUID()
    this.db.prepare('INSERT INTO voice_entries(id,segment,anchor,kind,text,streamId,created) VALUES (?,?,?,?,?,?,?)')
      .run(id, segment, anchor, kind, text, streamId ?? null, Date.now())
    return { id, segment, anchor, kind, text, streamId }
  }
}
