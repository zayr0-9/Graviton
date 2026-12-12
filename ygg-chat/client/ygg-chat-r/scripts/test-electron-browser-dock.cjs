// Isolated native webview smoke; guests and renderer assets are served from loopback only.
const path = require('node:path')
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS
  process.exit(spawnSync(require('electron'), [__filename], { env, stdio: 'inherit' }).status ?? 1)
}

const assert = require('node:assert/strict')
const { app, BrowserWindow } = require('electron')
const express = require('express')
const fs = require('node:fs')
const os = require('node:os')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graviton-web-dock-smoke-'))
app.setPath('userData', root)
let server
const timeout = setTimeout(() => { console.error('Browser dock smoke timeout'); app.exit(1) }, 30_000)
app.whenReady().then(async () => {
  const client = path.join(__dirname, '..')
  const assets = path.join(client, 'dist-electron/assets')
  const css = fs.readdirSync(assets).find(name => /^index-.*\.css$/.test(name))
  assert.ok(css, 'Build the Electron renderer before running this smoke')
  const bundle = await require('esbuild').build({
    stdin: {
      resolveDir: client,
      loader: 'tsx',
      contents: `import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { BrowserPane } from './src/components/BrowserPane/BrowserPane';
        const makeTab = id => ({ id, title: '', requestedUrl: location.origin + '/guest/one', currentUrl: '', isLoading: false, canGoBack: false, canGoForward: false, lastError: null });
        let nextId = 2;
        function Fixture() {
          const [tabs, setTabs] = useState([makeTab('1')]);
          const [active, setActive] = useState('1');
          const close = id => { setTabs(tabs.filter(tab => tab.id !== id)); if (id === active) setActive(tabs.find(tab => tab.id !== id)?.id ?? null); };
          return <BrowserPane browserTabs={tabs} activeBrowserTabId={active} theme='vs' activeTabId={active}
            tabs={tabs.map(tab => ({ id: tab.id, label: tab.title || 'New tab', kind: 'browser' }))}
            onSelectTab={setActive} onCloseTab={close} onClose={() => close(active)}
            onUpdateTab={(id, updates) => setTabs(current => current.map(tab => tab.id === id ? { ...tab, ...updates } : tab))}
            onOpenNewTab={() => { const id = String(nextId++); setActive(id); setTabs([...tabs, makeTab(id)]); }} />;
        }
        window.electronAPI = {};
        createRoot(document.getElementById('fixture')).render(<Fixture />);`,
    },
    bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  })
  const host = express()
  host.get('/', (_req, res) => res.send(`<!doctype html><link rel="stylesheet" href="/assets/${css}"><div id="fixture" class="right-bar-workspace" style="width:260px;height:420px"></div><script src="/fixture.js"></script>`))
  host.get('/fixture.js', (_req, res) => res.type('js').send(bundle.outputFiles[0].text))
  host.get('/guest/:page', (req, res) => res.send(req.params.page === 'one' ? '<title>Guest one</title><a href="/guest/two">Next</a>' : '<title>Guest two</title>'))
  host.use('/assets', express.static(assets))
  await new Promise(resolve => { server = host.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, webviewTag: true } })
  const execute = code => win.webContents.executeJavaScript(code)
  const click = label => execute(`document.querySelector('button[aria-label=${JSON.stringify(label)}]').click()`)
  const wait = async (expression, label) => {
    for (let i = 0; i < 120; i++) {
      if (await execute(expression)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`${label}: ${await execute('document.body.innerText')}`)
  }
  await win.loadURL(origin)
  const dock = `document.querySelector('[aria-label="Browser dock"]')`
  const address = `${dock}?.querySelector('input[aria-label="Address"]')`
  const title = `${dock}?.querySelector('header strong')?.textContent`
  await wait(`${title} === 'Guest one' && ${address}?.value.endsWith('/guest/one')`, 'Guest did not load')
  assert.equal(await execute(`(() => {
    const dock = ${dock}, header = dock.querySelector('header'), address = ${address};
    const right = dock.getBoundingClientRect().right;
    return [...header.querySelectorAll('button')].every(button => button.offsetWidth === 44 && button.offsetHeight === 44 && button.getBoundingClientRect().right <= right) &&
      address.offsetWidth >= 120 && header.scrollWidth <= header.clientWidth && header.querySelector('[aria-label="Back"]').disabled;
  })()`), true, 'Browser controls or address were clipped at the 260px dock width')
  const keyboard = win.webContents.debugger
  keyboard.attach('1.3')
  try {
    await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    for (const dark of [false, true]) {
      assert.equal(await execute(`(() => {
        document.documentElement.classList.toggle('dark', ${dark});
        const field = ${address}, shell = field.parentElement, ctx = document.createElement('canvas').getContext('2d');
        const luminance = (...colors) => {
          ctx.clearRect(0, 0, 1, 1);
          for (const color of colors) { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); }
          const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
          return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2] + .05;
        };
        const ratio = (a, b) => Math.max(a, b) / Math.min(a, b);
        const contrast = bg => [getComputedStyle(field).color, getComputedStyle(field, '::placeholder').color]
          .every(color => ratio(luminance(bg), luminance(bg, color)) >= 4.5);
        field.blur();
        const idle = getComputedStyle(shell).backgroundColor;
        field.focus({ preventScroll: true });
        const fill = getComputedStyle(shell).backgroundColor;
        const noRing = [field, shell].every(el => getComputedStyle(el).outlineStyle === 'none' && getComputedStyle(el).boxShadow === 'none');
        field.blur();
        return idle !== fill && noRing && contrast(idle) && contrast(fill) && getComputedStyle(shell).backgroundColor === idle;
      })()`), true, `Address focus fill or placeholder contrast failed (dark=${dark})`)
    }
  } finally {
    await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
    keyboard.detach()
  }
  await execute(`${address}.focus(); ${address}.select()`)
  await win.webContents.insertText(origin + '/guest/two')
  await click('Go')
  await wait(`${title} === 'Guest two' && ${address}?.value.endsWith('/guest/two')`, 'Address submission did not navigate')
  await click('Open new tab')
  await wait(`${dock}?.querySelectorAll('[role="tab"]').length === 2 && ${title} === 'Guest one'`, 'New tab did not activate')
  keyboard.attach('1.3')
  try {
    await keyboard.sendCommand('Page.bringToFront')
    await execute(`${dock}.querySelector('[role="tab"]').focus()`)
    await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
    await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
    await wait(`${title} === 'Guest two'`, 'Keyboard tab activation did not restore the previous guest')
    await keyboard.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    assert.equal(await execute(`getComputedStyle(${dock}.querySelector('header button')).transitionDuration`), '0s')
  } finally {
    keyboard.detach()
  }
  await click('Close Guest one')
  await wait(`${dock}?.querySelectorAll('[role="tab"]').length === 1 && ${title} === 'Guest two'`, 'Closing an inactive tab changed the active guest')
  console.log('Native browser dock passed: narrow header, address submission, keyboard tab activation, close, and reduced motion')
}).then(() => finish(0), error => { console.error(error); finish(1) })

function finish(code) {
  clearTimeout(timeout)
  server?.close()
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  fs.rmSync(root, { recursive: true, force: true })
  app.exit(code)
}
