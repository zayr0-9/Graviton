import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { CHAT_MESSAGE_SEARCH_SCHEMA_SQL, rebuildChatMessageSearch } from '../chatMessageSearchSchema.js'

const ddl = `CREATE TABLE messages (id TEXT PRIMARY KEY, role TEXT, content TEXT, plain_text_content TEXT,
  content_blocks TEXT, note TEXT, meta TEXT)`
const match = (db: Database.Database, query: string) => db.prepare(
  'SELECT message_id FROM chat_message_search WHERE chat_message_search MATCH ?'
).pluck().all(query)

describe('chat message search index maintenance', () => {
  it('keeps a tool-state-only update from rewriting the search index', () => {
    const db = new Database(':memory:')
    try {
      db.exec(ddl)
      db.exec(CHAT_MESSAGE_SEARCH_SCHEMA_SQL)
      const blocks = (text: string, tool: string) => JSON.stringify([
        { type: 'text', content: text }, { type: 'tool_result', content: tool },
      ])
      db.prepare('INSERT INTO messages (id, role, content_blocks) VALUES (?, ?, ?)').run('reply', 'assistant', blocks('oldword', 'a'))
      const first = db.prepare('SELECT total_changes() AS count').pluck().get() as number
      db.prepare('UPDATE messages SET content_blocks = ?, meta = ? WHERE id = ?')
        .run(blocks('oldword', 'b'), '{"elapsedMs":101}', 'reply')
      expect(db.prepare('SELECT total_changes() AS count').pluck().get()).toBe(first + 1)
      expect(match(db, 'oldword')).toEqual(['reply'])
      db.prepare('UPDATE messages SET content_blocks = ? WHERE id = ?').run(blocks('newword', 'b'), 'reply')
      expect(match(db, 'oldword')).toEqual([])
      expect(match(db, 'newword')).toEqual(['reply'])
    } finally { db.close() }
  })

  it('backfills and installs incremental maintenance without rewriting any existing messages', () => {
    const db = new Database(':memory:')
    try {
      db.exec(ddl)
      db.exec(`INSERT INTO messages (id, role, content) VALUES ('user', 'user', 'longstanding'),
        ('assistant', 'assistant', 'longstanding'), ('tool', 'tool', 'longstanding')`)
      const before = db.prepare('SELECT * FROM messages ORDER BY id').all()
      rebuildChatMessageSearch(db)
      rebuildChatMessageSearch(db)
      expect(match(db, 'longstanding')).toEqual(['user', 'assistant'])
      expect(db.prepare('SELECT * FROM messages ORDER BY id').all()).toEqual(before)
      db.exec(`INSERT INTO messages (id, role, content) VALUES ('later', 'assistant', 'longstanding')`)
      expect(match(db, 'longstanding')).toEqual(['user', 'assistant', 'later'])
    } finally { db.close() }
  })
})
