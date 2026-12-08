import { CONTEXT_INJECTION_KIND } from '../../../shared/contextInjection.js'
import { FULL_ACCESS_NOTIFICATION_KIND } from '../../../shared/accessNotifications.js'
import { LEGACY_COMPACTION_NOTE } from '../../../shared/compaction.js'
import type { SearchIndexDatabase } from './searchIndexSchema.js'

const TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS chat_message_search USING fts5(
    message_id UNINDEXED,
    plain_text,
    raw_text,
    block_text,
    note,
    tokenize = 'unicode61 remove_diacritics 2'
  );
`

const eligible = (row: string) => `
  ${row}.role IN ('user', 'assistant') AND
  COALESCE(CASE WHEN json_valid(${row}.meta) THEN json_extract(${row}.meta, '$.kind') END, '') NOT IN (
    '${CONTEXT_INJECTION_KIND}', '${FULL_ACCESS_NOTIFICATION_KIND}', 'operation_mode_change',
    'watcher_completion', 'compaction_instruction', 'compaction_resume', 'compaction_summary'
  ) AND COALESCE(${row}.note, '') NOT IN ('${LEGACY_COMPACTION_NOTE}', '__generated_image_path_hint__')
`

const searchableBlocks = (row: string) => `(SELECT group_concat(text, char(10)) FROM (
  SELECT CASE WHEN block.type = 'object' AND json_extract(block.value, '$.type') = 'text'
    THEN json_extract(block.value, '$.content') END AS text
  FROM json_each(CASE WHEN json_valid(${row}.content_blocks) THEN ${row}.content_blocks END) block
  ORDER BY block.key
) WHERE text IS NOT ${row}.plain_text_content AND text IS NOT ${row}.content)`

const insertRows = (row: string, from: string = '') => `
  INSERT INTO chat_message_search (rowid, message_id, plain_text, raw_text, block_text, note)
  SELECT ${row}.rowid, ${row}.id, ${row}.plain_text_content, NULLIF(${row}.content, ${row}.plain_text_content),
    ${searchableBlocks(row)}, ${row}.note
  ${from}
  WHERE ${eligible(row)};
`

// Keyed by messages.rowid for trigger lookups, like the existing top-level index.
// Once a database ships these triggers, change their bodies via a new migration.
const TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS chat_message_search_insert AFTER INSERT ON messages
  BEGIN
    ${insertRows('NEW')}
  END;

  CREATE TRIGGER IF NOT EXISTS chat_message_search_update
  AFTER UPDATE OF id, role, content, plain_text_content, content_blocks, note, meta ON messages
  WHEN CASE
    WHEN (${eligible('NEW')}) IS NOT (${eligible('OLD')}) THEN 1
    WHEN NOT (${eligible('NEW')}) THEN 0
    WHEN NEW.id IS NOT OLD.id OR NEW.content IS NOT OLD.content
      OR NEW.plain_text_content IS NOT OLD.plain_text_content OR NEW.note IS NOT OLD.note THEN 1
    WHEN NEW.content_blocks IS NOT OLD.content_blocks
      THEN ${searchableBlocks('NEW')} IS NOT ${searchableBlocks('OLD')}
    ELSE 0
  END
  BEGIN
    DELETE FROM chat_message_search WHERE rowid = OLD.rowid;
    ${insertRows('NEW')}
  END;

  CREATE TRIGGER IF NOT EXISTS chat_message_search_delete AFTER DELETE ON messages
  BEGIN
    DELETE FROM chat_message_search WHERE rowid = OLD.rowid;
  END;
`

export const CHAT_MESSAGE_SEARCH_SCHEMA_SQL = `${TABLE_SQL}\n${TRIGGERS_SQL}`

export function rebuildChatMessageSearch(database: SearchIndexDatabase): void {
  database.exec('SAVEPOINT rebuild_chat_message_search')
  try {
    database.exec(`${TABLE_SQL}
      DELETE FROM chat_message_search;
      ${insertRows('m', 'FROM messages m')}
      ${TRIGGERS_SQL}
    `)
    database.exec('RELEASE rebuild_chat_message_search')
  } catch (error) {
    database.exec('ROLLBACK TO rebuild_chat_message_search; RELEASE rebuild_chat_message_search')
    throw error
  }
}
