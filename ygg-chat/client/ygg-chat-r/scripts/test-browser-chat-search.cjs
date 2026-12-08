// Production browser UI + in-memory SQLite/Express search fixture. No live app data.
// Run after build:browser-client: node scripts/test-browser-chat-search.cjs
const path = require('node:path')
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS
  process.exit(spawnSync(require('electron'), [__filename], { env, stdio: 'inherit' }).status ?? 1)
} else {
  const assert = require('node:assert/strict')
  const { app, BrowserWindow } = require('electron')
  const Database = require('better-sqlite3')
  const express = require('express')
  const fs = require('node:fs')
  const os = require('node:os')
  const { pathToFileURL } = require('node:url')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'graviton-search-smoke-'))
  app.setPath('userData', temp)
  let db, server, window, exit = 1
  const timeout = setTimeout(() => { console.error('Search smoke timed out'); app.exit(1) }, 30000)

  app.whenReady().then(async () => {
    app.dock?.hide()
    const bundled = await require('esbuild').build({
      stdin: {
        contents: `export { rebuildChatMessageSearch } from './server/chatMessageSearchSchema.ts';
          export { registerAppAutomationRoutes } from './server/headlessServer/routes/appAutomationRoutes.ts';`,
        resolveDir: path.join(__dirname, '..'),
      }, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(__filename).href) },
    })
    const engine = { exports: {} }
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, engine, engine.exports)
    db = new Database(':memory:')
    db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT, title TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT,
        plain_text_content TEXT, content_blocks TEXT, note TEXT, meta TEXT, created_at TEXT);`)
    const uid = 'a7c485cb-99e7-4cf2-82a9-6e23b55cdfc3'
    const now = new Date().toISOString()
    const project = { id: 'p1', user_id: uid, name: 'Fixture project', created_at: now, updated_at: now }
    const chat = { id: 'c1', user_id: uid, project_id: 'p1', title: 'Fixture conversation', created_at: now, updated_at: now, storage_mode: 'local' }
    const url = 'https://github.com/example/tools/pull/19'
    const row = (id, role, content, parent_id, children_ids = []) => ({ id, conversation_id: 'c1', role, content, parent_id, children_ids,
      revision: 1, model_name: 'glm-5.1', created_at: now, content_blocks: [{ type: 'text', content }] })
    const rows = [row('root', 'user', 'Initial prompt', null, ['branch-19', 'branch-190']),
      row('branch-19', 'assistant', `Exact PR reply: [review comment](${url}#issuecomment-1)`, 'root'), row('branch-190', 'assistant', `Other branch: ${url}0`, 'root')]
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run(chat.id, uid, chat.project_id, chat.title)
    const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)')
    for (const msg of rows) insert.run(msg.id, msg.conversation_id, msg.role, msg.content, now)
    for (let i = 0; i < 105; i++) insert.run(`page-${i}`, chat.id, 'user', 'paginationneedle', now)
    engine.exports.rebuildChatMessageSearch(db)
    const host = express()
    host.use(express.json())
    const epoch = 'fixture-epoch'
    const auth = { codex: { slot: 'codex', status: 'signed_out', version: 1, sessionId: null }, user: { id: uid, email: 'local@graviton' } }
    host.get('/api/host/runtime', (_req, res) => res.json({ protocol: 1, epoch, hostId: 'fixture-host', auth, capabilities: { browserUi: true, sharedRuns: false } }))
    host.get('/api/host/auth/status', (_req, res) => res.json(auth))
    host.get('/api/host/execution-preferences', (_req, res) => res.json({ hostId: 'fixture-host', epoch, revision: 0, values: {} }))
    host.get('/api/host/prompts', (_req, res) => res.json({ schema: 1, hostId: 'fixture-host', epoch, revision: 0, prompts: [] }))
    host.get('/api/host/runs', (_req, res) => res.json({ runs: [] }))
    host.get(['/api/app/conversations/c1/messages/tree', '/api/gw/conversations/c1/messages/tree'], (_req, res) => res.json({ messages: rows, tree: null }))
    host.get(['/api/gw/projects', '/api/local/projects'], (_req, res) => res.json([project]))
    host.get(['/api/gw/projects/p1', '/api/app/projects/p1'], (_req, res) => res.json(project))
    host.get(['/api/gw/conversations/c1', '/api/app/conversations/c1'], (_req, res) => res.json(chat))
    host.get(['/api/gw/conversations/paginated', '/api/gw/conversations/by-project'], (_req, res) => res.json({ conversations: [chat], nextCursor: null, hasMore: false }))
    const requests = []
    host.post('/api/app/conversations/search/messages', (req, _res, next) => { requests.push(req.body); next() })
    engine.exports.registerAppAutomationRoutes(host, { db, statements: {} })
    host.get('/blank', (_req, res) => res.type('html').send('<!doctype html>'))
    host.use('/api', (_req, res) => res.json([]))
    host.use(express.static(path.join(__dirname, '../dist-browser')))
    await new Promise(resolve => { server = host.listen(0, '127.0.0.1', resolve) })
    const origin = `http://127.0.0.1:${server.address().port}`
    window = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { contextIsolation: true, nodeIntegration: false, partition: 'chat-search-fixture' } })
    const run = expression => window.webContents.executeJavaScript(expression)
    const wait = async (expression, label) => {
      for (let i = 0; i < 120; i++) {
        if (await run(expression)) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error(`${label}: ${await run('document.body.innerText.slice(0, 1500)')}`)
    }
    const search = async text => {
      await run(`{ const input = document.querySelector('[aria-label="Search chat..."]'); input.focus(); input.select() }`)
      await window.webContents.insertText(text)
      await run(`document.querySelector('button[aria-label="Search"]').click()`)
    }
    const chooseRole = label => run(`[...document.querySelectorAll('[aria-label="Message role"] button')].find(b => b.textContent === ${JSON.stringify(label)}).click()`)
    await window.loadURL(`${origin}/blank`)
    await run(`localStorage.setItem('chat:heimdallVisible','false'); localStorage.setItem('theme','light')`)
    await window.loadURL(`${origin}/#/chat/p1/c1#branch-190`)
    await wait(`!!document.querySelector('[aria-label="Open sidebar panel"]') && document.body.innerText.includes('Other branch:')`, 'Initial branch')
    const openSidebar = async () => {
      if (await run(`!!document.querySelector('[aria-label="Open sidebar panel"]')`)) {
        await wait(`!document.querySelector('[aria-label="Search chat..."]')`, 'Previous sidebar exit')
        await run(`document.querySelector('[aria-label="Open sidebar panel"]').click()`)
      }
      await wait(`!!document.querySelector('[aria-label="Search chat..."]')`, 'Search input')
    }
    await openSidebar()
    await search(url)
    await wait(`document.querySelectorAll('[data-search-result]').length === 1`, 'Exact URL result')
    assert.equal(requests.at(-1).role, 'all')
    assert.equal(requests.at(-1).query, url)
    assert.match(await run(`document.querySelector('[data-search-result]').textContent`), /Exact PR reply/)
    await chooseRole('User')
    await wait(`document.querySelector('[aria-label="Chat search results"]')?.innerText.includes('No matching messages')`, 'User filter excludes assistant')
    await chooseRole('Assistant')
    await wait(`document.querySelectorAll('[data-search-result]').length === 1`, 'Assistant filter returns exact URL')

    for (const [theme, custom] of [['light', false], ['dark', false], ['light', true], ['dark', true]]) {
      await run(`{
        localStorage.setItem('theme', '${theme}'); window.dispatchEvent(new StorageEvent('storage', { key: 'theme' }));
        localStorage.setItem('chat:customThemeEnabled', '${custom}');
        window.dispatchEvent(new StorageEvent('storage', { key: 'chat:customThemeEnabled' }));
      }`)
      await wait(`document.querySelector('.search-list-panel')?.style.colorScheme === '${theme}' &&
        !!document.querySelector('.search-list-panel')?.style.getPropertyValue('--cloud-active-text') === ${custom}`, 'Search palette is applied')
      const ratios = await run(`(() => {
        const channels = value => value.match(/[\\d.]+/g).map(Number);
        const rgb = value => { const parts = channels(value); return value.startsWith('color(srgb')
          ? parts.slice(0, 3).map(v => v * 255).concat(parts[3] ?? 1) : parts; };
        const blend = (fg, bg) => fg.slice(0, 3).map((c, i) => c * (fg[3] ?? 1) + bg[i] * (1 - (fg[3] ?? 1)));
        const lum = color => color.map(c => c / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
          .reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
        const panel = document.querySelector('.search-list-panel');
        const surface = blend(rgb(getComputedStyle(panel).backgroundColor), ${theme === 'light' ? '[255,255,255]' : '[0,0,0]'});
        return [...panel.querySelectorAll('.search-list-filter')].map(button => {
          const style = getComputedStyle(button); const bg = blend(rgb(style.backgroundColor), surface);
          const a = lum(blend(rgb(style.color), bg)); const b = lum(bg);
          return (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
        });
      })()`)
      assert.ok(ratios.every(ratio => ratio >= 4.5), `${theme}, custom=${custom}: ${ratios}`)
      console.log(`PASS ${theme} ${custom ? 'custom' : 'default'} role-filter contrast: ${Math.min(...ratios).toFixed(2)}:1 minimum`)
    }
    await run(`document.querySelector('[data-search-result]').click()`)
    await wait(`location.hash.endsWith('#branch-19') && document.body.innerText.includes('Exact PR reply:') && !document.body.innerText.includes('Other branch:')`, 'Opening exact match switches to the other branch')
    await openSidebar()
    await search('paginationneedle')
    await wait(`!!document.querySelector('[aria-label="Message role"] button')`, 'Search role controls after reopen')
    await chooseRole('All')
    for (const count of [50, 100]) {
      await wait(`document.querySelectorAll('[data-search-result]').length === ${count}`, 'Paged result count')
      await run(`[...document.querySelectorAll('.search-list-panel button')].find(b => b.textContent === 'Load more').click()`)
    }
    await wait(`document.querySelectorAll('[data-search-result]').length === 105`, 'All 105 results loaded')
    assert.deepEqual(requests.filter(req => req.query === 'paginationneedle' && req.role === 'all').map(req => req.offset), [0, 50, 100])
    console.log('PASS literal URL, role switching, exact branch navigation and pagination through 105 matches')
    exit = 0
  }).catch(error => console.error(error)).finally(async () => {
    clearTimeout(timeout)
    window?.destroy()
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    db?.close()
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { /* Chromium can retain cache handles until exit. */ }
    app.exit(exit)
  })
}
