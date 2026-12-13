// Device IDs belong to this renderer origin, not the shared host or voice history.
export type VoiceDevice = 'input' | 'output'

export function voiceDevice(kind: VoiceDevice) {
  try { return localStorage.getItem(`voice:${kind}Device`) || '' } catch { return '' }
}

export function saveVoiceDevice(kind: VoiceDevice, id: string) {
  try {
    if (id) localStorage.setItem(`voice:${kind}Device`, id)
    else localStorage.removeItem(`voice:${kind}Device`)
  } catch { throw new Error('Could not remember the device for the next call.') }
}

export function stopMicrophone(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop())
}

// Permission is local to the page doing capture. An encrypted VPN alone
// doesn't make an HTTP origin a secure context on the phone.
export function microphoneUnavailable(): string | undefined {
  if (window.top !== window.self) return 'Open Graviton directly in your browser to use the microphone.'
  if (window.isSecureContext === false) return 'Voice needs a trusted HTTPS link. Open Settings → Remote UI Access on the host for setup. HTTP links work for text only.'
  if (!navigator.mediaDevices?.getUserMedia) return 'Microphone access is unavailable. Open Graviton directly in Safari or Chrome.'
  type Policy = { allowsFeature(name: string): boolean }
  const page = window.document as Document & { permissionsPolicy?: Policy; featurePolicy?: Policy }
  if ((page?.permissionsPolicy ?? page?.featurePolicy)?.allowsFeature('microphone') === false) {
    return 'This site blocks microphone access. Check the HTTPS proxy’s Permissions-Policy for microphone access on this origin.'
  }
  return undefined
}

export function microphoneDenied() {
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return 'Allow Microphone in the browser’s website settings and in iPhone or iPad Settings, then tap the mic again.'
  }
  if (/Android/.test(navigator.userAgent)) return 'Allow Microphone in site settings and in Android Settings → Apps → your browser → Permissions, then tap the mic again.'
  return 'Allow microphone access for Graviton in your browser and system settings, then try again.'
}

export function stopOnMobileHide(stop: () => void) {
  if (window.electronAPI || !navigator.maxTouchPoints) return
  const onVisibility = () => { if (document.hidden) stop() }
  document.addEventListener('visibilitychange', onVisibility)
  return () => document.removeEventListener('visibilitychange', onVisibility)
}

const macDenied = 'Allow Graviton in System Settings → Privacy & Security → Microphone, then quit and reopen Graviton.'

export async function openMicrophone(id: string, signal: AbortSignal): Promise<MediaStream> {
  const unavailable = microphoneUnavailable()
  if (unavailable) throw new Error(unavailable)
  const requestNative = window.electronAPI?.requestVoiceMicrophone
  const access = requestNative ? await requestNative() : undefined
  signal.throwIfAborted()
  if (access === 'denied') throw new Error(macDenied)
  if (access === 'restricted') throw new Error('Microphone access is restricted by macOS. Check your device restrictions.')
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...(id ? { deviceId: { exact: id } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
        throw new Error(access && access !== 'unsupported' ? macDenied : microphoneDenied())
      }
      if (error.name === 'OverconstrainedError' || error.name === 'NotFoundError') {
        throw new Error('Microphone unavailable. Connect one or choose another in Chat Settings → Voice.')
      }
    }
    throw new Error('Could not open the microphone. Check whether another app is using it.')
  }
  const track = stream.getAudioTracks()[0]
  if (signal.aborted || !track || track.readyState === 'ended') {
    stopMicrophone(stream)
    signal.throwIfAborted()
    throw new Error('No active microphone. Choose another in Chat Settings → Voice.')
  }
  return stream
}

export async function routeVoiceOutput(audio: HTMLAudioElement, id: string) {
  if (!id && !audio.sinkId) return
  if (!audio.setSinkId) throw new Error('Choose System default for output and change the speaker in your system settings.')
  try { await audio.setSinkId(id) } catch {
    // Never silently send a private conversation to a different speaker.
    throw new Error('Speaker unavailable. Choose another output in Chat Settings → Voice.')
  }
}

// A short, local tone uses the same HTML audio sink as a call. Never play mic audio back.
export async function testVoiceOutput(id: string, signal: AbortSignal) {
  const audio = new Audio()
  const context = new AudioContext()
  const stop = () => {
    audio.pause()
    audio.srcObject = null
    if (context.state !== 'closed') void context.close()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const output = context.createMediaStreamDestination()
    const tone = context.createOscillator()
    const gain = context.createGain()
    tone.connect(gain).connect(output)
    audio.srcObject = output.stream
    if (id) await routeVoiceOutput(audio, id)
    signal.throwIfAborted()
    await Promise.all([context.resume(), audio.play()])
    signal.throwIfAborted()
    const now = context.currentTime
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(0.08, now + 0.03)
    gain.gain.linearRampToValueAtTime(0, now + 0.45)
    tone.start()
    tone.stop(now + 0.5)
    await new Promise<void>(resolve => setTimeout(resolve, 650))
  } finally {
    signal.removeEventListener('abort', stop)
    if (!signal.aborted) stop()
  }
}
