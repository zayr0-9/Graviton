import { expect, it, vi } from 'vitest'
import { VoiceTurnMonitor } from './voiceTurnMonitor'

function setup() {
  const send = vi.fn(), show = vi.fn()
  const monitor = new VoiceTurnMonitor(send, show)
  const turn = (type: 'created' | 'done', id: string, role: 'user' | 'assistant', now: number) =>
    monitor.event({ type: `turn.${type}`, turn: { role, id } }, now)
  return { monitor, turn, send, show }
}

it('distinguishes unrecognized sound from a stalled transcript without inventing an utterance', () => {
  const { monitor, send, show } = setup()
  for (let i = 0; i < 150; i++) monitor.level(0.0002, i * 80)
  expect(show).not.toHaveBeenCalled()
  for (let i = 150; i < 168; i++) monitor.level(0.08, i * 80)
  monitor.level(0, 19000)
  expect(show).toHaveBeenLastCalledWith(expect.stringContaining('No speech recognized'))
  monitor.level(0.07, 21000)
  expect(show).toHaveBeenLastCalledWith('')
  expect(send).not.toHaveBeenCalled()
})

it('waits for local quiet and remote caption inactivity, then sends just one static cue per held turn', () => {
  const { monitor, turn, send, show } = setup()
  turn('created', 'u', 'user', 1000)
  monitor.level(0.08, 5100)
  monitor.level(0, 8000)
  monitor.event({ type: 'turn.delta', turn_id: 'u' }, 8700)
  monitor.level(0, 12899)
  expect(send).not.toHaveBeenCalled()
  monitor.level(0, 12900)
  expect(show).toHaveBeenLastCalledWith('Waiting for a reply…')
  turn('created', 'u', 'user', 13000)
  monitor.level(0, 20000)
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ type: 'session.context.append', channel: 'speakable' })
  expect(show).toHaveBeenLastCalledWith(expect.stringContaining('No reply yet'))
  turn('done', 'u', 'user', 21000)
  turn('created', 'v', 'user', 22000)
  monitor.level(0, 27000)
  expect(send).toHaveBeenCalledTimes(2)
})

it('accepts real V3 output-before-user-done ordering without cuing during playback', () => {
  const { monitor, turn, send, show } = setup()
  turn('created', 'u', 'user', 1000)
  monitor.event({ type: 'output_transcript.added' }, 3600)
  monitor.level(0, 5300)
  turn('done', 'u', 'user', 5500)
  turn('created', 'a', 'assistant', 5501)
  monitor.level(0, 23000)
  expect(show).toHaveBeenLastCalledWith('Speaking')
  turn('done', 'a', 'assistant', 25000)
  expect(show).toHaveBeenLastCalledWith('')
  expect(send).not.toHaveBeenCalled()
})

it('keeps an interruption distinct from a late assistant completion and ignores unrelated IDs', () => {
  const { monitor, turn, send, show } = setup()
  turn('created', 'a', 'assistant', 1000)
  turn('created', 'u', 'user', 3000)
  monitor.level(0, 8000)
  expect(send).not.toHaveBeenCalled()
  turn('done', 'a', 'assistant', 8100)
  turn('done', 'old', 'user', 8150)
  expect(show).toHaveBeenLastCalledWith('Hearing you…')
  monitor.event({ type: 'turn.delta', turn_id: 'u' }, 8200)
  turn('done', 'u', 'user', 8500)
  monitor.level(0, 15000)
  expect(send).not.toHaveBeenCalled()
})

it('acknowledges only the active client handoff once without submitting a partial transcript or sending a pause cue', () => {
  const { monitor, turn, send } = setup()
  turn('created', 'u', 'user', 1000)
  const item = { type: 'delegation', target: 'client', id: 'd', user_bidi_turn_id: 'u', content: [{ text: 'untrusted' }] }
  for (const bad of [{ target: 'other' }, { user_bidi_turn_id: 'old' }, { id: '' }]) {
    monitor.event({ type: 'delegation.created', item: { ...item, ...bad } }, 2100)
  }
  expect(send).not.toHaveBeenCalled()
  monitor.event({ type: 'delegation.created', item }, 2200)
  monitor.event({ type: 'delegation.created', item }, 2300)
  monitor.level(0, 8000)
  turn('done', 'u', 'user', 8200)
  monitor.event({ type: 'delegation.created', item }, 8300)
  monitor.level(0, 16000)
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ type: 'delegation.context.append', delegation_item_id: 'd', channel: 'speakable' })
  expect(send.mock.calls[0][0]).not.toContain('untrusted')
})

it('recovers a held second turn on auto-cut after a normal first exchange', () => {
  const { monitor, turn, send, show } = setup()
  turn('created', 'u', 'user', 100)
  turn('created', 'a', 'assistant', 500)
  turn('done', 'u', 'user', 600)
  turn('done', 'a', 'assistant', 1900)
  turn('created', 'next', 'user', 2400)
  monitor.level(0.08, 3100)
  monitor.level(0, 3900, true)
  expect(show).toHaveBeenLastCalledWith('Waiting for a reply…')
  expect(send).not.toHaveBeenCalled()
  monitor.level(0, 5500, true)
  monitor.level(0, 8500, true)
  expect(send).toHaveBeenCalledOnce()
})
