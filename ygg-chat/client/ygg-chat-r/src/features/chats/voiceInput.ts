import processor from './voiceFilter.worklet.js?raw'
import { microphoneUnavailable, openMicrophone, stopMicrophone } from './voiceAudio'

const storageKey = 'voice:noiseFiltering'
export const defaultFiltering = 65
export const defaultCutoff = -48
export function readCutoff() {
  try {
    const value = localStorage.getItem('voice:micCutoff')
    if (value === 'off') return 0
    const db = Number(value)
    if (Number.isInteger(db) && db >= -72 && db <= -12) return db
  } catch { /* Use the default when storage is blocked. */ }
  return defaultCutoff
}
export function saveCutoff(db: number) {
  localStorage.setItem('voice:micCutoff', db ? String(db) : 'off')
}
const amplitude = (db: number) => db ? 10 ** (db / 20) : 0

type LevelListener = (level: number, cut: boolean, raw: number) => void
export function readFiltering() {
  try {
    const raw = localStorage.getItem(storageKey)
    const level = Number(raw)
    if (raw?.trim() && Number.isInteger(level) && level >= 0 && level <= 100) return level
  } catch { /* Default for profiles without storage. */ }
  return defaultFiltering
}

export function saveFiltering(level: number) {
  try { localStorage.setItem(storageKey, String(level)) }
  catch { throw new Error('Could not save the noise setting for the next call.') }
}

/** One capture owner for calls and local tests. Only the processed output goes
 * to WebRTC. No loopback to speakers and no retained microphone buffers. */
export async function createVoiceInput(id: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const unavailable = microphoneUnavailable()
  if (unavailable) throw new Error(unavailable)
  if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') {
    throw new Error('Voice needs Web Audio processing. Update Safari or Chrome and open Graviton directly.')
  }
  // Safari requires activation during the tap, not after the permission
  // dialog, worklet download or WebRTC negotiation has completed.
  const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
  const activated = context.resume().then(() => true, () => false)
  let hardware: MediaStream | undefined
  let stream: MediaStream | undefined
  let stopped = false
  const listeners = new Set<LevelListener>()
  const stop = () => {
    if (stopped) return
    stopped = true
    signal.removeEventListener('abort', stop)
    listeners.clear()
    stopMicrophone(hardware)
    stopMicrophone(stream)
    if (context.state !== 'closed') void context.close()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    hardware = await openMicrophone(id, signal)
  } catch (error) {
    stop()
    throw error
  }
  try {
    if (signal.aborted) { stopMicrophone(hardware); signal.throwIfAborted() }
    const mic = hardware.getAudioTracks()[0]
    mic.enabled = false
    const url = URL.createObjectURL(new Blob([processor], { type: 'text/javascript' }))
    try { await context.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
    signal.throwIfAborted()
    const filter = new AudioWorkletNode(context, 'graviton-voice-filter', {
      channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1], processorOptions: { strength: readFiltering() / 100, cutoff: amplitude(readCutoff()) },
    })
    const destination = context.createMediaStreamDestination()
    destination.channelCount = 1
    context.createMediaStreamSource(hardware).connect(filter).connect(destination)
    stream = destination.stream
    const track = stream.getAudioTracks()[0]
    track.enabled = false
    const input = {
      stream, track, mic, stop,
      setEnabled(enabled: boolean) { mic.enabled = track.enabled = enabled },
      setCutoff(db: number) { filter.port.postMessage({ cutoff: amplitude(db) }) },
      setFiltering(value: number) { filter.port.postMessage(value / 100) },
      subscribe(listener: LevelListener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      onFailure: (_error: string) => {},
    }
    mic.onended = () => { if (!stopped) input.onFailure('Microphone disconnected. Choose another in Chat Settings → Voice.') }
    filter.onprocessorerror = () => { if (!stopped) input.onFailure('Microphone processing stopped. Restart voice.') }
    filter.port.onmessage = event => {
      if (!stopped && mic.enabled && track.enabled) for (const listener of listeners) listener(event.data.level, event.data.cut, event.data.raw)
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const running = await Promise.race([activated, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Audio context did not resume')), 5000)
      })])
      if (!running || context.state !== 'running') throw new Error('Audio context unavailable')
    } finally { clearTimeout(timeout) }
    signal.throwIfAborted()
    if (mic.readyState === 'ended') throw new Error('Microphone disconnected.')
    return input
  } catch {
    stop()
    signal.throwIfAborted()
    throw new Error('Could not start microphone processing. Check your input device and try again.')
  }
}
export type VoiceInput = Awaited<ReturnType<typeof createVoiceInput>>
