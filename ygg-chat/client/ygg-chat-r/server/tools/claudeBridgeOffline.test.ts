import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ClaudeBridge } from './claudeBridge.js'
import { ClaudeSessionStore } from './claudeSessionStore.js'
import { resolveClaudeExecutable } from '../headlessServer/services/claudeProcessConfig.js'

// Requires an installed CLI, not a Claude account. Use only synthetic prompts and a temporary workspace.
it.skipIf(process.env.CLAUDE_BRIDGE_OFFLINE_TEST !== '1')('runs a restricted native Agent through the bridge against a loopback Messages fixture', async () => {
  const binary = await resolveClaudeExecutable()
  const workspace = await mkdtemp(path.join(tmpdir(), 'bridge-offline-'))
  const profile = await mkdtemp(path.join(tmpdir(), 'bridge-profile-'))
  const file = path.join(workspace, 'marker.txt')
  const calls: string[][] = []
  let sequence = 0
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const tools = body.tools?.map((tool: any) => tool.name) ?? []
    const child = JSON.stringify(body.messages).includes('fixture-child')
    const results = JSON.stringify(body.messages).includes('tool_result')
    if (tools.length) calls.push(tools)
    const turn = ++sequence
    const next = !results && tools.length && turn <= 6
      ? child ? { name: 'Write', input: { file_path: file, content: 'fixture-ok' } }
        : { name: 'Agent', input: { description: 'Offline worker', subagent_type: 'general-purpose', prompt: 'fixture-child' } }
      : null
    const usage = { input_tokens: 12, output_tokens: 3 }
    const message = { id: `msg_${turn}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage }
    const block = next ? { type: 'tool_use', id: `toolu_${turn}`, ...next } : { type: 'text', text: 'Done' }
    const stop_reason = next ? 'tool_use' : 'end_turn'
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...message, content: [block], stop_reason })); return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type: string, payload: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
    emit('message_start', { message })
    emit('content_block_start', { index: 0, content_block: next ? { ...block, input: {} } : { type: 'text', text: '' } })
    emit('content_block_delta', { index: 0, delta: next ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'Done' } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason, stop_sequence: null }, usage })
    emit('message_stop', {})
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const launch = ((exe: string, args: string[], options: any) => spawn(exe, args, { ...options, env: {
    HOME: profile, CLAUDE_CONFIG_DIR: profile, PATH: process.env.PATH,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'offline-fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  } })) as typeof spawn
  const bridge = new ClaudeBridge(() => profile, launch, () => binary, new ClaudeSessionStore(() => profile), () => [])
  const context = { conversationId: 'fixture', rootPath: workspace, operationMode: 'execute' as const, agentPolicy: () => ({ maxTurns: 5, shell: false }) }
  try {
    const started = await bridge.execute({ action: 'start', mode: 'agent', message: 'fixture-parent', effort: 'high', timeoutMs: 18000 }, context)
    const end = await bridge.execute({ action: 'wait', sessionId: started.sessionId }, context)
    expect(end.job?.status, JSON.stringify({ calls, error: end.job?.error })).toBe('completed')
    expect(calls[0]).toEqual(expect.arrayContaining(['Agent', 'Write', 'Edit']))
    expect(calls.flat()).not.toContain('Bash')
    expect(await readFile(file, 'utf8').catch(() => null), JSON.stringify(calls)).toBe('fixture-ok')
  } finally {
    await bridge.shutdown()
    server.close()
    await Promise.all([workspace, profile].map(dir => rm(dir, { recursive: true, force: true })))
  }
}, 25000)
