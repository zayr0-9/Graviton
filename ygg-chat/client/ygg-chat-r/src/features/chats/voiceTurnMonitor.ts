import { isVoiceDelegation } from '../../../../../shared/voice'

// Only a proven OpenAI input turn can trigger a single pause cue. Never replay
// speech, manufacture a final transcript or submit an execution request here.
export const pauseCue = JSON.stringify({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text',
  text: 'The speaker has paused. If the last question is clear, answer it briefly now. Otherwise ask them to finish the thought. Do not delegate or take action.' }] })

export type VoiceFeedback = '' | 'Hearing you…' | 'Waiting for a reply…' | 'Speaking' |
  'No speech recognized. Try speaking closer to the mic.' | 'No reply yet. Try speaking again.'

export class VoiceTurnMonitor {
  private inputId?: string
  private outputId?: string
  private lastInput = 0
  private lastSound = 0
  private soundStart?: number
  private missedSince?: number
  private cuedAt?: number
  private suppressed = false
  private acknowledged = false
  private feedback: VoiceFeedback = ''
  private floor = 0.001
  constructor(private readonly send: (cue: string) => void, private readonly show: (status: VoiceFeedback) => void) {}

  private status(value: VoiceFeedback) {
    if (value === this.feedback) return
    this.feedback = value
    this.show(value)
  }

  // V3 can send output captions before closing the user turn, or the previous
  // assistant's completion after a barge-in. Keep the two identities separate.
  event(event: { type: string; turn?: { id: string; role: string }; turn_id?: string; item?: unknown }, now: number) {
    const { type, turn } = event
    if (type === 'turn.created' && turn?.id && turn.role === 'user') {
      if (turn.id === this.inputId) return
      this.inputId = turn.id
      this.lastInput = now
      this.missedSince = this.cuedAt = undefined
      this.suppressed = this.acknowledged = false
      this.status('Hearing you…')
    } else if (this.inputId && ((type === 'turn.delta' && event.turn_id === this.inputId) || type === 'input_transcript.added')) {
      this.lastInput = now
      if (!this.suppressed) this.status('Hearing you…')
    } else if (type === 'turn.done' && turn?.id && turn.id === this.inputId) {
      this.inputId = undefined
      this.missedSince = this.cuedAt = undefined
      if (this.feedback !== 'Speaking') this.status('')
    } else if (type === 'delegation.created') {
      // With filler disabled, Live may wait for the client before it emits
      // turn.done. Acknowledge receipt, NOT a handoff: the host decides from the
      // finalized turn whether this reaches the agent or stays in conversation.
      const item = event.item
      if (!this.inputId || this.acknowledged || !isVoiceDelegation(item) || item.user_bidi_turn_id !== this.inputId) return
      this.acknowledged = this.suppressed = true
      this.missedSince = this.cuedAt = undefined
      this.status('Waiting for a reply…')
      this.send(JSON.stringify({ type: 'delegation.context.append', channel: 'speakable', delegation_item_id: item.id,
        content: [{ type: 'input_text', text: 'Noted. Acknowledge in a few words. Do not say the agent has started or that anything is done: Graviton confirms next whether this goes to the agent. Do not delegate again.' }] }))
    } else if (type === 'output_transcript.added' || (type === 'turn.created' && turn?.role === 'assistant')) {
      if (turn?.id) this.outputId = turn.id
      if (this.inputId) this.suppressed = true
      this.missedSince = this.cuedAt = undefined
      this.status('Speaking')
    } else if (type === 'turn.done' && turn?.id && this.outputId === turn.id) {
      this.outputId = undefined
      this.status(this.inputId ? 'Hearing you…' : '')
    }
  }

  level(rms: number, now: number, cut = false) {
    // Use the filtered signal, not a fixed raw volume boundary. Normal quiet
    // pauses and steady room noise must never be treated as user instructions.
    const sound = rms > Math.max(0.003, this.floor * 2.5)
    this.floor += (Math.min(rms, 0.025) - this.floor) * (rms < this.floor ? 0.15 : 0.015)
    if (sound) {
      if (this.soundStart === undefined || now - this.lastSound > 400) {
        this.soundStart = now
        if (this.feedback.startsWith('No speech')) { this.status(''); this.missedSince = undefined }
      }
      this.lastSound = now
      if (!this.inputId && !this.outputId && this.soundStart !== undefined && now - this.soundStart >= 240) this.missedSince ??= now
    }
    if (!this.inputId) {
      if (!this.outputId && this.missedSince !== undefined && now - this.missedSince > 5000 && now - this.lastSound > 1500) {
        this.status('No speech recognized. Try speaking closer to the mic.')
      }
      return
    }
    if (this.outputId || this.suppressed) return
    if (this.cuedAt !== undefined) {
      if (now - this.cuedAt > 6500) this.status('No reply yet. Try speaking again.')
      return
    }
    const quiet = now - Math.max(this.lastInput, this.lastSound)
    if (cut && quiet >= 650) this.status('Waiting for a reply…')
    if (quiet < (cut ? 2400 : 4200)) return
    this.cuedAt = now
    this.status('Waiting for a reply…')
    this.send(pauseCue)
  }
}
