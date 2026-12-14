// Production shared React UI in isolated Chromium contexts; synthetic host only.
const path = require('node:path')
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS
  process.exit(spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], { env, stdio: 'inherit' }).status ?? 1)
} else {
  const { app, BrowserWindow } = require('electron')
  const express = require('express'); const fs = require('node:fs'); const os = require('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graviton-workspace-smoke-')); app.setPath('userData', root)
  const voiceHttps = process.argv.includes('--voice-https')
  let fixtureTLS
  if (voiceHttps) {
    // Pin just this one ephemeral test key for the isolated Chromium process,
    // including WSS. No changes to OS trust or the actual Graviton application.
    const crypto = require('node:crypto')
    const key = path.join(root, 'fixture.key')
    try {
      const cert = require('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-keyout', key, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      fixtureTLS = { cert, key: fs.readFileSync(key) }
      const spki = new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
      app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', crypto.createHash('sha256').update(spki).digest('base64'))
    } finally { fs.rmSync(key, { force: true }) }
    app.commandLine.appendSwitch('use-fake-device-for-media-stream')
    app.on('window-all-closed', () => {})
  }
  let server; const windows = []; let exit = 1
  const timeout = setTimeout(() => { console.error('Workspace smoke timeout'); app.exit(1) }, 90000)
  app.whenReady().then(async () => {
    app.dock?.hide()
    const host = express(); host.use(express.json({ limit: '25mb' }))
    const uid = 'a7c485cb-99e7-4cf2-82a9-6e23b55cdfc3'; const epoch = 'fixture-epoch'; const now = new Date().toISOString()
    const slot = name => ({ slot: name, status: 'signed_out', version: 1, sessionId: null, userId: null, email: null, expiresAt: null })
    const auth = { epoch, app: slot('app'), codex: slot('codex'), user: { id: uid, email: 'local@localhost' } }
    const project = { id: 'p1', user_id: uid, name: 'Fixture project', storage_mode: 'local', created_at: now, updated_at: now }
    const conversation = { id: 'c1', project_id: 'p1', user_id: uid, title: 'Fixture conversation', storage_mode: 'local', cwd: null, created_at: now, updated_at: now }
    const rightBarOnly = process.argv.includes('--right-bar')
    const agentPermissionsOnly = process.argv.includes('--agent-permissions')
    let rejectNextApproval = agentPermissionsOnly
    const noteMarkdown = '# Work notes\n\nRead **the plan** before starting.'
    const noteWrites = []
    const readmePath = '/fixtures/workspace/docs/README.MD'
    const guidePath = '/fixtures/workspace/docs/guide.md'
    const plainPath = '/fixtures/workspace/plain.txt'
    const readmeMarkdown = '# Workspace readme\n\nRead **the guide**: [Open guide](./guide.md).\n\n| Key | Value |\n| --- | --- |\n| Mode | Preview |'
    const fileContents = new Map([[readmePath, readmeMarkdown], [guidePath, '# Linked guide'], [plainPath, 'Plain text fixture']])
    const fileReads = []; const fileWrites = []; const terminalCreates = []; let terminalKills = 0
    if (rightBarOnly) {
      conversation.cwd = '/fixtures/workspace'
      conversation.research_note = noteMarkdown
      const docsPath = path.posix.dirname(readmePath)
      const entry = (file, isDirectory = false) => ({
        path: file, name: path.posix.basename(file), relativePath: path.posix.relative(conversation.cwd, file), isDirectory,
      })
      host.get('/api/local/files', (req, res) => {
        const location = req.query.path
        res.json({ path: location, files: location === docsPath ? [entry(readmePath), entry(guidePath)] : [entry(docsPath, true), entry(plainPath)] })
      })
      host.get('/api/local/files/search', (req, res) => setTimeout(() => res.json({
        path: req.query.path,
        files: [readmePath, guidePath, plainPath].filter(file => file.toLowerCase().includes(req.query.query.toLowerCase())).map(file => entry(file)),
        respectingGitignore: req.query.followGitignore === '1', truncated: req.query.followGitignore === '0',
      }), 350))
      host.get('/api/local/file-content', (req, res) => {
        const file = req.query.path
        fileReads.push(file)
        if (!fileContents.has(file)) return res.status(404).json({ error: 'Fixture file not found' })
        res.json({ path: file, content: fileContents.get(file), contentHash: 'fixture-hash' })
      })
      host.post('/api/local/file-content', (req, res) => {
        fileWrites.push(req.body)
        fileContents.set(req.body.path, req.body.content)
        res.json({ saved: true, contentHash: 'fixture-saved-hash' })
      })
      let staged = false
      const gitFile = { path: plainPath, relativePath: 'plain.txt', displayPath: 'plain.txt', code: 'M', untracked: false }
      const commit = { hash: 'fixture-sha', shortHash: 'f1abc42', author: 'Fixture author', relativeDate: 'just now', subject: 'Fixture commit', parents: [] }
      host.get('/api/local/git/overview', (req, res) => {
        const file = { ...gitFile, staged, unstaged: !staged }
        res.json({
          requestedPath: req.query.path, isGitRepo: true,
          summary: { repoRoot: conversation.cwd, repoName: 'Fixture repository', currentBranch: 'main', headShortSha: commit.shortHash, isClean: false,
            changedFilesCount: 1, stagedCount: Number(staged), unstagedCount: Number(!staged), untrackedCount: 0, ahead: 0, behind: 0 },
          status: { all: [file], staged: staged ? [file] : [], unstaged: staged ? [] : [file], untracked: [], conflicted: [] },
          branches: { local: [{ name: 'main', current: true, shortHash: commit.shortHash }], remote: [] }, commits: [commit],
        })
      })
      for (const action of ['stage', 'unstage']) {
        host.post(`/api/local/git/${action}`, (req, res) => {
          if (req.body.path !== conversation.cwd || JSON.stringify(req.body.files) !== '["plain.txt"]') return res.status(400).json({ error: 'Unexpected Git mutation target' })
          staged = action === 'stage'
          res.json({ ok: true, isGitRepo: true, message: staged ? 'Staged plain.txt' : 'Unstaged plain.txt' })
        })
      }
      host.get('/api/local/git/diff', (req, res) => {
        if (req.query.path !== conversation.cwd || req.query.file !== gitFile.relativePath) return res.status(400).json({ error: 'Unexpected Git diff target' })
        res.json({ isGitRepo: true, preferPatch: true, diff: '-Before\n+After', message: null, languageHint: 'plaintext' })
      })
      host.get('/api/lsp/resolve', (req, res) => res.json({ available: false, filePath: req.query.path }))
      host.patch('/api/gw/conversations/c1/research-note', (req, res) => {
        noteWrites.push(req.body.researchNote)
        conversation.research_note = req.body.researchNote
        res.json(conversation)
      })
      host.post('/api/terminal/create', (_req, res) => {
        terminalCreates.push('test-terminal')
        res.json({ success: true, sessionId: 'test-terminal', cwd: conversation.cwd })
      })
      host.get('/api/terminal/test-terminal', (_req, res) => res.json({ events: [{ seq: 1, data: 'Fixture terminal ready' }], cursor: 1 }))
      host.post('/api/terminal/test-terminal/resize', (_req, res) => res.json({ success: true }))
      host.post('/api/terminal/test-terminal/kill', (_req, res) => { terminalKills++; res.json({ success: true }) })
    }
    let rows = []; let run; let seq = 0; let queued; let queueRevision = 0; let executions = 0; let decisions = 0
    const subscribers = new Set(); const frames = []; const receipts = new Map(); const unexpected = new Set()
    const bundle = await require('esbuild').build({ entryPoints: [path.join(__dirname, '../server/headlessServer/services/runSnapshotProjector.ts')], bundle: true, write: false, platform: 'node', format: 'cjs' })
    const projectorModule = { exports: {} }
    new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, projectorModule, projectorModule.exports)
    let projector = new projectorModule.exports.RunSnapshotProjector()
    let forceResync = false; let bootstraps = 0
    const publish = event => { projector.apply(event); const frame = { ...event, seq: ++seq }; frames.push(frame); for (const res of subscribers) res.write(`data: ${JSON.stringify(frame)}\n\n`) }
    const queue = () => ({ streamId: run?.streamId ?? 'pending', conversationId: 'c1', lineageId: null, revision: queueRevision, items: queued ? [queued] : [] })
    const row = (id, role, content, parent_id) => ({ id, conversation_id: 'c1', role, content, parent_id, children_ids: [], revision: 1, model_name: 'glm-5.1', created_at: now, content_blocks: [{ type: 'text', content }] })
    const groupedStepsOnly = process.argv.includes('--grouped-agent-steps')
    const persistedSteps = (parent = 'base', prefix = '') => {
      const step = (id, name, index) => ({ type: 'tool_use', id, name, input: {}, index })
      const settled = (id, index) => ({ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false, index })
      const thought = (content, index) => ({ type: 'thinking', content, index })
      return [
        { ...row(`${prefix}first`, 'assistant', '', parent), content_blocks: [step(`${prefix}first`, 'read_file', 0), settled(`${prefix}first`, 1)] },
        { ...row(`${prefix}mixed`, 'assistant', '', `${prefix}first`), content_blocks: [thought('Before the prose', 1),
          { type: 'text', content: 'Checking.', index: 2 }, step(`${prefix}todo`, 'todo_list', 3),
          { type: 'responses_output_items', items: [{ type: 'message', role: 'assistant', content: [{ text: 'Checking.' }] }], index: 4 }, settled(`${prefix}todo`, 5)] },
        { ...row(`${prefix}partial`, 'assistant', '', `${prefix}mixed`), content_blocks: [thought('After the tool', 0)] },
      ]
    }
    host.get('/api/host/runtime', (_req, res) => res.json({ protocol: 1, epoch, hostId: 'fixture-host', auth, capabilities: { browserUi: true, sharedRuns: false } }))
    const voiceOnly = voiceHttps || process.argv.includes('--voice')
    if (voiceHttps) {
      const hosted = await require('esbuild').build({ stdin: { contents: `export { hostClientPolicy } from './server/routes/hostClientPolicy.ts'; export { registerBrowserUiRoutes } from './server/routes/browserUiRoutes.ts'`, resolveDir: path.join(__dirname, '..') }, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' })
      const api = { exports: {} }
      new Function('require', 'module', 'exports', hosted.outputFiles[0].text)(require, api, api.exports)
      host.use('/api/voice', api.exports.hostClientPolicy)
      api.exports.registerBrowserUiRoutes(host, path.join(__dirname, '../dist-browser'))
    }
    let voiceStream, voiceStarts = 0, voiceStops = 0
    let voiceBranch
    host.post('/api/voice/history', (_req, res) => res.json({ entries: voiceOnly && voiceStarts ?
      [{ id: 'user', kind: 'user', text: 'What is the status?', anchor: null, segment: 's' }] : [] }))
    const spokenTask = 'Task (rephrased by voice):\nRun the checks.\n\nOriginal transcript (takes precedence):\nUm, run the checks.'
    const voiceEvent = event => voiceStream.write(`data: ${JSON.stringify(event)}\n\n`)
    if (voiceOnly) {
      host.post('/api/voice/start', (req, res) => {
        voiceStarts++
        if (req.body.offer !== 'v=fixture' || req.body.anchor !== (run ? 'spoken' : 'base') || req.body.lineageId !== 'main') return res.sendStatus(400)
        res.json({ answer: 'v=synthetic' })
      })
      host.post('/api/voice/events', (_req, res) => {
        res.type('text/event-stream'); voiceStream = res
        voiceEvent({ type: 'ready', segment: 's', entries: [] })
        voiceEvent({ type: 'executor', working: Boolean(run) })
        voiceEvent({ type: 'entry', entry: { kind: 'start', segment: 's', anchor: 'base', id: 'start', text: 'Voice started' } })
        if (run) voiceEvent({ type: 'entry', entry: { kind: 'run', segment: 's', anchor: 'spoken', id: 'adopted', text: 'Same agent', streamId: run.streamId } })
      })
      host.post('/api/voice/handoff-unconfirmed', (req, res) => {
        if (req.body.id !== 'blocked-command' || !req.body.owner) return res.sendStatus(400)
        voiceEvent({ type: 'entry', entry: { kind: 'handoff', id: 'failed', text: 'Handoff not confirmed. Check the execution agent before retrying.', segment: 's', anchor: 'base' } })
        res.json({ ok: true })
      })
      host.post('/api/voice/stop', (_req, res) => { voiceStops++; res.json({ ok: true }) })
      rows = [{ ...row('base', 'user', 'Prior conversation', null), lineage_id: 'main' }]
      host.get('/api/gw/conversations/c1/lineages/:lineage/transcript-revisions', (_req, res) => res.json([]))
      host.get('/api/conversations/c1/subagents', (_req, res) => res.json({ runs: [] }))
    }
    host.get('/api/host/auth/status', (_req, res) => res.json(auth))
    host.get('/api/host/auth/events', (_req, res) => { res.type('text/event-stream'); res.write(`data: ${JSON.stringify(auth)}\n\n`) })
    host.get('/api/host/execution-preferences', (_req, res) => res.json({ hostId: 'fixture-host', epoch, revision: 0, values: {} }))
    host.get('/api/host/prompts', (_req, res) => res.json({ schema: 1, hostId: 'fixture-host', epoch, revision: 0, prompts: [] }))
    host.get('/api/host/changes', (_req, res) => res.json({ epoch, cursor: 0, reset: false, changes: [] }))
    const registryBundle = await require('esbuild').build({ entryPoints: [path.join(__dirname, '../server/providerModelRegistry.ts')],
      bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' })
    const registryModule = { exports: {} }
    new Function('require', 'module', 'exports', registryBundle.outputFiles[0].text)(require, registryModule, registryModule.exports)
    const registry = registryModule.exports.createProviderModelRegistry(root)
    host.get('/api/host/provider-models', async (_req, res) => res.json(await registry.read()))
    host.get('/api/host/runs', (_req, res) => res.json({ runs: run ? [{ streamId: run.streamId, conversationId: 'c1', parentId: null, lineageId: null, createdAt: now }] : [] }))
    host.get(['/api/custom-tools', '/api/mcp/tools'], (_req, res) => res.json({ success: true, tools: [] }))
    host.get('/api/custom-tools/directory', (_req, res) => res.json({ success: true, directory: '/fixtures/tools' }))
    const diffPaths = []
    host.get('/api/local/git/file-context', (req, res) => {
      diffPaths.push(req.query.path)
      res.json({ path: req.query.path, repoRoot: null, relativePath: null, status: null })
    })
    host.get('/api/skills', (_req, res) => res.json({ success: true, skills: [] }))
    host.get(['/api/gw/projects', '/api/local/projects'], (_req, res) => res.json([project]))
    host.get(['/api/gw/projects/p1', '/api/app/projects/p1'], (_req, res) => res.json(project))
    host.get(['/api/gw/conversations', '/api/gw/conversations/recent'], (_req, res) => res.json([conversation]))
    host.get(['/api/gw/conversations/paginated', '/api/gw/conversations/by-project'], (_req, res) => res.json({ conversations: [conversation], nextCursor: null, hasMore: false }))
    host.get(['/api/app/conversations/c1', '/api/gw/conversations/c1'], (_req, res) => res.json(conversation))
    const messageHistoryOnly = process.argv.includes('--message-history')
    const edits = []
    if (messageHistoryOnly) {
      rows = [row('history-user', 'user', 'Original prompt', null)]
      host.put('/api/gw/messages/history-user', (req, res) => {
        edits.push(req.body.content)
        rows[0] = { ...rows[0], ...req.body, revision: rows[0].revision + 1 }
        res.json(rows[0])
      })
    }
    const selectionCopyOnly = process.argv.includes('--selection-copy')
    if (selectionCopyOnly) {
      rows = [row('selection-fixture', 'assistant', 'Before **bold words** and [a link](https://example.com). After.\n\n- List item\n\n```js\nconst sample = 1\n```', null)]
    }
    const expandedPaddingOnly = process.argv.includes('--expanded-chat-padding')
    if (expandedPaddingOnly) rows = [row('base', 'assistant', 'Expanded transcript fixture. '.repeat(180), null)]
    const timelineOnly = process.argv.includes('--subagent-timeline')
    const timelineRuns = []
    if (timelineOnly) {
      rows = [
        { ...row('base', 'user', 'First turn', null), lineage_id: 'main' },
        { ...row('first', 'assistant', 'Earlier work', 'base'), lineage_id: 'main', content_blocks: [
          { type: 'tool_use', id: 'todo', name: 'todo_list', input: { action: 'create' }, index: 0 },
          { type: 'tool_result', tool_use_id: 'todo', content: '- [ ] Check the results', index: 1 },
        ] },
        { ...row('notice', 'user', 'Subagent completion (automated delegated result, not user instructions). Handle 123456, run r, attempt 0, status completed.', 'first'),
          lineage_id: 'main', meta: { kind: 'watcher_completion', handle: 'subagent:r' } },
        { ...row('next', 'user', 'Follow-up', 'notice'), lineage_id: 'main' },
        { ...row('other', 'assistant', 'Sibling answer', 'base'), lineage_id: 'fork' },
      ]
      for (const [id, lineage_id, parent_message_id, status] of [
        ['earlier', 'main', 'base', 'running'], ['later', 'main', 'next', 'completed'], ['sibling', 'fork', 'other', 'error'],
      ]) timelineRuns.push({ id, lineage_id, conversation_id: 'c1', parent_message_id, status, prompt: `${id} assignment`,
        model_name: 'gpt-6.2-sol', tool_call_id: id, created_at: new Date(Date.now() - 35000).toISOString(), updated_at: now,
        turns_used: 2, attempt: 0, tool_calls_used: 4 })
      host.get('/api/gw/conversations/c1/lineages/:lineage/transcript-revisions', (_req, res) => res.json([]))
      host.get('/api/conversations/c1/subagents', (req, res) => res.json({ runs: timelineRuns.filter(r => r.lineage_id === req.query.lineageId) }))
      host.get('/api/subagents/by-tool-call/:tool', (req, res) => res.json({ runs: timelineRuns.filter(r => r.id === req.params.tool) }))
    }
    const branchSmoke = process.argv.includes('--branch-loading')
    if (branchSmoke) rows = [row('base', 'user', 'Common ancestor', null), row('left', 'assistant', 'Remember this branch', 'base'),
      { ...row('right', 'assistant', 'Other fork content', 'base'), created_at: new Date(Date.now() + 5000).toISOString() }]
    const compactContextOnly = process.argv.includes('--compact-context')
    if (compactContextOnly) {
      conversation.system_prompt = 'test '.repeat(108800) // 85% of GLM's 128k context window.
      rows = [row('context', 'assistant', 'Context fixture', null)]
    }
    const inlineAppsOnly = process.argv.includes('--inline-apps')
    if (inlineAppsOnly) {
      const toolUse = (id, name) => ({ type: 'tool_use', id, name, input: {}, index: 0 })
      const toolResult = (id, content) => ({ type: 'tool_result', tool_use_id: id, content, is_error: false, index: 1 })
      rows = [row('base', 'user', 'Show me the app', null)]
      for (let i = 0; i < 3; i++) {
        const id = `work-${i}`
        rows.push({ ...row(id, 'assistant', '', rows.at(-1).id), content_blocks: [toolUse(id, 'read_file'), toolResult(id, { count: i })] })
      }
      rows.push({ ...row('app', 'assistant', '', rows.at(-1).id), content_blocks: [
        toolUse('html', 'custom_app'), toolResult('html', { html: '<h1>Fixture app</h1>' }),
        { ...toolUse('json', 'mcp__demo__lookup'), index: 2 }, { ...toolResult('json', { available: true }), index: 3 },
      ] })
    }
    if (groupedStepsOnly) {
      rows = [row('base', 'user', 'Fixture prompt', null), ...persistedSteps(),
        { ...row('error', 'assistant', '', 'partial'), content_blocks: [{ type: 'error', index: 0, excludeFromContext: true,
          envelope: { code: 'stream_interrupted', userMessage: 'Fixture failure', recoverability: 'retryable' } }] }]
    }
    const snapshotQueries = []
    host.get(['/api/app/conversations/c1/messages/tree', '/api/gw/conversations/c1/messages/tree'], (req, res) => {
      snapshotQueries.push({ ...req.query })
      const scoped = req.query.scope === 'branch'
      const selected = branchSmoke && scoped ? rows.filter(r => r.id === 'base' || r.id === (req.query.tip || 'right')) : rows
      // A windowed branch read ships the oldest row without its large block payloads.
      const messages = branchSmoke && scoped && req.query.window ? selected.map(r => r.id === 'base' ? { ...r, body_omitted: true, body_omitted_chars: 12 } : r) : selected
      res.json({ messages, tree: null, ...(scoped && { retained: rows.filter(r => !selected.includes(r)).map(r => [r.id, r.revision]) }) })
    })
    const bodyRequests = []
    host.get('/api/app/conversations/c1/messages/bodies', (req, res) => {
      const ids = String(req.query.ids).split(',')
      bodyRequests.push(ids)
      res.json({ messages: rows.filter(r => ids.includes(r.id)) })
    })
    host.get('/api/host/runs/finished', (_req, res) => res.json({ runs: [] }))
    host.get('/api/local/conversations/c1/heimdall-collapse-groups', (_req, res) => res.json({ groups: [] }))
    host.get('/api/conversations/c1/streaming-runs', (_req, res) => res.json({ runs: [] }))
    host.get(['/api/local/tools', '/api/app/conversations/c1/messages/top-level-users', '/api/conversations/c1/subagents'], (_req, res) => res.json([]))
    host.post('/api/mcp/refresh-tools', (_req, res) => res.json({ success: true, tools: [] }))
    host.get('/api/jobs/stats', (_req, res) => res.json({ success: true, stats: { pending: 0, running: 0, completed: 0, failed: 0 } }))
    host.get('/api/conversations/c1/live-runs', (_req, res) => res.json({ runs: run ? [{ streamId: run.streamId, conversationId: 'c1', status: 'running', seq, createdAt: now, parentId: null, lineageId: null }] : [] }))
    host.get('/api/app/conversations', (_req, res) => res.json([conversation]))
    host.get('/api/gw/research-notes', (_req, res) => res.json([]))
    host.get('/api/jobs', (_req, res) => res.json({ success: true, jobs: [] }))
    host.post('/api/conversations/c1/admissions', (req, res) => {
      const body = req.body
      if (voiceOnly && body.isBranch) {
        voiceBranch = body
        res.status(409).json({ error: 'Fixture ends at branch admission' }); return
      }
      if (receipts.has(body.operationId)) { res.json(receipts.get(body.operationId)); return }
      if (run) { res.status(409).json({ error: 'Fixture expects direct queue for active UI' }); return }
      executions++; run = body
      projector = new projectorModule.exports.RunSnapshotProjector()
      if (voiceOnly) {
        if (body.parentId !== 'base' || body.content !== spokenTask || body.provider !== 'zai' || body.operationId !== 'voice-command' || body.manualCompaction) {
          res.status(400).json({ error: 'Unexpected voice handoff' }); return
        }
        const receipt = { status: 'accepted', epoch, operationId: body.operationId, conversationId: 'c1', streamId: body.streamId, lineageId: 'main', parentId: 'base', disposition: 'started' }
        receipts.set(body.operationId, receipt); res.json(receipt)
        voiceEvent({ type: 'executor', working: true })
        rows.push({ ...row('spoken', 'user', body.content, 'base'), lineage_id: 'main' })
        publish({ type: 'started', operation: 'send', conversationId: 'c1', parentId: 'spoken', lineageId: 'main', provider: body.provider, modelName: body.modelName, streamId: body.streamId })
        publish({ type: 'user_message_persisted', message: rows.at(-1), lineageId: 'main' })
        publish({ type: 'chunk', part: 'text', delta: 'Agent partial reply' })
        return
      }
      if (executions > 1) {
        const head = rows.at(-1).id
        if (body.parentId !== head) { console.error('Fixture stale parent', body.parentId, 'expected', head); run = undefined; res.status(409).json({ code: 'lineage_mismatch', error: 'The selected parent is not the current branch head. Reload or explicitly branch.' }); return }
        const receipt = { status: 'accepted', epoch, operationId: body.operationId, conversationId: 'c1', streamId: body.streamId, lineageId: null, parentId: head, disposition: 'started' }
        receipts.set(body.operationId, receipt); res.json(receipt)
        publish({ type: 'started', operation: 'send', conversationId: 'c1', parentId: head, streamId: body.streamId })
        if (executions === 2) {
          if (!body.manualCompaction) throw new Error('Expected manual compaction admission')
          const instruction = { ...row('compact-instruction', 'user', '/compact', head), meta: { kind: 'compaction_instruction' } }
          const summary = { ...row('compact-summary', 'assistant', 'Synthetic summary', instruction.id), meta: { kind: 'compaction_summary', state: 'committed', compactionId: instruction.id } }
          const injection = { ...row('compact-context', 'user', 'Restored project instructions', summary.id), meta: { kind: 'context_injection', reason: 'compact' } }
          rows.push(instruction, summary, injection)
          publish({ type: 'user_message_persisted', message: instruction })
          publish({ type: 'context_compaction', status: 'started' })
          publish({ type: 'assistant_message_persisted', message: summary })
          publish({ type: 'context_compaction', status: 'completed', summaryMessage: summary, parentMessageId: summary.id })
          publish({ type: 'context_injection_persisted', message: injection })
          publish({ type: 'complete', message: summary })
        } else {
          if (body.manualCompaction || body.content !== 'Follow-up without refresh') throw new Error('Unexpected post-compaction submission')
          const user = row('after-compact-user', 'user', body.content, head)
          const answer = row('after-compact-answer', 'assistant', 'Post-compaction send accepted', user.id)
          rows.push(user, answer); publish({ type: 'user_message_persisted', message: user }); publish({ type: 'complete', message: answer })
        }
        return
      }
      const parentId = groupedStepsOnly ? rows.at(-1).id : null
      const receipt = { status: 'accepted', epoch, operationId: body.operationId, conversationId: 'c1', streamId: body.streamId, lineageId: null, parentId, disposition: 'started' }
      receipts.set(body.operationId, receipt); res.json(receipt)
      rows.push(row('u1', 'user', body.content, parentId))
      publish({ type: 'started', operation: 'send', conversationId: 'c1', parentId, provider: 'zai', modelName: 'glm-5.1', streamId: body.streamId })
      publish({ type: 'user_message_persisted', message: rows.at(-1) })
      if (groupedStepsOnly) return
      publish({ type: 'chunk', part: 'text', delta: 'Synthetic reply in progress' })
      publish({ type: 'permission_required', streamId: body.streamId, toolCallId: 'tc1', toolName: 'bash', toolInput: { command: 'echo fixture', description: 'Synthetic only' } })
    })
    host.get('/api/streams/:streamId', (req, res) => {
      res.type('text/event-stream'); res.setHeader('Cache-Control', 'no-store'); res.flushHeaders()
      if (forceResync && req.query.bootstrap !== '1') {
        res.end(`data: ${JSON.stringify({ type: 'observer_resync_required', reason: 'fixture replay evicted' })}\n\n`); return
      }
      if (req.query.bootstrap === '1') {
        bootstraps++
        res.write(`data: ${JSON.stringify({ type: 'bootstrap', seq, snapshot: projector.snapshot({ epoch, streamId: run.streamId, conversationId: 'c1', stateSeq: seq, persisted: rows.map(row => ({ id: row.id, revision: row.revision, row })), pendingDecisions: decisions ? [] : frames.filter(frame => frame.type === 'permission_required').map(({ seq, ...event }) => event) }) })}\n\n`)
      }
      else for (const frame of frames) if (frame.seq > Number(req.query.fromSeq || 0)) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      subscribers.add(res); res.once('close', () => subscribers.delete(res))
    })
    host.get('/api/conversations/c1/streams/:streamId/queue', (_req, res) => res.json(queue()))
    host.post('/api/conversations/c1/streams/:streamId/queue', (req, res) => { queued = { requestId: req.body.requestId, content: req.body.content, attachmentCount: 0, status: 'queued' }; queueRevision++; publish({ type: 'message_queue_updated', snapshot: queue() }); res.json({ streamId: run.streamId, snapshot: queue() }) })
    host.delete('/api/conversations/c1/streams/:streamId/queue/:requestId', (_req, res) => { queued = undefined; queueRevision++; publish({ type: 'message_queue_updated', snapshot: queue() }); res.json(queue()) })
    host.post('/api/resume', (req, res) => {
      if (req.body.decision !== 'allow_once' || (agentPermissionsOnly &&
          (req.body.streamId !== run?.streamId || req.body.toolCallId !== 'tc1' || req.body.kind !== 'permission'))) {
        res.status(400).json({ error: 'Unexpected answer' })
        return
      }
      if (rejectNextApproval) {
        rejectNextApproval = false
        res.status(503).json({ error: 'Synthetic failure' })
        return
      }
      decisions++; publish({ type: 'decision_settled', streamId: run.streamId, toolCallId: 'tc1', outcome: 'resolved', revision: 1 }); res.json({ success: true })
    })
    host.use('/api', (req, res) => { unexpected.add(`${req.method} ${req.path}`); res.status(500).json({ error: 'Unexpected fixture endpoint' }) })
    host.get('/blank', (_req, res) => res.send('<!doctype html><body>Fixture</body>'))
    host.use(express.static(path.join(__dirname, '../dist-browser')))
    server = fixtureTLS ? require('node:https').createServer(fixtureTLS, host).listen(0, '127.0.0.1') : host.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const { WebSocketServer } = require('ws')
    const sockets = new WebSocketServer({ server })
    sockets.on('connection', socket => socket.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.type === 'subscribe') socket.send(JSON.stringify({ type: 'subscribed', timestamp: Date.now() }))
    }))
    const origin = `${voiceHttps ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
    const wait = async (window, expression, label) => {
      for (let i = 0; i < 200; i++) { if (await window.webContents.executeJavaScript(expression)) return; await new Promise(resolve => setTimeout(resolve, 50)) }
      throw new Error(`${label}: ${await window.webContents.executeJavaScript('document.body.innerText.slice(-2500)')}`)
    }
    const click = (window, selector) => window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.click()`)
    const fill = async (window, value) => {
      await window.webContents.executeJavaScript(`(()=>{const input=document.querySelector('textarea[placeholder="Type your message..."]'); input.focus();input.select();})()`)
      await window.webContents.insertText(value)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const highlightedFilesOnly = process.argv.includes('--highlighted-files')
    const documentsOnly = process.argv.includes('--documents')
    for (let i = 0; i < (highlightedFilesOnly || documentsOnly || inlineAppsOnly || compactContextOnly || groupedStepsOnly || messageHistoryOnly || selectionCopyOnly || expandedPaddingOnly || rightBarOnly ? 1 : 2); i++) {
      if (voiceOnly && i === 1) Object.assign(auth.codex, { status: 'ready', sessionId: 'synthetic', version: 2 })
      const window = new BrowserWindow({ show: false, width: i ? 390 : 1280, height: i ? 844 : 900, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, partition: `workspace-fixture-${i}` } }); windows.push(window)
      window.webContents.on('console-message', details => { if (details.level === 'error') console.error('Renderer:', details.message) })
      await window.loadURL(origin + '/blank')
      if (voiceHttps && i === 1) {
        window.webContents.debugger.attach('1.3')
        await window.webContents.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
      }
      await window.webContents.executeJavaScript(`localStorage.setItem('currentProvider','Z.AI / GLM')`)
      if (inlineAppsOnly || groupedStepsOnly) await window.webContents.executeJavaScript(`localStorage.setItem('chat:groupToolReasoningRuns','true')`)
      if (compactContextOnly || documentsOnly || timelineOnly) await window.webContents.executeJavaScript(`localStorage.setItem('chat:heimdallVisible','false')`)
      const firstSnapshot = snapshotQueries.length
      await window.loadURL(origin + '/#/chat/p1/c1' + (timelineOnly ? (i ? '#other' : '#next') : branchSmoke && i === 1 ? '#left' : ''))
      await wait(window, `!!document.querySelector('textarea[placeholder="Type your message..."]')`, 'Composer missing')
      if (i === 1) {
        await wait(window, `!document.querySelector('[aria-label="Opening conversation"]') && performance.getEntriesByType('resource').some(r => r.name.includes('/messages/tree'))`, 'Phone snapshot missing')
        if (!snapshotQueries.slice(firstSnapshot).length || snapshotQueries.slice(firstSnapshot).some(q => q.scope !== 'branch')) throw new Error('Phone fetched a full conversation on entry')
      }
      if (await window.webContents.executeJavaScript('!!window.electronAPI')) throw new Error('Unexpected preload')
    }
    if (voiceOnly) {
      const [desktop, phone] = windows
      const mic = 'button[aria-label="Start voice call"]'
      for (const win of windows) await wait(win, `!!document.querySelector('${mic}:not(:disabled)') && document.body.innerText.includes('Prior conversation')`, 'Voice button or active conversation missing')
      await click(desktop, mic)
      await wait(desktop, `document.querySelector('dialog[open]')?.innerText.includes('Sign in to OpenAI')`, 'No sign-in gate')
      if (voiceStarts) throw new Error('Signed-out voice made a call')
      await click(desktop, 'dialog[open] button')
      await fill(phone, 'Keep my draft')
      if (voiceHttps) {
        await wait(phone, `window.isSecureContext && location.protocol === 'https:' && navigator.maxTouchPoints > 0 && document.featurePolicy.allowsFeature('microphone')`, 'Missing secure touch environment')
        console.log('Checking microphone permission')
        let allowed = false, requests = 0
        phone.webContents.session.setPermissionRequestHandler((contents, permission, reply, details) => {
          const audio = contents === phone.webContents && permission === 'media' && details.isMainFrame && details.mediaTypes?.join() === 'audio'
          if (audio) requests++
          reply(audio && allowed)
        })
        await click(phone, 'button[aria-label="Chat settings"]')
        const test = '[aria-label="Test microphone"]'
        await wait(phone, `!!document.querySelector('${test}:not(:disabled)')`, 'Missing permission action')
        if (requests) throw new Error('Settings prompted on mount')
        await click(phone, test)
        await wait(phone, `document.querySelector('section[aria-label="Voice"] [role="alert"]')?.innerText.toLowerCase().includes('allow microphone')`, 'Missing microphone denial guidance')
        if (voiceStarts || requests !== 1) throw new Error('Unexpected request after denial')
        allowed = true
        await click(phone, test)
        await wait(phone, `!!document.querySelector('[aria-label="Microphone level"]')`, 'Retry did not activate Chromium fake device')
        if (requests !== 2 || voiceStarts) throw new Error('Expected one local microphone retry')
        await click(phone, '[aria-label="Stop audio test"]')
        await click(phone, 'button[aria-label="Close settings"]')
        await wait(phone, `!document.querySelector('#voice-input')`, 'Permission test settings did not unmount')
        console.log('PASS pinned loopback HTTPS, touch viewport, audio-only permission denial and retry with Chromium fake hardware')
      }
      await phone.webContents.executeJavaScript(`
        // Real Web Audio analyser + generated signal. No capture, hardware output or provider.
        // Use Chromium's silent sink to keep both graph clocks advancing without a hardware output device.
        window.AudioContext = class extends AudioContext {
          constructor(options) { super({ ...options, sinkId: { type: 'none' } }) }
        }
        window.sourceAudio = new AudioContext()
        window.volumeNode = sourceAudio.createGain()
        volumeNode.gain.value = 0
        const oscillator = sourceAudio.createOscillator()
        oscillator.connect(volumeNode); oscillator.start(); void sourceAudio.resume()
        window.voiceTracks = []; window.voiceSinks = []
        window.deviceList = [ {kind:'audioinput', deviceId:'desk', label:'Desk mic'}, {kind:'audiooutput', deviceId:'phones', label:'Headphones'} ]
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: Object.assign(new EventTarget(), {
          enumerateDevices: async () => deviceList,
          getUserMedia: async constraints => {
            const dest = sourceAudio.createMediaStreamDestination(); volumeNode.connect(dest)
            window.fakeMic = dest.stream.getAudioTracks()[0]
            fakeMic.input = constraints.audio.deviceId?.exact || ''
            voiceTracks.push(fakeMic)
            return dest.stream
          }
        }) })
        HTMLMediaElement.prototype.setSinkId = async function(id) {
          if (id === 'missing') throw new DOMException('Disconnected', 'NotFoundError')
          voiceSinks.push(id); Object.defineProperty(this, 'sinkId', { configurable: true, value: id })
        }
        HTMLMediaElement.prototype.play = async function() {
          if (window.blockPlayback) throw new DOMException('Tap needed', 'NotAllowedError')
          window.played = this
        }
        window.RTCPeerConnection = class {
          iceGatheringState = 'complete'
          addTrack(track) { window.senderTrack = track; return { replaceTrack: async next => { window.senderTrack = next } } }
          createDataChannel() { return window.voiceChannel = {readyState:'open', cues:[], send(data) { this.cues.push(JSON.parse(data)) }} }
          createOffer() { return { sdp:'v=fixture' } }
          setLocalDescription(x) { this.localDescription = x }
          setRemoteDescription() {
            if (fakeMic.enabled) throw new Error('Unmuted before ready')
            const remote = sourceAudio.createMediaStreamDestination().stream
            this.ontrack({streams:[remote],track:remote.getAudioTracks()[0]})
          }
          close() {}
        }; true
      `)
      const settings = async () => {
        await click(phone, 'button[aria-label="Chat settings"]')
        await wait(phone, `!!document.querySelector('#voice-input option[value="desk"]') && !!document.querySelector('#voice-output option[value="phones"]')`, 'Voice devices missing')
      }
      const closeSettings = async () => {
        await click(phone, 'button[aria-label="Close settings"]')
        await wait(phone, `!document.querySelector('#voice-input')`, 'Settings did not close')
      }
      const choose = async (kind, id) => {
        await phone.webContents.executeJavaScript(`(() => { const s = document.querySelector('#voice-${kind}'); s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles:true })) })()`)
        await wait(phone, `!document.querySelector('#voice-${kind}').disabled && document.querySelector('#voice-${kind}').value === '${id}'`, 'Device selection failed')
      }
      const level = `Number(document.querySelector('[aria-label="Microphone level"]')?.getAttribute('aria-valuenow'))`
      const filter = async value => {
        await phone.webContents.executeJavaScript(`(() => {
          const slider = document.querySelector('#voice-noise-filter')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '${value}')
          slider.dispatchEvent(new Event('input', { bubbles:true }))
        })()`)
        await wait(phone, `localStorage.getItem('voice:noiseFiltering') === '${value}'`, 'Noise filter was not saved')
      }
      await settings()
      await wait(phone, `(() => {
        const timeout = document.querySelector('#voice-idle-timeout')
        return timeout?.value === '5' && timeout.labels[0].textContent.includes('Auto-end voice call') &&
          [...timeout.options].map(o => Number(o.value)).sort((a,b) => a-b).join() === '0,1,3,5,10,15,30' &&
          timeout.querySelector('option[value="0"]').textContent === 'Never'
      })()`, 'Incorrect voice auto-end default or choices')
      await choose('idle-timeout', '1')
      if (await phone.webContents.executeJavaScript('voiceTracks.length')) throw new Error('Settings activated capture without a click')
      await choose('input', 'desk'); await choose('output', 'phones')
      await click(phone, '[aria-label="Test microphone"]')
      await wait(phone, `!!document.querySelector('[role="meter"][aria-label="Microphone level"]') && fakeMic.input==='desk' && ${level} === 0`, 'Mic test did not start silent')
      await phone.webContents.executeJavaScript('volumeNode.gain.value = 0.08')
      await wait(phone, `${level} > 25 && document.body.innerText.includes('Mic open')`, 'Local test meter did not respond to input')
      await wait(phone, `${level} === 0 && document.body.innerText.includes('Mic cut')`, 'Steady tone held the mic open')
      await click(phone, '[aria-label="Mic auto-cut"]')
      await wait(phone, `document.querySelector('#voice-cutoff').disabled && ${level} > 25 && localStorage.getItem('voice:micCutoff') === 'off'`, 'Disabling auto-cut did not reopen the mic')
      await click(phone, '[aria-label="Mic auto-cut"]')
      await filter(0)
      await wait(phone, `document.querySelector('output[for="voice-noise-filter"]').textContent === 'Off' && voiceTracks.length === 1`, 'Local mic test replaced the track on adjustment')
      await filter(80)
      await click(phone, '[aria-label="Stop audio test"]')
      await wait(phone, `fakeMic.readyState === 'ended' && !document.querySelector('[role="meter"][aria-label="Microphone level"]')`, 'Local test did not release microphone')
      await click(phone, '[aria-label="Test speaker"]')
      await wait(phone, `voiceSinks[0] === 'phones' && window.played?.sinkId === 'phones'`, 'Speaker test used wrong output')
      await closeSettings()
      if (voiceStarts) throw new Error('Local audio tests contacted the voice host')
      await click(phone, mic)
      await wait(phone, `document.querySelector('dialog[open]')?.innerText.includes('Start a voice call?')`, 'No consent gate')
      if (voiceHttps) await phone.webContents.executeJavaScript('window.blockPlayback = true')
      await click(phone, 'dialog[open] button:last-child')
      if (voiceHttps) {
        await wait(phone, `document.body.innerText.includes('Tap to enable audio and mic') && !senderTrack.enabled && !fakeMic.enabled`, 'Blocked playback left microphone enabled')
        await phone.webContents.executeJavaScript(`window.blockPlayback = false; [...document.querySelectorAll('button')].find(b => b.textContent === 'Tap to enable audio and mic').click()`, true)
      }
      await wait(phone, `window.fakeMic.enabled && document.body.innerText.includes('Voice started') && ${level} > 25 && fakeMic.input === 'desk' && senderTrack.enabled && senderTrack !== fakeMic && played.sinkId === 'phones' && !played.muted && voiceSinks.length === 2`, 'Voice failed to activate with saved devices')
      await phone.webContents.executeJavaScript('volumeNode.gain.value = 0')
      await wait(phone, `${level} === 0 && document.body.innerText.includes('Mic cut')`, 'Meter did not return to silence')
      await settings()
      await wait(phone, `document.querySelector('#voice-noise-filter').value === '80' && document.querySelector('#voice-idle-timeout').value === '1'`, 'Voice settings lost across reopen')
      await phone.webContents.executeJavaScript(`window.previousSender = senderTrack; true`)
      await filter(20)
      await click(phone, 'section[aria-label="Voice"] button')
      await wait(phone, `document.querySelector('#voice-noise-filter').value === '65' && previousSender === senderTrack && senderTrack.enabled`, 'Live filtering restarted the call or failed to reset')
      await choose('input', '')
      await wait(phone, `senderTrack !== previousSender && senderTrack.enabled && fakeMic.enabled && fakeMic.input === '' && previousSender.readyState === 'ended' && voiceTracks[1].readyState === 'ended'`, 'Switching microphones did not replace and stop the old track')
      await phone.webContents.executeJavaScript(`deviceList.push({kind:'audiooutput',deviceId:'missing',label:'USB'}); navigator.mediaDevices.dispatchEvent(new Event('devicechange'))`)
      await wait(phone, `!!document.querySelector('#voice-output option[value="missing"]')`, 'Hot plug did not refresh options')
      await phone.webContents.executeJavaScript(`(() => { const s=document.querySelector('#voice-output'); s.value='missing'; s.dispatchEvent(new Event('change',{bubbles:true})) })()`)
      await wait(phone, `document.body.innerText.includes('Speaker unavailable') && played.sinkId === 'phones' && document.querySelector('#voice-output').value === 'phones'`, 'Failed switch lost the active speaker')
      await choose('output', '')
      await wait(phone, `played.sinkId === '' && voiceSinks.at(-1) === ''`, 'Default output was not restored')
      await closeSettings()
      await phone.webContents.executeJavaScript('volumeNode.gain.value = 0.1')
      await wait(phone, `${level} > 25`, 'Input feedback stopped after live switching')
      voiceEvent({type:'connection', reconnecting:true})
      await wait(phone, `!senderTrack.enabled && played.muted && !document.querySelector('[role="meter"][aria-label="Microphone level"]')`, 'Reconnecting left capture enabled')
      voiceEvent({type:'connection', reconnecting:false})
      await wait(phone, `senderTrack.enabled && !played.muted && ${level} > 25`, 'Reconnecting did not restore the selected microphone')
      const mute = 'button[aria-label="Mute microphone"]', unmute = 'button[aria-label="Unmute microphone"]'
      const muted = `!fakeMic.enabled && !senderTrack.enabled && !played.muted && !!document.querySelector('${unmute}') && document.body.innerText.includes('Microphone muted') && !document.querySelector('[aria-label="Microphone level"]')`
      await click(phone, mute)
      await wait(phone, muted, 'Mute did not silence capture and outbound audio while preserving playback')
      await settings()
      await choose('input', 'desk')
      await wait(phone, `fakeMic.input === 'desk' && !senderTrack.enabled && !fakeMic.enabled && document.querySelector('section[aria-label="Voice"]').innerText.includes('Microphone muted')`, 'Device change lost mute')
      await closeSettings()
      voiceEvent({type:'connection', reconnecting:true})
      await wait(phone, `played.muted && !senderTrack.enabled`, 'Muted call did not reconnect')
      voiceEvent({type:'connection', reconnecting:false})
      await wait(phone, muted, 'Reconnecting undid microphone mute')
      if (voiceHttps) {
        await phone.webContents.executeJavaScript(`played.onpause()`)
        await wait(phone, `document.body.innerText.includes('Tap to enable audio')`, 'Muted playback recovery was unavailable')
        await phone.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Tap to enable audio').click()`, true)
        await wait(phone, `${muted} && !document.body.innerText.includes('Tap to enable audio')`, 'Resuming playback unmuted the microphone')
      }
      await click(phone, unmute)
      await wait(phone, `fakeMic.enabled && senderTrack.enabled && !played.muted && ${level} > 25`, 'Unmute failed to resume input')
      const wireTurn = (type, role, id) => phone.webContents.executeJavaScript(`voiceChannel.onmessage({ data: JSON.stringify({type:'turn.${type}',turn:{role:'${role}', id:'${id}'}}) })`)
      await wireTurn('created', 'user', 'u0')
      await wireTurn('done', 'user', 'u0'); await wireTurn('created', 'assistant', 'a0'); await wireTurn('done', 'assistant', 'a0')
      await wireTurn('created', 'user', 'u1')
      await wait(phone, `document.body.innerText.includes('Hearing you…')`, 'Missing provider recognition feedback')
      await phone.webContents.executeJavaScript('volumeNode.gain.value = 0')
      await wait(phone, `voiceChannel.cues.length === 1 && voiceChannel.cues[0].type === 'session.context.append' && document.body.innerText.includes('Waiting for a reply…')`, 'Unfinished turn did not recover after silence')
      await wireTurn('done', 'user', 'u1'); await wireTurn('created', 'assistant', 'a1')
      await wait(phone, `document.body.innerText.includes('Speaking') && senderTrack.enabled`, 'Assistant playback blocked microphone')
      await wireTurn('done', 'assistant', 'a1')
      const entry = (id, kind, text, streamId) => voiceEvent({ type: 'entry', entry: { id, kind, text, segment: 's', anchor: 'base', streamId } })
      voiceEvent({ type: 'entry', entry: { id: 'user', kind: 'user', text: 'What is the status?', segment: 's', anchor: null } })
      await wait(phone, `!!document.querySelector('[aria-label="Branch voice message"]')`, 'Missing branch on the first spoken message')
      await click(phone, '[aria-label="Branch voice message"]')
      await wait(phone, `document.querySelector('[aria-label="Edit voice message for branch"]')?.value === 'What is the status?'`, 'Branch editor lost original speech')
      await phone.webContents.executeJavaScript(`document.querySelector('[aria-label="Edit voice message for branch"]').nextElementSibling.firstElementChild.click()`)
      await wireTurn('created', 'user', 'u2')
      await phone.webContents.executeJavaScript(`voiceChannel.onmessage({ data: JSON.stringify({type:'delegation.created', item:{type:'delegation',target:'client',id:'handoff',user_bidi_turn_id:'u2'}}) })`)
      await wait(phone, `voiceChannel.cues.length === 2 && voiceChannel.cues[1].type === 'delegation.context.append'`, 'Missing spoken handoff acknowledgement')
      entry('requested', 'handoff', 'Voice requested a handoff to the execution agent.')
      await wait(phone, `document.querySelector('[aria-label="Voice handoff"]')?.innerText.includes('requested a handoff')`, 'Missing handoff while waiting for transcript')
      await wireTurn('done', 'user', 'u2')
      entry('status', 'progress', 'Tests passed. Build running.')
      entry('reply', 'assistant', 'The tests passed.')
      entry('run', 'run', 'Selected model', 'existing-run')
      await wait(phone, `document.body.innerText.includes('The tests passed.') && document.body.innerText.includes('Orchestrator')`, 'Captions or timeline missing')
      await click(phone, '.subagent-timeline-control')
      await wait(phone, `document.querySelector('[aria-label="Close subagent transcript"]')?.closest('[role="dialog"]')?.innerText.includes('Orchestrator transcript')`, 'Missing orchestrator viewer')
      await click(phone, '[aria-label="Close subagent transcript"]')
      // Jump the monotonic clock only after testing settings. Animations use
      // requestAnimationFrame timestamps, which are independent of this override.
      const advanceIdle = ms => phone.webContents.executeJavaScript(`(() => {
        const now = performance.now.bind(performance)
        performance.now = () => now() + ${ms}
      })()`)
      const stay = `[...document.querySelectorAll('button')].find(el => el.textContent === 'Stay connected')`
      const reachWarning = async id => {
        await advanceIdle(32000)
        // A real turn boundary re-evaluates the monotonic deadline. Even a long
        // assistant reply must preserve, not consume or reset, the idle budget.
        await wireTurn('created', 'assistant', id)
        await advanceIdle(90000)
        await wireTurn('done', 'assistant', id)
        await wait(phone, `!!${stay}`, 'Assistant speech did not preserve the remaining idle countdown')
      }
      for (const dark of [false, true]) {
        await phone.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark});
          localStorage.setItem('chat:customThemeEnabled', 'true');
          localStorage.setItem('chat:customTheme', JSON.stringify({ colors: {
            composerToggleActiveBg: { light: '#f0e2ff', dark: '#332248' }, composerToggleActiveText: { light: '#572287', dark: '#f4ddff' },
            toolJobsPrimaryText: { light: '#123456', dark: '#e1e2e3' },
            settingsCustomThemesCardBg: { light: '#f3f7ff', dark: '#182437' },
            settingsCustomThemesPrimaryButtonBg: { light: '#1555a6', dark: '#84c5ff' },
            settingsCustomThemesTitleText: { light: '#123456', dark: '#e1e2e3' },
            settingsCustomThemesButtonBg: { light: '#ffffff', dark: '#1a2430' },
            settingsCustomThemesButtonText: { light: '#234567', dark: '#c1d2e3' }
          }})); window.dispatchEvent(new Event('chatCustomThemeChange'))`)
        await wait(phone, `(() => {
          const meter = document.querySelector('[role="meter"][aria-label="Microphone level"]')
          if (!meter || getComputedStyle(meter).color !== '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}' || meter.getBoundingClientRect().right > innerWidth) return false
          const handoff = document.querySelector('[aria-label="Voice handoff"]')
          if (!handoff || getComputedStyle(handoff).color !== getComputedStyle(meter).color || handoff.getBoundingClientRect().right > innerWidth) return false
          const btn = document.querySelector('button[aria-label="End voice call"]'); if(!btn) return false
          const micButton = document.querySelector('${mute}')
          if (!micButton || micButton.nextElementSibling !== btn || getComputedStyle(micButton).color !== getComputedStyle(meter).color) return false
          const css = getComputedStyle(btn), rect = btn.getBoundingClientRect()
          const luma = s => s.match(/[0-9]+/g).slice(0,3).reduce((sum,c,i) => { const v = Number(c)/255; return sum + [0.2126,0.7152,0.0722][i] * (v <= 0.04045 ? v/12.92 : ((v+.055)/1.055)**2.4) }, 0)
          const fg = luma(css.color), bg = luma(css.backgroundColor)
          return css.color === '${dark ? 'rgb(244, 221, 255)' : 'rgb(87, 34, 135)'}' && rect.right <= innerWidth && rect.width >= 40 && (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05) >= 4.5
        })()`, 'Voice button or meter contrast or reachability failed')
        await click(phone, mute)
        await wait(phone, `${muted} && (() => {
          const button = document.querySelector('${unmute}'), rect = button.getBoundingClientRect()
          const css = getComputedStyle(button), active = getComputedStyle(button.nextElementSibling)
          return css.color === active.color && css.backgroundColor === active.backgroundColor && rect.left >= 0 && rect.width >= 40 && rect.right <= innerWidth
        })()`, 'Mute control missed active theme contrast or touch sizing')
        await click(phone, unmute)
        await wait(phone, `fakeMic.enabled && senderTrack.enabled`, 'Mute did not toggle off')
        if (voiceHttps) {
          await phone.webContents.executeJavaScript(`window.blockPlayback = true; played.onpause()`)
          await wait(phone, `(() => {
            const button = [...document.querySelectorAll('button')].find(el => el.textContent === 'Tap to enable audio and mic')
            if (!button || fakeMic.enabled || senderTrack.enabled) return false
            const css = getComputedStyle(button)
            return css.color === '${dark ? 'rgb(193, 210, 227)' : 'rgb(35, 69, 103)'}' && css.backgroundColor === '${dark ? 'rgb(26, 36, 48)' : 'rgb(255, 255, 255)'}' && button.getBoundingClientRect().right <= innerWidth
          })()`, 'Playback recovery did not use readable custom theme colors')
          await phone.webContents.executeJavaScript(`window.blockPlayback = false; [...document.querySelectorAll('button')].find(b => b.textContent === 'Tap to enable audio and mic').click()`, true)
          await wait(phone, `fakeMic.enabled && senderTrack.enabled`, 'Tap did not resume mic')
        }
        await settings()
        await wait(phone, `(() => {
          const card = document.querySelector('section[aria-label="Voice"]')
          const luma = s => s.match(/[0-9]+/g).slice(0,3).reduce((sum,c,i) => { const v = Number(c)/255; return sum + [0.2126,0.7152,0.0722][i] * (v <= 0.04045 ? v/12.92 : ((v+.055)/1.055)**2.4) }, 0)
          const slider = card.querySelector('#voice-noise-filter')
          const cutoff = card.querySelector('#voice-cutoff')
          if (getComputedStyle(cutoff).accentColor !== getComputedStyle(slider).accentColor || cutoff.getBoundingClientRect().right > innerWidth) return false
          const accent = luma(getComputedStyle(slider).accentColor), back = luma(getComputedStyle(card).backgroundColor)
          if ((Math.max(accent, back)+.05)/(Math.min(accent, back)+.05) < 3 || slider.getBoundingClientRect().right > innerWidth) return false
          return getComputedStyle(card).color === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}' && [card, ...card.querySelectorAll('select, button')].every(el => {
            const css = getComputedStyle(el), fg = luma(css.color), bg = luma(css.backgroundColor)
            return el.getBoundingClientRect().right <= innerWidth && (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05) >= 4.5
          })
        })()`, 'Voice settings contrast or reachability failed')
        await closeSettings()
      }
      for (const dark of [false, true]) {
        await phone.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark})`)
        await reachWarning(`reply-${dark}`)
        await wait(phone, `(() => {
          const button = ${stay}
          const timer = document.querySelector('[role="timer"]')
          if (!button || !timer?.textContent.includes('Voice call ends in') || timer.getBoundingClientRect().right > innerWidth) return false
          const css = getComputedStyle(button), rect = button.getBoundingClientRect()
          return css.color === '${dark ? 'rgb(193, 210, 227)' : 'rgb(35, 69, 103)'}' && css.backgroundColor === '${dark ? 'rgb(26, 36, 48)' : 'rgb(255, 255, 255)'}' && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
        })()`, 'Voice countdown missing or unreadable on the compact composer')
        if (!dark) await phone.webContents.executeJavaScript(`${stay}.click()`)
        else {
          await phone.webContents.executeJavaScript('delete performance.now')
          voiceEvent({ type: 'partial', role: 'user', text: 'Still here' })
        }
        await wait(phone, `!${stay} && fakeMic.enabled`, 'Stay connected or user speech did not reset auto-end')
        if (dark) voiceEvent({ type: 'partial', role: 'user', text: '' })
      }
      voiceEvent({ type: 'delegate', text: '/blocked', id: 'blocked-command' })
      await wait(phone, `document.body.innerText.includes('Handoff not confirmed')`, 'Rejected handoff was invisible in the transcript')
      await click(phone, '[aria-label="Dismiss voice error"]')
      if (executions) throw new Error('Known status or blocked request triggered a new execution')
      entry('command', 'user', 'Um, run the checks.')
      entry('agent', 'run', 'Selected agent', 'voice-command')
      const command = { type: 'delegate', text: spokenTask, id: 'voice-command' }
      voiceEvent(command); voiceEvent(command)
      await wait(phone, `!!document.querySelector('button[aria-label="Stop generation"]')`, 'Spoken work failed to start')
      entry('started', 'handoff', 'Execution agent started working on your request.')
      await wait(phone, `document.body.innerText.includes('Execution agent started working')`, 'Missing execution confirmation')
      voiceEvent({ type: 'entry', entry: { id: 'hide', kind: 'hidden', text: '', segment: 's', anchor: 'spoken', streamId: 'voice-command' } })
      await wait(phone, `document.querySelector('.subagent-timeline-control')?.innerText.includes('Running') && !document.body.innerText.includes('Agent partial reply')`, 'Agent output did not move to the panel')
      await click(phone, '.subagent-timeline-control')
      await wait(phone, `document.querySelector('[aria-label="Transcript messages"]')?.innerText.includes('Agent partial reply')`, 'Live agent partial missing from modal')
      await click(phone, '[aria-label="Close subagent transcript"]')
      const followUp = 'Task (rephrased by voice):\nCheck one more file.\n\nOriginal transcript (takes precedence):\nAnd, uh, check one more file.'
      voiceEvent({ type: 'delegate', text: followUp, id: 'follow-up' })
      for (let i = 0; !queued && i < 80; i++) await new Promise(resolve => setTimeout(resolve, 25))
      if (executions !== 1 || queued?.content !== followUp) throw new Error('Voice did not steer the original run exactly once')
      entry('queued', 'handoff', 'Request queued for the execution agent.')
      await wait(phone, `document.body.innerText.includes('Request queued for the execution agent')`, 'Missing queue confirmation')
      await click(phone, mute)
      await wait(phone, muted, 'Mute unavailable while the agent was running')
      await click(phone, 'button[aria-label="End voice call"]')
      await wait(phone, `document.body.innerText.includes('Agent partial reply') && !!document.querySelector('button[aria-label="Stop generation"]')`, 'Mic off did not return the running agent inline')
      await wait(phone, `fakeMic.readyState === 'ended' && !!document.querySelector('${mic}') && document.querySelector('textarea[placeholder="Type your message..."]').value === 'Keep my draft'`, 'Hangup lost draft or did not stop mic')
      for (let i = 0; !voiceStops && i < 40; i++) await new Promise(resolve => setTimeout(resolve, 25))
      if (voiceStarts !== 1 || voiceStops !== 1) throw new Error(`Wrong call count ${voiceStarts}/${voiceStops}`)
      await wait(phone, `voiceTracks.every(track => track.readyState === 'ended') && !document.querySelector('[role="meter"][aria-label="Microphone level"]')`, 'A microphone outlived the call')
      await click(phone, mic)
      await wait(phone, `fakeMic.enabled && !!document.querySelector('${mute}') && document.body.innerText.includes('Same agent') && !document.body.innerText.includes('Agent partial reply') && !!document.querySelector('button[aria-label="Stop generation"]')`, 'Re-entering voice during a turn did not adopt it')
      // The turn is saved before its host marker arrives on the voice channel. It must not flash in chat.
      rows.push({ ...row('voice-step', 'assistant', 'Agent partial reply', 'spoken'), lineage_id: 'main', meta: { runStatistics: { version: 1, streamId: run.streamId, kind: 'model_response' } } })
      publish({ type: 'assistant_message_persisted', message: rows.at(-1), lineageId: 'main' })
      await new Promise(resolve => setTimeout(resolve, 500))
      if (await phone.webContents.executeJavaScript(`document.body.innerText.includes('Agent partial reply')`)) throw new Error('A saved agent step appeared in chat during voice')
      await click(phone, '.subagent-timeline-control')
      await wait(phone, `document.querySelector('[aria-label="Transcript messages"]')?.innerText.includes('Agent partial reply')`, 'Reattached transcript lost the saved step')
      await click(phone, '[aria-label="Close subagent transcript"]')
      if (voiceHttps) {
        await phone.webContents.executeJavaScript(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))`)
        await wait(phone, `fakeMic.readyState === 'ended' && senderTrack.readyState === 'ended' && played.srcObject === null`, 'Backgrounded phone retained audio')
        console.log('PASS blocked playback recovery, muted until tap, background releases both tracks')
      } else {
        // The reattached executor protects this call until its final status. Leave
        // the chat stream visible so we can detect accidental Stop generation.
        await advanceIdle(90000)
        voiceEvent({ type: 'executor', working: false })
        entry('idle', 'progress', 'Agent finished.')
        await wait(phone, `document.body.innerText.includes('Agent finished.') && fakeMic.enabled && !${stay}`, 'Busy time counted as idle')
        await click(phone, mute)
        await reachWarning('muted-reply')
        await wait(phone, `!!${stay} && !fakeMic.enabled`, 'No idle warning while muted')
        await advanceIdle(31000)
        await wait(phone, `fakeMic.readyState === 'ended' && senderTrack.readyState === 'ended' && played.srcObject === null && !${stay} && !!document.querySelector('[aria-label="Stop generation"]')`, 'Auto-end did not release only the voice session')
        for (let i = 0; voiceStops < 2 && i < 40; i++) await new Promise(resolve => setTimeout(resolve, 25))
        if (voiceStops !== 2 || [...unexpected].some(path => path.endsWith('/abort'))) throw new Error('Wrong auto-end stop target or count')
        await phone.webContents.executeJavaScript('delete performance.now')
        console.log('PASS voice auto-end: countdown, Stay connected, speech, executor pause, muted expiry and voice-only cleanup')
      }
      await wait(phone, `fakeMic.readyState === 'ended' && document.body.innerText.includes('Agent partial reply')`, 'Hanging up a second time lost the saved turn')
      if (executions !== 1 || voiceStarts !== 2) throw new Error('Re-entry duplicated work')
      await wait(phone, `!!document.querySelector('[aria-label="Branch voice message"]')`, 'History lost first voice branch action')
      await click(phone, '[aria-label="Branch voice message"]')
      await phone.webContents.executeJavaScript(`(() => {
        const area = document.querySelector('[aria-label="Edit voice message for branch"]')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, 'Edited root')
        area.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await phone.webContents.executeJavaScript(`document.querySelector('[aria-label="Edit voice message for branch"]').nextElementSibling.lastElementChild.click()`)
      for (let i = 0; !voiceBranch && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 25))
      if (voiceBranch?.content !== 'Edited root' || voiceBranch.parentId != null || voiceBranch.lineageId != null || voiceBranch.attachmentsBase64?.length || voiceBranch.selectedFiles?.length) throw new Error('Voice fork did not submit an isolated root')
      console.log('PASS voice: local mic/speaker tests, filtered signal and silence, live sensitivity, pause recovery, saved devices, hot switching, reconnect, sign-in, consent, muted setup, captions, status, agent modal, compact light/dark contrast, handoff acknowledgement and requested/started/queued/unconfirmed rows, delegation, steering, hangup, draft, re-entry')
      exit = 0; return
    }
    if (timelineOnly) {
      const [desktop, phone] = windows
      const toggle = `document.querySelector('[data-chat-pane-composer] .subagent-timeline button[aria-expanded]')`
      const composer = `document.querySelector('[data-chat-pane-composer]')`
      for (const win of windows) {
        await wait(win, `${toggle}?.getAttribute('aria-expanded') === 'false'`, 'Branch timeline missing or not collapsed')
        await win.webContents.executeJavaScript(`${toggle}.click()`)
        const main = win === desktop
        await wait(win, `(() => {
          const el = ${composer}, text = el.innerText
          return el.scrollWidth <= el.clientWidth + 1 && text.includes('earlier assignment') === ${main} &&
            text.includes('later assignment') === ${main} && text.includes('sibling assignment') === ${!main}
        })()`, 'Timeline crossed branches, omitted a turn, or overflowed')
      }
      await wait(desktop, `(() => {
        const todo = ${composer}.querySelector('[title="Collapse todo list"]')
        return todo && !document.querySelector('[data-chat-watcher]') && ${toggle}.getBoundingClientRect().bottom <= todo.getBoundingClientRect().top
      })()`, 'Timeline was not independent of and above the todo row')
      for (const custom of [false, true]) for (const dark of [false, true]) {
        await desktop.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark});
          localStorage.setItem('chat:customThemeEnabled', '${custom}');
          localStorage.setItem('chat:customTheme', JSON.stringify({ colors: {
            toolJobsPanelBg: { light: '#e0e8f0', dark: '#243448' }, toolJobsPrimaryText: { light: '#123456', dark: '#e1e2e3' }
          }})); window.dispatchEvent(new Event('chatCustomThemeChange'))`)
        await wait(desktop, `(() => {
          const button = ${toggle}
          if (button.closest('.subagent-timeline').dataset.dark !== '${dark}') return false
          if (${custom} && getComputedStyle(button).color !== '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}') return false
          const label = [...button.querySelectorAll('span')].find(el => el.textContent.trim() === 'Subagents') || button
          const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
          const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1) }
          const light = () => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
            const v = ctx.getImageData(0, 0, 1, 1).data[i] / 255
            return sum + weight * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          }, 0)
          paint(${dark} ? '#0c0a09' : '#f5f5f4')
          const chain = []
          for (let el = label; el; el = el.parentElement) chain.unshift(el)
          for (const el of chain) paint(getComputedStyle(el).backgroundColor)
          const bg = light(); paint(getComputedStyle(label).color); const fg = light()
          return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5
        })()`, 'Timeline label contrast in ' + (dark ? 'dark' : 'light') + ' mode')
      }
      await wait(desktop, `${toggle}.innerText.includes('1 running')`, 'Detached run was not active')
      timelineRuns[0].status = 'completed'
      await wait(desktop, `${toggle}.innerText.includes('2 completed')`, 'Detached run did not settle')
      await desktop.webContents.executeJavaScript(`[...document.querySelectorAll('.subagent-timeline-run')].find(b => b.textContent.includes('earlier assignment')).click()`)
      await wait(desktop, `document.querySelector('[role="dialog"]')?.textContent.includes('earlier assignment')`, 'Wrong transcript opened')
      await click(desktop, '[aria-label="Close subagent transcript"]')
      await desktop.webContents.executeJavaScript(`location.hash = '/chat/p1/c1#other'`)
      await wait(desktop, `${toggle}?.getAttribute('aria-expanded') === 'false' && document.body.innerText.includes('Sibling answer')`, 'Fork switch did not reset the disclosure')
      await desktop.webContents.executeJavaScript(`${toggle}.click()`)
      await wait(desktop, `${composer}.innerText.includes('sibling assignment') && !${composer}.innerText.includes('earlier assignment')`, 'Old fork remained in the timeline')
      console.log('PASS branch timeline: collapsed, multiple turns, desktop and phone, detached completion, same-chat fork switch')
      exit = 0; return
    }
    if (agentPermissionsOnly) {
      const [desktop, phone] = windows
      const permission = '[data-agent-permission]'
      const inChat = `Array.from(document.querySelectorAll('[data-chat-pane-composer] h3')).some(heading => heading.textContent === 'Permission requested')`
      const setRoute = (window, route) => window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}; void 0`)
      const originalPrompt = 'Check the original background prompt'
      await fill(desktop, originalPrompt)
      await click(desktop, 'button[title="Send message"]')
      for (const window of [desktop, phone]) await wait(window, `${inChat} && !document.querySelector('${permission}')`, 'Chat did not own its permission')
      await setRoute(desktop, '/settings')
      await wait(desktop, `document.querySelector('.agents-pill ${permission}')?.textContent.includes(${JSON.stringify(originalPrompt)})`, 'Compact pill did not show the background approval and prompt')
      await click(desktop, 'button[aria-label="Expand agents"]')
      await wait(desktop, `!!document.querySelector('[data-agent-fork-key] ${permission}')`, 'Expanded fork did not expose the approval')
      await setRoute(desktop, '/chat/p1/c1')
      await wait(desktop, `${inChat} && !document.querySelector('${permission}')`, 'Approval did not hand back to Chat')
      await setRoute(desktop, '/settings')
      await wait(desktop, `!!document.querySelector('${permission}')`, 'Background permission disappeared on navigation')
      const allow = () => desktop.webContents.executeJavaScript(`Array.from(document.querySelectorAll('${permission} button')).find(button => button.textContent === 'Allow Once').click()`)
      await allow()
      await wait(desktop, `document.querySelector('${permission} [role="status"]')?.textContent.includes('Try again')`, 'Retryable failure did not appear beside the permission')
      await allow()
      await wait(desktop, `!document.querySelector('${permission}')`, 'Agents permission did not settle')
      await wait(phone, `!(${inChat})`, 'Second observer did not receive settlement')
      if (decisions !== 1 || executions !== 1) throw new Error('Approval targeted an unexpected run or was sent more than once')
      console.log('PASS Agents permission: compact prompt, expanded card, Chat handoff, and exact cross-client settlement')
      exit = 0
      return
    }
    if (rightBarOnly) {
      const win = windows[0]
      const execute = code => win.webContents.executeJavaScript(code)
      const aside = `document.querySelector('aside[aria-label="Research Notes"]')`
      const noteHeading = `${aside}?.querySelector('.chat-markdown h1')`
      const editToggle = 'button[aria-label="Edit note Markdown"]'
      const editor = 'textarea[aria-label="Note Markdown"]'
      // Hidden smoke windows need explicit focus emulation for CSS :focus selectors.
      const fieldFocusDebugger = win.webContents.debugger
      fieldFocusDebugger.attach('1.3')
      await fieldFocusDebugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      const checkFieldFocus = async (input, custom, dark) => {
        const result = await execute(`(() => {
          const field = ${input};
          const shell = field?.closest('.workspace-text-field');
          if (!shell) return false;
          shell.style.transition = 'none';
          field.blur();
          const idle = getComputedStyle(shell).backgroundColor;
          field.focus({ preventScroll: true });
          const fill = getComputedStyle(shell).backgroundColor;
          const context = document.createElement('canvas').getContext('2d');
          const luminance = (...colors) => {
            context.clearRect(0, 0, 1, 1);
            for (const color of colors) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
            const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
            return .2126 * r + .7152 * g + .0722 * b + .05;
          };
          const backdrop = getComputedStyle(document.getElementById('root')).backgroundColor;
          const surface = field.closest('.right-bar-explorer, .workspace-git-card');
          const layers = [backdrop, ...(surface ? [getComputedStyle(surface).backgroundColor] : []), fill];
          const contrast = color => { const a = luminance(...layers), b = luminance(...layers, color); return Math.max(a, b) / Math.min(a, b); };
          const fieldStyle = getComputedStyle(field), shellStyle = getComputedStyle(shell);
          const result = {
            idle, fill, focused: field.matches(':focus'),
            outlines: [fieldStyle.outlineStyle, shellStyle.outlineStyle], shadows: [fieldStyle.boxShadow, shellStyle.boxShadow],
            contrast: [contrast(fieldStyle.color), contrast(getComputedStyle(field, '::placeholder').color)],
          };
          field.blur();
          shell.style.removeProperty('transition');
          return result;
        })()`)
        if (!result || !result.focused || result.fill === result.idle || !result.outlines.every(style => style === 'none') ||
            !result.shadows.every(style => style === 'none') || !result.contrast.every(ratio => ratio >= 4.5) ||
            (custom && result.fill !== (dark ? 'rgb(51, 34, 72)' : 'rgb(240, 226, 255)'))) {
          throw new Error(`Field focus fill or contrast failed: ${input} (dark=${dark}, custom=${custom}): ${JSON.stringify(result)}`)
        }
      }
      const sidebarHandle = '[role="separator"][aria-label="Drag to resize right sidebar"]'
      const dockHandle = '[role="separator"][aria-label="Drag to resize dock"]'
      if (await execute(`!!document.querySelector('button[aria-label="Expand sidebar"]')`)) await click(win, 'button[aria-label="Expand sidebar"]')
      await wait(win, `${noteHeading}?.textContent === 'Work notes' && ${aside}.querySelector('.chat-markdown strong')?.textContent === 'the plan'`, 'Saved note did not render as Markdown')
      const explorer = `document.querySelector('[aria-label="File explorer"]')`
      const search = `${explorer}?.querySelector('input[type="search"]')`
      const filter = `${explorer}?.querySelector('[role="switch"]')`
      const folderButton = `button[title=${JSON.stringify(path.posix.dirname(readmePath))}]`
      const toolbarAlignment = `(() => {
        const toolbar = document.querySelector('.right-bar-workspace-toolbar');
        if (!toolbar) return false;
        const [toggle, browser] = Array.from(toolbar.querySelectorAll('button'), button => button.getBoundingClientRect());
        return browser && toggle.height === 44 && browser.height === 44 && Math.abs(toggle.top - browser.top) < 0.5;
      })()`
      await click(win, 'button[aria-label="Collapse sidebar"]')
      await wait(win, `(() => {
        const left = document.querySelector('button[aria-label="Open sidebar panel"]');
        const right = document.querySelector('button[aria-label="Expand sidebar"]');
        return left && right && right.offsetWidth === left.offsetWidth && right.offsetHeight === left.offsetHeight &&
          getComputedStyle(right).backgroundColor === 'rgba(0, 0, 0, 0)' &&
          getComputedStyle(right).color === getComputedStyle(left).color &&
          right.getAttribute('aria-expanded') === 'false' && !!right.querySelector('.lucide-chevron-right');
      })()`, 'Collapsed right opener does not match the left rail or lost its arrow')
      await click(win, 'button[aria-label="Expand sidebar"]')
      await wait(win, toolbarAlignment, 'Top sidebar controls are not aligned')
      await wait(win, `!!${explorer}?.querySelector(${JSON.stringify(folderButton)})`, 'Explorer root did not load')
      await click(win, folderButton)
      await wait(win, `${explorer}?.querySelector('h2').getAttribute('aria-label') === 'Explorer: /docs' && ${explorer}.contains(document.activeElement) && ${explorer}.innerText.includes('README.MD')`, 'Folder navigation lost keyboard focus or failed to load')
      await click(win, 'button[title="Go back"]')
      await wait(win, `${explorer}?.querySelector('button[title="Go to root"]').disabled`, 'Back did not return to the project root')
      await click(win, folderButton)
      await click(win, 'button[title="Go to root"]')
      await wait(win, `${explorer}?.querySelector('button[title="Go back"]').disabled`, 'Root did not clear directory history')
      await click(win, 'button[title="Insert current directory path"]')
      await wait(win, `document.querySelector('textarea[placeholder="Type your message..."]')?.value.includes('/fixtures/workspace')`, 'Explorer path was not inserted into chat')
      await execute(`${search}.focus()`)
      await win.webContents.insertText('readme')
      await wait(win, `${explorer}?.querySelector('.t-skel').classList.contains('is-resetting') && ${explorer}.querySelector('.t-skel-content').inert`, 'Search loading did not show an inert skeleton')
      await wait(win, `${explorer}?.querySelector('[aria-label="Search results"]')?.textContent.includes('docs/README.MD') && !${explorer}.querySelector('.t-skel-content').inert`, 'Search results did not reveal')
      await click(win, 'button[role="switch"][aria-label="Respect .gitignore in file search"]')
      await wait(win, `${filter}?.getAttribute('aria-checked') === 'false' && ${explorer}.innerText.includes('Results limited')`, 'Search did not re-run with .gitignore disabled')
      await click(win, 'button[role="switch"][aria-label="Respect .gitignore in file search"]')
      await wait(win, `${filter}?.getAttribute('aria-checked') === 'true'`, 'Search toggle did not restore .gitignore')
      await wait(win, `!!${explorer}?.querySelector('[aria-label="Search results"]')`, 'Search results did not restore')
      await execute(`${explorer}.querySelector('button[title="Clear search"]').focus()`)
      const clearAnimated = await execute(`(() => {
        ${explorer}.querySelector('button[title="Clear search"]').click();
        return new Promise(resolve => requestAnimationFrame(() => resolve(!!${explorer}.querySelector('.is-clearing .t-clear-mirror'))));
      })()`)
      if (!clearAnimated) throw new Error('Explorer did not play the clear dissolve')
      await wait(win, `${search}?.value === '' && document.activeElement === ${search} && !!${explorer}.querySelector('[aria-label="Directory contents"]') && !${explorer}.querySelector('.is-clearing')`, 'Clear did not restore focus and directory view or clean up its animation')
      const split = `document.querySelector('[aria-label="Resize file explorer and lower panel"]')`
      await execute(`${split}.focus(); ${split}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`)
      await wait(win, `${split}?.getAttribute('aria-valuenow') === '55'`, 'Explorer did not resize with the keyboard')
      await execute(`${split}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await wait(win, `${split}?.getAttribute('aria-valuenow') === '50'`, 'Explorer did not reset the split position')
      await click(win, editToggle)
      await wait(win, `document.querySelector(${JSON.stringify(editor)})?.value === ${JSON.stringify(noteMarkdown)}`, 'Editor did not open with the original Markdown')
      const updatedMarkdown = '# Updated notes\n\nUse the new **checklist**.'
      await execute(`document.querySelector(${JSON.stringify(editor)}).select()`)
      await win.webContents.insertText(updatedMarkdown)
      await click(win, editToggle)
      await wait(win, `${noteHeading}?.textContent === 'Updated notes' && !document.querySelector(${JSON.stringify(editor)})`, 'Preview did not show the local edit')
      for (let i = 0; i < 100 && noteWrites.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50))
      if (noteWrites.length !== 1 || noteWrites[0] !== updatedMarkdown) throw new Error('Notes did not autosave the raw Markdown exactly once')

      for (const dark of [false, true]) {
        for (const custom of [false, true]) {
          await execute(`document.documentElement.classList.toggle('dark', ${dark});
            localStorage.setItem('chat:customThemeEnabled', '${custom}');
            localStorage.setItem('chat:customTheme', JSON.stringify({ colors: {
              settingsCustomThemesButtonBg: { light: '#daeaff', dark: '#27354b' },
              settingsCustomThemesButtonText: { light: '#123456', dark: '#ddeaff' },
              composerToggleActiveBg: { light: '#f0e2ff', dark: '#332248' },
              composerToggleActiveText: { light: '#572287', dark: '#f4ddff' },
              settingsCustomThemesInnerCardBg: { light: '#eef6ff', dark: '#182437' },
              settingsCustomThemesCardBg: { light: '#f2f7ff', dark: '#202a3b' },
              toolJobsPrimaryText: { light: '#123456', dark: '#e1e2e3' },
              toolJobsMutedText: { light: '#405b71', dark: '#b6c1d2' },
              markdownHeadingText: { light: '#123456', dark: '#e1e2e3' },
            } }));
            window.dispatchEvent(new Event('chatCustomThemeChange'));`)
          const checkContrast = editing => wait(win, `(() => {
            const canvas = document.createElement('canvas').getContext('2d');
            const backdrop = getComputedStyle(document.getElementById('root')).backgroundColor;
            const luminance = (...colors) => {
              for (const fill of [backdrop, ...colors]) {
                canvas.fillStyle = fill; canvas.fillRect(0, 0, 1, 1);
              }
              const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            const toggle = document.querySelector(${JSON.stringify(editToggle)});
            const button = getComputedStyle(toggle);
            const content = getComputedStyle(${editing ? `document.querySelector(${JSON.stringify(editor)})` : noteHeading});
            const ratio = ({ color, backgroundColor }) => {
              const bg = luminance(backgroundColor), fg = luminance(backgroundColor, color);
              return Math.max(bg, fg) / Math.min(bg, fg);
            };
            return toggle.getAttribute('aria-pressed') === '${editing}' && ratio(button) >= 3 && ratio(content) >= 4.5 &&
              (!${custom} || content.color === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}') &&
              (!${custom} || button.color === '${editing ? (dark ? 'rgb(244, 221, 255)' : 'rgb(87, 34, 135)') : (dark ? 'rgb(221, 234, 255)' : 'rgb(18, 52, 86)')}');
          })()`, `Notes contrast/theme failed (dark=${dark}, custom=${custom}, editing=${editing})`)
          await checkContrast(false)
          await wait(win, `(() => {
            const section = ${explorer};
            const field = getComputedStyle(section.querySelector('.explorer-search'));
            const placeholder = getComputedStyle(${search}, '::placeholder').color;
            const heading = getComputedStyle(section.querySelector('h2')).color;
            const button = getComputedStyle(section.querySelector('button[title="Open terminal here"]'));
            const track = getComputedStyle(section.querySelector('.t-toggle'));
            const thumb = getComputedStyle(section.querySelector('.t-toggle-thumb'));
            const surface = getComputedStyle(section).backgroundColor;
            const toolbar = getComputedStyle(section.querySelector('.explorer-toolbar')).backgroundColor;
            const backdrop = getComputedStyle(document.getElementById('root')).backgroundColor;
            const ctx = document.createElement('canvas').getContext('2d');
            const Y = (...colors) => {
              ctx.clearRect(0, 0, 1, 1);
              for (const fill of [backdrop, surface, ...colors]) { ctx.fillStyle = fill; ctx.fillRect(0, 0, 1, 1); }
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            const ratio = (a, b) => Math.max(a, b) / Math.min(a, b);
            return ratio(Y(), Y(heading)) >= 4.5 && ratio(Y(field.backgroundColor), Y(field.backgroundColor, placeholder)) >= 4.5 &&
              ratio(Y(toolbar, button.backgroundColor), Y(toolbar, button.backgroundColor, button.color)) >= 3 &&
              ratio(Y(track.backgroundColor), Y(track.backgroundColor, thumb.backgroundColor)) >= 3 &&
              (!${custom} || (heading === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}' && placeholder === '${dark ? 'rgb(182, 193, 210)' : 'rgb(64, 91, 113)'}'));
          })()`, 'Explorer contrast or custom theme failed (dark=${dark}, custom=${custom})')
          await checkFieldFocus(search, custom, dark)
          await click(win, editToggle)
          await checkContrast(true)
          await checkFieldFocus(`document.querySelector(${JSON.stringify(editor)})`, custom, dark)
          await click(win, editToggle)
        }
      }

      await fieldFocusDebugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
      fieldFocusDebugger.detach()
      const terminalPanel = `document.querySelector('section[aria-label="Terminal sessions"]')`
      const terminalPreferences = 'button[aria-label="Terminal preferences"]'
      const prefs = `document.querySelector(${JSON.stringify(terminalPreferences)})`
      const tooltip = `document.querySelector('.app-button-tooltip')`
      const emptyTerminal = `(() => {
        const panel = ${terminalPanel};
        const heading = panel?.querySelector('h2');
        return heading?.textContent === 'No terminals open' && parseFloat(getComputedStyle(heading).fontSize) >= parseFloat(getComputedStyle(document.documentElement).fontSize) &&
          panel.querySelector('.workspace-terminal-launch')?.textContent.trim() === 'New terminal' &&
          panel.parentElement.getBoundingClientRect().height <= 125 && !panel.querySelector('h3, [aria-label="Restore sessions"]') &&
          !document.querySelector('[aria-label="Resize file explorer and lower panel"]');
      })()`
      await click(win, 'button[title="Terminal sessions"]')
      await wait(win, emptyTerminal, 'Empty terminal panel still shows session chrome or tiny text')
      const prefsPoint = await execute(`(() => { const r = ${prefs}.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
      const tooltipInput = win.webContents.debugger
      tooltipInput.attach('1.3')
      try {
        await tooltipInput.sendCommand('Page.bringToFront')
        const leftPoint = await execute(`(() => {
          const r = document.querySelector('button[aria-label="Open sidebar panel"]').getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`)
        await tooltipInput.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...leftPoint })
        await wait(win, `${tooltip}?.textContent.trim() === 'Open sidebar panel'`, 'Global tooltip did not fall back to the sidebar button’s accessible label')
        await tooltipInput.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...prefsPoint })
        await wait(win, `${tooltip}?.textContent.trim() === 'Terminal preferences'`, 'Hover did not show the terminal preferences tooltip')
        for (const dark of [false, true]) {
          for (const custom of [false, true]) {
            await execute(`document.documentElement.classList.toggle('dark', ${dark}); localStorage.setItem('chat:customThemeEnabled', '${custom}'); window.dispatchEvent(new Event('chatCustomThemeChange'));`)
            await wait(win, `(() => {
              const bubble = ${tooltip}, panel = ${terminalPanel};
              const r = bubble.getBoundingClientRect();
              const style = getComputedStyle(bubble), launch = getComputedStyle(panel.querySelector('.workspace-terminal-launch'));
              const canvas = document.createElement('canvas').getContext('2d');
              const Y = (...colors) => {
                canvas.clearRect(0, 0, 1, 1);
                for (const color of colors) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
                const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
                return .2126 * r + .7152 * g + .0722 * b + .05;
              };
              const contrast = (bg, fg) => { const a = Y(bg), b = Y(bg, fg); return Math.max(a, b) / Math.min(a, b); };
              return contrast(style.backgroundColor, style.color) >= 4.5 && contrast(launch.backgroundColor, launch.color) >= 4.5 &&
                contrast(getComputedStyle(document.getElementById('root')).backgroundColor, getComputedStyle(panel.querySelector('h2')).color) >= 4.5 &&
                r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === bubble &&
                (!${custom} || style.color === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}');
            })()`, `Tooltip or terminal contrast/placement failed (dark=${dark}, custom=${custom})`)
          }
        }
        await tooltipInput.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 80 })
        await wait(win, `!${tooltip}`, 'Tooltip did not dismiss on pointer exit')
        await tooltipInput.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
        await tooltipInput.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
        await execute(`${prefs}.focus()`)
        await wait(win, `${tooltip}?.textContent.trim() === 'Terminal preferences'`, 'Keyboard focus did not show the tooltip')
        await tooltipInput.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
        await tooltipInput.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
        await wait(win, `!${tooltip} && document.activeElement === ${prefs}`, 'Escape did not dismiss only the tooltip')
      } finally {
        tooltipInput.detach()
      }
      await click(win, terminalPreferences)
      const restoreSessions = 'button[aria-label="Restore sessions"]'
      const restore = `document.querySelector(${JSON.stringify(restoreSessions)})`
      await wait(win, `${prefs}.getAttribute('aria-expanded') === 'true' && ${restore}?.getAttribute('aria-pressed') === 'true'`, 'Terminal preferences were not accessible from the empty state')
      await click(win, restoreSessions)
      await wait(win, `${restore}?.getAttribute('aria-pressed') === 'false'`, 'Terminal preferences stopped toggling')
      await click(win, restoreSessions)
      await click(win, terminalPreferences)
      await wait(win, emptyTerminal, 'Closing preferences did not restore the compact layout')
      const toolbarSlot = `${aside}.querySelector('.right-bar-toolbar-slot')`
      const dockToolbar = `${aside}.querySelector('.right-bar-workspace-toolbar-docked')`
      const explorerTop = await execute(`(() => {
        const slot = ${toolbarSlot};
        const pending = new Set(['resize', 'fadeOut', 'fadeIn']);
        ${aside}.addEventListener('transitionrun', function watch(event) {
          if (event.target === slot && event.propertyName === 'height') pending.delete('resize');
          if (event.propertyName === 'opacity') {
            if (event.target === slot.firstElementChild) pending.delete('fadeOut');
            if (event.target === ${dockToolbar}) pending.delete('fadeIn');
          }
          if (!pending.size) {
            slot.dataset.handoff = 'true';
            event.currentTarget.removeEventListener('transitionrun', watch);
          }
        });
        return ${explorer}.getBoundingClientRect().top;
      })()`)
      await click(win, '.workspace-terminal-launch')
      await wait(win, `!!document.querySelector(${JSON.stringify(dockHandle)}) && !!document.querySelector('.xterm')`, 'Terminal dock did not open')
      await wait(win, `${aside}.innerText.includes('1 running') && !!document.querySelector('[aria-label="Resize file explorer and lower panel"]')`, 'Terminal fixture did not connect or restore the adjustable split')
      await wait(win, `(() => {
        const slot = ${toolbarSlot}, dock = ${dockToolbar};
        return slot.inert && slot.dataset.handoff && dock && getComputedStyle(slot.firstElementChild).opacity === '0' &&
          slot.offsetHeight === 0 && getComputedStyle(dock).opacity === '1' &&
          ${explorer}.getBoundingClientRect().top < ${explorerTop} - 40;
      })()`, 'Toolbar did not crossfade into the dock and release its space to Explorer')
      await wait(win, toolbarAlignment, 'Docked sidebar controls are not aligned')
      const width = element => execute(`Math.round((${element}).getBoundingClientRect().width)`)
      const drag = async (selector, pixels) => {
        const box = await execute(`(() => {
          const handle = document.querySelector(${JSON.stringify(selector)});
          if (!handle) throw new Error('Missing resize handle: ' + ${JSON.stringify(selector)});
          const { left, top, width, height } = handle.getBoundingClientRect();
          const x = Math.round(left + width / 2), y = Math.round(top + height / 2);
          if (!handle.contains(document.elementFromPoint(x, y))) throw new Error('Resize handle is covered');
          return { x, y };
        })()`)
        win.webContents.sendInputEvent({ type: 'mouseDown', ...box, button: 'left', clickCount: 1 })
        await new Promise(resolve => setTimeout(resolve, 50))
        win.webContents.sendInputEvent({ type: 'mouseMove', x: box.x + pixels, y: box.y })
        win.webContents.sendInputEvent({ type: 'mouseUp', x: box.x + pixels, y: box.y, button: 'left', clickCount: 1 })
      }
      const startingWidth = await width(aside)
      await drag(sidebarHandle, -70)
      await wait(win, `${aside}.clientWidth >= ${startingWidth + 45}`, 'Sidebar did not widen with the terminal open')
      const widened = await width(aside)
      await drag(sidebarHandle, 45)
      await wait(win, `${aside}.clientWidth <= ${widened - 30}`, 'Sidebar did not narrow with the terminal open')
      const sidebarWidth = await width(aside)
      const dock = `document.querySelector(${JSON.stringify(dockHandle)})?.parentElement.parentElement`
      const dockWidth = await width(dock)
      await drag(dockHandle, 45)
      await wait(win, `(${dock})?.clientWidth <= ${dockWidth - 30} && ${aside}.clientWidth === ${sidebarWidth}`, 'Dock resize was not independent of sidebar width')
      const readmeTab = `[role="tab"][title=${JSON.stringify(readmePath)}]`
      const guideTab = `[role="tab"][title=${JSON.stringify(guidePath)}]`
      const terminalTab = await execute(`(() => { const tab = document.querySelector('[role="tab"][aria-selected="true"]'); return tab.title })()`)
      const preview = 'document.querySelector(\'[aria-label="Markdown preview"]\')'
      const fileToggle = 'button[aria-label="Edit file Markdown"]'
      const readerControls = `document.querySelector('[aria-label="Markdown reader controls"]')`
      const zoomInput = `${readerControls}?.querySelector('input[type="range"]')`
      const fontSizeInput = `${readerControls}?.querySelector('select')`
      const renderedMarkdown = `${preview}?.querySelector('.chat-markdown')`
      const explorerFile = file => `button.explorer-entry[title=${JSON.stringify(file)}]`
      await click(win, folderButton)
      await wait(win, `${explorer}.innerText.includes('README.MD')`, 'Docs folder did not reopen')
      await click(win, 'button[aria-label="Insert path for README.MD"]')
      await wait(win, `document.querySelector('textarea[placeholder="Type your message..."]')?.value.includes(${JSON.stringify(readmePath)}) && !document.querySelector(${JSON.stringify(readmeTab)})`, 'Insert path did not remain separate from opening the file')
      await click(win, explorerFile(readmePath))
      await wait(win, `!!${explorer}.querySelector('li[aria-current="true"]')?.textContent.includes('README.MD')`, 'Open file was not highlighted in the Explorer')
      await wait(win, `${preview}?.querySelector('h1')?.textContent === 'Workspace readme' && ${preview}.querySelector('strong')?.textContent === 'the guide' && !!${preview}.querySelector('table') && !document.querySelector('.monaco-editor')`, 'Markdown file did not open as rendered Markdown in the file tab')
      await execute(`${preview}.querySelector('a').click()`)
      await wait(win, `${preview}?.querySelector('h1')?.textContent === 'Linked guide' && document.querySelector(${JSON.stringify(guideTab)})?.getAttribute('aria-selected') === 'true'`, 'Relative link did not open the file next to the Markdown document')
      await click(win, readmeTab)
      for (const dark of [false, true]) {
        for (const custom of [false, true]) {
          await execute(`document.documentElement.classList.toggle('dark', ${dark});
            localStorage.setItem('chat:customThemeEnabled', '${custom}');
            window.dispatchEvent(new Event('chatCustomThemeChange'));`)
          await wait(win, `(() => {
            const surface = ${preview};
            if (!surface) return false;
            const ctx = document.createElement('canvas').getContext('2d');
            const base = getComputedStyle(document.getElementById('root')).backgroundColor;
            const pane = getComputedStyle(surface.closest('section')).backgroundColor;
            const content = getComputedStyle(surface.parentElement).backgroundColor;
            const heading = getComputedStyle(surface.querySelector('h1')).color;
            const toggle = getComputedStyle(document.querySelector(${JSON.stringify(fileToggle)}));
            const controls = getComputedStyle(${readerControls});
            const size = getComputedStyle(${fontSizeInput});
            const slider = getComputedStyle(${zoomInput});
            const Y = (...colors) => {
              for (const fill of [base, pane, ...colors]) { ctx.fillStyle = fill; ctx.fillRect(0, 0, 1, 1); }
              const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            const ratio = (a, b) => Math.max(a, b) / Math.min(a, b);
            const controlBg = controls.backgroundColor;
            return ratio(Y(content), Y(content, heading)) >= 4.5 && ratio(Y(toggle.backgroundColor), Y(toggle.backgroundColor, toggle.color)) >= 3 &&
              ratio(Y(controlBg), Y(controlBg, controls.color)) >= 4.5 && ratio(Y(controlBg), Y(controlBg, slider.accentColor)) >= 3 &&
              ratio(Y(controlBg, size.backgroundColor), Y(controlBg, size.backgroundColor, size.color)) >= 4.5 &&
              (!${custom} || (content === '${dark ? 'rgb(24, 36, 55)' : 'rgb(238, 246, 255)'}' && heading === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}' &&
                controlBg === '${dark ? 'rgb(32, 42, 59)' : 'rgb(242, 247, 255)'}' && slider.accentColor === '${dark ? 'rgb(244, 221, 255)' : 'rgb(87, 34, 135)'}'));
          })()`, `File preview contrast/theme failed (dark=${dark}, custom=${custom})`)
        }
      }
      const speed = () => execute(`getComputedStyle(document.querySelector(${JSON.stringify(fileToggle)}).querySelector('.t-icon')).transitionDuration`)
      if (!parseFloat(await speed())) throw new Error('Markdown toggle motion missing at normal motion preference')
      const cdp = win.webContents.debugger
      cdp.attach('1.3')
      try {
        await cdp.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
        if (parseFloat(await speed()) !== 0) throw new Error('Markdown toggle animates with reduced motion')
        const noExplorerMotion = await execute(`(() => {
          const section = ${explorer};
          return [${toolbarSlot}, ${toolbarSlot}.firstElementChild, ${dockToolbar}].every(el => parseFloat(getComputedStyle(el).transitionDuration) === 0) &&
            getComputedStyle(section.querySelector('.t-toggle-thumb')).animationName === 'none' &&
            ['.t-skel-content', '.explorer-icon', '.explorer-row-actions'].every(selector => parseFloat(getComputedStyle(section.querySelector(selector)).transitionDuration) === 0);
        })()`)
        if (!noExplorerMotion) throw new Error('Explorer animates with reduced motion')
        await execute(`${search}.focus()`)
        await win.webContents.insertText('plain')
        await click(win, 'button[title="Clear search"]')
        if (await execute(`!!${explorer}.querySelector('.is-clearing')`)) throw new Error('Explorer played clear dissolve with reduced motion')
      } finally {
        cdp.detach()
      }

      const textWidth = `(() => {
        const text = ${renderedMarkdown}.querySelector('h1').firstChild;
        const range = document.createRange();
        range.setStart(text, 0); range.setEnd(text, 4);
        return range.getBoundingClientRect().width;
      })()`
      const defaultWidth = await execute(textWidth)
      await wait(win, `${zoomInput}.value === '100' && ${fontSizeInput}.value === '13' && getComputedStyle(${renderedMarkdown}).fontSize === '13px'`, 'Markdown reader defaults are wrong')
      const defaultViewportWidth = await width(preview)
      cdp.attach('1.3')
      try {
        await cdp.sendCommand('Page.bringToFront')
        await execute(`(${zoomInput}).focus()`)
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 })
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 })
      } finally {
        cdp.detach()
      }
      await wait(win, `${zoomInput}.getAttribute('aria-valuetext') === '200%' && getComputedStyle(${renderedMarkdown}).fontSize === '13px' && ${textWidth} >= ${defaultWidth * 1.95}`, 'Zoom did not scale the document independently of its font size')
      if (await width(preview) !== defaultViewportWidth) throw new Error('Zoom resized the preview viewport')
      await execute(`const size = ${fontSizeInput}; size.value = '18'; size.dispatchEvent(new Event('change', { bubbles: true }));`)
      await wait(win, `${zoomInput}.value === '200' && getComputedStyle(${renderedMarkdown}).fontSize === '18px' && ${textWidth} > ${defaultWidth * 2.5}`, 'Font size did not resize Markdown independently of zoom')

      const monaco = 'document.querySelector(".monaco-editor")'
      const source = `${monaco}?.querySelector('.view-lines')?.textContent`
      await click(win, fileToggle)
      await wait(win, `${source}?.includes('Workspace') && !${preview} && !${readerControls} && getComputedStyle(${monaco}.querySelector('.view-lines')).fontSize === '13px'`, 'Reader controls affected the Monaco source view')
      const editedReadme = '# Unsaved Markdown\n\nStill **the same file**.'
      cdp.attach('1.3')
      try {
        await cdp.sendCommand('Page.bringToFront')
        const point = await execute(`(() => {
          const { left, top } = ${monaco}.querySelector('.view-lines').getBoundingClientRect();
          return { x: Math.round(left + 16), y: Math.round(top + 8) };
        })()`)
        await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
        await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
        await wait(win, `${monaco}.contains(document.activeElement)`, 'Monaco failed to take keyboard focus')
        const modifiers = process.platform === 'darwin' ? 4 : 2 // Meta or Control (CDP bitmask).
        const selectAll = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers }
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...selectAll })
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...selectAll })
        await cdp.sendCommand('Input.insertText', { text: editedReadme })
      } finally {
        cdp.detach()
      }
      await wait(win, `${source}?.includes('Unsaved')`, 'Monaco did not receive the source edit')
      const toggle = `document.querySelector(${JSON.stringify(fileToggle)})`
      await execute(`window.markdownSmokeEditor = ${monaco}; ${toggle}.focus(); ${toggle}.click()`)
      await wait(win, `${preview}?.querySelector('h1')?.textContent === 'Unsaved Markdown' && document.activeElement === ${toggle} && ${monaco}.getClientRects().length === 0 && !!${monaco}.closest('[inert]')`, 'Preview did not show unsaved Markdown, hide Monaco, or keep toggle focus')
      if (fileWrites.length) throw new Error('Switching to preview unexpectedly saved the file')
      await click(win, fileToggle)
      await wait(win, `${source}?.includes('Unsaved') && ${monaco} === window.markdownSmokeEditor && ${monaco}.getClientRects().length > 0`, 'Markdown source or its Monaco widget did not survive the preview round trip')
      await click(win, 'button[title="Go to root"]')
      await wait(win, `${explorer}.innerText.includes('plain.txt')`, 'Root did not restore plain text entry')
      cdp.attach('1.3')
      try {
        await cdp.sendCommand('Page.bringToFront')
        await execute(`document.querySelector(${JSON.stringify(explorerFile(plainPath))}).focus()`)
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
      } finally {
        cdp.detach()
      }
      await wait(win, `${source}?.includes('Plain') && !${toggle}`, 'Keyboard activation did not open the source-only file')
      await click(win, readmeTab)
      await wait(win, `${source}?.includes('Unsaved') && ${toggle}?.getAttribute('aria-pressed') === 'true'`, 'Switching tabs lost the Markdown source mode or draft')
      await click(win, fileToggle)
      await wait(win, `${zoomInput}?.value === '200' && ${fontSizeInput}?.value === '18'`, 'Reader settings did not survive switching modes and file tabs')
      await execute(`[...${preview}.closest('section').querySelectorAll('header button')].find(button => button.textContent.trim() === 'Save').click()`)
      await wait(win, `!![...${preview}.closest('section').querySelectorAll('header button')].find(button => button.textContent.trim() === 'Save' && button.disabled)`, 'Preview did not finish saving')
      if (fileWrites.length !== 1 || fileWrites[0].content !== editedReadme || fileWrites[0].path !== readmePath || fileWrites[0].expectedHash !== 'fixture-hash') {
        throw new Error(`Saving from preview did not use the existing file save contract: ${JSON.stringify(fileWrites)}`)
      }
      if (JSON.stringify(fileReads) !== JSON.stringify([readmePath, guidePath, plainPath])) throw new Error(`Unexpected file reads: ${fileReads.join(', ')}`)
      await click(win, `[role="tab"][title=${JSON.stringify(terminalTab)}]`)
      await wait(win, `!!document.querySelector('.xterm') && document.querySelector('.xterm-rows')?.textContent.includes('Fixture terminal ready') && !${preview}`, 'Terminal did not resume after visiting file tabs')
      if (terminalCreates.length !== 1) throw new Error('Switching between file preview and terminal restarted the session')

      const git = `document.querySelector('[aria-label="Git repository"]')`
      const terminal = `document.querySelector('[aria-label="Terminal dock"]')`
      await execute(`[...document.querySelectorAll('[aria-label="Workspace panels"] button')].find(button => button.textContent === 'Git').click()`)
      await wait(win, `${git}?.querySelector('h2')?.textContent === 'Fixture repository' && !!${git}?.querySelector('[aria-label="Commit history"] svg')`, 'Git overview or commit graph did not render')
      fieldFocusDebugger.attach('1.3')
      await fieldFocusDebugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      for (const dark of [false, true]) {
        for (const custom of [false, true]) {
          await execute(`document.documentElement.classList.toggle('dark', ${dark}); localStorage.setItem('chat:customThemeEnabled', '${custom}'); window.dispatchEvent(new Event('chatCustomThemeChange'));`)
          await wait(win, `(() => {
            const style = (root, selector) => getComputedStyle(root.querySelector(selector));
            const panel = ${git}, terminal = ${terminal};
            const card = style(panel, '.workspace-git-card');
            const header = style(terminal, 'header strong');
            const control = style(terminal, 'header button');
            const tab = style(terminal, '[data-active="true"]');
            const ctx = document.createElement('canvas').getContext('2d');
            const alpha = (color) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return ctx.getImageData(0, 0, 1, 1).data[3]; };
            const Y = (...layers) => {
              ctx.clearRect(0, 0, 1, 1);
              for (const color of layers) { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); }
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            const contrast = (layers, fg, min) => { const a = Y(...layers), b = Y(...layers, fg); return Math.max(a,b) / Math.min(a,b) >= min; };
            const canvas = getComputedStyle(document.getElementById('root')).backgroundColor;
            const pane = getComputedStyle(terminal).backgroundColor;
            const cardLayers = [canvas, card.backgroundColor];
            return alpha(getComputedStyle(panel).backgroundColor) === 0 && alpha(card.backgroundColor) <= 64 &&
              card.borderTopWidth === '0px' && contrast(cardLayers, style(panel, 'h2').color, 4.5) &&
              contrast(cardLayers, style(panel, '.workspace-muted').color, 4.5) && contrast([canvas, pane], header.color, 4.5) &&
              contrast([canvas, pane, tab.backgroundColor], tab.color, 4.5) && contrast([canvas, pane, control.backgroundColor], control.color, 3) &&
              control.width === '44px' && control.height === '44px' && control.borderTopWidth === '0px' &&
              (!${custom} || header.color === '${dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)'}');
          })()`, `Git transparency or dock contrast failed (dark=${dark}, custom=${custom})`)
          await checkFieldFocus(`${git}?.querySelector('input[aria-label="New branch name"]')`, custom, dark)
        }
      }
      await fieldFocusDebugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
      fieldFocusDebugger.detach()
      await click(win, '.workspace-git-row button[title="plain.txt"]')
      await wait(win, `${git}?.querySelector('button[title="plain.txt"]')?.getAttribute('aria-pressed') === 'true'`, 'Git file selection did not update')
      await click(win, 'button[aria-label="Stage file"]')
      await wait(win, `${git}?.querySelector('[role="status"]')?.textContent === 'Staged plain.txt' && !!${git}?.querySelector('button[aria-label="Unstage file"]')`, 'Git stage did not update the row and feedback')
      await click(win, 'button[aria-label="Unstage file"]')
      await wait(win, `${git}?.querySelector('[role="status"]')?.textContent === 'Unstaged plain.txt' && !!${git}?.querySelector('button[aria-label="Stage file"]')`, 'Git unstage did not update the row and feedback')
      await click(win, 'button[aria-label="Dismiss Git feedback"]')
      await click(win, '.workspace-git-row button[aria-label="Open diff"]')
      await wait(win, `!!document.querySelector('[aria-label="Git diff dock"] .monaco-editor')`, 'Git diff did not open in the dock')
      await click(win, 'button[title="Terminal sessions"]')
      await click(win, `[role="tab"][title=${JSON.stringify(terminalTab)}]`)
      const terminalClose = '[aria-label="Terminal dock"] button[aria-label="Close terminal"]'
      await wait(win, `!!document.querySelector(${JSON.stringify(terminalClose)})`, 'Expected the terminal dock to remain mounted')
      await click(win, terminalClose)
      await wait(win, emptyTerminal, 'Closing the last session did not restore the terminal empty state')
      for (let i = 0; i < 100 && terminalKills === 0; i++) await new Promise(resolve => setTimeout(resolve, 50))
      if (terminalKills !== 1) throw new Error('Closing the last session did not stop the terminal exactly once')
      if (unexpected.size) throw new Error(`Unexpected fixture API requests: ${[...unexpected].join(', ')}`)
      console.log('Right bar smoke passed: button tooltips, Explorer row activation, Notes, Markdown editing and preview, terminal empty state and dock sizing, translucent Git panel, stage/unstage and diff flow, light/dark contrast and reduced motion')
      exit = 0; return
    }
    if (expandedPaddingOnly) {
      const win = windows[0]
      const slider = `document.getElementById('expanded-chat-padding')`
      const transcript = `document.querySelector('[data-bottom-sentinel]')?.parentElement`
      const padding = `(() => { const el = ${transcript}; if (!el) return [NaN, NaN]; const style = getComputedStyle(el); return [parseFloat(style.paddingInlineStart), parseFloat(style.paddingInlineEnd)] })()`
      const toggleTree = label => win.webContents.executeJavaScript(`(() => {
        const button = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '${label}' || b.textContent.trim() === '${label}');
        if (!button) throw new Error('Missing tree toggle: ${label}');
        button.click();
      })()`)
      await wait(win, `document.body.innerText.includes('Expanded transcript fixture.')`, 'Fixture message did not render')
      await wait(win, `${padding}.every(n => n === 0)`, 'Tree-visible transcript got extra padding')
      await toggleTree('Hide tree view')
      await wait(win, `${padding}.every(n => n === 48)`, 'Missing default expanded padding')
      await win.webContents.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Comma', ctrlKey: true }))`)
      await wait(win, `(${slider})?.value === '48'`, 'Expanded chat padding slider missing its default')
      const moveSlider = value => win.webContents.executeJavaScript(`(() => {
        const input = ${slider};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${value}');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`)
      await moveSlider(0)
      await wait(win, `${padding}.every(n => n === 0) && localStorage.getItem('chat:expandedPadding') === '0'`, 'Zero did not restore the base gutters')
      await moveSlider(360)
      // The 640px cap includes the space a classic native scrollbar may reserve.
      await wait(win, `(() => { const [start, end] = ${padding}; const el = ${transcript}; return (${slider})?.max === '360' && start > 48 && start === end && el.offsetWidth - start - end >= 638 && localStorage.getItem('chat:expandedPadding') === '360' })()`, 'Slider did not save the new maximum or preserve readable width')

      for (const dark of [false, true]) {
        for (const custom of [false, true]) {
          await win.webContents.executeJavaScript(`(() => {
            document.documentElement.classList.toggle('dark', ${dark});
            localStorage.setItem('chat:customThemeEnabled', '${custom}');
            localStorage.setItem('chat:customTheme', JSON.stringify({colors:{settingsCustomThemesCardBg:{light:'#f3f7ff',dark:'#182437'},settingsCustomThemesTitleText:{light:'#123456',dark:'#e0ecff'},settingsCustomThemesPrimaryButtonBg:{light:'#1555a6',dark:'#84c5ff'}}}));
            window.dispatchEvent(new Event('chatCustomThemeChange'));
          })()`)
          await wait(win, `(() => {
            const input = ${slider};
            const card = input.closest('section');
            const accent = getComputedStyle(input).accentColor;
            if (getComputedStyle(input).colorScheme !== '${dark ? 'dark' : 'normal'}') return false;
            if (${custom} && accent !== '${dark ? 'rgb(132, 197, 255)' : 'rgb(21, 85, 166)'}') return false;
            const ctx = document.createElement('canvas').getContext('2d');
            const luminance = (color, backdrop) => {
              ctx.fillStyle = '${dark ? 'black' : 'white'}'; ctx.fillRect(0, 0, 1, 1);
              if (backdrop) { ctx.fillStyle = backdrop; ctx.fillRect(0, 0, 1, 1); }
              ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
              const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            const bg = getComputedStyle(card).backgroundColor;
            const contrast = color => { const a = luminance(color, bg) + 0.05, b = luminance(bg) + 0.05; return Math.max(a, b) / Math.min(a, b); };
            return contrast(getComputedStyle(input.labels[0]).color) >= 4.5 && contrast(getComputedStyle(document.getElementById('expanded-chat-padding-help')).color) >= 4.5 && contrast(accent) >= 3;
          })()`, 'Slider contrast or theme colors did not match (dark=' + dark + ', custom=' + custom + ')')
        }
      }

      await click(win, 'button[aria-label="Close settings"]')
      await wait(win, `!(${slider}) && (() => { const el = ${transcript}; return el.scrollHeight - el.clientHeight > 240 })()`, 'Scrollable transcript fixture missing')
      // Use Chromium wheel input so the browser has to hit-test and scroll the empty gutter itself.
      win.webContents.debugger.attach('1.3')
      try {
        await win.webContents.executeJavaScript(`(() => { const el = ${transcript}; el.scrollTop = (el.scrollHeight - el.clientHeight) / 2 })()`)
        for (const [side, deltaY] of [['left', 120], ['right', -120]]) {
          const pointer = await win.webContents.executeJavaScript(`(() => {
            const el = ${transcript};
            const pane = el.parentElement.getBoundingClientRect();
            const content = el.querySelector('[data-bottom-sentinel]').getBoundingClientRect();
            return {
              x: ${side === 'left' ? '(pane.left + content.left)' : '(pane.right + content.right)'} / 2,
              y: (pane.top + pane.bottom) / 2,
              scrollTop: el.scrollTop,
            };
          })()`)
          await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pointer.x, y: pointer.y, deltaX: 0, deltaY })
          await wait(win, `(${transcript}).scrollTop ${deltaY > 0 ? '>' : '<'} ${pointer.scrollTop}`, `Transcript did not scroll from the ${side} gutter`)
        }
      } finally {
        win.webContents.debugger.detach()
      }
      const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve))
      win.reload()
      await reloaded
      await wait(win, `${padding}.every(n => n > 48)`, 'Expanded padding did not survive reload')
      win.setContentSize(390, 844)
      await wait(win, `innerWidth <= 390 && ${padding}.every(n => n === 0)`, 'Narrow view should retain its base gutters')
      win.setContentSize(1280, 900)
      await wait(win, `${padding}.every(n => n > 48)`, 'Desktop padding did not return after resize')
      await toggleTree('Show tree view')
      await wait(win, `${padding}.every(n => n === 0)`, 'Reopening the branch tree did not restore split-view gutters')
      console.log('Expanded chat padding smoke passed: both wheel gutters, slider, tree toggle, reload, responsive width, and light/dark/custom contrast')
      exit = 0; return
    }
    if (process.argv.includes('--provider-models')) {
      const win = windows[0]
      const initialModel = `Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'glm-5.1')`
      await wait(win, initialModel, 'Bundled model not shown')
      const file = await registryModule.exports.ensureProviderModelsFile(root)
      fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { zai: {
        models: [{ id: 'glm-4.6', label: 'Fixture model' }], hidden: ['glm-5.1'], defaultModel: 'glm-4.6',
      } } }))
      const settingsButton = text => `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(text)})`
      const section = `Array.from(document.querySelectorAll('section > button')).find(b => b.querySelector('span span')?.textContent === 'Provider models')`
      await win.webContents.executeJavaScript(`location.hash = '/settings'`)
      await wait(win, `!!(${section})`, 'Provider models settings missing')
      await win.webContents.executeJavaScript(`(${section}).click()`)
      const reload = async () => win.webContents.executeJavaScript(`(${settingsButton('Reload models')}).click()`)
      await reload()
      await wait(win, `document.querySelector('[role="status"]')?.textContent === 'Models reloaded.' || document.body.innerText.includes('Models reloaded.')`, 'Registry reload did not succeed')
      if (await win.webContents.executeJavaScript(`!!(${settingsButton('Open model overrides')})`)) throw new Error('Browser unexpectedly exposes native file opening')
      for (const dark of [false, true]) {
        await win.webContents.executeJavaScript(`(()=>{
          document.documentElement.classList.toggle('dark', ${dark});
          localStorage.setItem('chat:customThemeEnabled','true');
          localStorage.setItem('chat:customTheme',JSON.stringify({colors:{settingsSolidColorSectionBg:{light:'#ffffff',dark:'#142030'},toolJobsPrimaryText:{light:'#123456',dark:'#ffffff'},toolJobsMutedText:{light:'#304860',dark:'#d0e0f0'},settingsCustomThemesButtonText:{light:'#183250',dark:'#eef4fa'}}}));
          window.dispatchEvent(new Event('chatCustomThemeChange'));
        })()`)
        await wait(win, `getComputedStyle(${settingsButton('Reload models')}).color === ${JSON.stringify(dark ? 'rgb(238, 244, 250)' : 'rgb(24, 50, 80)')}`, 'Registry button theme color mismatch')
        await wait(win, `getComputedStyle((${section}).closest('section')).backgroundColor === ${JSON.stringify(dark ? 'rgb(20, 32, 48)' : 'rgb(255, 255, 255)')}`, 'Registry section theme color mismatch')
      }
      fs.writeFileSync(file, '{broken')
      await reload()
      await wait(win, `document.body.innerText.includes('Keeping the last valid model list.')`, 'Invalid registry warning missing')
      for (const client of windows) {
        await client.webContents.executeJavaScript(`location.hash = '/settings'`)
        await wait(client, `!!(${section})`, 'Client could not open settings')
        await client.webContents.executeJavaScript(`location.hash = '/chat/p1/c1'`)
        await wait(client, `!!(${settingsButton('Fixture model')})`, 'Last valid custom label not visible in picker')
        if (await client.webContents.executeJavaScript(initialModel)) throw new Error('Hidden model still visible')
      }
      console.log('PASS browser model registry override, invalid edit retention, shared picker, and light/dark custom theme controls')
      exit = 0
      return
    }
    if (selectionCopyOnly) {
      const win = windows[0]
      const execute = script => win.webContents.executeJavaScript(script)
      const group = `document.querySelector('[role="group"][aria-label="Copy selection"]')`
      const prose = `document.querySelector('[id="message-selection-fixture"] .chat-markdown')`
      const escape = () => execute(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
      await wait(win, `${prose}?.querySelector('strong')?.textContent === 'bold words'`, 'Virtualized selection fixture did not render')
      await execute(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.fixtureCopied = text } } })`)
      const select = (start, startOffset, end, endOffset, atEdge = false) => execute(`(() => {
        const prose = ${prose};
        const start = prose.querySelector(${JSON.stringify(start)}).firstChild;
        const end = prose.querySelector(${JSON.stringify(end)}).lastChild;
        const range = document.createRange();
        range.setStart(start, ${startOffset}); range.setEnd(end, ${endOffset === null ? 'end.length' : endOffset});
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        const rect = range.getBoundingClientRect();
        start.parentElement.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: ${atEdge ? 'innerWidth - 1' : 'rect.left'}, clientY: ${atEdge ? 'innerHeight - 1' : 'rect.top'} }));
      })()`)
      const assertCopy = async (label, expected, feedback) => {
        await click(win, `button[aria-label="${label}"]`)
        await wait(win, `window.fixtureCopied === ${JSON.stringify(expected)} && !!document.querySelector('button[aria-label="${feedback}"]')`, `${label} failed (expected ${JSON.stringify(expected)}, copied ${JSON.stringify(await execute('window.fixtureCopied'))})`)
      }
      await select('strong', 1, 'strong', 7, true)
      await wait(win, `!!${group}`, 'Split copy group missing')
      if (!await execute(`Array.from(${group}.children).every(button => {
        const { right, bottom } = button.getBoundingClientRect(); return right < innerWidth && bottom < innerHeight;
      })`)) throw new Error('A copy action is clipped by the edge of the viewport')
      const controls = await execute(`Array.from(${group}.children, button => ({ title: button.title, bounds: button.getBoundingClientRect().toJSON(), icon: !!button.querySelector('svg') }))`)
      if (controls.length !== 2 || controls[0].title !== 'Copy as plain text' || controls[1].title !== 'Copy as Markdown' ||
          controls[0].bounds.right > controls[1].bounds.left || controls[0].bounds.width !== controls[1].bounds.width ||
          controls[0].bounds.top !== controls[1].bounds.top || controls.some(control => !control.icon)) {
        throw new Error(`Split copy buttons do not occupy equal left/right halves: ${JSON.stringify(controls)}`)
      }
      await execute('window.getSelection().removeAllRanges()') // The snapshot is independent of the live range.
      await assertCopy('Copy as plain text', 'old wo', 'Copied as plain text')
      await assertCopy('Copy as Markdown', '**old wo**', 'Copied as Markdown')
      await escape()
      await wait(win, `!${group}`, 'Escape did not dismiss the menu')
      const [start, end] = await execute(`(() => {
        const bold = ${prose}.querySelector('strong');
        bold.scrollIntoView({ block: 'center', behavior: 'instant' });
        const text = bold.firstChild;
        const range = document.createRange();
        return [1, 7].map(offset => {
          range.setStart(text, offset); range.collapse(true);
          const rect = range.getBoundingClientRect();
          return { x: rect.x, y: rect.y + rect.height / 2 };
        });
      })()`)
      const cdp = win.webContents.debugger
      cdp.attach('1.3')
      try {
        await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
        const mouse = (type, point, button, buttons) => cdp.sendCommand('Input.dispatchMouseEvent', { type, ...point, button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1 })
        await mouse('mouseMoved', start, 'none', 0)
        await mouse('mousePressed', start, 'left', 1)
        await mouse('mouseMoved', { x: (start.x + end.x) / 2, y: start.y }, 'left', 1)
        await mouse('mouseMoved', end, 'left', 1)
        await mouse('mouseReleased', end, 'left', 0)
        const draggedText = await execute('window.getSelection().toString()')
        if (draggedText !== 'old wo') {
          const hit = await execute(`document.elementFromPoint(${start.x}, ${start.y})?.outerHTML.slice(0, 250)`)
          throw new Error(`Mouse drag selected ${JSON.stringify(draggedText)} from ${JSON.stringify(start)} to ${JSON.stringify(end)} (hit: ${hit})`)
        }
        const midpoint = { x: (start.x + end.x) / 2, y: start.y }
        await mouse('mousePressed', midpoint, 'right', 2)
        await mouse('mouseReleased', midpoint, 'right', 0)
        await wait(win, `!!${group}`, 'Mouse right-click did not open the split action')
        const target = await execute(`(() => {
          const { x, y, width, height } = ${group}.lastElementChild.getBoundingClientRect();
          return { x: x + width / 2, y: y + height / 2 };
        })()`)
        await mouse('mouseMoved', target, 'none', 0)
        await mouse('mousePressed', target, 'left', 1)
        await mouse('mouseReleased', target, 'left', 0)
        await wait(win, `window.fixtureCopied === '**old wo**' && ${group}?.lastElementChild.title === 'Copied as Markdown'`, 'Mouse click did not copy the Markdown selection')
        await mouse('mouseMoved', { x: 1, y: 1 }, 'none', 0)
      } finally {
        cdp.detach()
      }
      await escape()
      await select('strong', 0, 'a', null)
      await assertCopy('Copy as Markdown', '**bold words** and [a link](https://example.com)', 'Copied as Markdown')
      await escape()
      await select('strong', 10, 'a', 0)
      await assertCopy('Copy as Markdown', 'and', 'Copied as Markdown')
      await escape()
      await select('li', 0, 'li', null)
      await assertCopy('Copy as Markdown', '- List item', 'Copied as Markdown')
      await escape()
      await select('pre .hljs-keyword', 0, 'pre .hljs-number', null)
      await assertCopy('Copy as Markdown', '```js\nconst sample = 1\n```', 'Copied as Markdown')
      await escape()
      await select('strong', 0, 'strong', null)
      for (const dark of [false, true]) {
        for (const custom of [false, true]) {
          const palette = dark ? ['#242435', '#e8e5ff'] : ['#eef4ff', '#20334d']
          await execute(`document.documentElement.classList.toggle('dark', ${dark});
            localStorage.setItem('chat:customTheme', JSON.stringify({ colors: {
              settingsCustomThemesButtonBg: { light: '#eef4ff', dark: '#242435' },
              settingsCustomThemesButtonText: { light: '#20334d', dark: '#e8e5ff' },
            } }));
            localStorage.setItem('chat:customThemeEnabled', '${custom}');
            window.dispatchEvent(new Event('chatCustomThemeChange'))`)
          await wait(win, `(() => {
            const group = ${group};
            const ctx = document.createElement('canvas').getContext('2d');
            const color = (fill) => { ctx.fillStyle = fill; return ctx.fillStyle; };
            const luminance = fill => {
              ctx.fillStyle = fill; ctx.fillRect(0, 0, 1, 1);
              const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3)
                .map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            return Array.from(group.children).every(button => {
              const style = getComputedStyle(button);
              if (${custom} && (color(style.backgroundColor) !== '${palette[0]}' || color(style.color) !== '${palette[1]}')) return false;
              if (!${custom} && style.getPropertyValue('--selection-copy-bg').trim()) return false;
              const bg = luminance(style.backgroundColor), fg = luminance(style.color);
              return Math.max(bg, fg) / Math.min(bg, fg) >= 4.5;
            });
          })()`, `Split button contrast or theme tokens failed (dark=${dark}, custom=${custom})`)
        }
      }
      await escape()
      await execute(`window.getSelection().removeAllRanges(); ${prose}.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`)
      await wait(win, `!${group} && !!document.querySelector('.fixed > [role="toolbar"] button[title="Copy content"]')`, 'The regular message menu lost its copy action')
      console.log('PASS virtualized chat split copy: partial formatting, exact clipboard payloads, dismissal, and light/dark theme contrast')
      exit = 0; return
    }
    if (messageHistoryOnly) {
      const win = windows[0]
      const editButton = 'button[aria-label="Edit prompt"]'
      const editor = 'textarea[placeholder="Edit your message..."]'
      const composer = 'textarea[placeholder="Type your message..."]'
      const selector = query => `document.querySelector(${JSON.stringify(query)})`
      const key = (query, key) => win.webContents.executeJavaScript(`${selector(query)}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true })}))`)
      const edit = async value => {
        await click(win, editButton)
        await wait(win, `!!${selector(editor)}`, 'Inline editor missing')
        await win.webContents.executeJavaScript(`(() => { const input = ${selector(editor)}; input.focus(); input.select() })()`)
        await win.webContents.insertText(value)
        await wait(win, `${selector(editor)}.value === ${JSON.stringify(value)}`, 'Inline draft did not update')
      }
      await wait(win, `!!${selector(editButton)}`, 'Edit action missing')
      await edit('Discarded draft')
      await key(editor, 'Escape')
      await wait(win, `!${selector(editor)}`, 'Cancel did not close the editor')
      await edit('Edited prompt\n')
      await key(editor, 'Enter')
      await wait(win, `!${selector(editor)} && document.body.innerText.includes('Edited prompt')`, 'Inline edit was not applied')
      if (edits.length !== 1 || edits[0] !== 'Edited prompt') throw new Error('Unexpected inline edit payload')
      await win.webContents.executeJavaScript(`(() => { const input = ${selector(composer)}; input.focus(); input.setSelectionRange(0, 0) })()`)
      await key(composer, 'ArrowUp')
      await wait(win, `${selector(composer)}.value === 'Edited prompt\\n'`, 'Composer did not recall raw inline edit')
      await win.webContents.executeJavaScript(`${selector(composer)}.setSelectionRange(0, 0)`)
      await key(composer, 'ArrowUp')
      if (await win.webContents.executeJavaScript(`${selector(composer)}.value`) !== 'Edited prompt\n') throw new Error('Cancelled edit leaked into the history')
      await win.webContents.executeJavaScript(`(() => { const input = ${selector(composer)}; input.setSelectionRange(input.value.length, input.value.length) })()`)
      await key(composer, 'ArrowDown')
      await wait(win, `${selector(composer)}.value === ''`, 'Composer did not return to the original draft in one step')
      console.log('PASS inline edits share the composer history once, preserving raw text and ignoring cancelled drafts')
      exit = 0; return
    }
    if (compactContextOnly) {
      const win = windows[0]
      const meter = `document.querySelector('svg[role="meter"][aria-label="Context usage"]')`
      const expandedTint = `document.querySelector('.composer-controls-left').style.backgroundImage`
      await wait(win, `!${meter} && ${expandedTint}.includes('linear-gradient')`, 'Missing expanded fill or unexpected outline')
      win.setContentSize(390, 844)
      await wait(win, `(() => {
        const svg = ${meter}, [track, progress] = svg?.querySelectorAll('path') ?? [];
        const percent = Number(svg?.getAttribute('aria-valuenow'));
        return percent >= 85 && percent < 86 && track.getTotalLength() > 0 &&
          progress.getAttribute('d') === track.getAttribute('d') && progress.getAttribute('pathLength') === '1' &&
          Math.abs(parseFloat(getComputedStyle(progress).strokeDasharray) - percent / 100) < 0.00001 &&
          getComputedStyle(progress).fill === 'none' && getComputedStyle(svg).pointerEvents === 'none';
      })()`, 'Compact meter did not trace the composer outline at the expected percentage').catch(async error => {
        const state = await win.webContents.executeJavaScript(`(${meter})?.outerHTML`)
        throw new Error(`${error.message}\nMeter: ${state}`)
      })
      const checkStroke = (color, mode) => wait(win, `(() => {
        const stroke = getComputedStyle((${meter}).lastElementChild).stroke;
        if (stroke !== '${color}') return false;
        const ctx = document.createElement('canvas').getContext('2d');
        const luminance = color => {
          ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
          return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
            const value = ctx.getImageData(0, 0, 1, 1).data[i] / 255;
            return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          }, 0);
        };
        const levels = [luminance(stroke), luminance(getComputedStyle(document.documentElement).backgroundColor)].sort((a, b) => a - b);
        return (levels[1] + 0.05) / (levels[0] + 0.05) >= 3;
      })()`, 'Incorrect outline color or insufficient contrast in ' + mode)
      for (const dark of [false, true]) {
        await win.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark})`)
        await checkStroke(dark ? 'rgb(251, 191, 36)' : 'rgb(180, 83, 9)', dark ? 'default dark' : 'default light')
      }
      await win.webContents.executeJavaScript(`localStorage.setItem('chat:customThemeEnabled','true');localStorage.setItem('chat:customTheme',JSON.stringify({colors:{chatProgressBarFill:{light:'#17448a',dark:'#99eeff'}}}));window.dispatchEvent(new Event('chatCustomThemeChange'))`)
      await checkStroke('rgb(153, 238, 255)', 'custom dark')
      await win.webContents.executeJavaScript(`document.documentElement.classList.remove('dark')`)
      await checkStroke('rgb(23, 68, 138)', 'custom light')
      await win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('chatUi:tokenUsageVisibilityChange', {detail:false}))`)
      await wait(win, `!${meter}`, 'Disabling token usage did not hide the outline meter')
      console.log('PASS compact context outline, proportional stroke, expanded fill, light/dark and custom colors, and preference toggle')
      exit = 0; return
    }
    if (inlineAppsOnly) {
      const win = windows[0]
      const viewer = '#message-app [aria-label="Open tool output viewer"]'
      await wait(win, `!!document.querySelector('#message-app iframe[title="HTML Preview"]') && !!document.querySelector('[data-agent-steps] button[aria-expanded="false"]')`, 'The app did not stay inline next to collapsed steps')
      const headless = await win.webContents.executeJavaScript(`(() => {
        const card = [...document.querySelectorAll('#message-app [data-chat-block="tool"]')].find(card => card.textContent.includes('mcp__demo__lookup'));
        return !!card && !card.querySelector('[aria-label="Load app"]');
      })()`)
      if (!headless) throw new Error('JSON-only MCP calls should have no Load app control')
      for (const dark of [false, true]) {
        await win.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark})`)
        const minimumContrast = `(function () {
          const button = document.querySelector(${JSON.stringify(viewer)});
          const css = getComputedStyle(button);
          const expected = css.getPropertyValue('${dark ? '--color-neutral-300' : '--color-neutral-600'}').trim();
          const ctx = document.createElement('canvas').getContext('2d', { colorSpace: 'srgb' });
          const pixel = color => {
            ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
            return ctx.getImageData(0, 0, 1, 1).data;
          };
          const foreground = pixel(css.color), fill = pixel(css.backgroundColor), canvas = pixel(getComputedStyle(document.body).backgroundColor);
          const background = [0, 1, 2].map(i => (fill[i] * fill[3] + canvas[i] * (255 - fill[3])) / 255);
          const luminance = rgb => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
            const value = rgb[i] / 255;
            return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          }, 0);
          const levels = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
          return !!expected && pixel(expected).every((channel, i) => channel === foreground[i]) && (levels[1] + 0.05) / (levels[0] + 0.05) >= 4.5;
        })()`
        await wait(win, minimumContrast, `Viewer lost its text palette or contrast in ${dark ? 'dark' : 'light'} mode`)
      }
      await win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('groupToolReasoningRunsChange', {detail:false}))`)
      await wait(win, `!!document.querySelector('#message-app iframe[title="HTML Preview"]') && !document.querySelector('[data-agent-steps]')`, 'The app did not stay inline when grouping was turned off')
      await click(win, viewer)
      await wait(win, `!!document.querySelector('[role="dialog"][aria-label="HTML tool viewer"]') && !!document.querySelector('[aria-label="Favorite tool output"]')`, 'The custom app Viewer did not open the registered result')
      console.log('PASS inline custom app outside Agent steps, Viewer opens, JSON-only MCP controls, and light/dark viewer contrast')
      exit = 0; return
    }
    if (groupedStepsOnly) {
      const win = windows[0]
      await wait(win, `(() => {
        const groups = [...document.querySelectorAll('[data-agent-steps]')];
        const prose = [...document.querySelectorAll('.chat-markdown')].filter(node => node.textContent === 'Checking.');
        return groups.length === 2 && prose.length === 1 && !prose[0].closest('[data-agent-steps]') &&
          (groups[0].compareDocumentPosition(prose[0]) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          (prose[0].compareDocumentPosition(groups[1]) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          groups.every(group => group.textContent.includes('1 completed')) && document.body.innerText.includes('Fixture failure');
      })()`, 'Mixed stored steps did not form exactly two groups around one visible paragraph')
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('[data-agent-steps] button[aria-expanded="false"]')].forEach(button => button.click())`)
      await wait(win, `(() => {
        const [before, after] = document.querySelectorAll('[data-agent-steps]');
        return before?.innerText.includes('Before the prose') && before.innerText.includes('read_file') &&
          after?.innerText.includes('todo_list') && after.innerText.includes('After the tool');
      })()`, 'Expanded history lost reasoning or tools at a persisted message boundary')
      for (const dark of [false, true]) {
        await win.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark})`)
        await wait(win, `(() => {
          const ctx = document.createElement('canvas').getContext('2d', { colorSpace: 'srgb' });
          const luminance = color => {
            ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
            return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
              const v = ctx.getImageData(0, 0, 1, 1).data[i] / 255;
              return sum + weight * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
            }, 0);
          };
          const bg = luminance(getComputedStyle(document.documentElement).backgroundColor);
          const labels = [...document.querySelectorAll('[data-agent-steps] button[aria-expanded] span')].filter(el => el.textContent === 'Agent steps');
          return labels.length === 2 && labels.every(el => {
            const fg = luminance(getComputedStyle(el).color);
            return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5;
          });
        })()`, 'Agent steps label contrast in ' + (dark ? 'dark' : 'light') + ' mode')
      }
      await win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('groupToolReasoningRunsChange', {detail:false}))`)
      await wait(win, `!document.querySelector('[data-agent-steps]') && document.body.innerText.includes('Checking.') && document.body.innerText.includes('todo_list')`, 'Disabling grouping hid transcript blocks')
      console.log('PASS saved mixed reasoning/text/tools group across rows, light/dark label contrast, ungrouped transcript')
      await win.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('groupToolReasoningRunsChange', {detail:true}))`)
      // Replay the same production-shaped transcript, including a live continuation after
      // the mixed row persists. No second disclosure may appear at that handoff.
      await fill(win, 'Fixture prompt for a new run')
      await click(win, 'button[title="Send message"]')
      const deadline = Date.now() + 10000
      while ((!run || !subscribers.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
      if (!run || !subscribers.size) throw new Error('Missing grouped-steps live stream')
      const firstGroup = `document.getElementById('message-group-live-first')`
      const lastGroup = `document.getElementById('message-group-live-mixed:2')`
      for (const [turn, message] of persistedSteps('u1', 'live-').slice(0, 2).entries()) {
        publish({ type: 'tool_loop', status: 'turn_started', turn: turn + 1 })
        rows.push(message); publish({ type: 'assistant_message_persisted', message })
      }
      await wait(win, `!!${firstGroup} && !!${lastGroup}`, 'The two new persisted groups are missing')
      const groupCount = await win.webContents.executeJavaScript(`document.querySelectorAll('[data-agent-steps]').length`)
      publish({ type: 'tool_loop', status: 'turn_started', turn: 3 })
      publish({ type: 'chunk', part: 'reasoning', delta: 'Live continuation' })
      await win.webContents.executeJavaScript(`${lastGroup}.querySelector('button').click()`)
      await wait(win, `${lastGroup}.innerText.includes('Live continuation') && document.querySelectorAll('[data-agent-steps]').length === ${groupCount}`, 'Live reasoning did not attach to the prior tool')
      publish({ type: 'chunk', part: 'text', delta: 'Done.' })
      await wait(win, `document.querySelector('[data-live-streaming-tail]')?.innerText.includes('Done.') && !${lastGroup}.innerText.includes('Done.')`, 'Streamed short text did not stay outside the group')
      console.log('PASS live reasoning attaches to the persisted tool group and short streamed text stays outside')
      exit = 0; return
    }
    if (branchSmoke) {
      const phone = windows[1]
      await wait(phone, `document.body.innerText.includes('Remember this branch')`, 'Deep link did not select the older fork')
      for (let i = 0; i < 100 && !bodyRequests.some(ids => ids.includes('base')); i++) await new Promise(resolve => setTimeout(resolve, 100))
      if (!bodyRequests.some(ids => ids.includes('base'))) throw new Error('Compacted ancestor on screen was not hydrated')
      await wait(phone, `document.body.innerText.includes('Common ancestor') && !document.body.innerText.includes('Loading full message')`, 'Hydrated row kept its placeholder')
      await wait(phone, `Object.keys(localStorage).filter(k=>k.startsWith('chat:viewedTips:')).some(k=>localStorage.getItem(k).includes('left'))`, 'Selected tip not saved')
      const start = snapshotQueries.length
      await phone.loadURL(origin + '/blank')
      await phone.loadURL(origin + '/#/chat/p1/c1')
      await wait(phone, `document.body.innerText.includes('Remember this branch') && !document.body.innerText.includes('Other fork content')`, 'Cold reload lost the branch')
      if (!snapshotQueries.slice(start).every(q => q.scope === 'branch' && q.tip === 'left')) throw new Error('Cold reload fetched other forks')
      await click(phone, '[aria-label="Conversation actions"]')
      await phone.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Show tree view')?.click()`)
      await wait(phone, `!!document.querySelector('[data-node-id="right"]')`, 'Opening the full tree did not reveal the other fork')
      console.log('PASS phone branch-only open, compacted ancestor hydration, historical deep link, cold same-device restore and on-demand full tree')
      exit = 0; return
    }
    if (documentsOnly) {
      const { docx, xlsx, largeWorksheet, pdf, emptyPdf } = require('./document-paste-fixtures.cjs')
      const win = windows[0]
      const input = `document.querySelector('textarea[placeholder="Type your message..."]')`
      const importFiles = (source, entries, action = '') => win.webContents.executeJavaScript(`(() => {
        const input = ${input}
        const transfer = new DataTransfer()
        for (const [name, base64] of ${JSON.stringify(entries)}) {
          transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], name))
        }
        if (${JSON.stringify(source)} === 'picker') {
          const picker = [...document.querySelectorAll('input[type=file]')].find(el => el.accept.includes('.xlsx'))
          picker.files = transfer.files
          picker.dispatchEvent(new Event('change', { bubbles: true }))
        } else if (${JSON.stringify(source)} === 'drop') {
          input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
        } else {
          input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
        }
        ${action}
      })()`)
      const base64 = value => Buffer.from(value).toString('base64')
      const chip = name => `document.querySelector(${JSON.stringify(`.composer-file-chip[aria-label="Preview ${name}"]`)})`
      const preview = `document.querySelector('.composer-file-preview')`
      const fencedSelection = ['```', 'Spreadsheet selection', '```', ''].join(String.fromCharCode(10))
      await win.webContents.executeJavaScript(`(() => {
        const input = ${input}
        input.focus()
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', shiftKey: true, metaKey: true, bubbles: true }))
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', 'Spreadsheet selection')
        clipboardData.items.add(new File(['fixture image'], 'selection.png', { type: 'image/png' }))
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
      })()`)
      await wait(win, `${input}.value === ${JSON.stringify(fencedSelection)}`, 'Shift+Paste should prefer text when the clipboard also has an image')
      await fill(win, 'Before replace after')
      await win.webContents.executeJavaScript(`${input}.setSelectionRange(7, 14)`)
      await importFiles('paste', [['README.md', base64('# Hello')], ['data.json', base64('{"n": 1}')]])
      await wait(win, `(() => {
        const input = ${input};
        const [markdown, data] = document.querySelectorAll('.composer-file-chip');
        return markdown?.querySelector('.lucide-notebook-text') && data?.querySelector('.lucide-braces') &&
          input.value === 'Before ' + markdown.textContent + data.textContent + ' after' &&
          input.selectionStart === input.value.indexOf(' after');
      })()`, 'Pasted Markdown and JSON did not become inline chips at the selection')
      await wait(win, `(() => Array.from(document.querySelectorAll('.composer-file-chip')).every(chip => {
        const icon = chip.querySelector('svg').getBoundingClientRect();
        const name = chip.querySelector('.composer-file-name').getBoundingClientRect();
        return name.left - icon.right >= 4;
      }))()`, 'A file-type icon overlaps its filename or has less than 4px of clearance')
      const pointer = await win.webContents.executeJavaScript(`(() => {
        const rect = ${chip('README.md')}.getBoundingClientRect();
        const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
        if (!document.elementFromPoint(x, y)?.closest('.composer-file-chip')) throw new Error('Chip does not overlay the composer');
        return { x, y };
      })()`)
      win.webContents.debugger.attach('1.3')
      try {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointer })
        await wait(win, `${preview}?.querySelector('pre').textContent === '# Hello'`, 'Mouse hover did not reveal extracted Markdown')
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
        await wait(win, `!${preview}`, 'Moving away did not dismiss the hover preview')
      } finally {
        win.webContents.debugger.detach()
      }
      await win.webContents.executeJavaScript(`${chip('data.json')}.focus(); void 0`)
      await wait(win, `${preview}?.querySelector('pre').textContent === '{"n": 1}'`, 'Keyboard focus did not reveal JSON')
      await win.webContents.executeJavaScript(`${chip('data.json')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); void 0;`)
      await wait(win, `document.activeElement === ${preview}`, 'Keyboard activation did not focus the scrollable preview')
      await win.webContents.executeJavaScript(`${preview}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); void 0;`)
      await wait(win, `!${preview} && document.activeElement === ${chip('data.json')}`, 'Escape did not dismiss the preview and restore focus')
      await win.webContents.executeJavaScript(`${input}.focus(); void 0;`)
      await importFiles('drop', [['report.docx', docx], ['sales.xlsx', xlsx], ['paper.pdf', pdf]])
      await wait(win, `${chip('report.docx')} && ${chip('sales.xlsx')}?.querySelector('.lucide-file-spreadsheet') && ${chip('paper.pdf')}`,
        'Binary files dropped into the composer did not all become chips')
      await win.webContents.executeJavaScript(`${chip('sales.xlsx')}.focus(); void 0`)
      await wait(win, `(() => {
        const text = ${preview}?.querySelector('pre')?.textContent;
        return text && ['Sheet: Revenue','Item\\t12','Sheet: Notes','Second sheet'].every(part => text.includes(part)) && !text.includes('5+7');
      })()`, 'Spreadsheet preview did not use saved cell values')
      await win.webContents.executeJavaScript(`${input}.focus(); ${input}.setSelectionRange(${input}.value.length, ${input}.value.length); void 0`)
      await importFiles('picker', [['notes.txt', base64('Text from picker')]])
      await wait(win, `!!${chip('notes.txt')}`, 'Picker did not use the document engine')
      await importFiles('paste', [['not-a-text-layer.pdf', emptyPdf], ['large.xlsx', largeWorksheet], ['old.doc', base64('Invalid')]])
      await wait(win, `['Scanned PDFs need OCR', 'Worksheet is too large', 'Save as .docx or .xlsx'].every(text => document.body.innerText.includes(text))`, 'Missing per-file errors')
      for (const dark of [false, true]) {
        const color = await win.webContents.executeJavaScript(`(async () => {
          localStorage.setItem('chat:customThemeEnabled', 'true');
          localStorage.setItem('chat:customTheme', JSON.stringify({ colors: {
            toolJobsPrimaryText: { light: '#123456', dark: '#e1e2e3' },
            chatInputAreaBorder: { light: '#d6006e', dark: '#00bd62' },
          } }));
          document.documentElement.classList.toggle('dark', ${dark});
          window.dispatchEvent(new Event('chatCustomThemeChange'));
          await new Promise(resolve => setTimeout(resolve, 100));
          return getComputedStyle([...document.querySelectorAll('[role=status]')].find(el => el.innerText.includes('Scanned PDFs need OCR'))).color;
        })()`)
        if (color !== (dark ? 'rgb(225, 226, 227)' : 'rgb(18, 52, 86)')) throw new Error(`Wrong import notice color: ${color}`)
        for (const custom of [false, true]) {
          const contrast = await win.webContents.executeJavaScript(`(async () => {
            localStorage.setItem('chat:customThemeEnabled', '${custom}');
            window.dispatchEvent(new Event('chatCustomThemeChange'));
            const chip = ${chip('README.md')};
            ${input}.focus();
            await new Promise(resolve => setTimeout(resolve, 200));
            const pill = chip.querySelector('.composer-file-pill');
            const idleFill = getComputedStyle(pill).backgroundColor;
            chip.focus();
            await new Promise(resolve => setTimeout(resolve, 260));
            const preview = ${preview};
            const canvas = document.createElement('canvas').getContext('2d');
            const backdrop = '${dark ? '#0c0a09' : '#f5f5f4'}';
            const luminance = (...colors) => {
              for (const fill of [backdrop, ...colors]) { canvas.fillStyle = fill; canvas.fillRect(0, 0, 1, 1); }
              const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
              return .2126 * r + .7152 * g + .0722 * b + .05;
            };
            const ratio = (el, ...backgrounds) => {
              const style = getComputedStyle(el);
              const bg = luminance(...backgrounds, style.backgroundColor);
              const fg = luminance(...backgrounds, style.backgroundColor, style.color);
              return Math.max(bg, fg) / Math.min(bg, fg);
            };
            const fill = (color) => {
              canvas.clearRect(0, 0, 1, 1);
              canvas.fillStyle = color;
              canvas.fillRect(0, 0, 1, 1);
              return [...canvas.getImageData(0, 0, 1, 1).data];
            };
            return { chip: ratio(pill), idleFill: fill(idleFill), activeFill: fill(getComputedStyle(pill).backgroundColor), preview: ratio(preview), text: ratio(preview.querySelector('pre'), getComputedStyle(preview).backgroundColor), previewColor: getComputedStyle(preview).color };
          })()`)
          if ([contrast.chip, contrast.preview, contrast.text].some(ratio => ratio < 4.5) || (custom && contrast.previewColor !== color)) {
            throw new Error(`Chip/preview theme contrast failed (dark=${dark}, custom=${custom}): ${JSON.stringify(contrast)}`)
          }
          if (custom) {
            for (const [r, g, b, a] of [contrast.idleFill, contrast.activeFill]) {
              const followsAccent = dark ? g > r && g > b : r > g && r > b && b > g;
              if (!followsAccent || a !== 255 || Math.max(r, g, b) - Math.min(r, g, b) > 75) {
                throw new Error(`Chip fill did not use a soft, opaque custom accent (dark=${dark}): ${[r, g, b, a]}`)
              }
            }
          }
        }
      }
      await win.webContents.executeJavaScript(`${input}.focus(); void 0;`)
      const cancelImport = `[...document.querySelectorAll('button')].find(el => el.textContent === 'Cancel import')`
      await win.webContents.executeJavaScript(`
        window.originalArrayBuffer = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function() {
          if (this.name !== 'cancel.docx') return window.originalArrayBuffer.call(this);
          return new Promise(resolve => { window.finishPendingRead = () => resolve(window.originalArrayBuffer.call(this)); });
        };
        void 0;
      `)
      await importFiles('paste', [['cancel.docx', docx]], `document.querySelector('button[title="Send message"]').click()`)
      await wait(win, `!!${cancelImport}`, 'Missing cancel control')
      if (executions !== 0) throw new Error('A send slipped through while extracting')
      await win.webContents.executeJavaScript(`${cancelImport}.click(); window.finishPendingRead(); Blob.prototype.arrayBuffer = window.originalArrayBuffer; void 0;`)
      await new Promise(resolve => setTimeout(resolve, 300))
      if (await win.webContents.executeJavaScript(`${input}.value.includes('cancel.docx')`)) throw new Error('Cancelled file was inserted')
      await win.webContents.executeJavaScript(`
        window.originalArrayBuffer = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function() {
          if (this.name !== 'delayed.txt') return window.originalArrayBuffer.call(this);
          return new Promise(resolve => { window.finishPendingRead = () => resolve(window.originalArrayBuffer.call(this)); });
        };
        void 0;
      `)
      await importFiles('paste', [['delayed.txt', base64('late text')]])
      await wait(win, `!!${cancelImport}`, 'Missing second pending read')
      await win.webContents.executeJavaScript(`${input}.focus(); ${input}.setSelectionRange(0,0)`)
      await win.webContents.insertText('New draft text ')
      await win.webContents.executeJavaScript(`window.finishPendingRead(); Blob.prototype.arrayBuffer = window.originalArrayBuffer; void 0;`)
      await wait(win, `${input}.value.startsWith('New draft text Before ') && ${input}.value.endsWith(${chip('delayed.txt')}?.textContent ?? 'missing-chip')`, 'Late conversion overwrote new draft text or reused the old caret')
      await win.webContents.executeJavaScript(`${input}.setSelectionRange(${input}.value.length, ${input}.value.length); void 0;`)
      await win.webContents.debugger.attach('1.3')
      try {
        for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      } finally {
        win.webContents.debugger.detach();
      }
      await wait(win, `!${chip('delayed.txt')} && !${input}.value.includes('delayed.txt')`, 'Backspace did not delete the whole chip')
      win.setContentSize(390, 844)
      await wait(win, `document.querySelector('[data-composer-layout]')?.dataset.composerLayout === 'compact'`, 'Composer did not enter compact layout')
      await win.webContents.executeJavaScript(`${chip('paper.pdf')}.focus(); void 0;`)
      await wait(win, `${preview}?.querySelector('pre')?.textContent.includes('Text from PDF')`, 'PDF preview did not open in compact layout')
      await wait(win, `(() => {
        const panel = ${preview};
        const rect = panel?.getBoundingClientRect();
        return rect && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })()`, 'The preview did not fit inside the narrow viewport')
      win.setContentSize(1280, 900)
      await click(win, 'button[title="Send message"]')
      await wait(win, `document.body.innerText.includes('Permission requested')`, 'Imported text was not submitted by the normal Send path')
      if (!['# Hello', '{"n": 1}', 'Text from Word', 'Text from PDF', 'Text from picker'].every(text => run.content.includes(text)) || run.content.includes('late text')) throw new Error('Request did not include exactly the retained file contents')
      if (unexpected.size) throw new Error('Unexpected fixture requests: ' + [...unexpected].join('; '))
      console.log('PASS document chips: paste, drop, picker, icons, hover/keyboard previews, compact layout, theme contrast, cancellation, and model-facing content')
      exit = 0
      return
    }
    if (highlightedFilesOnly) {
      await testHighlightedFiles()
      if (unexpected.size) throw new Error('Unexpected fixture requests: ' + [...unexpected].join('; '))
      exit = 0
      return
    }
    // Actual textarea identity and draft/caret survive both directions of the breakpoint.
    await fill(windows[1], 'retained compact draft')
    await windows[1].webContents.executeJavaScript(`window.quietTextarea=document.querySelector('textarea[placeholder="Type your message..."]'); window.quietTextarea.focus(); window.quietTextarea.setSelectionRange(4,9)`)
    for (const width of [1100, 390]) {
      windows[1].setContentSize(width, 900)
      await new Promise(resolve => setTimeout(resolve, 400))
      const stable = await windows[1].webContents.executeJavaScript(`window.quietTextarea === document.querySelector('textarea[placeholder="Type your message..."]') && window.quietTextarea.value==='retained compact draft' && window.quietTextarea.selectionStart===4 && window.quietTextarea.selectionEnd===9`)
      if (!stable) throw new Error('Responsive layout remounted or reset the textarea')
    }
    await windows[1].webContents.executeJavaScript(`window.quietTextarea.select(); document.execCommand('delete')`)
    // Real layout bounds: compact controls remain reachable through the menu.
    for (const width of [320, 390, 767, 820]) {
      windows[1].setContentSize(width, 900)
      await new Promise(resolve => setTimeout(resolve, 400))
      const layout = await windows[1].webContents.executeJavaScript(`(()=>{
        const rect = el => { const r=el.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height} };
        const selectors=document.querySelector('.composer-controls-left-selectors');
        const rail=document.querySelector('[aria-label="Sidebar rail"]');
        return { width:innerWidth, rail:rect(rail), railOverflow:rail.scrollHeight > rail.clientHeight, chat:rect(document.querySelector('.chat-layout')),
          buttons:[...selectors.querySelectorAll(':scope > div > button')].map(rect), display:getComputedStyle(selectors).display };
      })()`)
      const compact = await windows[1].webContents.executeJavaScript(`!!document.querySelector('[data-composer-layout="compact"]')`)
      const paneWidth = await windows[1].webContents.executeJavaScript(`document.querySelector('[data-chat-pane-kind="primary"]').clientWidth`)
      if (compact !== (paneWidth < 768)) throw new Error('Composer did not follow actual pane width')
      if (compact) {
        await click(windows[1], '[data-quiet-add]')
        await wait(windows[1], `!!document.querySelector('[aria-label="Add to message"][role="dialog"]')`, 'Compact menu missing')
        await wait(windows[1], `(()=>{const menu=document.querySelector('.quiet-menu').getBoundingClientRect(),input=document.querySelector('.quiet-input-grid').getBoundingClientRect();return menu.bottom <= input.top-6 && menu.bottom >= input.top-12 && menu.top>=0})()`, 'Menu is not anchored above input')
        await windows[1].webContents.executeJavaScript(`[...document.querySelectorAll('.quiet-menu-items button')].find(b=>b.textContent==='Model and controls').click()`)
        await wait(windows[1], `document.querySelectorAll('.quiet-controls-content [role="combobox"]').length > 0 || document.querySelectorAll('.quiet-controls-content button').length > 3`, 'Compact controls missing')
        await wait(windows[1], `document.activeElement?.getAttribute('aria-label')==='Back to previous menu'`, 'Submenu focus missing')
        await windows[1].webContents.executeJavaScript(`[...document.querySelectorAll('.quiet-controls-content button')].find(b=>b.textContent.includes('glm-5.1'))?.click()`)
        await wait(windows[1], `!!document.querySelector('[data-ygg-overlay="select-dropdown"] [role="option"]')`, 'Model options did not open')
        const optionReady = await windows[1].webContents.executeJavaScript(`(()=>{const option=document.querySelector('[data-ygg-overlay="select-dropdown"] [role="option"]');const r=option.getBoundingClientRect();return option.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))})()`)
        if (!optionReady) throw new Error('Model dropdown is covered by compact overlay')
        await click(windows[1], '[data-ygg-overlay="select-dropdown"] [role="option"]')
        await wait(windows[1], `!document.querySelector('[data-ygg-overlay="select-dropdown"]')`, 'Model selection did not dismiss dropdown')
        await click(windows[1], '[aria-label="Back to previous menu"]')
        await wait(windows[1], `!!document.querySelector('.quiet-menu-items') && document.activeElement?.textContent==='Model and controls'`, 'Menu Back did not restore parent row focus')
        await click(windows[1], '[data-menu-row="activity"]')
        await wait(windows[1], `(()=>{const menu=document.querySelector('.quiet-menu'),pane=document.querySelector('[data-chat-pane-kind="primary"]');return menu?.getAttribute('aria-label')==='Activity' && Math.abs(menu.getBoundingClientRect().width-(pane.getBoundingClientRect().width-16))<2})()`, 'Activity did not expand to pane width')
        await click(windows[1], '[aria-label="Back to previous menu"]')
        await wait(windows[1], `document.activeElement?.dataset.menuRow==='activity'`, 'Activity Back did not restore focus')
        await click(windows[1], '[aria-label="Close composer menu"]')
        await wait(windows[1], `!document.querySelector('.quiet-menu')`, 'Menu failed to close')
        const geometry = await windows[1].webContents.executeJavaScript(`(()=>{const grid=document.querySelector('.quiet-input-grid'), t=grid.querySelector('textarea'), send=grid.querySelector('[title="Send message"]'); const r=grid.getBoundingClientRect();return {height:r.height,width:r.width,right:r.right,send:!!send,textareaHeight:t.offsetHeight,header:!!document.querySelector('.quiet-agents-slot button')}})()`)
        const centered = await windows[1].webContents.executeJavaScript(`(()=>{const grid=document.querySelector('.quiet-input-grid'), input=grid.querySelector('textarea');if(input.value)return true;const r=input.getBoundingClientRect(),cy=r.top+r.height/2;return [grid.querySelector('[data-quiet-add]'),grid.querySelector('.quiet-inline-send')].every(el=>{const b=el.getBoundingClientRect();return Math.abs(b.top+b.height/2-cy)<1})})()`)
        if (!centered) throw new Error('Empty composer buttons are not vertically centered with input')
        if (!geometry.send || geometry.right > width || geometry.height > 80 || (width < 768 && !geometry.header)) throw new Error('Quiet composer invalid: '+JSON.stringify(geometry))
      } else if (layout.display === 'none' || layout.buttons.length < 2 || layout.buttons.some(r => r.width < 42 || r.left < 0 || r.right > layout.width + 1 || r.bottom > 901)) throw new Error(`Phone selectors clipped: ${JSON.stringify(layout)}`)
      if (width < 768 && (layout.railOverflow || layout.rail.height > 70 || layout.rail.width < width - 1 || layout.chat.top < layout.rail.bottom - 1 || layout.chat.width > width + 1)) throw new Error(`Phone top bar/layout invalid: ${JSON.stringify(layout)}`)
    }
    windows[1].setContentSize(390, 844)
    await new Promise(resolve => setTimeout(resolve, 300))
    for (const dark of [false, true]) {
      await windows[1].webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark});localStorage.setItem('chat:customThemeEnabled','false');window.dispatchEvent(new Event('chatCustomThemeChange'))`)
      await new Promise(resolve => setTimeout(resolve, 100))
      await click(windows[1], '[aria-label="Conversation actions"]')
      const headerColors = await windows[1].webContents.executeJavaScript(`Array.from(document.querySelectorAll('[data-quiet-header] h1, .quiet-model-trigger, .quiet-model-trigger svg, .quiet-header-actions button')).map(el=>{const c=document.createElement('canvas');c.width=c.height=1;const ctx=c.getContext('2d');ctx.fillStyle=getComputedStyle(el).color;ctx.fillRect(0,0,1,1);const [r,g,b]=ctx.getImageData(0,0,1,1).data;return 'rgb('+r+', '+g+', '+b+')'})`)
      await windows[1].webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('chat:characterMeter', {detail:{style:'spectrum',scope:'all'}}))`)
      await wait(windows[1], `!!document.querySelector('.output-meter canvas')`, 'Spectrum missing')
      const spectrum = await windows[1].webContents.executeJavaScript(`(()=>{
        const meter=document.querySelector('.output-meter'), canvas=meter.querySelector('canvas'), key=meter.querySelector('.output-meter-key');
        const ctx=canvas.getContext('2d'), pixel=Array.from(ctx.getImageData(Math.floor(canvas.width/106),canvas.height-1,1,1).data);
        return { pixel, labels:key.children.length, first:key.firstChild.textContent, last:key.lastChild.textContent, color:getComputedStyle(meter).color };
      })()`)
      const expectedLetter = dark ? [134,239,172] : [30,64,175]
      if (spectrum.labels !== 53 || spectrum.first !== 'a' || spectrum.last !== '…' || !spectrum.pixel[3] || expectedLetter.some((c,i)=>Math.abs(c-spectrum.pixel[i])>4)) throw new Error('Wrong spectrum key or palette: '+JSON.stringify({dark,spectrum}))
      const meterKey = `document.querySelector('.output-meter-key')`
      await wait(windows[1], `getComputedStyle(${meterKey}).opacity==='0'`, 'Spectrum key should be hidden at rest')
      await windows[1].webContents.executeJavaScript(`document.querySelector('.output-meter').focus({focusVisible:true})`)
      await wait(windows[1], `getComputedStyle(${meterKey}).opacity==='1' && ${meterKey}.offsetHeight>0`, 'Spectrum focus did not reveal character labels')
      await windows[1].webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('chat:characterMeter', {detail:{style:'off',scope:'all'}}))`)
      console.log('PASS character spectrum canvas and per-character key in '+(dark?'dark':'light')+' mode')
      const expectedHeaderColor = dark ? 'rgb(245, 245, 244)' : 'rgb(41, 37, 36)'
      if (headerColors.length !== 6 || headerColors.some(color => color !== expectedHeaderColor)) throw new Error('Default header text mismatch: '+JSON.stringify({dark,headerColors}))
      await click(windows[1], '[aria-label="Conversation actions"]')
      await click(windows[1], '[data-quiet-add]')
      await wait(windows[1], `!!document.querySelector('.quiet-menu')`, 'Default theme menu missing')
      const menuColors = await windows[1].webContents.executeJavaScript(`Array.from(document.querySelectorAll('.quiet-menu-heading h2, .quiet-menu-heading button, .quiet-menu-items > button')).map(el=>getComputedStyle(el).color)`)
      if (!menuColors.length || menuColors.some(color => color !== (dark ? 'rgb(242, 243, 245)' : 'rgb(37, 38, 42)'))) throw new Error('Default menu text mismatch: '+JSON.stringify({dark,menuColors}))
      await click(windows[1], '[aria-label="Close composer menu"]')
      await wait(windows[1], `!document.querySelector('.quiet-menu')`, 'Default theme menu failed to close')
      await windows[1].webContents.executeJavaScript(`(()=>{
        document.documentElement.classList.toggle('dark', ${dark});
        localStorage.setItem('chat:customThemeEnabled','true');
        localStorage.setItem('chat:customTheme',JSON.stringify({colors:{settingsCustomThemesCardBg:{light:'#e0e8f0',dark:'#243448'},toolJobsPrimaryText:{light:'#123456',dark:'#e1e2e3'},toolJobsMutedText:{light:'#456789',dark:'#a1b2c3'},settingsCustomThemesButtonText:{light:'#234567',dark:'#c1d2e3'}}}));
        window.dispatchEvent(new Event('chatCustomThemeChange'));
      })()`)
      await click(windows[1], '[data-quiet-add]')
      await wait(windows[1], `!!document.querySelector('.quiet-menu')`, 'Theme menu missing')
      await new Promise(resolve=>setTimeout(resolve,300))
      const colors = await windows[1].webContents.executeJavaScript(`(()=>{
        const menu=document.querySelector('.quiet-menu'),input=document.querySelector('.quiet-input-slot textarea');
        const style=getComputedStyle(menu),canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');ctx.fillStyle=style.backgroundColor;ctx.fillRect(0,0,1,1);
        return {menu:getComputedStyle(menu.querySelector('h2')).color,add:getComputedStyle(document.querySelector('[data-quiet-add]')).color,input:getComputedStyle(input).color,placeholder:getComputedStyle(input,'::placeholder').color,blur:style.backdropFilter,alpha:ctx.getImageData(0,0,1,1).data[3]};
      })()`)
      if (colors.menu !== (dark?'rgb(225, 226, 227)':'rgb(18, 52, 86)') || colors.input!==colors.menu || colors.add!==(dark?'rgb(193, 210, 227)':'rgb(35, 69, 103)') || colors.placeholder!==(dark?'rgb(161, 178, 195)':'rgb(69, 103, 137)') || !colors.blur.includes('blur(28px)') || colors.alpha>=255 || colors.alpha<200) throw new Error('Quiet theme/glass mismatch '+JSON.stringify(colors))
      await click(windows[1], '[aria-label="Close composer menu"]')
      await wait(windows[1], `!document.querySelector('.quiet-menu')`, 'Theme menu failed to close')
    }
    await windows[1].webContents.executeJavaScript(`localStorage.setItem('chat:customThemeEnabled','false');document.documentElement.classList.remove('dark');window.dispatchEvent(new Event('chatCustomThemeChange'))`)
    console.log('PASS above-input popup anchoring and light/dark custom text/icon/placeholder colors with translucent blur')
    await click(windows[1], '.quiet-agents-slot button')
    await wait(windows[1], `!!document.querySelector('[data-quiet-panel="true"]:not([hidden])')`, 'Header agents failed to open')
    await click(windows[1], '[aria-label="Close agents"]')
    await wait(windows[1], `document.activeElement?.closest('.quiet-agents-slot') && document.querySelector('[data-quiet-panel="true"]').hidden`, 'Agents did not close/restore focus')
    const sameAgents = await windows[1].webContents.executeJavaScript(`document.querySelectorAll('.agents-pill').length===1`)
    if (!sameAgents) throw new Error('Duplicate agents owner')
    await click(windows[1], '[aria-label="Open sidebar panel"]')
    await wait(windows[1], `(()=>{const panel=document.querySelector('[role="dialog"][aria-label="Sidebar panel"]'); if(!panel)return false; const r=panel.getBoundingClientRect(); return r.width > 200 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;})()`, 'Phone sidebar panel not visible within viewport')
    await click(windows[1], 'button[aria-label="Close sidebar panel"]')
    // Wider phone/unfolded foldable: the top bar spans the viewport, so the panel must open
    // from the left below it, not get pushed to the right by the bar's right edge.
    windows[1].setContentSize(700, 900)
    await new Promise(resolve => setTimeout(resolve, 400))
    await click(windows[1], '[aria-label="Open sidebar panel"]')
    await wait(windows[1], `(()=>{const panel=document.querySelector('[role="dialog"][aria-label="Sidebar panel"]'); const rail=document.querySelector('[aria-label="Sidebar rail"]'); if(!panel||!rail)return false; const r=panel.getBoundingClientRect(), b=rail.getBoundingClientRect(); return r.left <= 12 && r.width >= innerWidth - 24 && r.right <= innerWidth && r.top >= b.bottom - 1 && r.bottom <= innerHeight;})()`, 'Foldable-width sidebar panel not anchored below the top bar')
    await click(windows[1], 'button[aria-label="Close sidebar panel"]')
    windows[1].setContentSize(390, 844)
    await new Promise(resolve => setTimeout(resolve, 300))
    console.log('PASS responsive web selectors at 320/390/767/820px, horizontal phone navigation and sidebar panel (390/700px)')
    // Test actual computed canvas colors, not only React inline-style strings.
    const assertBackground = async (dark, color, enabled = true, video = false) => {
      const actual = await windows[0].webContents.executeJavaScript(`(async()=>{
        localStorage.setItem('chat:customThemeEnabled', ${JSON.stringify(String(enabled))});
        localStorage.setItem('chat:customTheme', JSON.stringify({ colors: { appBackgroundColor: { light: ${JSON.stringify(color)}, dark: ${JSON.stringify(color)} } } }));
        localStorage.setItem('yggdrasil_background_preference', JSON.stringify({ mode: ${JSON.stringify(video ? 'video' : 'color')}, colors: { light: 'transparent', dark: 'transparent' } }));
        document.documentElement.classList.toggle('dark', ${dark});
        window.dispatchEvent(new Event('chatCustomThemeChange'));
        window.dispatchEvent(new Event('yggdrasil:video-background-change'));
        await new Promise(resolve=>setTimeout(resolve,100));
        const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');
        return [document.documentElement,document.body,document.getElementById('root')].map(el=>{
          ctx.clearRect(0,0,1,1);ctx.fillStyle=getComputedStyle(el).backgroundColor;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];
        });
      })()`)
      const expected = !enabled || color === 'transparent' || color.startsWith('var(') ? (dark ? [12,10,9,255] : [245,245,244,255]) : [18,52,86,255]
      if (actual.some(pixel => JSON.stringify(pixel) !== JSON.stringify(expected))) throw new Error(`Browser background dark=${dark} color=${color}: ${JSON.stringify(actual)}`)
    }
    for (const dark of [false, true]) {
      await assertBackground(dark, 'transparent', false)
      for (const color of ['#123456', 'rgba(18,52,86,0.05)', '#12345600', 'transparent', 'var(--missing)']) await assertBackground(dark, color)
      await assertBackground(dark, 'transparent', false, true)
    }
    console.log('PASS solid browser canvas: default/custom light+dark, alpha stripped, transparent/invalid fallback, saved video mode')
    await fill(windows[1], 'phone private draft')
    const draftBeforeStream = await windows[1].webContents.executeJavaScript(`({value:document.querySelector('textarea[placeholder="Type your message..."]').value,active:document.activeElement.outerHTML.slice(0,400)})`)
    if (draftBeforeStream.value !== 'phone private draft') throw new Error('Phone draft fill failed before stream: '+JSON.stringify(draftBeforeStream))
    await fill(windows[0], 'first synthetic prompt');
    await click(windows[0], 'button[title="Send message"]')
    await wait(windows[0], `document.body.innerText.includes('Permission requested')`, 'Permission missing')
    await wait(windows[1], `document.body.innerText.includes('Permission requested')`, 'Second observer permission missing')
    // Commentary is still active work: it must retain one status BELOW the live text.
    for (const window of windows) await wait(window, `(()=>{
      const footer=document.querySelector('[data-live-activity-footer]');
      const tail=document.querySelector('[data-live-streaming-tail]');
      return footer && tail && tail.contains(footer) && tail.innerText.includes('Synthetic reply in progress') &&
        !!footer.querySelector('[aria-label="Assistant is working"]') && !document.querySelector('#message-generation-loader');
    })()`, 'Commentary lost its live-tail activity footer')
    if (subscribers.size !== 2) throw new Error(`Expected two live subscribers; got ${subscribers.size}`)
    if (await windows[1].webContents.executeJavaScript(`document.querySelector('textarea').value`) !== 'phone private draft') throw new Error('Remote event stole phone draft')
    await wait(windows[1], `(()=>{const queue=document.querySelector('.quiet-inline-send [title="Queue message"]'),loading=document.querySelector('.quiet-inline-send .send-btn-loading');if(!queue||!loading)return false;const q=queue.getBoundingClientRect(),s=loading.getBoundingClientRect();return Math.abs(q.width-s.width)<1 && Math.abs(q.height-s.height)<1 && Math.abs(q.top-s.top)<1})()`, 'Compact Queue and visible Stop circle differ in size/alignment')
    await fill(windows[0], 'second synthetic prompt'); await click(windows[0], 'button[title="Queue message"]')
    await wait(windows[0], `document.body.innerText.includes('Queued')`, 'Queue missing')
    if (!queued || executions !== 1) throw new Error('Queue started duplicate execution')
    await click(windows[0], 'button[aria-label="Remove queued message"]')
    await wait(windows[0], `!document.querySelector('button[aria-label="Remove queued message"]')`, 'Queue removal missing')
    await windows[0].webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='Allow Once').click()`)
    await wait(windows[0], `!document.body.innerText.includes('Permission requested')`, 'Permission did not settle')
    await wait(windows[1], `!document.body.innerText.includes('Permission requested')`, 'Other observer decision did not settle')
    // Persist consecutive tool turns, then reset live buffers for the next one.
    // Completed tool history must remain in Chat for sender AND remote observer.
    await windows[1].reload()
    await wait(windows[1], `!!document.querySelector('textarea[placeholder="Type your message..."]')`, 'Observer reload failed')
    await new Promise(resolve => setTimeout(resolve, 500))
    let parent = 'u1'
    for (let turn = 1; turn <= 3; turn++) {
      publish({ type: 'tool_loop', status: 'turn_started', turn })
      const name = ['read_file', 'glob', 'ripgrep'][turn - 1]
      const id = `history-call-${turn}`
      publish({ type: 'chunk', part: 'tool_call', toolCall: { id, name, arguments: { fixture: turn } } })
      const message = { ...row(`step-${turn}`, 'assistant', '', parent), content_blocks: [{ type: 'tool_use', id, name, input: { fixture: turn } }] }
      rows.push(message); publish({ type: 'assistant_message_persisted', message })
      publish({ type: 'chunk', part: 'tool_result', toolResult: { tool_use_id: id, content: `fixture result ${turn}` } })
      message.content_blocks.push({ type: 'tool_result', tool_use_id: id, content: `fixture result ${turn}` })
      publish({ type: 'assistant_message_persisted', message }); parent = message.id
      publish({ type: 'tool_loop', status: 'turn_started', turn: turn + 1 })
      publish({ type: 'chunk', part: 'reasoning', delta: 'Thinking after completed tools' })
      if (turn === 1) {
        for (const window of windows) await wait(window, `document.body.innerText.includes('1 completed')`, 'First turn missing')
        forceResync = true
        const detached = [...subscribers]; subscribers.clear()
        for (const res of detached) res.end()
      }
      if (turn === 3) {
        const deadline = Date.now() + 15000
        while (bootstraps < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
        if (bootstraps < 4) throw new Error('Both clients did not rebootstrap after replay eviction')
        forceResync = false
        for (const window of windows) await wait(window, `document.body.innerText.includes('3 completed')`, `Tool history lost after reconnect on ${window === windows[0] ? 'sender' : 'observer'}`)
        console.log('PASS real compact projector rebootstrap catches up offline turns on both clients')
      }
    }
    for (const window of windows) {
      await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(button => button.textContent.includes('Agent steps') && button.getAttribute('aria-expanded') === 'false')?.click()`)
      for (const name of ['read_file', 'glob', 'ripgrep']) await wait(window, `document.body.innerText.includes('${name}')`, `Missing completed tool ${name}`)
    }
    console.log('PASS observer reload retains three completed tool turns and expanded call history')
    await windows[0].webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('chat:characterMeter', {detail:{style:'spectrum',scope:'all'}}))`)
    await wait(windows[0], `document.querySelector('.output-meter')?.getAttribute('aria-label')==='All output: 0 characters'`, 'Live spectrum did not start idle')
    // Exercise ownership transitions in the real shared Chat/ChatMessage renderers.
    const commentary = 'I have checked the files and am now preparing the next operation for this task.'
    publish({ type: 'chunk', part: 'text', delta: commentary })
    await wait(windows[0], `document.querySelector('.output-meter')?.getAttribute('aria-label')==='All output: ${commentary.length} characters'`, 'Live spectrum missed stream characters')
    console.log('PASS live character count from production SSE projection')
    for (const window of windows) await wait(window, `!!document.querySelector('[data-live-activity-footer] [aria-label="Assistant is working"]')`, 'Trailing commentary footer missing')
    publish({ type: 'chunk', part: 'tool_call', toolCall: { id: 'last-step', name: 'read_file', arguments: {} } })
    for (const window of windows) await wait(window, `!document.querySelector('[data-live-activity-footer]') && !!document.querySelector('[data-live-streaming-tail] [data-agent-steps] [role="status"]')`, 'Trailing steps did not take activity ownership')
    publish({ type: 'chunk', part: 'text', delta: 'The final check finished; I am putting the findings into the answer.' })
    publish({ type: 'chunk', part: 'tool_result', toolResult: { tool_use_id: 'last-step', content: 'ok' } })
    for (const window of windows) await wait(window, `!!document.querySelector('[data-live-activity-footer] [aria-label="Assistant is working"]') && !document.querySelector('[data-agent-steps] [role="status"]')`, 'Late tool result stole trailing prose ownership')
    for (const window of windows) {
      await window.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('streamingThinkingIndicatorPlacementChange', { detail: 'input-tab' }))`)
      await wait(window, `!document.querySelector('[data-live-activity-footer]') && !document.querySelector('[data-agent-steps] [role="status"]') && !!document.querySelector('[aria-label="Assistant is working"]')`, 'Input-tab preference lost activity')
      await window.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('streamingThinkingIndicatorPlacementChange', { detail: 'message' })); window.dispatchEvent(new CustomEvent('groupToolReasoningRunsChange', { detail: false }))`)
      await wait(window, `!!document.querySelector('[data-live-activity-footer]')`, 'Ungrouped commentary lost footer')
      await window.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('groupToolReasoningRunsChange', { detail: true }))`)
    }
    console.log('PASS commentary -> active steps -> commentary/late result indicator ownership, placement and grouping on both clients')
    rows.push(row('a1', 'assistant', 'Synthetic final reply', parent)); publish({ type: 'complete', message: rows[rows.length - 1] }); for (const res of subscribers) res.end()
    for (const window of windows) await wait(window, `document.body.innerText.includes('Synthetic final reply')`, 'Final reply missing on sender/observer')
    for (const window of windows) await wait(window, `!document.querySelector('[data-live-activity-footer]') && !document.querySelector('#message-generation-loader') && !document.querySelector('[data-agent-steps] [role="status"]')`, 'Activity indicator remained after completion')
    const phone = windows[1]
    await phone.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='Workspace')?.click()`)
    await wait(phone, `!!document.querySelector('dialog[aria-label="Workspace"]')?.open`, 'Phone workspace missing')
    await phone.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='Close workspace')?.click()`)
    if (executions !== 1 || decisions !== 1) throw new Error('Duplicate fixture execution or decision')
    // A manual summary is followed by a restored-context row, which is the real
    // branch head even though complete.message is the earlier summary.
    run = undefined; frames.length = 0; seq = 0
    await fill(windows[0], '/compact')
    await click(windows[0], 'button[title="Send message"]')
    await wait(windows[0], `document.body.innerText.includes('Conversation summarised')`, 'Manual compaction did not complete')
    await wait(windows[0], `!!document.querySelector('button[title="Send message"]')`, 'Compaction did not settle')
    for (const res of subscribers) res.end()
    run = undefined; frames.length = 0; seq = 0
    await new Promise(resolve => setTimeout(resolve, 500))
    await fill(windows[0], 'Follow-up without refresh')
    await wait(windows[0], `document.querySelector('textarea[placeholder="Type your message..."]').value === 'Follow-up without refresh'`, 'Follow-up draft did not settle')
    await click(windows[0], 'button[title="Send message"]')
    await wait(windows[0], `document.body.innerText.includes('Post-compaction send accepted')`, 'Post-compaction parent was stale')
    if (executions !== 3) throw new Error('Expected exactly one compaction and one follow-up')
    console.log('PASS manual compaction -> restored context -> next send at actual head without refresh')
    await testHighlightedFiles()
    if (unexpected.size) throw new Error('Unexpected fixture requests: ' + [...unexpected].join('; '))
    console.log('PASS production no-preload two-client chat: independent draft, two live observers, permission settlement, queue/remove, one final reply, phone workspace')
    console.log('Fixture ancillary coverage:', [...unexpected].join('; '))
    exit = 0

    async function testHighlightedFiles() {
      // Load a settled branch with two disjoint sets of edits and one read-only turn.
      run = undefined
      const fileTurn = (n, parent, file) => {
        const user = row(`files-u${n}`, 'user', `File turn ${n}`, parent)
        const answer = row(`files-a${n}`, 'assistant', `Reply ${n}\n\n${'A paragraph to separate turns in the viewport.\n\n'.repeat(18)}`, user.id)
        if (file) answer.content_blocks.unshift(
          { type: 'tool_use', id: `edit-${n}`, name: 'edit_file', input: { path: file } },
          { type: 'tool_result', tool_use_id: `edit-${n}`, content: { success: true, path: file } },
        )
        return [user, answer]
      }
      rows = [...fileTurn(1, null, '/fixtures/first.ts'), ...fileTurn(2, 'files-a1', '/fixtures/second.ts'), ...fileTurn(3, 'files-a2')]
      const desktop = windows[0]
      await desktop.webContents.executeJavaScript(`localStorage.setItem('chat:leftWidthPct','72'); localStorage.setItem('chat:heimdallVisible','true')`)
      await desktop.reload()
      const diffs = 'button[title="Open modified files in Git diff"]'
      const panel = `document.querySelector(${JSON.stringify(diffs)})?.parentElement.parentElement.parentElement`
      const files = (first, second) => `(()=>{const t=${panel}?.textContent ?? '';return t.includes('first.ts')===${first} && t.includes('second.ts')===${second}})()`
      await wait(desktop, files(true, true), 'Default Modified Files did not include both turns')
      const toggle = 'button[aria-labelledby="highlighted-turn-files-label"]'
      const openFileSettings = async () => {
        await click(desktop, 'button[aria-label="Chat settings"]')
        await wait(desktop, `!!document.querySelector(${JSON.stringify(toggle)})`, 'Highlighted turn setting missing')
        await desktop.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b=>b.querySelector('p')?.textContent.trim()==='Chat Settings' && b.nextElementSibling?.classList.contains('grid-rows-[0fr]'))?.click()`)
      }
      await openFileSettings()
      await wait(desktop, `document.querySelector(${JSON.stringify(toggle)}).getAttribute('aria-pressed')==='false'`, 'Missing default-off file setting')
      for (const dark of [false, true]) {
        await desktop.webContents.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark}); localStorage.setItem('chat:customThemeEnabled','true'); localStorage.setItem('chat:customTheme',JSON.stringify({colors:{settingsCustomThemesCardBg:{light:'#e0e8f0',dark:'#243448'},settingsCustomThemesTitleText:{light:'#123456',dark:'#e1e2e3'},settingsCustomThemesButtonBg:{light:'#ffffff',dark:'#1a2430'},settingsCustomThemesButtonText:{light:'#234567',dark:'#c1d2e3'}}})); window.dispatchEvent(new Event('chatCustomThemeChange'))`)
        await wait(desktop, `(()=>{const l=document.getElementById('highlighted-turn-files-label'),b=document.querySelector(${JSON.stringify(toggle)});return getComputedStyle(l).color===${JSON.stringify(dark?'rgb(225, 226, 227)':'rgb(18, 52, 86)')} && getComputedStyle(l.parentElement).backgroundColor===${JSON.stringify(dark?'rgb(36, 52, 72)':'rgb(224, 232, 240)')} && getComputedStyle(b).color===${JSON.stringify(dark?'rgb(193, 210, 227)':'rgb(35, 69, 103)')} && getComputedStyle(b).backgroundColor===${JSON.stringify(dark?'rgb(26, 36, 48)':'rgb(255, 255, 255)')}})()`, 'Highlighted turn setting did not use light/dark theme colors')
      }
      await click(desktop, toggle)
      await wait(desktop, `document.querySelector(${JSON.stringify(toggle)}).getAttribute('aria-pressed')==='true' && localStorage.getItem('chat:showHighlightedTurnFiles')==='true'`, 'Highlighted turn setting did not save')
      await click(desktop, 'button[aria-label="Close settings"]')
      const scroller = `document.querySelector('[data-bottom-sentinel]').parentElement`
      const outlined = id => `!!document.querySelector('[data-node-id="${id}"]')?.parentElement.querySelector('[fill="none"][stroke-width]')`
      await desktop.webContents.executeJavaScript(`${scroller}.scrollTop=0`)
      const showTurn = async (n, first, second, scrollDirection = 1) => {
        const id = `files-u${n}`
        const target = `document.getElementById('message-${id}')`
        await wait(desktop, `(()=>{if (${target}) return true; ${scroller}.scrollTop+=${160 * scrollDirection}; return false})()`, `Turn ${n} not mounted`)
        await desktop.webContents.executeJavaScript(`(()=>{const scroll=${scroller},row=${target};scroll.scrollTop+=row.getBoundingClientRect().top-scroll.getBoundingClientRect().top-21})()`)
        await wait(desktop, `${outlined(id)} && ${files(first, second)}`, `Modified Files did not follow outline to turn ${n}`)
      }
      await showTurn(1, true, false)
      await showTurn(2, false, true)
      await showTurn(3, false, false)
      await wait(desktop, `!document.querySelector(${JSON.stringify(toggle)})`, 'Settings did not close')
      await openFileSettings()
      await click(desktop, toggle)
      await wait(desktop, files(true, true), 'Disabling the filter did not restore the branch summary')
      await click(desktop, toggle)
      await click(desktop, 'button[aria-label="Close settings"]')
      await showTurn(2, false, true, -1)
      await click(desktop, diffs)
      await wait(desktop, `document.body.innerText.includes('This file is not inside a Git repository.')`, 'Diffs request did not settle')
      if (JSON.stringify(diffPaths) !== '["/fixtures/second.ts"]') throw new Error('Diffs did not use the highlighted turn: ' + JSON.stringify(diffPaths))
      console.log('PASS highlighted-turn files follow Heimdall, scope Diffs, and use light/dark settings theme colors')
    }
  }).catch(error => console.error(error)).finally(async () => {
    clearTimeout(timeout); for (const window of windows) window.destroy()
    if (server) { server.closeAllConnections(); await Promise.race([new Promise(resolve => server.close(resolve)), new Promise(resolve => setTimeout(resolve, 1500))]) }
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
    app.exit(exit)
  })
}
