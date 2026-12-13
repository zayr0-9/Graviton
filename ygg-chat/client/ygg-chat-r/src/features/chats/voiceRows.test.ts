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
