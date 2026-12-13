import { expect, it } from 'vitest'
import { interleaveVoice } from './voiceRows'

it('keeps the prefix and typed rows, folds work by its actual anchor, and ignores other forks', () => {
  const rows = ['first', 'typed'].map(id => ({ kind: 'transcript' as const, row: { kind: 'message' as const, message: { id } as any, id } }))
  const entries = [null, 'first', 'hidden', 'typed', 'sibling'].map((anchor, i) => ({ id: `voice-${i}`, segment: 's', kind: 'progress' as const, text: '', anchor }))
  const result = interleaveVoice(rows, ['first', 'hidden', 'typed'], entries)
  expect(result.map(item => item.kind === 'voice' ? item.entry.id : item.kind === 'transcript' ? item.row.id : 'footer'))
    .toEqual(['voice-0', 'first', 'voice-1', 'voice-2', 'typed', 'voice-3'])
  expect(interleaveVoice(rows, [], [])).toBe(rows)
})

const step = (id: string, streamId: string, extra: object = {}) => ({ id, role: 'assistant', content: id,
  meta: { runStatistics: { version: 1, streamId, kind: 'model_response' } }, ...extra }) as any

it('hides a live voice run’s saved steps before the host marker arrives, but nothing from before the call', async () => {
  const { liveVoiceRows } = await import('./voiceRows')
  const messages = [step('before-call', 'old'), { id: 'ask', role: 'user', content: 'Run it\n\nVoice conversation before this request, for context only:\nVoice: Sure' } as any,
    step('step-1', 'new'), step('old-step', 'old'), step('failed', 'new', { content_blocks: [{ type: 'error' }] }),
    step('other', 'unrelated'), { id: 'typed', role: 'user', content: 'Typed' } as any]
  const runs = [{ streamId: 'old', segment: 's', anchor: 'before-call' }, { streamId: 'new', segment: 's', anchor: 'ask' },
    { streamId: 'unrelated', segment: 'earlier-call', anchor: null }]
  const spoken = new Set([messages[1].content])
  expect([...liveVoiceRows(messages, runs, 's', spoken)]).toEqual(['ask', 'step-1', 'old-step'])
  expect(liveVoiceRows(messages, runs, '', new Set()).size).toBe(0)
})

it('shows every voice-era turn as one transcript and leaves the streaming run to its live view', async () => {
  const { orchestratorRows } = await import('./voiceRows')
  const hide = (id: string, streamId?: string) => [id, { id: `h-${id}`, segment: 's', kind: 'hidden', text: '', anchor: id, streamId }] as const
  const messages = [{ id: 'root', role: 'user', content: 'Preserved speech' } as any, step('pre', 'none'),
    { id: 'ask-1', role: 'user', content: 'First request' } as any, step('reply-1', 'run-1'),
    { id: 'typed', role: 'user', content: 'Typed follow-up' } as any, step('reply-2', 'run-2'),
    { id: 'ask-3', role: 'user', content: 'Third request' } as any, step('reply-3', 'run-3')]
  const hidden = new Map([hide('root'), hide('ask-1', 'run-1'), hide('reply-1', 'run-1'), hide('reply-2', 'run-2'), hide('ask-3', 'run-3')])
  const runs = ['run-3', 'run-2', 'run-1'].map(streamId => ({ streamId, segment: 's', anchor: null }))
  expect(orchestratorRows(hidden, runs, messages).map(row => row.key)).toEqual(['ask-1', 'reply-1', 'typed', 'reply-2', 'ask-3', 'reply-3'])
  expect(orchestratorRows(hidden, runs, messages, 'run-3').map(row => row.key)).toEqual(['ask-1', 'reply-1', 'typed', 'reply-2'])
})
