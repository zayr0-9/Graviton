import type { VoiceUpdate } from '../../../../../shared/voice'

export const voiceIdleMinutes = [1, 3, 5, 10, 15, 30, 0] as const
export type VoiceIdleMinutes = typeof voiceIdleMinutes[number]
const storageKey = 'voice:idleTimeout'
const warningMs = 30_000

export function readVoiceIdleMinutes(): VoiceIdleMinutes {
  try {
    const raw = localStorage.getItem(storageKey)
    return voiceIdleMinutes.find(minutes => String(minutes) === raw) ?? 5
  } catch { return 5 }
}

export function saveVoiceIdleMinutes(minutes: VoiceIdleMinutes) {
  localStorage.setItem(storageKey, String(minutes))
}

/** Per-call timer; only live transcripts and lifecycle events from this call count. */
export class VoiceIdleTimeout {
  private remaining: number
  private deadline?: number
  private timer?: ReturnType<typeof setTimeout>
  private connected = false
  private working?: boolean // Wait for the host's initial executor state before counting idle.
  private assistantTurn?: string | null // A caption can arrive before a turn ID (null).
  private userPartial = ''
  private warning: number | null = null
  private closed = false

  constructor(private minutes: VoiceIdleMinutes, private readonly warn: (seconds: number | null) => void,
    private readonly end: () => void) {
    this.remaining = minutes * 60_000
  }

  setMinutes(minutes: VoiceIdleMinutes) {
    if (this.minutes === minutes) return
    this.minutes = minutes
    this.reset()
  }

  reset() {
    this.deadline = undefined
    this.remaining = this.minutes * 60_000
    this.schedule()
  }

  setConnected(connected: boolean) {
    if (this.connected === connected) return
    this.connected = connected
    if (!connected) this.userPartial = ''
    this.schedule()
  }

  update(event: VoiceUpdate) {
    if (event.type === 'executor') {
      if (this.working === event.working) return
      this.working = event.working
      this.schedule()
    } else if (this.connected && event.type === 'partial' && event.role === 'user') {
      const text = event.text.trim()
      if (text && text !== this.userPartial) this.reset()
      this.userPartial = text
    } else if (this.connected && event.type === 'entry' && event.entry.kind === 'user' && event.entry.text.trim()) {
      this.reset()
    }
  }

  turn(event: { type: string; turn?: { id: string; role: string }; turn_id?: string }) {
    const { type, turn } = event
    let assistantTurn = this.assistantTurn
    if (type === 'turn.created' && turn?.role === 'assistant' && turn.id) assistantTurn = turn.id
    else if (type === 'output_transcript.added' && assistantTurn == null) assistantTurn = turn?.id || event.turn_id || null
    else if (type === 'turn.done' && turn && assistantTurn !== undefined &&
      (assistantTurn === null ? turn.role === 'assistant' : turn.id === assistantTurn)) assistantTurn = undefined
    if (this.assistantTurn === assistantTurn) return
    this.assistantTurn = assistantTurn
    this.schedule()
  }

  // Media reconnect can miss a turn completion. Sideband-only reconnects can
  // still observe the same turn over the RTC data channel.
  resetAssistantTurn() {
    if (this.assistantTurn === undefined) return
    this.assistantTurn = undefined
    this.schedule()
  }

  dispose() {
    this.closed = true
    clearTimeout(this.timer)
    this.show(null)
  }

  private show(seconds: number | null) {
    if (this.warning === seconds) return
    this.warning = seconds
    this.warn(seconds)
  }

  private schedule(tick = false) {
    clearTimeout(this.timer)
    if (this.closed) return
    const now = performance.now()
    if (!this.minutes || !this.connected || this.working !== false || this.assistantTurn !== undefined) {
      if (this.deadline !== undefined) this.remaining = Math.max(0, this.deadline - now)
      this.deadline = undefined
      this.show(null)
      return
    }
    this.deadline ??= now + this.remaining
    const left = this.deadline - now
    if (left <= 0) {
      // End only from our timer, not synchronously inside a transport handler.
      if (tick) {
        this.dispose()
        this.end()
      } else this.timer = setTimeout(() => this.schedule(true), 0)
      return
    }
    const seconds = Math.ceil(left / 1000)
    this.show(left <= warningMs ? seconds : null)
    // Wake at the start of the warning, then at each visible second boundary.
    this.timer = setTimeout(() => this.schedule(true), Math.ceil(left > warningMs ? left - warningMs : left - (seconds - 1) * 1000))
  }
}
