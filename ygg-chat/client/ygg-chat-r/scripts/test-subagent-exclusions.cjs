// Run after build:electron. Real pickers, local model fixtures, no host or user profile.
const path = require('node:path')
const fs = require('node:fs')
if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = require('node:child_process').spawnSync(require('electron'), [__filename], { env, stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require('electron')
const { build } = require('esbuild')
const data = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'graviton-exclusions-'))
app.setPath('userData', data)
const root = path.resolve(__dirname, '..')
let win
let code = 1
app.whenReady().then(async () => {
  app.dock?.hide()
  const bundle = await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { SubagentExclusions } from './src/components/SettingsPane/SubagentExclusions'
      function Fixture() {
        const [rules, setRules] = useState([])
        return <SubagentExclusions rules={rules} onSave={async next => {setRules(next); return true}} />
      }
      createRoot(document.body.appendChild(document.createElement('main'))).render(<Fixture />)
    ` },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}', __IS_ELECTRON__: 'true', __BUILD_TARGET__: '"electron"' },
    plugins: [{ name: 'fixture', setup(builder) {
      builder.onLoad({ filter: /useQueries\.ts$/ }, () => ({ contents: `export const useModels = () => ({ data: { models: [{id:'gpt-6.3-astra', displayName:'Astra'}] } })` }))
    } }],
  })
  const assets = path.join(root, 'dist-electron/assets')
  const css = fs.readFileSync(path.join(assets, fs.readdirSync(assets).find(name => /^index-.*\.css$/.test(name))), 'utf8')
  win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const wc = win.webContents
  for (const dark of [false, true]) {
    await win.loadURL('about:blank')
    await wc.insertCSS(css)
    await wc.executeJavaScript(`document.documentElement.classList.toggle('dark', ${dark}); document.body.style.backgroundColor = '${dark ? '#171717' : '#fafafa'}'`)
    await wc.executeJavaScript(bundle.outputFiles[0].text)
    const checks = await wc.executeJavaScript(`(async () => {
      const wait = () => new Promise(r => setTimeout(r, 300))
      const find = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text)
      const click = async text => {
        const el = find(text)
        if (!el || el.disabled) throw new Error('Missing or disabled: ' + text + ' / ' + document.body.innerText)
        el.click(); await wait()
      }
      await wait()
      await click('Choose provider'); await click('OpenAI (ChatGPT)')
      await click('Choose model or all models'); await click('Astra · gpt-6.3-astra'); await click('Block model')
      if (!document.body.innerText.includes('OpenAI (ChatGPT) · gpt-6.3-astra')) throw new Error('Wrong model pair')
      await click('Choose model or all models'); await click('Astra · gpt-6.3-astra')
      if (!find('Already blocked')?.disabled) throw new Error('Duplicate rule accepted')
      await click('OpenAI (ChatGPT)'); await click('Claude Code')
      await click('Choose model or all models'); await click('All models on this provider'); await click('Block provider')
      if (!document.body.innerText.includes('Claude Code · All models') || !document.body.innerText.includes('native workers')) throw new Error('Missing Claude restriction')
      const ctx = document.createElement('canvas').getContext('2d')
      const luminance = color => {
        ctx.fillStyle = color; ctx.fillRect(0,0,1,1)
        const [r,g,b] = [...ctx.getImageData(0,0,1,1).data].map(n => n/255).map(n => n <= .04045 ? n/12.92 : ((n+.055)/1.055)**2.4)
        return r*.2126 + g*.7152 + b*.0722
      }
      const bg = luminance(getComputedStyle(document.body).backgroundColor)
      const ratios = [...document.querySelectorAll('h3,p,li span,button:not(:disabled) span,li button')].map(el => {
        const fg = luminance(getComputedStyle(el).color)
        return (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05)
      })
      if (Math.min(...ratios) < 4.5) throw new Error('Insufficient contrast: ' + ratios)
      await click('Remove'); await click('Remove')
      if (document.querySelector('li')) throw new Error('Removal failed')
      return Math.min(...ratios).toFixed(2)
    })()`)
    console.log(`PASS ${dark ? 'dark' : 'light'} model and provider exclusions, duplicate prevention, removal, minimum contrast ${checks}:1`)
  }
  code = 0
}).catch(error => console.error(error)).finally(() => {
  win?.destroy()
  fs.rmSync(data, { recursive: true, force: true })
  app.exit(code)
})
