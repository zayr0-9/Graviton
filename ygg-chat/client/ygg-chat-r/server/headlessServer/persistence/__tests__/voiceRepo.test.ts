import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { VoiceRepo } from '../voiceRepo.js'

let db: Database.Database
function setup() {
  db = new Database(':memory:')
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY);
    CREATE TABLE lineages (id TEXT PRIMARY KEY, conversation_id TEXT, parent_lineage_id TEXT, forked_from_message_id TEXT,
      root_message_id TEXT, head_message_id TEXT, status TEXT, created_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, parent_id TEXT);
    INSERT INTO conversations VALUES ('c'), ('empty');
    INSERT INTO messages VALUES ('m','c',NULL), ('later','c','m'), ('other','c','m');
    INSERT INTO lineages VALUES ('a','c',NULL,NULL,'m','later','active','2024-01-01T00:00:00Z'),
      ('b','c','a','m','m','other','active','2024-01-03T00:00:00Z');`)
  return new VoiceRepo({ db, statements: { getLineageById: db.prepare('SELECT * FROM lineages WHERE id=?') } })
}
afterEach(() => { db?.close(); vi.restoreAllMocks() })

it('restores only voice events in the confirmed ancestry through the fork, never a sibling or later observation', () => {
  const repo = setup()
  const a = { conversationId: 'c', lineageId: 'a' }
  const b = { conversationId: 'c', lineageId: 'b' }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2024-01-02T00:00:00Z'))
  repo.begin(a, 's', 'm', 'prefix')
  repo.append('s', 'm', 'user', 'shared')
  repo.append('s', 'later', 'assistant', 'sibling only')
  clock.mockReturnValue(Date.parse('2024-01-04T00:00:00Z'))
  repo.append('s', 'm', 'assistant', 'after fork')
  repo.begin(a, 's2', 'later', 'private')
  const fork = repo.history(b, repo.snapshot(b).path)
  expect(fork.entries.map(e => e.text)).toEqual(['shared'])
  expect(fork.checkpoint?.summary).toBe('prefix')
  expect(repo.history(a, repo.snapshot(a).path).checkpoint?.summary).toBe('private')
  expect(() => repo.snapshot({ conversationId: 'empty', lineageId: 'b' })).toThrow()
  expect(() => repo.snapshot({ conversationId: 'c', lineageId: null })).toThrow()
  db.exec(`DELETE FROM conversations WHERE id='c'`)
  expect(db.prepare('SELECT * FROM voice_entries').all()).toHaveLength(0)
})

it('adopts a voice-only empty conversation on its first real run without inserting a fake prompt', () => {
  const repo = setup()
  const empty = { conversationId: 'empty', lineageId: null }
  expect(repo.snapshot(empty)).toEqual({ head: null, path: [] })
  repo.begin(empty, 's', null, '')
  repo.append('s', null, 'user', 'hello')
  expect(repo.adoptEmpty('empty', 'a')).toBe(false)
  db.exec(`INSERT INTO messages VALUES ('first','empty',NULL);
    INSERT INTO lineages VALUES ('root','empty',NULL,NULL,'first','first','active','2024-01-01T00:00:00Z')`)
  expect(repo.adoptEmpty('empty', 'root')).toBe(true)
  const scope = { ...empty, lineageId: 'root' }
  expect(repo.history(scope, repo.snapshot(scope).path).entries[0].text).toBe('hello')
  expect(repo.snapshot(scope).path).toHaveLength(1)
})

it('finds only already-running child streams on the selected branch', () => {
  const repo = setup()
  db.exec(`CREATE TABLE subagent_runs (id TEXT, conversation_id TEXT, lineage_id TEXT, parent_message_id TEXT, tool_call_id TEXT, status TEXT, handle TEXT);
    CREATE TABLE streaming_runs (stream_id TEXT, conversation_id TEXT, lineage_id TEXT, parent_stream_id TEXT, status TEXT, source TEXT, metadata_json TEXT, model_name TEXT, stream_type TEXT);
    INSERT INTO subagent_runs VALUES ('child','c','a','m','tc','running','123456');
    INSERT INTO streaming_runs VALUES ('parent','c','a',NULL,'running','headless',NULL,'selected','primary'),
      ('s','c','a','parent','running','subagent','{"subagent_run_id":"child"}',NULL,'subagent');`)
  const scope = { conversationId: 'c', lineageId: 'a' }
  expect(repo.active(scope)).toEqual([{ id: 'parent', model: 'selected' }])
  expect(repo.runningChildren(scope)).toEqual([{ streamId: 'parent', messageId: 'm', toolCallId: 'tc', handle: '123456' }])
  expect(repo.runningChildren({ ...scope, lineageId: 'b' })).toHaveLength(0)
  db.exec(`UPDATE subagent_runs SET status='completed'`)
  expect(repo.runningChildren(scope)).toHaveLength(0)
})

it('preserves a voice-only source exactly once and isolates the edited sibling root', () => {
  setup()
  db.exec(`ALTER TABLE conversations ADD COLUMN updated_at TEXT;
    ALTER TABLE messages ADD COLUMN lineage_id TEXT;
    ALTER TABLE messages ADD COLUMN content TEXT;
    ALTER TABLE messages ADD COLUMN content_blocks TEXT;
    ALTER TABLE lineages ADD COLUMN updated_at TEXT;`)
  const repo = new VoiceRepo({ db, statements: {
    getLineageById: db.prepare('SELECT * FROM lineages WHERE id=?'),
    getConversationById: db.prepare('SELECT * FROM conversations WHERE id=?'),
    getMessageById: db.prepare('SELECT * FROM messages WHERE id=?'),
    upsertMessage: { run: (id: string, conversation: string, parent: null, ...rest: unknown[]) =>
      db.prepare('INSERT INTO messages VALUES (?,?,?,NULL,?,?)').run(id, conversation, parent, rest[2], rest[12]) },
    insertLineage: db.prepare('INSERT INTO lineages VALUES (?,?,?,?,?,?,?,?,?)'),
    attachMessageToLineage: db.prepare('UPDATE messages SET lineage_id=? WHERE id=? AND ?=?'),
  } })
  repo.begin({ conversationId: 'empty', lineageId: null }, 'first', null, '')
  const first = repo.append('first', null, 'user', 'Original prompt')
  const later = repo.append('first', null, 'user', 'Later speech')
  expect(() => repo.preserveRoot('empty', later.id)).toThrow()
  repo.preserveRoot('empty', first.id)
  expect(() => repo.preserveRoot('empty', first.id)).toThrow()
  const source = db.prepare("SELECT * FROM messages WHERE conversation_id='empty'").get() as any
  expect(source.content).toBe(first.text)
  expect(JSON.parse(source.content_blocks)[0].excludeFromContext).toBe(true)
  const scope = { conversationId: 'empty', lineageId: source.lineage_id }
  expect(repo.history(scope, repo.snapshot(scope).path).entries.map(row => row.kind)).toEqual(['user', 'user', 'hidden'])
  db.exec(`INSERT INTO messages(id,conversation_id) VALUES ('new','empty');
    INSERT INTO lineages VALUES ('sibling','empty',NULL,NULL,'new','new','active','2026-01-01',NULL)`)
  const sibling = { ...scope, lineageId: 'sibling' }
  expect(repo.history(sibling, repo.snapshot(sibling).path).entries).toEqual([])
})
