import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toCodexRequestParts } from '../../providers/codex/codexRequestItems.js'
import { contextFrames, liveSession, createLiveCall } from '../liveVoice.js'
import { summarizeVoice, voiceText, VoiceProgress } from '../voiceContext.js'
import { SpokenTurns, VoiceSessions } from '../voiceSession.js'
import { ToolLoopService } from '../toolLoopService.js'

const mockAuth = vi.hoisted(() => ({ resolve: vi.fn(async () => ({ accessToken: 'test-only', userId: 'account', sessionId: 'auth' })),
  snapshot: () => ({ sessionId: 'auth' }), subscribe: vi.fn(() => () => {}) }))
vi.mock('../../../auth/runtime.js', () => ({ getAuthManager: () => mockAuth }))
const start = { provider: 'openaichatgpt', modelName: 'test', conversationId: 'c', lineageId: 'l', anchor: 'm', owner: 'opaque', offer: 'v=offer' }
const signal = new AbortController().signal

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('voice-only context', () => {
  it('disables hosted and local tools and excludes transport, hidden reasoning, errors and raw tool output', async () => {
    const generate = vi.fn(async () => ({ content: 'Work is ongoing.', reasoning: 'private' }))
    const path = [{ id: 'm', role: 'user', content: 'Build it' }, { role: 'tool', content: 'logs' },
      { role: 'user', content: 'synthetic', meta: { kind: 'watcher_completion' } },
      { role: 'assistant', content: 'private', content_blocks: [{ type: 'thinking', content: 'private' },
        { type: 'text', content: 'Updated auth.' }, { type: 'text', content: 'appendix', source: 'compaction_appendix' },
        { type: 'error', content: 'provider error', excludeFromContext: true }] }]
    const summary = await summarizeVoice({ generate }, start, path, { entries: [] }, 'auth', signal)
    expect(generate).toHaveBeenCalledWith('openaichatgpt', expect.objectContaining({ userContent: 'user: Build it\nassistant: Updated auth.',
      tools: [], disableHostedTools: true, history: [], authSessionId: 'auth' }))
    expect(toCodexRequestParts([], [], true).tools).toEqual([])
    expect(toCodexRequestParts([], []).tools).toHaveLength(2)
    expect(summary).toBe('Work is ongoing.')
    expect(liveSession(summary)).toMatchObject({ delegation: { type: 'client', ack_filler: false },
      initial_items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: expect.stringContaining(summary) }] }] })
    expect(liveSession(summary)).not.toHaveProperty('model')
    expect(voiceText('token=secretvalue Bearer abc ```confidential```')).toBe('[redacted] [redacted] [code omitted]')
  })
  it('skips empty chats and reuses the checkpoint without passing pre-checkpoint history', async () => {
    const generate = vi.fn()
    expect(await summarizeVoice({ generate }, start, [], { entries: [] }, 'auth', signal)).toBe('')
    const summary = await summarizeVoice({ generate }, start, [{ role: 'user', content: 'old', id: 'm' }, { role: 'user', content: 'new' }],
      { entries: [], checkpoint: { anchor: 'm', summary: 'Brief' } }, 'auth', signal)
    expect(summary).toBe('Brief user: new')
    expect(generate).not.toHaveBeenCalled()
  })
  it('never falls back to sending the transcript when summary generation fails', async () => {
    await expect(summarizeVoice({ generate: async () => ({ content: '' }) }, start,
      [{ role: 'user', content: 'Full history' }], { entries: [] }, 'auth', signal)).rejects.toThrow('voice summary')
  })
  it('routes commentary vs speech and splits multilingual text at UTF-8 boundaries', () => {
    const text = '🙂話'.repeat(170)
    const frames = contextFrames(text, false, 'd').map(s => JSON.parse(s))
    expect(frames.every(f => f.channel === 'commentary' && f.delegation_item_id === 'd' && Buffer.byteLength(f.content[0].text) <= 500)).toBe(true)
    expect(frames.map(f => f.content[0].text).join('')).toBe(text)
    expect(JSON.parse(contextFrames('done', true)[0])).toMatchObject({ channel: 'speakable', type: 'session.context.append' })
  })
})

it('pins the signed-in destination and rejects a malformed call ID without following a redirect', async () => {
  const fetch = vi.fn(async () => new Response('v=answer', { headers: { location: '/calls/..' } }))
  vi.stubGlobal('fetch', fetch)
  await expect(createLiveCall('v=offer', 'brief', 'auth', signal)).rejects.toThrow('invalid voice')
  expect(fetch).toHaveBeenCalledWith('https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas', expect.objectContaining({ redirect: 'error' }))
})

it('delegates a finalized spoken turn once even with interleaved captions and replay, never runs generated instructions', () => {
  const updates: any[] = [], committed = vi.fn()
  const turns = new SpokenTurns(e => updates.push(e), committed)
  const delegation = { type: 'delegation.created', item: { target: 'client', type: 'delegation', id: 'd', content: [{ text: 'not the actual speech' }] } }
  turns.receive({ type: 'input_transcript.added', item: { text: 'Check' } })
  turns.receive({ type: 'output_transcript.added', item: { text: 'Speaking' } })
  turns.receive(delegation)
  expect(updates.filter(e => e.type === 'delegate')).toHaveLength(0)
  const turn = { type: 'turn.done', turn: { id: 't', role: 'user', transcript: 'Check tests' } }
  turns.receive(turn); turns.receive(turn); turns.receive(delegation)
  expect(updates.filter(e => e.type === 'delegate')).toEqual([{ type: 'delegate', text: 'Check tests', id: 'd' }])
  expect(committed).toHaveBeenCalledOnce()
})

it('hands off an active stream, isolates siblings, pushes quiet reports and leaves work intact on hangup', async () => {
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() })
  const append = vi.fn((segment, anchor, kind, text, streamId) => ({ segment, anchor, kind, text, streamId }))
  const sessions = new VoiceSessions({ snapshot: () => ({ head: 'm', path: [{ id: 'm' }] }), history: () => ({ entries: [] }),
    active: () => [{ id: 'run', model: 'selected' }], head: () => 'm', begin: vi.fn(), append } as any)
  const call = sessions.start(start)
  expect(() => sessions.start(start)).toThrow('other voice')
  expect(sessions.owner('another')).toBeUndefined()
  vi.stubGlobal('fetch', async () => new Response('v=answer', { headers: { location: '/calls/rtc_test' } }))
  await call.prepare(start, { generate: vi.fn() } as any)
  ;(call as any).connect = async () => socket
  const updates: any[] = []
  call.listen(event => updates.push(event))
  await Promise.resolve(); socket.emit('open')
  expect(sessions.bound('run')).toBe(call)
  expect(sessions.bound('other')).toBeUndefined()
  for (const id of ['m', 'new', 'new']) sessions.observe('c', 'l', 'run', { type: 'assistant_message_persisted', message: { id, role: 'assistant' } })
  expect(updates.filter(e => e.entry?.kind === 'hidden').map(e => e.entry.anchor)).toEqual(['new'])
  sessions.shell('run', 'Test command', 'succeeded')
  sessions.observe('c', 'other', 'run', { type: 'complete', message: { content: 'sibling' } } as any)
  sessions.observe('c', 'l', 'run', { type: 'chunk', part: 'reasoning', delta: 'private' })
  sessions.child({ conversation_id: 'c', lineage_id: 'l', id: 'child', attempt: 1, status: 'completed' })
  expect(call.progress.due()).toBe(true)
  call.report({ summary: '42 tests passed.' })
  expect(call.progress.due()).toBe(false)
  sessions.child({ conversation_id: 'c', lineage_id: 'l', id: 'child', attempt: 1, status: 'completed' })
  expect(call.progress.due()).toBe(false)
  const sent = socket.send.mock.calls.map(([s]) => JSON.parse(s))
  expect(JSON.stringify(sent)).not.toMatch(/private|sibling/)
  expect(sent.at(-1)).toMatchObject({ channel: 'commentary', content: [{ text: '42 tests passed.' }] })
  socket.emit('message', JSON.stringify({ type: 'turn.done', turn: { role: 'user', transcript: 'How is it going?' } }))
  socket.emit('message', JSON.stringify({ type: 'delegation.created', item: { id: 'd', type: 'delegation', target: 'client' } }))
  expect(updates.some(e => e.type === 'delegate')).toBe(false)
  expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({ delegation_item_id: 'd', channel: 'speakable',
    content: [{ text: expect.stringContaining('42 tests passed.') }] })
  call.stop(); call.stop()
  expect(sessions.bound('run')).toBeUndefined()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(updates.at(-1).type).toBe('closed')
})

it('requests a report only after changed work and at most once per burst', () => {
  vi.useFakeTimers()
  const progress = new VoiceProgress()
  vi.advanceTimersByTime(46000)
  expect(progress.due()).toBe(false)
  progress.action('first', 'bash')
  expect(progress.boundary()).toBe(true)
  progress.acknowledge()
  for (let i = 0; i < 9; i++) progress.action(String(i), 'read_file')
  progress.action('0', 'read_file'); progress.action('wrapper', 'multi_call')
  expect(progress.due()).toBe(false)
  progress.action('10', 'edit_file')
  expect(progress.boundary()).toBe(true)
  expect(progress.boundary()).toBe(false)
  progress.child('child:1'); progress.child('child:2')
  expect(progress.boundary()).toBe(true)
  progress.acknowledge()
  expect(progress.due()).toBe(false)
})

it('adds a single report-only boundary and restores the ordinary tools in the same loop', async () => {
  const progress = new VoiceProgress()
  progress.child('child:1')
  const calls: any[] = []
  const router = { generate: async (_: string, input: any) => {
    calls.push(input)
    return calls.length === 1 ? { content: '', toolCalls: [{ name: 'report_progress', id: 't', arguments: { summary: 'Checked.' } }] } : { content: 'Done' }
  } }
  const executeTool = vi.fn(async () => { progress.acknowledge(); return 'Reported.' })
  const sink = { persistAssistantMessage: (draft: any) => ({ id: `m${calls.length}`, role: 'assistant', content: draft.content, content_blocks: draft.contentBlocks }), updateAssistantToolState: (id: string, data: any) => ({ id, content_blocks: data.contentBlocks }) }
  const loop = new ToolLoopService({ sink, providerRouter: router as any, executeTool })
  await loop.run({ provider: 'openaichatgpt', modelName: 'original', streamId: 'existing', conversationId: 'c', assistantParentId: 'u',
    history: [], userContent: 'Continue', tools: [{ name: 'read_file' }], voiceProgress: () => progress, maxTurns: 4 }, () => {})
  expect(executeTool).toHaveBeenCalledOnce()
  expect(calls.map(c => c.tools.map((t: any) => t.name))).toEqual([['report_progress'], ['read_file', 'report_progress']])
  expect(calls[0].disableHostedTools).toBe(true)
  expect(calls[1].modelName).toBe('original')
})

const clientRequest = (id: string) => ({ type: 'delegation.created', item: {
  type: 'delegation', target: 'client', id: `request-${id}`, user_bidi_turn_id: id,
  content: [{ text: 'Never execute or display this generated payload.' }],
} })

it('expires a held handoff without ever submitting the next utterance or a late transcript', () => {
  vi.useFakeTimers()
  const send = vi.fn(), notice = vi.fn()
  const turns = new SpokenTurns(send, vi.fn(), notice)
  const begin = (id: string) => turns.receive({ type: 'turn.created', turn: { id, role: 'user' } })
  const end = (id: string) => turns.receive({ type: 'turn.done', turn: { id, role: 'user', transcript: 'Finished' } })
  begin('first')
  turns.receive(clientRequest('other'))
  expect(notice).not.toHaveBeenCalled()
  turns.receive(clientRequest('first'))
  expect(notice).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(15000)
  expect(notice).toHaveBeenLastCalledWith(expect.stringContaining('Nothing was sent'))
  end('first')
  turns.receive(clientRequest('first'))
  begin('second')
  turns.receive(clientRequest('second'))
  begin('third')
  end('second'); end('third')
  expect(send.mock.calls.filter(([event]) => event.type === 'delegate')).toHaveLength(0)
  turns.receive(clientRequest('third'))
  expect(send.mock.calls.filter(([event]) => event.type === 'delegate')).toHaveLength(1)
  begin('fourth'); turns.receive(clientRequest('fourth')); turns.clearPending()
  expect(vi.getTimerCount()).toBe(0)
})

it('persists an immediate handoff attempt, then only reports outcomes confirmed by this branch', async () => {
  vi.useFakeTimers()
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() })
  const append = vi.fn((segment, anchor, kind, text, streamId) => ({ segment, anchor, kind, text, streamId }))
  const sessions = new VoiceSessions({ snapshot: () => ({ head: 'm', path: [{ id: 'm' }] }),
    history: () => ({ entries: [], checkpoint: { anchor: 'm', summary: 'Prior context' } }), hasHistory: () => true,
    adoptEmpty: () => false, active: () => [], head: () => 'm', begin: vi.fn(), append } as any)
  const call = sessions.start(start)
  vi.stubGlobal('fetch', async () => new Response('v=answer', { headers: { location: '/calls/rtc_test' } }))
  await call.prepare(start, { generate: vi.fn() } as any)
  ;(call as any).connect = async () => socket
  const updates: any[] = []
  call.listen(event => updates.push(event))
  await Promise.resolve(); socket.emit('open')
  const wire = (event: unknown) => socket.emit('message', JSON.stringify(event))
  const notices = () => updates.filter(e => e.entry?.kind === 'handoff').map(e => e.entry.text)
  const requests = () => updates.filter(e => e.type === 'delegate')
  function request(id: string) {
    const count = requests().length
    wire({ type: 'input_transcript.added', item: { text: 'Run' } })
    wire({ type: 'turn.created', turn: { role: 'user', id } })
    wire(clientRequest(id)); wire(clientRequest(id))
    expect(notices().at(-1)).toContain('requested a handoff')
    expect(requests()).toHaveLength(count)
    wire({ type: 'output_transcript.added', item: { text: 'Okay' } })
    wire({ type: 'turn.done', turn: { role: 'user', id, transcript: 'Run the tests' } })
    expect(requests()).toHaveLength(count + 1)
    expect(requests().at(-1).text).toBe('Run the tests')
    return requests().at(-1).id
  }
  const direct = request('a')
  const started = { type: 'started', modelName: 'selected-model' } as const
  sessions.observe('c', 'wrong', direct, started as any)
  expect(notices()).toHaveLength(1)
  sessions.observe('c', 'l', direct, started as any)
  expect(notices().at(-1)).toContain('started working')
  call.unconfirmed(direct) // Late renderer errors cannot contradict a host receipt.
  const queued = request('b')
  call.queue(queued, 'Run the tests'); call.queue(queued, 'Run the tests')
  expect(notices().at(-1)).toContain('queued')
  expect(notices()).toHaveLength(4)
  call.observe(direct, { type: 'queued_user_message_persisted', requestId: queued, streamId: direct, lineageId: 'l',
    message: { id: 'msg', role: 'user', content: 'Run the tests' } })
  expect(notices().at(-1)).toContain('received the queued request')
  const cancelled = request('c')
  call.queue(cancelled, 'Run the tests')
  call.observe(direct, { type: 'message_queue_updated', snapshot: { streamId: direct, conversationId: 'c', lineageId: 'l', revision: 2,
    items: [{ requestId: cancelled, content: 'Run the tests', status: 'cancelled', attachmentCount: 0 }] } })
  expect(notices().at(-1)).toContain('cancelled')
  const rejected = request('d')
  call.unconfirmed(rejected); call.unconfirmed(rejected)
  request('e'); vi.advanceTimersByTime(15000)
  expect(notices().filter(text => text.includes('not confirmed'))).toHaveLength(2)
  expect(JSON.stringify(updates)).not.toContain('generated payload')
  expect(append.mock.calls.filter(([, , kind]) => kind === 'handoff').map(([, , , text]) => text)).toEqual(notices())
  call.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('can pair a caption received after a missed turn.created only with the referenced final turn', () => {
  const send = vi.fn(), notice = vi.fn()
  const turns = new SpokenTurns(send, vi.fn(), notice)
  for (const id of ['wrong', 'matched']) {
    turns.receive({ type: 'input_transcript.added', item: { text: 'Check' } })
    turns.receive(clientRequest(id))
    turns.receive({ type: 'turn.done', turn: { id: id === 'wrong' ? 'different' : id, role: 'user', transcript: 'Check tests' } })
  }
  expect(send.mock.calls.filter(([e]) => e.type === 'delegate')).toEqual([[{ type: 'delegate', id: 'request-matched', text: 'Check tests' }]])
  expect(notice).toHaveBeenCalledWith(expect.stringContaining('Nothing was sent'))
})
