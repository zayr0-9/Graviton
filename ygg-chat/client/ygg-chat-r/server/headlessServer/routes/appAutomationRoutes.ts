import { assertMessagesNotInActiveRun, deleteMessagesWithLineageRepair } from '../persistence/deleteMessages.js'
import { planMessageDeletion } from '../persistence/claudeMessageDeletion.js'
import { assertClaudeTransferable, loadTransferSourceRows, transferredMessageMeta } from '../persistence/messageTransfer.js'
import { cloneConversation, ConversationCloneError } from '../persistence/conversationClone.js'
import { isClaudeTranscriptMessage } from '../../../../../shared/claudeProvider.js'
import { LOCAL_USER_ID } from '../../../../../shared/localUser.js'
import type Database from 'better-sqlite3'
import type { Express } from 'express'
import path from 'node:path'
import { sendCompressedJson } from '../../responseCompression.js'
import { v4 as uuidv4 } from 'uuid'
import { toSafeHookRunRecord } from '../../hooks/hookDiagnostics.js'
import { selectSnapshotBranch, type BranchSnapshotTarget } from '../persistence/branchSnapshot.js'
import { compactMessageBody } from '../persistence/messageBodyCompaction.js'
import { HookRunRepo } from '../persistence/hookRunRepo.js'
import { buildTopLevelUserMessagesCte } from '../../topLevelUserMessages.js'
import { CHAT_SEARCH_ROLES, type ChatSearchRole } from '../../../shared/chatSearch.js'
import { CHAT_SEARCH_MAX_QUERY_LENGTH, ChatSearchRepo } from '../persistence/chatSearchRepo.js'

interface AppAutomationRouteDeps {
  db: Database.Database
  statements: any
}

interface ChatNode {
  id: string
  message: string
  sender: 'user' | 'assistant'
  children: ChatNode[]
}

function ensureAppUserExists(db: Database.Database, statements: any, userId: string): void {
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : ''
  if (!normalizedUserId) return

  const existingUser = db.prepare('SELECT id FROM users WHERE id = ?').get(normalizedUserId)
  if (existingUser) return

  const fallbackUsername = `app-user-${normalizedUserId}`
  const createdAt = new Date().toISOString()

  if (typeof statements?.upsertUser?.run === 'function') {
    statements.upsertUser.run(normalizedUserId, fallbackUsername, createdAt)
    return
  }

  db.prepare('INSERT INTO users (id, username, created_at) VALUES (?, ?, ?)').run(
    normalizedUserId,
    fallbackUsername,
    createdAt
  )
}

function buildMessageTree(messages: any[]): ChatNode | null {
  if (!messages || messages.length === 0) return null

  const messageMap = new Map<string, ChatNode>()
  const rootNodes: ChatNode[] = []

  messages.forEach(msg => {
    messageMap.set(msg.id, {
      id: String(msg.id),
      message: msg.content,
      sender: msg.role as 'user' | 'assistant',
      children: [],
    })
  })

  messages.forEach(msg => {
    const node = messageMap.get(String(msg.id))
    if (!node) return

    if (msg.parent_id === null) {
      rootNodes.push(node)
    }

    const childIds = Array.isArray(msg.children_ids)
      ? msg.children_ids
      : msg.children_ids
        ? JSON.parse(msg.children_ids)
        : []

    for (const childId of childIds) {
      const childNode = messageMap.get(String(childId))
      if (childNode) node.children.push(childNode)
    }
  })

  if (rootNodes.length === 0) return null
  if (rootNodes.length === 1) return rootNodes[0]

  return {
    id: 'root',
    message: 'Conversation',
    sender: 'assistant',
    children: rootNodes,
  }
}

/**
 * One conversation's persisted message tree, exactly as GET /api/app/conversations/:id/messages/tree
 * serves it. Exported so the gateway's local leg can build it in-process instead of looping back
 * over HTTP. Three queries regardless of conversation size: the messages, every attachment linked
 * to any of them, and every hook run recorded against them.
 */
export interface ConversationMessagesTreeOptions {
  /** Branch reads: full bodies for the newest `window` rows; older rows ship compacted and flagged `body_omitted`. */
  window?: number
  /** Exactly these rows, with full bodies and enrichment: the hydration read behind compacted rows. */
  ids?: readonly string[]
}

/** Upper bound on one `/messages/bodies` request; the renderer batches below it. */
export const MESSAGE_BODIES_MAX_IDS = 200

export function buildConversationMessagesTreePayload(
  db: Database.Database,
  statements: any,
  conversationId: string,
  includeTree = true,
  target?: BranchSnapshotTarget,
  options: ConversationMessagesTreeOptions = {}
) {
  const branch = target && !options.ids ? selectSnapshotBranch(db, conversationId, target) : undefined
  const selected = options.ids ?? branch?.ids
  const ids = selected && JSON.stringify(selected)
  const scope = branch ? { retained: branch.retained } : {}
  const messages: any[] = ids === undefined ? statements.getMessagesByConversationId.all(conversationId)
    : db.prepare(`SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND conversation_id = ?
        ORDER BY created_at ASC, rowid ASC`).all(ids, conversationId)
  if (messages.length === 0) return { messages: [], tree: null, ...scope }

  // Same rows and per-message order as statements.getAttachmentsByMessageId, in one query.
  const attachmentsByMessage = new Map<string, any[]>()
  const attachmentRows = db
    .prepare(`
      SELECT mal.message_id AS link_message_id, ma.*
      FROM message_attachment_links mal
      JOIN message_attachments ma ON ma.id = mal.attachment_id
      WHERE mal.message_id IN (${ids === undefined ? 'SELECT id FROM messages WHERE conversation_id = ?' : 'SELECT value FROM json_each(?)'})
      ORDER BY ma.created_at ASC, ma.id ASC
    `)
    .all(ids ?? conversationId) as Array<Record<string, unknown> & { link_message_id: string }>
  for (const { link_message_id, ...attachment } of attachmentRows) {
    const key = String(link_message_id)
    const list = attachmentsByMessage.get(key) || []
    list.push(attachment)
    attachmentsByMessage.set(key, list)
  }

  const hookRunsByMessage = new Map<string, ReturnType<typeof toSafeHookRunRecord>[]>()
  for (const run of new HookRunRepo({ db }).listForConversationMessages(conversationId, ids)) {
    const key = String(run.messageId)
    const list = hookRunsByMessage.get(key) || []
    list.push(toSafeHookRunRecord(run))
    hookRunsByMessage.set(key, list)
  }

  // Rows are in branch order, oldest first; only the newest `window` keep their large block payloads.
  const compactBefore = branch && options.window && options.window > 0 ? Math.max(0, messages.length - options.window) : 0
  const normalizedMessages = messages.map((msg, index) => {
    const attachments = attachmentsByMessage.get(String(msg.id)) || []
    const contentBlocks = msg.content_blocks ? JSON.parse(msg.content_blocks) : null
    const compacted = index < compactBefore ? compactMessageBody(contentBlocks) : null
    return {
      ...msg,
      hook_runs: hookRunsByMessage.get(String(msg.id)) || [],
      children_ids: msg.children_ids ? JSON.parse(msg.children_ids) : [],
      tool_calls: msg.tool_calls ? JSON.parse(msg.tool_calls) : null,
      content_blocks: compacted ? compacted.content_blocks : contentBlocks,
      ...(compacted && { body_omitted: true, body_omitted_chars: compacted.omittedChars }),
      attachments,
      attachments_count: attachments.length,
      has_attachments: attachments.length > 0,
    }
  })

  return { messages: normalizedMessages, tree: includeTree ? buildMessageTree(normalizedMessages) : null, ...scope }
}

type TopLevelMessageSearchCandidate = {
  message_id: string
  conversation_id: string
  project_id: string | null
  conversation_title: string | null
  conversation_updated_at: string | null
  message_created_at: string
  message_content: string
  message_plain_text_content: string | null
  message_note: string | null
  relevance: number
  match_type: 'fts' | 'fuzzy'
}

const TOP_LEVEL_MESSAGE_SEARCH_FTS_CANDIDATE_LIMIT = 220
const MAX_ADDITIONAL_CWDS = 32
const TOP_LEVEL_MESSAGE_SEARCH_FUZZY_CANDIDATE_LIMIT = 900

const normalizeSearchText = (value: string) => value.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()

const splitSearchTokens = (value: string) => {
  const normalized = normalizeSearchText(value)
  if (!normalized) return []
  return Array.from(new Set(normalized.split(' ').filter(Boolean))).slice(0, 8)
}

const buildStrictFtsQuery = (tokens: string[]) => {
  if (tokens.length === 0) return ''
  return tokens.map(token => `"${token}"`).join(' AND ')
}

const buildRelaxedFtsQuery = (tokens: string[]) => {
  if (tokens.length === 0) return ''
  return tokens.map(token => `"${token}"*`).join(' OR ')
}

const levenshteinDistance = (a: string, b: string): number => {
  if (!a.length) return b.length
  if (!b.length) return a.length

  const matrix: number[][] = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0))
  for (let i = 0; i <= a.length; i += 1) matrix[i][0] = i
  for (let j = 0; j <= b.length; j += 1) matrix[0][j] = j

  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost)
    }
  }

  return matrix[a.length][b.length]
}

const bestTokenSimilarity = (queryToken: string, candidateTokens: string[]): number => {
  let best = 0

  for (const candidateToken of candidateTokens) {
    if (candidateToken === queryToken) return 1

    if (candidateToken.includes(queryToken) || queryToken.includes(candidateToken)) {
      best = Math.max(best, 0.92)
      continue
    }

    const maxLength = Math.max(queryToken.length, candidateToken.length)
    if (!maxLength) continue
    const distance = levenshteinDistance(queryToken, candidateToken)
    const similarity = 1 - distance / maxLength
    if (similarity > best) best = similarity
  }

  return best
}

const calculateFuzzyRelevance = (query: string, messageText: string, note: string | null): number => {
  const normalizedQuery = normalizeSearchText(query)
  if (!normalizedQuery) return 0

  const combinedText = `${note || ''} ${messageText || ''}`
  const normalizedText = normalizeSearchText(combinedText)
  if (!normalizedText) return 0

  if (normalizedText.includes(normalizedQuery)) {
    return 1.2
  }

  const queryTokens = splitSearchTokens(query)
  if (queryTokens.length === 0) return 0

  const candidateTokens = Array.from(new Set(normalizedText.split(' ').filter(Boolean))).slice(0, 120)
  if (candidateTokens.length === 0) return 0

  let total = 0
  for (const queryToken of queryTokens) {
    total += bestTokenSimilarity(queryToken, candidateTokens)
  }

  const averageSimilarity = total / queryTokens.length
  const shortQueryBoost = normalizedQuery.length <= 5 ? 0.94 : 1
  return averageSimilarity * shortQueryBoost
}

const buildMessageSnippet = (rawText: string, rawQuery: string, maxLength: number = 220): string => {
  const text = (rawText || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (text.length <= maxLength) return text

  const lowerText = text.toLowerCase()
  const lowerQuery = rawQuery.toLowerCase().trim()
  const matchIndex = lowerQuery ? lowerText.indexOf(lowerQuery) : -1

  if (matchIndex === -1) {
    return `${text.slice(0, maxLength).trim()}…`
  }

  const halfWindow = Math.floor(maxLength / 2)
  const start = Math.max(0, matchIndex - halfWindow)
  const end = Math.min(text.length, start + maxLength)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).trim()}${suffix}`
}

function searchTopLevelUserMessages(db: Database.Database, params: {
  userId: string
  query: string
  projectId?: string
  limit: number
}) {
  const { userId, query, projectId, limit } = params
  const trimmedQuery = query.trim()
  const queryTokens = splitSearchTokens(trimmedQuery)
  const normalizedQuery = normalizeSearchText(trimmedQuery)

  const candidateMap = new Map<string, TopLevelMessageSearchCandidate>()
  const scopeClause = projectId ? ' AND c.project_id = ?' : ''
  const scopeParams = projectId ? [userId, projectId] : [userId]

  const pushCandidate = (candidate: TopLevelMessageSearchCandidate) => {
    const existing = candidateMap.get(candidate.message_id)
    if (!existing || candidate.relevance > existing.relevance) {
      candidateMap.set(candidate.message_id, candidate)
    }
  }

  const tryRunFts = (ftsQuery: string) => {
    if (!ftsQuery) return

    const ftsRows = db
      .prepare(
        `
        SELECT
          m.id AS message_id,
          m.conversation_id AS conversation_id,
          c.project_id AS project_id,
          c.title AS conversation_title,
          c.updated_at AS conversation_updated_at,
          m.created_at AS message_created_at,
          m.content AS message_content,
          m.plain_text_content AS message_plain_text_content,
          m.note AS message_note,
          bm25(top_level_user_message_search) AS fts_rank
        FROM top_level_user_message_search
        INNER JOIN messages m ON m.id = top_level_user_message_search.message_id
        INNER JOIN conversations c ON c.id = m.conversation_id
        WHERE top_level_user_message_search MATCH ?
          AND c.user_id = ?
          ${scopeClause}
        ORDER BY fts_rank ASC, datetime(COALESCE(c.updated_at, c.created_at)) DESC, datetime(m.created_at) DESC
        LIMIT ?
      `
      )
      .all(ftsQuery, ...scopeParams, TOP_LEVEL_MESSAGE_SEARCH_FTS_CANDIDATE_LIMIT) as Array<any>

    for (const row of ftsRows) {
      const messageText = row.message_plain_text_content || row.message_content || ''
      const normalizedText = normalizeSearchText(`${row.message_note || ''} ${messageText}`)
      const rank = Number.isFinite(Number(row.fts_rank)) ? Math.max(Number(row.fts_rank), 0) : 10
      const rankBoost = 1 / (1 + rank)
      const containsBoost = normalizedQuery && normalizedText.includes(normalizedQuery) ? 0.25 : 0

      pushCandidate({
        message_id: String(row.message_id),
        conversation_id: String(row.conversation_id),
        project_id: row.project_id || null,
        conversation_title: row.conversation_title || null,
        conversation_updated_at: row.conversation_updated_at || null,
        message_created_at: row.message_created_at,
        message_content: row.message_content || '',
        message_plain_text_content: row.message_plain_text_content || null,
        message_note: row.message_note || null,
        match_type: 'fts',
        relevance: 2 + rankBoost + containsBoost,
      })
    }
  }

  if (queryTokens.length > 0) {
    try {
      tryRunFts(buildStrictFtsQuery(queryTokens))
    } catch {
      // FTS5 may be unavailable in some SQLite builds; fuzzy fallback still works.
    }

    if (candidateMap.size < limit) {
      try {
        tryRunFts(buildRelaxedFtsQuery(queryTokens))
      } catch {
        // FTS5 may be unavailable in some SQLite builds; fuzzy fallback still works.
      }
    }
  }

  if (candidateMap.size < limit) {
    const recentRows = db
      .prepare(
        `
        ${buildTopLevelUserMessagesCte(`conversation_id IN (
          SELECT c.id FROM conversations c WHERE c.user_id = ? ${scopeClause}
        )`)}
        SELECT
          m.id AS message_id,
          m.conversation_id AS conversation_id,
          c.project_id AS project_id,
          c.title AS conversation_title,
          c.updated_at AS conversation_updated_at,
          m.created_at AS message_created_at,
          m.content AS message_content,
          m.plain_text_content AS message_plain_text_content,
          m.note AS message_note
        FROM messages m
        INNER JOIN human_top_level_user_message_ids candidate ON candidate.id = m.id
        INNER JOIN conversations c ON c.id = m.conversation_id
        ORDER BY datetime(COALESCE(c.updated_at, c.created_at)) DESC, datetime(m.created_at) DESC
        LIMIT ?
      `
      )
      .all(...scopeParams, TOP_LEVEL_MESSAGE_SEARCH_FUZZY_CANDIDATE_LIMIT) as Array<any>

    const fuzzyThreshold = normalizedQuery.length <= 5 ? 0.78 : 0.64

    for (const row of recentRows) {
      const messageId = String(row.message_id)
      if (candidateMap.has(messageId)) continue

      const messageText = row.message_plain_text_content || row.message_content || ''
      const fuzzyRelevance = calculateFuzzyRelevance(trimmedQuery, messageText, row.message_note || null)
      if (fuzzyRelevance < fuzzyThreshold) continue

      pushCandidate({
        message_id: messageId,
        conversation_id: String(row.conversation_id),
        project_id: row.project_id || null,
        conversation_title: row.conversation_title || null,
        conversation_updated_at: row.conversation_updated_at || null,
        message_created_at: row.message_created_at,
        message_content: row.message_content || '',
        message_plain_text_content: row.message_plain_text_content || null,
        message_note: row.message_note || null,
        match_type: 'fuzzy',
        relevance: fuzzyRelevance,
      })
    }
  }

  return Array.from(candidateMap.values())
    .sort((a, b) => {
      if (b.relevance !== a.relevance) return b.relevance - a.relevance
      const aConversationTime = new Date(a.conversation_updated_at || a.message_created_at).getTime()
      const bConversationTime = new Date(b.conversation_updated_at || b.message_created_at).getTime()
      if (bConversationTime !== aConversationTime) return bConversationTime - aConversationTime
      const aMessageTime = new Date(a.message_created_at).getTime()
      const bMessageTime = new Date(b.message_created_at).getTime()
      return bMessageTime - aMessageTime
    })
    .slice(0, limit)
    .map(candidate => {
      const messageText = candidate.message_plain_text_content || candidate.message_content || ''
      return {
        conversation_id: candidate.conversation_id,
        project_id: candidate.project_id,
        conversation_title: candidate.conversation_title,
        message_id: candidate.message_id,
        message_created_at: candidate.message_created_at,
        conversation_updated_at: candidate.conversation_updated_at,
        content: buildMessageSnippet(messageText, trimmedQuery),
        note: candidate.message_note,
        match_type: candidate.match_type,
        score: Number(candidate.relevance.toFixed(6)),
      }
    })
}

export function registerAppAutomationRoutes(app: Express, deps: AppAutomationRouteDeps): void {
  const { db, statements } = deps

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  app.get('/api/app/projects', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      if (!userId) {
        res.status(400).json({ error: 'userId query param required' })
        return
      }

      const projects =
        typeof statements.getLocalProjects?.all === 'function'
          ? statements.getLocalProjects.all(userId)
          : db.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC').all(userId)

      res.json(projects)
    } catch (error) {
      console.error('[HeadlessServer] Error listing app projects:', error)
      res.status(500).json({ error: 'Failed to fetch projects' })
    }
  })

  app.post('/api/app/projects', (req, res) => {
    try {
      const { id, name, user_id, context, system_prompt, cwd } = req.body
      if (!user_id) {
        res.status(400).json({ error: 'user_id required' })
        return
      }

      ensureAppUserExists(db, statements, user_id)

      const projectId = id || uuidv4()
      const now = new Date().toISOString()

      statements.upsertProject.run(
        projectId,
        name || 'Untitled Project',
        user_id,
        context || null,
        system_prompt || null,
        cwd || null,
        'local',
        now,
        now
      )

      res.status(201).json(statements.getProjectById.get(projectId))
    } catch (error) {
      console.error('[HeadlessServer] Error creating app project:', error)
      res.status(500).json({ error: 'Failed to create project' })
    }
  })

  app.get('/api/app/projects/:id', (req, res) => {
    try {
      const { id } = req.params
      const project = statements.getProjectById.get(id)
      if (!project) {
        res.status(404).json({ error: 'Project not found' })
        return
      }
      res.json(project)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app project:', error)
      res.status(500).json({ error: 'Failed to fetch project' })
    }
  })

  app.patch('/api/app/projects/:id', (req, res) => {
    try {
      const { id } = req.params
      const { name, context, system_prompt, cwd } = req.body

      const existing = statements.getProjectById.get(id) as any
      if (!existing) {
        res.status(404).json({ error: 'Project not found' })
        return
      }

      db.prepare(
        `
        UPDATE projects SET
          name = COALESCE(?, name),
          context = ?,
          system_prompt = ?,
          cwd = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `
      ).run(
        name || existing.name,
        context !== undefined ? context : existing.context,
        system_prompt !== undefined ? system_prompt : existing.system_prompt,
        cwd !== undefined ? cwd : existing.cwd,
        id
      )

      res.json(statements.getProjectById.get(id))
    } catch (error) {
      console.error('[HeadlessServer] Error updating app project:', error)
      res.status(500).json({ error: 'Failed to update project' })
    }
  })

  app.delete('/api/app/projects/:id', (req, res) => {
    try {
      const { id } = req.params
      const project = statements.getProjectById.get(id)
      if (!project) {
        res.status(404).json({ error: 'Project not found' })
        return
      }

      db.prepare('UPDATE conversations SET project_id = NULL WHERE project_id = ?').run(id)
      db.prepare('DELETE FROM projects WHERE id = ?').run(id)

      res.json({ success: true })
    } catch (error) {
      console.error('[HeadlessServer] Error deleting app project:', error)
      res.status(500).json({ error: 'Failed to delete project' })
    }
  })

  // ---------------------------------------------------------------------------
  // Conversations
  // ---------------------------------------------------------------------------

  app.get('/api/app/conversations', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      const rawProjectId = (req.query.projectId as string) || (req.query.project_id as string) || undefined
      const noProjectOnly = rawProjectId === '__none__' || rawProjectId === 'null'
      const projectId = noProjectOnly ? undefined : rawProjectId
      const limitParam = req.query.limit as string | undefined
      const cursorParam = req.query.cursor as string | undefined

      if (!userId) {
        res.status(400).json({ error: 'userId required' })
        return
      }

      const selectConversations = (limit?: number, offset?: number) => {
        const limitClause = typeof limit === 'number' ? ' LIMIT ? OFFSET ?' : ''
        const paginationArgs = typeof limit === 'number' ? [limit, offset || 0] : []

        if (noProjectOnly) {
          return db
            .prepare(`SELECT * FROM conversations WHERE user_id = ? AND project_id IS NULL ORDER BY updated_at DESC${limitClause}`)
            .all(userId, ...paginationArgs)
        }

        if (projectId) {
          return db
            .prepare(`SELECT * FROM conversations WHERE user_id = ? AND project_id = ? ORDER BY updated_at DESC${limitClause}`)
            .all(userId, projectId, ...paginationArgs)
        }

        return db
          .prepare(`SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC${limitClause}`)
          .all(userId, ...paginationArgs)
      }

      if (limitParam) {
        const parsedLimit = Number(limitParam)
        const parsedOffset = cursorParam ? Number(cursorParam) : 0
        const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(200, Math.floor(parsedLimit))) : 50
        const offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0
        const rows = selectConversations(limit + 1, offset)
        const hasMore = rows.length > limit
        const conversations = hasMore ? rows.slice(0, limit) : rows

        res.json({
          conversations,
          nextCursor: hasMore ? String(offset + limit) : null,
          hasMore,
        })
        return
      }

      const conversations = selectConversations()

      res.json(conversations)
    } catch (error) {
      console.error('[HeadlessServer] Error listing app conversations:', error)
      res.status(500).json({ error: 'Failed to fetch conversations' })
    }
  })

  app.get('/api/app/conversations/favorites', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      const limitParam = req.query.limit as string | undefined
      if (!userId) {
        res.status(400).json({ error: 'userId required' })
        return
      }

      const limit = limitParam ? Number(limitParam) : undefined
      const conversations = Number.isFinite(limit)
        ? statements.getFavoriteConversationsLimited.all(userId, limit)
        : statements.getFavoriteConversations.all(userId)

      res.json(conversations)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching favorite app conversations:', error)
      res.status(500).json({ error: 'Failed to fetch favorite conversations' })
    }
  })

  app.get('/api/app/conversations/search', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      const rawQuery = (req.query.q as string) || ''
      const projectId = (req.query.projectId as string) || (req.query.project_id as string) || undefined
      const rawLimit = Number(req.query.limit ?? 20)
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 20, 1), 50)

      if (!userId) {
        res.status(400).json({ error: 'userId required' })
        return
      }
      if (!rawQuery.trim()) {
        res.status(400).json({ error: 'q required' })
        return
      }

      const trimmedQuery = rawQuery.trim()
      const normalizedQuery = trimmedQuery.replace(/[\s_-]+/g, '')
      const likeQuery = `%${trimmedQuery}%`
      const normalizedLikeQuery = `%${normalizedQuery || trimmedQuery}%`

      const conversations = projectId
        ? statements.searchConversationsByTitleInProject.all(userId, projectId, likeQuery, normalizedLikeQuery, limit)
        : statements.searchConversationsByTitle.all(userId, likeQuery, normalizedLikeQuery, limit)

      res.json(conversations)
    } catch (error) {
      console.error('[HeadlessServer] Error searching app conversations:', error)
      res.status(500).json({ error: 'Failed to search conversations' })
    }
  })

  let chatSearchRepo: ChatSearchRepo | undefined
  // Use a JSON body so searches (including URLs with private query params) aren't logged as request URLs.
  app.post('/api/app/conversations/search/messages', (req, res) => {
    const { query: rawQuery, role = 'all', offset = 0 } = req.body ?? {}
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : ''
    if (!query || query.length > CHAT_SEARCH_MAX_QUERY_LENGTH || query.includes('\0')) {
      res.status(400).json({ error: 'A valid search query is required' })
      return
    }
    if (typeof role !== 'string' || !CHAT_SEARCH_ROLES.includes(role as ChatSearchRole)
      || !Number.isSafeInteger(offset) || offset < 0) {
      res.status(400).json({ error: 'Invalid search role or offset' })
      return
    }

    try {
      chatSearchRepo ??= new ChatSearchRepo(db)
      res.json(chatSearchRepo.search({ userId: LOCAL_USER_ID, query, role: role as ChatSearchRole, offset }))
    } catch (error) {
      console.error('[HeadlessServer] Error searching chat messages:', error)
      res.status(500).json({ error: 'Failed to search chat messages' })
    }
  })

  app.get('/api/app/conversations/search/top-level-users', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      const rawQuery = (req.query.q as string) || ''
      const projectId = (req.query.projectId as string) || (req.query.project_id as string) || undefined
      const rawLimit = Number(req.query.limit ?? 20)
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 20, 1), 50)

      if (!userId) {
        res.status(400).json({ error: 'userId required' })
        return
      }
      if (!rawQuery.trim()) {
        res.status(400).json({ error: 'q required' })
        return
      }

      const results = searchTopLevelUserMessages(db, {
        userId,
        query: rawQuery,
        projectId,
        limit,
      })

      res.json(results)
    } catch (error) {
      console.error('[HeadlessServer] Error searching top-level app user messages:', error)
      res.status(500).json({ error: 'Failed to search top-level user messages' })
    }
  })

  app.get('/api/app/conversations/latest', (req, res) => {
    try {
      const userId = (req.query.userId as string) || (req.query.user_id as string) || ''
      if (!userId) {
        res.status(400).json({ error: 'userId required' })
        return
      }

      const latestConversation = db
        .prepare(
          `
          SELECT *
          FROM conversations
          WHERE user_id = ?
          ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, id DESC
          LIMIT 1
        `
        )
        .get(userId)

      res.json(latestConversation || null)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching latest app conversation:', error)
      res.status(500).json({ error: 'Failed to fetch latest conversation' })
    }
  })

  app.post('/api/app/conversations', (req, res) => {
    try {
      const { id, user_id, project_id, title, system_prompt, conversation_context, cwd } = req.body
      if (!user_id) {
        res.status(400).json({ error: 'user_id required' })
        return
      }

      ensureAppUserExists(db, statements, user_id)

      const conversationId = id || uuidv4()
      const now = new Date().toISOString()
      const project = project_id ? (statements.getProjectById.get(project_id) as any) : null
      const inheritedCwd = cwd !== undefined ? cwd : project?.cwd || null

      statements.upsertConversation.run(
        conversationId,
        project_id || null,
        user_id,
        title || null,
        'unknown',
        system_prompt || null,
        conversation_context || null,
        null,
        inheritedCwd || null,
        'local',
        now,
        now
      )

      if (project_id) {
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, project_id)
      }

      res.status(201).json(statements.getConversationById.get(conversationId))
    } catch (error) {
      console.error('[HeadlessServer] Error creating app conversation:', error)
      res.status(500).json({ error: 'Failed to create conversation' })
    }
  })

  app.patch('/api/app/conversations/:id', (req, res) => {
    try {
      const { id } = req.params
      const { title, system_prompt, conversation_context, research_note, cwd, additional_cwds, project_id, favorite } = req.body

      const existing = statements.getConversationById.get(id) as any
      if (!existing) {
        res.status(404).json({ error: 'Conversation not found' })
        return
      }

      const updates: string[] = []
      const values: any[] = []

      if (title !== undefined) {
        updates.push('title = ?')
        values.push(title)
      }
      if (system_prompt !== undefined) {
        updates.push('system_prompt = ?')
        values.push(system_prompt)
      }
      if (conversation_context !== undefined) {
        updates.push('conversation_context = ?')
        values.push(conversation_context)
      }
      if (research_note !== undefined) {
        updates.push('research_note = ?')
        values.push(research_note)
      }
      if (cwd !== undefined) {
        const normalizedCwd = typeof cwd === 'string' ? (cwd.trim() || null) : cwd || null
        updates.push('cwd = ?')
        values.push(normalizedCwd)
      }
      if (additional_cwds !== undefined) {
        // NULL / [] both mean "no extra roots"; store NULL so readers see one shape for empty.
        const roots = additional_cwds === null ? [] : additional_cwds
        if (!Array.isArray(roots) || roots.length > MAX_ADDITIONAL_CWDS || roots.some(root =>
          typeof root !== 'string' || !root.trim() || root.length > 4096 || root.includes('\0') || !(path.isAbsolute(root.trim()) || path.posix.isAbsolute(root.trim())))) {
          res.status(400).json({ error: `additional_cwds must be an array of at most ${MAX_ADDITIONAL_CWDS} absolute directory paths` })
          return
        }
        const normalizedRoots = [...new Set(roots.map((root: string) => root.trim()))]
        updates.push('additional_cwds = ?')
        values.push(normalizedRoots.length > 0 ? JSON.stringify(normalizedRoots) : null)
      }
      if (project_id !== undefined) {
        updates.push('project_id = ?')
        values.push(project_id)
      }
      if (favorite !== undefined) {
        const normalizedFavorite = favorite === true || favorite === 1 || favorite === '1' || favorite === 'true' ? 1 : 0
        updates.push('favorite = ?')
        values.push(normalizedFavorite)
      }

      if (updates.length === 0) {
        res.json(existing)
        return
      }

      updates.push('updated_at = CURRENT_TIMESTAMP')
      values.push(id)

      const sql = `UPDATE conversations SET ${updates.join(', ')} WHERE id = ?`
      db.prepare(sql).run(...values)

      res.json(statements.getConversationById.get(id))
    } catch (error) {
      console.error('[HeadlessServer] Error updating app conversation:', error)
      res.status(500).json({ error: 'Failed to update conversation' })
    }
  })

  app.patch('/api/app/conversations/:id/favorite', (req, res) => {
    try {
      const { id } = req.params
      const { favorite } = req.body || {}

      if (favorite === undefined) {
        res.status(400).json({ error: 'favorite required' })
        return
      }

      const existing = statements.getConversationById.get(id)
      if (!existing) {
        res.status(404).json({ error: 'Conversation not found' })
        return
      }

      const normalizedFavorite = favorite === true || favorite === 1 || favorite === '1' || favorite === 'true' ? 1 : 0
      statements.updateConversationFavorite.run(normalizedFavorite, id)

      res.json(statements.getConversationById.get(id))
    } catch (error) {
      console.error('[HeadlessServer] Error updating app conversation favorite:', error)
      res.status(500).json({ error: 'Failed to update favorite' })
    }
  })

  app.get('/api/app/conversations/:id', (req, res) => {
    try {
      const { id } = req.params
      const conversation = statements.getConversationById.get(id)
      if (!conversation) {
        res.status(404).json({ error: 'Conversation not found' })
        return
      }
      res.json(conversation)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app conversation:', error)
      res.status(500).json({ error: 'Failed to fetch conversation' })
    }
  })

  app.delete('/api/app/conversations/:id', (req, res) => {
    try {
      const { id } = req.params
      statements.deleteConversation.run(id)
      res.json({ success: true })
    } catch (error) {
      console.error('[HeadlessServer] Error deleting app conversation:', error)
      res.status(500).json({ error: 'Failed to delete conversation' })
    }
  })

  app.get('/api/app/conversations/:id/messages', (req, res) => {
    try {
      const { id } = req.params
      const messages = statements.getMessagesByConversationId.all(id)
      res.json(messages)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app conversation messages:', error)
      res.status(500).json({ error: 'Failed to fetch messages' })
    }
  })

  app.get('/api/app/conversations/:id/messages/top-level-users', (req, res) => {
    try {
      const { id } = req.params
      const topLevelUserMessages = statements.getTopLevelPreviewMessagesByConversationId.all(id)
      res.json(topLevelUserMessages)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app top-level user messages:', error)
      res.status(500).json({ error: 'Failed to fetch top-level user messages' })
    }
  })

  app.get('/api/app/conversations/:id/messages/tree', (req, res) => {
    try {
      const target = req.query.scope === 'branch' ? {
        tip: typeof req.query.tip === 'string' ? req.query.tip : undefined,
        lineage: typeof req.query.lineage === 'string' ? req.query.lineage : undefined,
      } : undefined
      const window = Number.parseInt(String(req.query.window ?? ''), 10)
      const payload = buildConversationMessagesTreePayload(db, statements, req.params.id, !target && req.query.includeTree !== 'false', target,
        { window: target && Number.isFinite(window) && window > 0 ? window : undefined })
      // The client keeps the last representation and revalidates with If-None-Match, so an
      // unchanged conversation answers 304 and moves no bodies. Gzip covers this finite read
      // only; SSE is untouched.
      res.setHeader('Cache-Control', 'private, no-cache')
      sendCompressedJson(req, res, payload)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app message tree:', error)
      res.status(500).json({ error: 'Failed to fetch message tree' })
    }
  })

  // Full bodies for rows a branch read shipped compacted (`body_omitted`), in branch order.
  app.get('/api/app/conversations/:id/messages/bodies', (req, res) => {
    try {
      const ids = [...new Set(String(req.query.ids ?? '').split(',').map(id => id.trim()).filter(Boolean))]
      if (ids.length === 0 || ids.length > MESSAGE_BODIES_MAX_IDS) {
        res.status(400).json({ error: `ids must name between 1 and ${MESSAGE_BODIES_MAX_IDS} messages` })
        return
      }
      const { messages } = buildConversationMessagesTreePayload(db, statements, req.params.id, false, undefined, { ids })
      res.setHeader('Cache-Control', 'private, no-cache')
      sendCompressedJson(req, res, { messages })
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app message bodies:', error)
      res.status(500).json({ error: 'Failed to fetch message bodies' })
    }
  })

  // Copy a conversation and its full message tree under new ids (sidebar "Copy conversation").
  app.post('/api/app/conversations/:id/clone', (req, res) => {
    try {
      res.status(201).json(cloneConversation(db, req.params.id))
    } catch (error) {
      if (error instanceof ConversationCloneError) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) })
        return
      }
      console.error('[HeadlessServer] Error cloning conversation:', error)
      res.status(500).json({ error: 'Failed to copy conversation' })
    }
  })

  app.post('/api/app/conversations/:id/messages/bulk', (req, res) => {
    try {
      const { id: conversationId } = req.params
      const { messages } = req.body as {
        messages: Array<{
          source_id?: string
          parent_source_id?: string | null
          role: 'user' | 'assistant' | 'system' | 'ex_agent' | 'tool'
          content: string
          thinking_block?: string
          model_name?: string
          tool_calls?: string | any[]
          tool_call_id?: string | null
          note?: string
          note_color?: string | null
          ex_agent_session_id?: string | null
          ex_agent_type?: string | null
          content_blocks?: any
          meta?: string | Record<string, unknown> | null
        }>
      }

      if (!Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: 'Messages array required' })
        return
      }

      const conversation = statements.getConversationById.get(conversationId) as any
      if (!conversation) {
        res.status(404).json({ error: 'Conversation not found' })
        return
      }

      const sourceRows = loadTransferSourceRows(db, messages.flatMap(msg => (msg.source_id != null ? [String(msg.source_id)] : [])))
      try {
        assertClaudeTransferable(messages, sourceRows)
      } catch (error) {
        const refusal = error as Error & { status?: number; code?: string }
        res.status(refusal.status ?? 409).json({ error: refusal.message, code: refusal.code })
        return
      }

      const createdMessages: any[] = []
      let lastMessageId: string | null = null
      const transferStartedAt = Date.now()
      const now = new Date(transferStartedAt).toISOString()
      const sourceIdToNewId = new Map<string, string>()
      const hasStructuredParents = messages.some(msg => msg.source_id != null || msg.parent_source_id !== undefined)

      messages.forEach((msg, index) => {
        const sourceKey = msg.source_id != null ? String(msg.source_id) : `__legacy_${index}`
        sourceIdToNewId.set(sourceKey, uuidv4())
      })

      const entries = messages.map((msg, index) => ({ msg, index }))
      const orderedEntries: typeof entries = []

      if (hasStructuredParents) {
        const entryBySourceKey = new Map(
          entries.map(entry => [
            entry.msg.source_id != null ? String(entry.msg.source_id) : `__legacy_${entry.index}`,
            entry,
          ])
        )
        const visitedEntries = new Set<string>()

        const visitEntry = (entry: (typeof entries)[number]) => {
          const sourceKey = entry.msg.source_id != null ? String(entry.msg.source_id) : `__legacy_${entry.index}`
          if (visitedEntries.has(sourceKey)) return

          const parentEntry =
            entry.msg.parent_source_id != null ? entryBySourceKey.get(String(entry.msg.parent_source_id)) : null
          if (parentEntry) visitEntry(parentEntry)

          visitedEntries.add(sourceKey)
          orderedEntries.push(entry)
        }

        entries.forEach(visitEntry)
      } else {
        orderedEntries.push(...entries)
      }

      const insertMessages = db.transaction(() => {
        for (const { msg, index } of orderedEntries) {
          const sourceKey = msg.source_id != null ? String(msg.source_id) : `__legacy_${index}`
          const messageId = sourceIdToNewId.get(sourceKey) || uuidv4()
          const parentId = hasStructuredParents
            ? msg.parent_source_id != null
              ? sourceIdToNewId.get(String(msg.parent_source_id)) || null
              : null
            : lastMessageId
          const meta = transferredMessageMeta(msg.meta, sourceKey, sourceRows.get(sourceKey)?.conversation_id ?? null, sourceIdToNewId)

          statements.upsertMessage.run(
            messageId,
            conversationId,
            parentId,
            '[]',
            msg.role,
            msg.content,
            msg.content,
            msg.thinking_block || null,
            msg.tool_calls
              ? typeof msg.tool_calls === 'string'
                ? msg.tool_calls
                : JSON.stringify(msg.tool_calls)
              : null,
            msg.tool_call_id || null,
            msg.model_name || 'unknown',
            msg.note || null,
            msg.note_color || null,
            msg.ex_agent_session_id || null,
            msg.ex_agent_type || null,
            msg.content_blocks
              ? typeof msg.content_blocks === 'string'
                ? msg.content_blocks
                : JSON.stringify(msg.content_blocks)
              : null,
            new Date(transferStartedAt + createdMessages.length).toISOString(),
            meta
          )

          createdMessages.push({
            id: messageId,
            conversation_id: conversationId,
            parent_id: parentId,
            children_ids: [],
            role: msg.role,
            content: msg.content,
            plain_text_content: msg.content,
            thinking_block: msg.thinking_block || null,
            tool_calls: msg.tool_calls || null,
            tool_call_id: msg.tool_call_id || null,
            model_name: msg.model_name || 'unknown',
            note: msg.note || null,
            note_color: msg.note_color || null,
            ex_agent_session_id: msg.ex_agent_session_id || null,
            ex_agent_type: msg.ex_agent_type || null,
            content_blocks: msg.content_blocks || null,
            meta,
            created_at: new Date(transferStartedAt + createdMessages.length).toISOString(),
          })

          lastMessageId = messageId
        }
      })

      insertMessages()

      if (!conversation.title && messages.length > 0) {
        const firstContent = messages[0].content
        const title = firstContent.slice(0, 100) + (firstContent.length > 100 ? '...' : '')
        statements.updateConversationTitle.run(title, conversationId)
      }

      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId)
      if (conversation?.project_id) {
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, conversation.project_id)
      }

      res.json({ messages: createdMessages })
    } catch (error) {
      console.error('[HeadlessServer] Error bulk inserting app messages:', error)
      res.status(500).json({ error: 'Failed to bulk insert messages' })
    }
  })

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  app.get('/api/app/messages', (req, res) => {
    try {
      const conversationId = req.query.conversation_id as string
      if (!conversationId) {
        res.status(400).json({ error: 'conversation_id query param is required' })
        return
      }

      const messages = statements.getMessagesByConversationId.all(conversationId)
      res.json(messages)
    } catch (error) {
      console.error('[HeadlessServer] Error listing app messages:', error)
      res.status(500).json({ error: 'Failed to list messages' })
    }
  })

  app.post('/api/app/messages', (req, res) => {
    try {
      const { conversation_id, parent_id, role, content, model_name, tool_calls, tool_call_id, content_blocks, meta } = req.body

      if (!conversation_id) {
        res.status(400).json({ error: 'conversation_id is required' })
        return
      }
      if (!role || !['user', 'assistant', 'tool', 'system'].includes(role)) {
        res.status(400).json({ error: 'role must be user, assistant, tool, or system' })
        return
      }

      const messageId = uuidv4()
      const now = new Date().toISOString()

      statements.upsertMessage.run(
        messageId,
        conversation_id,
        parent_id || null,
        JSON.stringify([]),
        role,
        content || '',
        content || '',
        null,
        JSON.stringify(tool_calls || null),
        tool_call_id || null,
        model_name || 'unknown',
        null,
        null,
        null,
        null,
        JSON.stringify(content_blocks || null),
        now,
        typeof meta === 'string' ? meta : meta ? JSON.stringify(meta) : null
      )

      if (parent_id) {
        const parent = statements.getMessageById.get(parent_id) as any
        if (parent) {
          const childrenIds = JSON.parse(parent.children_ids || '[]')
          if (!childrenIds.includes(messageId)) {
            childrenIds.push(messageId)
            db.prepare('UPDATE messages SET children_ids = ? WHERE id = ?').run(JSON.stringify(childrenIds), parent_id)
          }
        }
      }

      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversation_id)
      const conversation = statements.getConversationById.get(conversation_id) as any
      if (conversation?.project_id) {
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, conversation.project_id)
      }

      const message = statements.getMessageById.get(messageId)
      res.status(201).json(message)
    } catch (error) {
      console.error('[HeadlessServer] Error creating app message:', error)
      res.status(500).json({ error: 'Failed to create message' })
    }
  })

  app.get('/api/app/messages/:id', (req, res) => {
    try {
      const { id } = req.params
      const message = statements.getMessageById.get(id) as any
      if (!message) {
        res.status(404).json({ error: 'Message not found' })
        return
      }
      res.json(message)
    } catch (error) {
      console.error('[HeadlessServer] Error fetching app message:', error)
      res.status(500).json({ error: 'Failed to fetch message' })
    }
  })

  const updateMessageHandler = (req: any, res: any) => {
    try {
      const { id } = req.params
      const { content, note, note_color, content_blocks } = req.body

      const existing = statements.getMessageById.get(id) as any
      if (!existing) {
        res.status(404).json({ error: 'Message not found' })
        return
      }

      if ((content !== undefined || content_blocks !== undefined) && isClaudeTranscriptMessage(existing)) {
        res.status(409).json({ error: 'Claude owns this transcript. Create an edit branch instead of changing saved messages.' })
        return
      }
      let finalContent = content
      if (!finalContent && content_blocks) {
        const textBlocks = Array.isArray(content_blocks) ? content_blocks.filter((b: any) => b.type === 'text') : []
        finalContent = textBlocks.map((b: any) => b.text || b.content || '').join('\n')
      }

      const contentBlocksJson = content_blocks ? JSON.stringify(content_blocks) : null

      statements.updateMessage.run(
        finalContent ?? existing.content,
        note !== undefined ? note : existing.note,
        note_color !== undefined ? note_color : existing.note_color,
        contentBlocksJson ?? existing.content_blocks,
        id
      )

      res.json(statements.getMessageById.get(id))
    } catch (error) {
      console.error('[HeadlessServer] Error updating app message:', error)
      res.status(500).json({ error: 'Failed to update message' })
    }
  }

  app.patch('/api/app/messages/:id', updateMessageHandler)
  app.put('/api/app/messages/:id', updateMessageHandler)

  app.post('/api/app/messages/:id/branch', (req, res) => {
    try {
      const { id } = req.params
      const { content, role = 'user' } = req.body

      const parentMessage = statements.getMessageById.get(id) as any
      if (!parentMessage) {
        res.status(404).json({ error: 'Parent message not found' })
        return
      }

      const messageId = uuidv4()
      const now = new Date().toISOString()

      statements.upsertMessage.run(
        messageId,
        parentMessage.conversation_id,
        id,
        JSON.stringify([]),
        role,
        content || '',
        content || '',
        null,
        JSON.stringify(null),
        null,
        'unknown',
        null,
        null,
        null,
        null,
        JSON.stringify(null),
        now,
        null
      )

      const childrenIds = JSON.parse(parentMessage.children_ids || '[]')
      childrenIds.push(messageId)
      db.prepare('UPDATE messages SET children_ids = ? WHERE id = ?').run(JSON.stringify(childrenIds), id)

      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, parentMessage.conversation_id)
      const conversation = statements.getConversationById.get(parentMessage.conversation_id) as any
      if (conversation?.project_id) {
        db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, conversation.project_id)
      }

      res.status(201).json(statements.getMessageById.get(messageId))
    } catch (error) {
      console.error('[HeadlessServer] Error branching app message:', error)
      res.status(500).json({ error: 'Failed to branch message' })
    }
  })

  app.delete('/api/app/messages/:id', (req, res) => {
    try {
      const { id } = req.params
      deleteMessagesWithLineageRepair(db, planMessageDeletion(db, [id]))
      res.json({ success: true })
    } catch (error) {
      console.error('[HeadlessServer] Error deleting app message:', error)
      res.status((error as { status?: number }).status ?? 500).json({ error: error instanceof Error ? error.message : 'Failed to delete message', code: (error as { code?: string }).code })
    }
  })

  app.post('/api/app/messages/deleteMany', (req, res) => {
    try {
      const { ids } = req.body || {}
      if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string')) {
        res.status(400).json({ error: 'ids must be a non-empty array of message IDs' })
        return
      }

      const planned = planMessageDeletion(db, ids)
      // A dry run lets Move check the source delete before it copies anything.
      if (req.body?.dryRun === true) {
        assertMessagesNotInActiveRun(db, planned)
        res.json({ planned })
        return
      }
      deleteMessagesWithLineageRepair(db, planned)
      res.json({ deleted: ids.length })
    } catch (error) {
      console.error('[HeadlessServer] Error bulk deleting app messages:', error)
      res.status((error as { status?: number }).status ?? 500).json({ error: error instanceof Error ? error.message : 'Failed to bulk delete messages', code: (error as { code?: string }).code })
    }
  })
}
