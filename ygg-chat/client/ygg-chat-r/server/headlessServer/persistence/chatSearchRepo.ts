import type Database from 'better-sqlite3'
import type { ChatSearchHit, ChatSearchPage, ChatSearchRole } from '../../../shared/chatSearch.js'

export const CHAT_SEARCH_PAGE_SIZE = 50
export const CHAT_SEARCH_MAX_QUERY_LENGTH = 2048
const quoteFts = (text: string) => `"${text.replaceAll('"', '""')}"`
const searchTerms = (text: string) => Array.from(new Set(text.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*/gu) ?? []))

// Match the same resource even when a Markdown link points at a section or PR comment.
// Do not accept prefixes of different paths, query strings, or PR numbers.
function urlIndex(text: string, url: string): number {
  for (let index = text.indexOf(url); index !== -1; index = text.indexOf(url, index + 1)) {
    if (index > 0 && /[a-z\d+.-]/i.test(text[index - 1])) continue
    const next = text[index + url.length]
    if (next === '#' && !url.includes('#')) return index
    if (!next || /[\s<>"'`\])}]/u.test(next)) return index
    if (/^[.,;:!?*_~|\\]+(?:$|[\s<>"'`\])}])/u.test(text.slice(index + url.length))) return index
  }
  return -1
}

const snippet = (text: string, index: number, length: number): string => {
  const start = Math.max(0, index - 60)
  const end = Math.min(text.length, Math.max(start + 220, index + length + 30))
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`
}

type SearchRow = Omit<ChatSearchHit, 'content'> & {
  plain_text: string | null
  raw_text: string | null
  block_text: string | null
  note: string | null
}

type SearchParams = {
  userId: string
  query: string
  role: ChatSearchRole
  offset: number
}

export class ChatSearchRepo {
  constructor(private readonly db: Database.Database) {
    db.function('chat_search_url_index', { deterministic: true }, urlIndex)
    db.function('chat_search_phrase_index', { deterministic: true }, (text: string, query: string) => text.toLowerCase().indexOf(query))
  }

  search({ userId, query, role, offset }: SearchParams): ChatSearchPage {
    const quoted = /^"[^"]*"$/s.test(query)
    const text = quoted ? query.slice(1, -1) : query
    const terms = searchTerms(text)
    // Without a token FTS can't narrow candidates; don't scan the archive for punctuation alone.
    if (!terms.length) return { results: [], nextOffset: null }

    const url = /^[a-z][a-z\d+.-]*:\/\/\S+$/i.test(text)
    const literal = quoted || url
    const match = literal ? quoteFts(text) : terms.map(quoteFts).join(' AND ')
    const queryNeedle = url ? text : text.toLowerCase()
    const literalMatch = `(${['plain_text', 'raw_text', 'block_text', 'note'].map(column => {
      const value = `f.${column}`
      if (url) return `chat_search_url_index(COALESCE(${value}, ''), @queryNeedle) >= 0`
      if (quoted) return `chat_search_phrase_index(COALESCE(${value}, ''), @queryNeedle) >= 0`
      return `COALESCE(instr(lower(${value}), @queryNeedle), 0) > 0`
    }).join(' OR ')})`

    const rows = this.db.prepare(`
      SELECT m.id AS message_id, m.conversation_id, c.project_id, c.title AS conversation_title,
        m.created_at AS message_created_at, m.role, f.plain_text, f.raw_text, f.block_text, f.note
      FROM chat_message_search f
      CROSS JOIN messages m ON m.rowid = f.rowid AND m.id = f.message_id
      CROSS JOIN conversations c ON c.id = m.conversation_id
      WHERE chat_message_search MATCH @match
        AND c.user_id = @userId AND (@role = 'all' OR m.role = @role)
        ${literal ? `AND ${literalMatch}` : ''}
      ORDER BY ${!literal && terms.length > 1 ? `${literalMatch} DESC, ` : ''}${!literal ? 'bm25(chat_message_search) ASC, ' : ''}
        m.created_at DESC, m.id DESC
      LIMIT ${CHAT_SEARCH_PAGE_SIZE + 1} OFFSET @offset
    `).all({ userId, role, match, queryNeedle, offset }) as SearchRow[]

    const fold = (token: string) => token.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    const foldedTerms = new Set(terms.map(fold))
    const results = rows.slice(0, CHAT_SEARCH_PAGE_SIZE).map(row => {
      const { plain_text, raw_text, block_text, note, ...hit } = row
      const fields = [plain_text, raw_text, block_text, note].filter((field): field is string => Boolean(field))
      for (const field of fields) {
        const index = url ? urlIndex(field, text) : field.toLowerCase().indexOf(queryNeedle)
        if (index >= 0) return { ...hit, content: snippet(field, index, text.length) }
      }
      for (const field of fields) {
        // Use the original string to place the snippet so accents don't shift offsets.
        for (const token of field.matchAll(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*/gu)) {
          if (foldedTerms.has(fold(token[0]))) return { ...hit, content: snippet(field, token.index, token[0].length) }
        }
      }
      return { ...hit, content: snippet(fields[0] ?? '', 0, 0) }
    })
    return { results, nextOffset: rows.length > CHAT_SEARCH_PAGE_SIZE ? offset + CHAT_SEARCH_PAGE_SIZE : null }
  }
}
