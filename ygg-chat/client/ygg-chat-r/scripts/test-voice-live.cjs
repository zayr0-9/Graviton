// Opt in explicitly: uses the signed-in local Graviton host and normal OpenAI voice usage.
// Real production VoiceCall + WebRTC. Synthetic speech only; no physical capture, playback,
// agent admissions, credentials, raw event payloads, transcripts or SDP in test output.
const { spawnSync, execFileSync } = require('node:child_process')
if (process.env.GRAVITON_VOICE_LIVE_TEST !== '1') throw new Error('Set GRAVITON_VOICE_LIVE_TEST=1 to use your signed-in OpenAI voice account')
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS
  process.exit(spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], { env, stdio: 'inherit' }).status ?? 1)
}
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { build } = require('esbuild')
const { randomUUID } = require('node:crypto')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graviton-voice-test-'))
app.setPath('userData', root)
app.on('window-all-closed', () => {}) // Allow asynchronous scratch cleanup before app.exit().
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
const origin = 'http://127.0.0.1:3002'
const title = `Voice smoke ${randomUUID()}`
const id = randomUUID()
let window, created = false, failed = false
const fixtureMessages = new Set()
async function host(url, method = 'GET', data) {
  const response = await fetch(origin + '/api/' + url, { method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  if (!response.ok) throw new Error(`Local test setup/cleanup failed (${response.status})`)
  return response.json()
}
function speech(text, index) {
  const file = path.join(root, `prompt-${index}.wav`)
  execFileSync('/usr/bin/say', ['-v', 'Samantha', '-r', '165', '-o', file, '--data-format=LEI16@24000', text])
  return fs.readFileSync(file).toString('base64')
}

// This function runs inside an isolated Chromium document. Only audio input is replaced.
async function exercise(id, clips, mode, branch) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const context = new AudioContext({ sampleRate: 48000 })
  await context.resume()
  const buffers = await Promise.all(clips.map(clip => context.decodeAudioData(Uint8Array.from(atob(clip), c => c.charCodeAt(0)).buffer)))
  const t0 = performance.now()
  const timeout = setTimeout(() => { call?.end() }, 100000)
  const elapsed = () => Math.round(performance.now() - t0)
  let source, peer, audio, call, connected, closed, wire = {}, updates = {}, timeline = [], results = []
  const count = (obj, key) => obj[key] = (obj[key] ?? 0) + 1
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => source.stream })
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(...args) { super(...args); peer = this }
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args)
      const send = channel.send.bind(channel)
      let userTurnId
      channel.send = data => {
        if (JSON.parse(data).type === 'session.context.append') timeline.push([elapsed(), 'pause-cue'])
        send(data)
      }
      channel.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') return
        let e
        try { e = JSON.parse(data) } catch { return }
        if (!/^[a-z_.]{1,65}$/.test(e?.type)) return
        const key = e.type + (e.type === 'turn.done' && ['user', 'assistant'].includes(e.turn?.role) ? ':' + e.turn.role : '')
        if (e.type === 'turn.created' && e.turn?.role === 'user') userTurnId = e.turn.id
        if (e.type === 'delegation.created' && mode === 'handoff') {
          timeline.push([elapsed(), 'delegation', Object.keys(e.item ?? {}), e.item?.target === 'client', e.item?.type === 'delegation', e.item?.user_bidi_turn_id === userTurnId])
        }
        if (count(wire, key) === 1 || e.type === 'turn.done' || e.type === 'turn.created') {
          timeline.push([elapsed(), key, e.turn?.role, e.turn?.transcript?.length])
        }
      })
      return channel
    }
  }
  window.Audio = class extends Audio { constructor() { super(); audio = this } }
  const stats = async () => {
    const out = { sent: 0, packets: 0, energy: 0, sourceEnergy: 0 }
    for (const stat of (await peer.getStats()).values()) {
      if (stat.type === 'outbound-rtp') out.sent = stat.bytesSent
      if (stat.type === 'media-source') out.sourceEnergy = stat.totalAudioEnergy ?? 0
      if (stat.type === 'inbound-rtp') { out.packets = stat.packetsReceived; out.energy = stat.totalAudioEnergy ?? 0 }
    }
    return out
  }
  const waitFor = async (check, limit) => {
    const until = elapsed() + limit
    while (!closed && elapsed() < until) { if (await check()) return true; await sleep(100) }
    return false
  }
  try {
    const plans = { handoff: [[0]], routing: [[0, 1, 2]], fan: [[0, 1, 2, 0]], interrupt: [[3, 1, 2]], sustained: [[4, 5, 2]], normal: [[0, 1, 2], [1, 0]], noisy: [[0, 1, 2]], quiet: [[0, 1, 2]], pause: [[0, 6, 1]], mixed: [[0, 1, 2]] }
    for (const plan of plans[mode]) {
      source = context.createMediaStreamDestination()
      const silent = context.createConstantSource(); silent.offset.value = 0; silent.connect(source); silent.start()
      if (mode === 'noisy' || mode === 'mixed' || mode === 'fan') {
        const noise = context.createBufferSource()
        noise.buffer = context.createBuffer(1, context.sampleRate, context.sampleRate)
        const samples = noise.buffer.getChannelData(0)
        let seed = 33
        for (let i = 0; i < samples.length; i++) {
          seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
          const phase = 2 * Math.PI * 180 * i / context.sampleRate
          samples[i] = mode === 'fan' ? 0.04 * (seed / 2147483648 - 1) + 0.035 * Math.sin(phase) + 0.015 * Math.sin(2 * phase)
            : (seed / 2147483648 - 1) * 0.012
        }
        noise.loop = true; noise.connect(source); noise.start()
      }
      connected = closed = false
      const session = { expected: plan.length, turns: [], answers: [], events: {}, wire: {}, timeline: [] }
      results.push(session); updates = session.events; wire = session.wire; timeline = session.timeline
      call = new VoiceCall(event => {
        if (event.type === 'connection') connected = !event.reconnecting
        if (event.type === 'entry' && event.entry.kind === 'assistant') {
          const text = event.entry.text.toLowerCase()
          session.answers.push(/\bblue\b/.test(text) ? 0 : /\b(five|5)\b/.test(text) ? 1 : /\bcat/.test(text) ? 2 : -1)
        }
        if (event.type === 'closed') { closed = true; session.error = !!event.error || session.turns.length !== plan.length }
        const type = event.type === 'entry' ? event.entry.kind : event.type === 'partial' ? 'partial:' + event.role : event.type
        if (count(updates, type) === 1 || event.type !== 'partial') timeline.push([elapsed(), 'host:' + type])
      }, () => {}, state => { if (state) timeline.push([elapsed(), state]) })
      void call.run({ conversationId: id, ...branch, provider: 'openaichatgpt', modelName: 'gpt-6-sol' })
      try {
        if (!await waitFor(() => connected, 40000)) { session.error = true; break }
        await sleep(750)
        for (const index of plan) {
          if (index === 5) await sleep(4500)
          const before = await stats(), user = updates.user ?? 0, assistant = updates.assistant ?? 0, sent = updates.delegate ?? 0
          const started = elapsed()
          const clip = context.createBufferSource(); clip.buffer = buffers[index]
          const gain = context.createGain()
          gain.gain.value = index === 0 ? 1 : mode === 'mixed' || mode === 'quiet' ? 0.012 : mode === 'noisy' ? 0.04 : 1
          clip.connect(gain).connect(source); clip.start()
          timeline.push([started, 'speech', index, Math.round(clip.buffer.duration * 1000)])
          await sleep(clip.buffer.duration * 1000)
          const overlap = index === 3
          const answered = await waitFor(async () => {
            const s = await stats()
            if (mode === 'handoff') return updates.delegate === 1 && updates.user === 1 && updates.assistant >= 1 && s.energy > before.energy + 0.00003
            // Conversation needs a spoken reply. Work needs the host's delegated request.
            if (mode === 'routing') return (updates.user ?? 0) > user && (updates.assistant ?? 0) > assistant && s.energy > before.energy + 0.00003 && (index < 2 || (updates.delegate ?? 0) > sent)
            const correct = index === 4 || index === 6 || session.answers.at(-1) === (index === 5 ? 0 : index)
            return s.energy > before.energy + 0.00003 && (overlap || ((updates.user ?? 0) > user && (updates.assistant ?? 0) > assistant && correct))
          }, mode === 'handoff' || mode === 'routing' ? 17000 : index === 4 ? 32000 : index === 6 ? 16000 : 10500)
          const after = await stats()
          session.turns.push({ index, answered, elapsed: elapsed() - started, sent: after.sent - before.sent,
            mic: +(after.sourceEnergy - before.sourceEnergy).toFixed(5), packets: after.packets - before.packets,
            reply: +(after.energy - before.energy).toFixed(5), playing: !audio.paused && !audio.muted,
            user: (updates.user ?? 0) - user, assistant: (updates.assistant ?? 0) - assistant, delegated: (updates.delegate ?? 0) - sent })
          if (closed) break
          await sleep(overlap ? 400 : mode === 'routing' ? 4000 : 1100)
        }
      } finally { call.end(); silent.stop(); await sleep(800) }
      if (session.error || session.turns.some(t => !t.answered)) break
    }
    return results
  } finally { clearTimeout(timeout); call?.end(); await context.close() }
}

app.whenReady().then(async () => {
  app.dock?.hide()
  const runtime = await host('host/runtime')
  if (runtime.auth?.codex?.status !== 'ready') throw new Error('Sign in to OpenAI in the local Graviton host first')
  const prompts = ['Hello. What color is a clear daytime sky? Answer in one word.', 'What is two plus three? Just say the number.',
    'What animal says meow? Please answer in one word.', 'Please count slowly from one to twenty, out loud.',
    'Can you tell me a short story about a penguin visiting a forest? About fifty words, please.',
    'And what color is the sky on a clear day?', 'So, the two things I wanted you to consider are, first of all, um...']
  const mode = ['handoff', 'routing', 'fan', 'interrupt', 'sustained', 'noisy', 'quiet', 'pause', 'mixed'].find(name => process.argv.includes('--' + name)) || 'normal'
  const work = 'Can you please update the microphone cutoff slider to use a default of minus forty decibels and run the tests now?'
  const clips = (mode === 'handoff' ? [work] : mode === 'routing' ? ['Well, are the code changes that I requested being made?', 'Can I pause for a second while I think about this?', work] : mode === 'pause' ? prompts : prompts.slice(0, mode === 'sustained' ? 6 : mode === 'interrupt' ? 4 : 3)).map(speech)
  const client = await build({ stdin: { contents: `import { VoiceCall } from './src/features/chats/voiceCall.ts'; window.VoiceCall = VoiceCall`, resolveDir: path.join(__dirname, '..') },
    plugins: [{ name: 'same-origin-voice', setup(builder) {
      builder.onResolve({ filter: /worklet\.js\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.split('?')[0]), namespace: 'worklet' }))
      builder.onLoad({ filter: /.*/, namespace: 'worklet' }, args => ({ contents: fs.readFileSync(args.path, 'utf8'), loader: 'text' }))
      builder.onResolve({ filter: /utils\/api$/ }, () => ({ path: 'api', namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export const buildLocalApiUrl = path => '/api' + path
        export const localApi = { post: async (path, body, options) => {
          const r = await fetch(buildLocalApiUrl(path), { ...options, method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) })
          if (!r.ok) throw new Error('Voice request failed: ' + r.status)
          return r.json()
        } }` }))
    } }], bundle: true, write: false, platform: 'browser', format: 'iife' })
  window = new BrowserWindow({ show: false, webPreferences: { partition: 'voice-smoke', nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } })
  window.webContents.setAudioMuted(true)
  await window.loadURL(origin + '/api/health')
  if (window.webContents.getURL() !== origin + '/api/health') throw new Error('Unexpected host redirect')
  await window.webContents.executeJavaScript(client.outputFiles[0].text + ';true')
  const scratch = await host('app/conversations', 'POST', { id, title, user_id: runtime.auth.user.id })
  if (scratch.id !== id || scratch.title !== title) throw new Error('Could not confirm empty test conversation')
  created = true
  const branch = { lineageId: null, anchor: null }
  if (mode === 'handoff' || mode === 'routing') {
    for (const [role, content] of [['user', 'Please implement a microphone cutoff for the desktop client.'],
      ['assistant', 'Added the slider and branch button. The build passed. No git operations have been performed.']]) {
      const row = await host('app/messages', 'POST', { conversation_id: id, parent_id: branch.anchor, role, content })
      if (!row.id || row.conversation_id !== id) throw new Error('Unexpected test message')
      fixtureMessages.add(row.id)
      branch.anchor = row.id
    }
    const lines = await host(`gw/conversations/${id}/lineages`)
    branch.lineageId = lines.find(row => row.head_message_id === branch.anchor)?.id
    if (!branch.lineageId) throw new Error('Missing fixture lineage')
  }
  const results = await window.webContents.executeJavaScript(`(${exercise.toString()})('${id}', ${JSON.stringify(clips)}, '${mode}', ${JSON.stringify(branch)})`, true)
  if (mode === 'routing') {
    // Counts only. A late delegation for a conversational turn still fails the total.
    const [session] = results
    console.log(JSON.stringify({ turns: session?.turns.map(t => ({ answered: t.answered, delegated: t.delegated, ms: t.elapsed })), delegated: session?.events.delegate ?? 0,
      handoffRows: session?.events.handoff ?? 0, providerDelegations: session?.wire['delegation.created'] ?? 0 }))
    if (results.length !== 1 || session.error || session.turns.length !== 3 || session.turns.some(t => !t.answered) || session.events.delegate !== 1 || session.turns[2].delegated !== 1) {
      throw new Error('Conversation reached the agent, or the work request did not')
    }
    console.log('PASS status and pause questions stayed in voice, one work request delegated, not executed')
    return
  }
  if (mode === 'handoff') {
    console.log(JSON.stringify(results.map(s => ({ timeline: s.timeline, events: s.events, wire: s.wire }))))
    if (results.length !== 1 || results[0].error || !results[0].turns[0]?.answered || results[0].events.user !== 1 || results[0].events.delegate !== 1) throw new Error('Missing finalized handoff')
    console.log('PASS existing branch, spoken acknowledgement, exactly one final user turn and one delegated request, not executed')
    return
  }
  for (const session of results) console.log(JSON.stringify({ turns: session.turns, events: session.events, cues: session.wire['session.context.appended'] ?? 0 }))
  if (results.length !== (mode === 'normal' ? 2 : 1) || results.some(s => s.error || s.turns.length !== s.expected || s.events.delegate || s.turns.some(t => !t.answered || !t.playing || !t.sent || !t.packets))) {
    console.log(JSON.stringify(results.map(s => s.timeline)))
    throw new Error('Incomplete multi-turn voice exchange')
  }
  console.log('PASS live voice, generated speech, inbound audio and completed turns')
}).catch(error => { failed = true; console.error(String(error.message).slice(0, 180)) }).finally(async () => {
  window?.destroy()
  if (created) {
    try {
      const scratch = await host(`app/conversations/${id}`)
      const rows = await host(`app/conversations/${id}/messages`)
      if (scratch.id !== id || scratch.title !== title || rows.length !== fixtureMessages.size || rows.some(row => !fixtureMessages.has(row.id))) throw new Error('Conversation changed')
      await host(`app/conversations/${id}`, 'DELETE')
      console.log('Removed test conversation')
    } catch { failed = true; console.error('Could not safely remove test conversation') }
  }
  fs.rmSync(root, { recursive: true, force: true }); app.exit(failed ? 1 : 0)
})
