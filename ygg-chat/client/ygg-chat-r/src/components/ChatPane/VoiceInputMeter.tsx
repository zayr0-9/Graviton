import { useEffect, useState } from 'react'
import { Mic, MicOff } from 'lucide-react'
import type { VoiceInput } from '../../features/chats/voiceInput'
import type { VoiceFeedback } from '../../features/chats/voiceTurnMonitor'

/** Both settings and chat display the same level sent to the peer. */
export function VoiceInputMeter({ input, feedback, tuning }: { input: VoiceInput; feedback?: VoiceFeedback; tuning?: boolean }) {
  const [level, setLevel] = useState(0)
  const [status, setStatus] = useState('Listening')
  const track = input.mic
  useEffect(() => {
    setLevel(0)
    setStatus('Listening')
    const start = performance.now()
    let lastSound = -Infinity
    let peak = 0
    return input.subscribe((rms, cut, raw) => {
      const now = performance.now()
      if (track.muted || !track.enabled || track.readyState === 'ended') {
        setLevel(0)
        setStatus('Microphone muted')
        return
      }
      if (rms > 0.003 || (cut && raw > 0.00001)) lastSound = now
      if (tuning || cut) {
        setLevel(cut ? 0 : Math.round(100 * Math.min(1, Math.max(0, (20 * Math.log10(rms) + 60) / 48))))
        const db = raw > 0.00001 ? `${Math.round(20 * Math.log10(raw))} dB` : 'Silent'
        setStatus(lastSound < start && now - start > 5000 ? 'No input detected. Check your microphone.' :
          tuning ? `${cut ? 'Mic cut' : 'Mic open'} · ${db}` : 'Mic cut')
        return
      }
      peak = Math.min(1, Math.max(peak * 0.65, (20 * Math.log10(rms) + 60) / 48))
      setLevel(Math.round(peak * 100))
      setStatus(now - lastSound < 450 ? 'Sound detected' : lastSound < start && now - start > 5000 ? 'No input detected. Check your microphone.' : 'Listening')
    })
  }, [input, track, tuning])

  const Icon = status === 'Microphone muted' || status.startsWith('Mic cut') ? MicOff : Mic
  return <div className='flex min-w-0 items-center gap-2' title={track.label}>
    <Icon size={16} className='shrink-0' aria-hidden='true' />
    <div role='meter' aria-label='Microphone level' aria-valuemin={0} aria-valuemax={100} aria-valuenow={level}
      className='flex h-4 shrink-0 items-center gap-0.5'>
      {Array.from({ length: 12 }, (_, index) => <span key={index}
        className='h-3 w-1 rounded-full bg-current motion-safe:transition-opacity'
        style={{ opacity: index * 100 < level * 12 ? 1 : 0.2 }} />)}
    </div>
    <span>{status === 'Microphone muted' ? status : feedback || status}</span>
  </div>
}
