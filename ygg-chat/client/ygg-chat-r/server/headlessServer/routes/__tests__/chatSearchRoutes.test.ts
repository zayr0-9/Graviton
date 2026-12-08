import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { LOCAL_USER_ID } from '../../../../../../shared/localUser.js'
import Database from 'better-sqlite3'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatSearchPage } from '../../../../shared/chatSearch.js'
import { CHAT_MESSAGE_SEARCH_SCHEMA_SQL, rebuildChatMessageSearch } from '../../../chatMessageSearchSchema.js'
import { installMessageRevisions } from '../../../messageRevisionSchema.js'
import { TOP_LEVEL_USER_MESSAGE_SEARCH_SCHEMA_SQL } from '../../../topLevelUserMessages.js'
import { registerAppAutomationRoutes } from '../appAutomationRoutes.js'

const source = readFileSync(new URL('../../../localServer.ts', import.meta.url), 'utf8')
const messageDDL = source.match(/CREATE TABLE IF NOT EXISTS messages \([\s\S]*?\n    \)/)?.[0]
const upsertSql = source.match(/upsertMessage: db\.prepare\(`([\s\S]*?)`\)/)?.[1]
if (!messageDDL || !upsertSql) throw new Error('Missing production message DDL or UPSERT')

const url = 'https://github.com/example/vega-ai-tools/pull/19'
const createdAt = '2026-12-01T00:00:00.000Z'
let db: Database.Database
let server: Server
let origin: string

function write(id: string, role: string, content: string, fields: {
  parent?: string; conversation?: string; plain?: string; blocks?: string; note?: string; meta?: string
} = {}) {
  db.prepare(`INSERT INTO messages (id, conversation_id, parent_id, role, content, plain_text_content,
    content_blocks, note, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, fields.conversation ?? 'chat', fields.parent ?? null, role, content, fields.plain ?? null,
    fields.blocks ?? null, fields.note ?? null, fields.meta ?? null, createdAt,
  )
}

const request = (body: Record<string, unknown>) => fetch(`${origin}/api/app/conversations/search/messages`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

async function search(query: string, params: Record<string, unknown> = {}): Promise<ChatSearchPage> {
  const response = await request({ query, ...params })
  expect(response.status).toBe(200)
  return response.json() as Promise<ChatSearchPage>
}

beforeEach(async () => {
  db = new Database(':memory:')
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT, title TEXT);
    ${messageDDL};
    ${TOP_LEVEL_USER_MESSAGE_SEARCH_SCHEMA_SQL}
  `)
  const insertChat = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)')
  insertChat.run('chat', LOCAL_USER_ID, 'project', 'Example')
  insertChat.run('other', 'other-owner', 'project', 'Other')
  installMessageRevisions(db)
  write('root', 'user', 'Initial question')
  write('reply', 'assistant', `[PR #19](${url})`, { parent: 'root', plain: 'PR #19' })
  write('followup', 'user', `Thanks, the link is <${url}>.`, { parent: 'reply' })
  // Exercise production backfill before adding more rows through the triggers.
  rebuildChatMessageSearch(db)
  db.exec(CHAT_MESSAGE_SEARCH_SCHEMA_SQL)
  const app = express()
  app.use(express.json())
  registerAppAutomationRoutes(app, { db, statements: {} })
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port assigned')
  origin = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  db.close()
})

describe('sidebar chat search', () => {
  it('matches a pasted URL exactly across turns and filters by role without leaking other conversations', async () => {
    write('wrong-pr', 'assistant', `${url}0`)
    write('subpath', 'assistant', `${url}/files`)
    write('suffix', 'assistant', `${url}?tab=checks`)
    write('wrong-repo', 'assistant', url.replace('vega-ai-tools', 'vega/ai/tools'))
    write('noise', 'assistant', 'Look it up on github')
    write('foreign', 'assistant', url, { conversation: 'other' })
    write('system', 'system', url)
    write('context', 'user', url, { meta: '{"kind":"context_injection"}' })
    write('notice', 'user', url, { meta: '{"kind":"operation_mode_change"}' })
    write('foreign-tool', 'tool', url)
    const all = await search(url, { userId: 'other-owner' })
    expect(all.results.map(hit => [hit.message_id, hit.role])).toEqual([['reply', 'assistant'], ['followup', 'user']])
    expect(all.results.every(hit => hit.content.includes(url))).toBe(true)
    expect((await search(url, { role: 'user' })).results.map(hit => hit.message_id)).toEqual(['followup'])
    expect((await search(url, { role: 'assistant' })).results.map(hit => hit.message_id)).toEqual(['reply'])
    expect((await search(url.replace('/19', '/20'))).results).toEqual([])
    expect((await search(url.replace('/pull/', '/Pull/'))).results).toEqual([])
  })

  it('accepts Markdown and prose around an exact link without accepting another URL', async () => {
    const wrapped = [
      `**${url}**`, `*${url}*`, `_${url}_`, `~~${url}~~`, `|${url}|`,
      `Did you see ${url}?`, `${url}\\ next`, `(${url}).`, `[Comment](${url}#issuecomment-1)`,
    ]
    wrapped.forEach((body, index) => write(`wrapped-${index}`, 'assistant', body))
    write('not-exact', 'assistant', `Problem: ${url}?actual=value`)
    expect((await search(url, { role: 'assistant' })).results.map(hit => hit.message_id).sort())
      .toEqual(['reply', ...wrapped.map((_, index) => `wrapped-${index}`)])
    expect((await search(`${url}#issuecomment-1`)).results.map(hit => hit.message_id)).toEqual(['wrapped-8'])
    expect((await search(`${url}#issuecomment-10`)).results).toEqual([])
  })

  it('keeps the entire URL in a bounded-context snippet and searches text blocks and notes, not tool data', async () => {
    const longUrl = `${url}?q=${'a'.repeat(400)}&mode=review#first`
    write('blocks', 'assistant', '', { blocks: JSON.stringify([
      'legacy entry', { type: 'thinking', content: 'internal-thought' },
      { type: 'tool_result', content: 'internal-result' }, { type: 'text', content: `${'before '.repeat(100)}[Review](${longUrl})` },
    ]) })
    write('noted', 'assistant', 'No text match here.', { note: `See ${longUrl}.` })
    expect((await search(longUrl)).results).toEqual([
      expect.objectContaining({ message_id: 'noted', content: expect.stringContaining(longUrl) }),
      expect.objectContaining({ message_id: 'blocks', content: expect.stringContaining(longUrl) }),
    ])
    expect((await search('internal result')).results).toEqual([])
    expect((await search('internal thought')).results).toEqual([])
  })

  it('requires all unquoted terms, ranks literal phrases first, and verifies quoted punctuation', async () => {
    write('exact', 'assistant', 'Café search; look for two words. Keep C++ as written.')
    write('reordered', 'assistant', 'words somewhere before two, and cafe to test diacritics.')
    write('noise', 'assistant', 'two')
    write('wrong-symbols', 'assistant', 'A standalone C is not the same thing.')
    expect((await search('two words')).results.map(hit => hit.message_id)).toEqual(['exact', 'reordered'])
    expect((await search('cafe words')).results.map(hit => hit.message_id).sort()).toEqual(['exact', 'reordered'])
    expect((await search('one two three four five six seven eight nine')).results).toEqual([])
    expect((await search('"two words"')).results.map(hit => hit.message_id)).toEqual(['exact'])
    expect((await search('"C++"')).results.map(hit => hit.message_id)).toEqual(['exact'])
  })

  it('follows every page without another ceiling, including timestamp ties', async () => {
    for (let index = 0; index < 123; index++) {
      write(`hit-${String(index).padStart(3, '0')}`, index % 2 === 0 ? 'user' : 'assistant', 'same paginated hit')
    }
    const ids: string[] = []
    let offset: number | null = 0
    for (let page = 0; page < 4 && offset !== null; page++) {
      const result = await search('paginated hit', { offset })
      ids.push(...result.results.map(hit => hit.message_id))
      offset = result.nextOffset
    }
    expect(offset).toBeNull()
    expect(ids).toHaveLength(123)
    expect(new Set(ids).size).toBe(123)
    expect(ids).toEqual([...ids].sort().reverse())
    const firstUserPage = await search('paginated hit', { role: 'user' })
    const secondUserPage = await search('paginated hit', { role: 'user', offset: firstUserPage.nextOffset })
    const userHits = [...firstUserPage.results, ...secondUserPage.results]
    expect(userHits).toHaveLength(62)
    expect(userHits.every(hit => hit.role === 'user')).toBe(true)
    expect(secondUserPage.nextOffset).toBeNull()
  })

  it('updates the index for edits, eligibility changes, and deletions and can safely rebuild it', async () => {
    write('updated', 'assistant', 'previous')
    db.prepare(upsertSql!).run('updated', 'chat', null, '[]', 'assistant', 'latest', null,
      null, null, null, 'fixture', null, null, null, null, 'malformed json', null, createdAt)
    expect(db.prepare('SELECT revision FROM messages WHERE id = ?').get('updated')).toEqual({ revision: 1 })
    expect((await search('previous')).results).toEqual([])
    expect((await search('latest')).results).toHaveLength(1)
    db.exec(`UPDATE messages SET meta = '{"kind":"compaction_summary"}' WHERE id = 'updated'`)
    expect((await search('latest')).results).toEqual([])
    db.exec(`UPDATE messages SET meta = '{invalid' WHERE id = 'updated'`)
    rebuildChatMessageSearch(db)
    expect((await search('latest')).results).toHaveLength(1)
    db.exec(`DELETE FROM messages WHERE id = 'updated'`)
    expect((await search('latest')).results).toEqual([])
  })

  it('rejects invalid input rather than interpreting it as search syntax', async () => {
    for (const params of [{ role: 'system' }, { offset: -1 }, { offset: 1.5 }, { query: '' }, { query: 'a\0b' }]) {
      expect((await request({ query: 'PR', ...params })).status).toBe(400)
    }
    expect((await search('" unbalanced * NOT : (')).results).toEqual([])
  })
})
