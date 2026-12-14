import type { VoiceStart, VoiceUpdate } from '../../../../../shared/voice'
import { newClientId } from '../../helpers/clientId'
import { buildLocalApiUrl, localApi } from '../../utils/api'
import { routeVoiceOutput, voiceDevice, type VoiceDevice } from './voiceAudio'
import { readVoiceIdleMinutes, VoiceIdleTimeout, type VoiceIdleMinutes } from './voiceIdleTimeout'
import { createVoiceInput, type VoiceInput } from './voiceInput'
import { VoiceTurnMonitor, type VoiceFeedback } from './voiceTurnMonitor'

/** No OAuth, raw microphone buffers or tool results cross the local JSON API. */
export class VoiceCall {
  private readonly controller = new AbortController()
  private readonly owner = newClientId()
  private readonly audio = new Audio()
  private peer?: RTCPeerConnection
  private mic?: VoiceInput
  private channel?: RTCDataChannel
  private monitor?: VoiceTurnMonitor
  private unsubscribe?: () => void
  private sender?: RTCRtpSender
  private connected = false
  private muted = false
  private playbackAttempt = 0
  private playbackTimer?: ReturnType<typeof setTimeout>
  private outputReady = false
  private deadline?: ReturnType<typeof setTimeout>
  private disconnectTimer?: ReturnType<typeof setTimeout>
  private opened = false
  private remoteReady = false
  private readonly seen = new Set<string>()
  private readonly idle: VoiceIdleTimeout
  constructor(private readonly receive: (event: VoiceUpdate) => void,
    private readonly showMic: (mic: VoiceInput | null) => void,
    private readonly feedback: (status: VoiceFeedback) => void = () => {},
    private readonly playbackBlocked: (blocked: boolean) => void = () => {},
    showIdleWarning: (seconds: number | null) => void = () => {},
    idleMinutes = readVoiceIdleMinutes()) {
    this.idle = new VoiceIdleTimeout(idleMinutes, showIdleWarning, () => this.end())
  }

  setIdleMinutes(minutes: VoiceIdleMinutes) { this.idle.setMinutes(minutes) }
  stayConnected() { this.idle.reset() }

  // A reconnect, playback retry or device swap must never undo the user's mute.
  private syncMic() {
    this.mic?.setEnabled(this.connected && this.outputReady && !this.muted)
  }

  toggleMute() {
    this.muted = !this.muted
    this.syncMic()
    return this.muted
  }

  // Mobile browsers can require a second tap after asynchronous negotiation.
  // Don't transmit speech into a call that the user cannot hear.
  private pauseForPlayback() {
    if (!this.connected || this.controller.signal.aborted) return
    this.playbackAttempt++
    clearTimeout(this.playbackTimer)
    this.outputReady = false
    this.syncMic()
    this.playbackBlocked(true)
  }

  async playReply() {
    if (!this.connected) return
    clearTimeout(this.playbackTimer)
    const attempt = ++this.playbackAttempt
    this.playbackTimer = setTimeout(() => {
      if (!this.audio.srcObject) this.end('No audio received. Check your connection and try again.')
      else this.pauseForPlayback()
    }, 8000)
    if (!this.audio.srcObject) return
    try {
      await this.audio.play()
      if (!this.connected || attempt !== this.playbackAttempt) return
      this.outputReady = true
      this.syncMic()
      this.playbackBlocked(false)
    } catch (error) {
      if (!this.connected || attempt !== this.playbackAttempt) return
      if (error instanceof DOMException && error.name === 'NotAllowedError') this.pauseForPlayback()
      else this.end('Could not play voice. Check the speaker in Chat Settings → Voice.')
    } finally {
      if (attempt === this.playbackAttempt) clearTimeout(this.playbackTimer)
    }
  }

  private attachMic(mic: VoiceInput) {
    this.unsubscribe?.()
    this.mic = mic
    mic.onFailure = error => { if (this.mic === mic) this.end(error) }
    this.unsubscribe = mic.subscribe((level, cut) => {
      if (!mic.mic.muted) this.monitor?.level(level, performance.now(), cut)
    })
    this.syncMic()
    if (this.connected) this.showMic(mic)
  }

  private setConnected(connected: boolean) {
    this.connected = connected
    this.idle.setConnected(connected)
    this.monitor = connected ? new VoiceTurnMonitor(cue => {
      if (this.channel?.readyState !== 'open') return
      try { this.channel.send(cue) } catch { this.feedback('No reply yet. Try speaking again.') }
    }, this.feedback) : undefined
    this.feedback('')
    this.playbackAttempt++
    clearTimeout(this.playbackTimer)
    this.outputReady = false
    this.syncMic()
    this.audio.muted = !connected
    this.playbackBlocked(false)
    this.showMic(connected ? this.mic : null)
    if (connected) void this.playReply()
  }

  async changeDevice(kind: VoiceDevice, id: string) {
    const signal = this.controller.signal
    if (!this.connected || !this.sender) throw new Error('Wait for voice to connect before changing devices.')
    if (kind === 'output') return routeVoiceOutput(this.audio, id)
    const input = await createVoiceInput(id, signal)
    try {
      signal.throwIfAborted()
      await this.sender.replaceTrack(input.track)
      signal.throwIfAborted()
    } catch {
      input.stop()
      throw new Error('Could not switch microphones. Try again.')
    }
    const previous = this.mic
    this.attachMic(input)
    previous?.stop()
    if (input.mic.readyState === 'ended') this.end('Microphone disconnected.')
  }

  async run(scope: Omit<VoiceStart, 'offer' | 'owner'>) {
    const signal = this.controller.signal
    try {
      if (!window.RTCPeerConnection) throw new Error('Voice needs WebRTC in the desktop app or a secure browser.')
      const mic = await createVoiceInput(voiceDevice('input'), signal)
      signal.throwIfAborted()
      this.attachMic(mic)
      await routeVoiceOutput(this.audio, voiceDevice('output'))
      signal.throwIfAborted()
      const peer = this.peer = new RTCPeerConnection()
      this.sender = peer.addTrack(mic.track, mic.stream)
      const channel = this.channel = peer.createDataChannel('oai-events', { ordered: true })
      // Read lifecycle signals only. Host sideband remains the sole source of
      // transcript commits and agent delegations, even when both paths echo events.
      channel.onmessage = ({ data }) => {
        if (signal.aborted || typeof data !== 'string' || data.length > 65536) return
        let event
        try { event = JSON.parse(data) } catch { return }
        if (typeof event?.type === 'string') {
          this.idle.turn(event)
          this.monitor?.event(event, performance.now())
        }
      }
      const ready = () => {
        if (!signal.aborted && this.remoteReady && channel.readyState === 'open' && peer.connectionState !== 'disconnected' && !this.connected) {
          clearTimeout(this.deadline)
          this.setConnected(true)
          this.receive({ type: 'connection', reconnecting: false })
        }
      }
      channel.onopen = ready
      channel.onclose = () => this.end('Voice connection closed.')
      peer.onconnectionstatechange = () => {
        clearTimeout(this.disconnectTimer)
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') this.end('Voice connection lost.')
        if (peer.connectionState === 'disconnected') {
          this.setConnected(false)
          this.idle.resetAssistantTurn()
          this.receive({ type: 'connection', reconnecting: true })
          this.disconnectTimer = setTimeout(() => this.end('Voice connection lost.'), 10000)
        } else if (peer.connectionState === 'connected') ready()
      }
      this.audio.muted = true
      this.audio.setAttribute('playsinline', '')
      this.audio.onpause = () => { if (this.outputReady && this.audio.paused) this.pauseForPlayback() }
      peer.ontrack = event => {
        if (signal.aborted || event.track.kind !== 'audio') return
        this.audio.srcObject = event.streams[0] ?? new MediaStream([event.track])
        void this.playReply()
      }
      await peer.setLocalDescription(await peer.createOffer())
      if (peer.iceGatheringState !== 'complete') await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 3000)
        peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve() } }
      })
      signal.throwIfAborted()
      this.opened = true
      const { answer } = await localApi.post<{ answer: string }>('/voice/start', {
        ...scope, offer: peer.localDescription?.sdp, owner: this.owner,
      }, { signal })
      await peer.setRemoteDescription({ type: 'answer', sdp: answer })
      signal.throwIfAborted()
      this.deadline = setTimeout(() => this.end('Voice connection timed out.'), 35000)
      // Commit a display boundary only once media negotiation has succeeded.
      if (channel.readyState !== 'open') await new Promise<void>((resolve, reject) => {
        channel.addEventListener('open', () => resolve(), { once: true })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      signal.throwIfAborted()
      const response = await fetch(await buildLocalApiUrl('/voice/events'), { method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: this.owner }) })
      if (!response.ok || !response.body) throw new Error('Could not connect to voice updates.')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ') || signal.aborted) continue
          const event: VoiceUpdate = JSON.parse(line.slice(6))
          if (event.type === 'closed') { this.end(event.error); return }
          this.idle.update(event)
          if (event.type === 'executor') continue
          if (event.type === 'delegate') {
            if (!this.connected || this.seen.has(event.id)) continue
            this.seen.add(event.id)
          }
          if (event.type === 'ready' || event.type === 'connection') {
            this.remoteReady = event.type === 'ready' || !event.reconnecting
            if (!this.remoteReady) { this.setConnected(false) }
            if (event.type === 'ready') this.receive(event)
            else if (event.reconnecting) this.receive(event)
            ready()
          } else this.receive(event)
        }
      }
      this.end('Voice connection lost.')
    } catch (error) {
      if (signal.aborted) return
      this.end(error instanceof DOMException ? 'Could not negotiate the voice connection. Try again.' :
        error instanceof Error ? error.message : 'Could not start voice.')
    }
  }

  unconfirmed(id: string) {
    if (!this.seen.has(id) || this.controller.signal.aborted) return
    void localApi.post('/voice/handoff-unconfirmed', { owner: this.owner, id }, { signal: this.controller.signal }).catch(() => {
      // The host's admission deadline independently records a missing receipt.
    })
  }

  end(error?: string) {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    this.idle.dispose()
    clearTimeout(this.disconnectTimer)
    clearTimeout(this.deadline)
    this.setConnected(false)
    this.unsubscribe?.()
    this.mic?.stop()
    this.mic = undefined
    this.audio.onpause = null
    this.audio.pause()
    this.audio.srcObject = null
    this.peer?.close()
    this.receive({ type: 'closed', error })
    if (this.opened) void localApi.post('/voice/stop', { owner: this.owner }, { keepalive: true }).catch(() => {
      // The event stream closing independently releases its host session.
    })
  }
}
