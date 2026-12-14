import { ArrowRightLeft, AudioLines, GitBranch, LoaderCircle, Mic, MicOff, PhoneOff, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { VoiceEntry } from '../../../../../shared/voice'
import type { useVoiceSession } from '../../hooks/useVoiceSession'
import { microphoneUnavailable } from '../../features/chats/voiceAudio'
import { isBrowserClient } from '../../platform/clientCapabilities'
import { isOpenAIAuthenticated } from '../../features/chats/chatgptAccount'
import { useAgentCardTheme } from '../RunningAgentsFloatingButton/AgentRunCard'
import { VoiceInputMeter } from './VoiceInputMeter'

export function VoiceControl({ voice, start, login }: {
  voice: ReturnType<typeof useVoiceSession>; start: () => void; login: () => void
}) {
  const { color } = useAgentCardTheme()
  const dialog = useRef<HTMLDialogElement>(null)
  const [signedOut, setSignedOut] = useState(false)
  const busy = voice.state !== 'idle'
  const label = voice.state === 'preparing' ? 'Cancel voice setup' : busy ? 'End voice call' : 'Start voice call'
  const muteLabel = voice.muted ? 'Unmute microphone' : 'Mute microphone'
  const buttonClass = 'flex size-9 shrink-0 items-center justify-center rounded-full text-neutral-800 hover:bg-black/10 focus-visible:outline focus-visible:outline-2 disabled:opacity-40 dark:text-neutral-100 dark:hover:bg-white/15'
  const buttonStyle = (active: boolean) => ({ color: color(active ? 'composerToggleActiveText' : 'toolJobsPrimaryText'),
    backgroundColor: active ? color('composerToggleActiveBg') : undefined })
  const click = () => {
    if (busy) { voice.stop(); return }
    const unavailable = microphoneUnavailable()
    if (unavailable) { voice.setError(unavailable); return }
    const signedIn = isOpenAIAuthenticated()
    let consent = false
    try { consent = localStorage.getItem('voice:openai-consent-v1') === 'yes' } catch { /* Ask on every call. */ }
    if (!signedIn || !consent) {
      setSignedOut(!signedIn)
      dialog.current?.showModal()
    } else start()
  }
  return <>
    {voice.active && <button type='button' title={muteLabel} aria-label={muteLabel}
      className={buttonClass} style={buttonStyle(voice.muted)} onClick={voice.toggleMute}>
      {voice.muted ? <MicOff size={18} /> : <Mic size={18} />}
    </button>}
    <button type='button' title={label} aria-label={label} aria-pressed={busy} disabled={!voice.available && !busy}
      className={buttonClass} style={buttonStyle(busy)} onClick={click}>
      {voice.state === 'live' ? <PhoneOff size={18} /> : busy ? <LoaderCircle className='motion-safe:animate-spin' size={18} /> : <Mic size={19} />}
    </button>
    {createPortal(<dialog ref={dialog} aria-labelledby='voice-consent-title' className='m-auto w-[min(26rem,90vw)] rounded-2xl bg-white p-5 text-neutral-900 shadow-xl backdrop:bg-black/50 dark:bg-neutral-900 dark:text-white'
      style={{ backgroundColor: color('authModalSurfaceBg'), color: color('authModalBodyText') }}>
      <h2 id='voice-consent-title' className='mb-2 text-lg font-semibold' style={{ color: color('authModalTitleText') }}>
        {signedOut ? 'Sign in to OpenAI to use voice' : 'Start a voice call?'}
      </h2>
      <p className='text-sm'>{signedOut ? 'Voice needs a ChatGPT connection. Your selected agent won’t change.' :
        'OpenAI receives audio, a summary, typed requests and progress updates. The compaction provider reads chat text to prepare the summary. For Claude, OpenAI does this unless you configured another provider. Transcripts are saved locally. Spoken requests use your current permissions.'}</p>
      {isBrowserClient && !signedOut && <p className='mt-2 text-sm'>Allow this site to use this device’s microphone. On mobile, keep this tab in front during the call.</p>}
      <div className='mt-5 flex justify-end gap-2 text-sm'>
        <button type='button' className='rounded-xl px-3 py-2' onClick={() => dialog.current?.close()}>Cancel</button>
        <button type='button' className='rounded-xl bg-neutral-900 px-3 py-2 text-white dark:bg-white dark:text-neutral-900'
          style={{ backgroundColor: color('authModalPrimaryButtonBg'), color: color('authModalPrimaryButtonText') }} onClick={() => {
            dialog.current?.close()
            if (signedOut) login()
            else {
              try { localStorage.setItem('voice:openai-consent-v1', 'yes') } catch { /* Consent applies to this call only. */ }
              start()
            }
          }}>{signedOut ? 'Sign in' : 'Start voice'}</button>
      </div>
    </dialog>, document.body)}
  </>
}

export function VoiceStatus({ voice }: { voice: ReturnType<typeof useVoiceSession> }) {
  const { color, secondaryStyle } = useAgentCardTheme()
  if (!voice.error && voice.state === 'idle') return null
  const text = { idle: '', preparing: 'Preparing voice…', reconnecting: 'Reconnecting voice…', live: 'Voice active' }[voice.state]
  return <div className='mx-3 flex min-h-7 flex-wrap items-center gap-2 text-sm text-neutral-800 dark:text-neutral-100' style={{ color: color('toolJobsPrimaryText') }}>
    {voice.playbackBlocked ? <button type='button' className='min-h-11 rounded-xl bg-black/10 px-3 font-medium dark:bg-white/15'
      style={secondaryStyle}
      onClick={voice.resumeAudio}>{voice.muted ? 'Tap to enable audio' : 'Tap to enable audio and mic'}</button>
      : voice.muted ? <MicOff size={16} className='shrink-0' aria-hidden='true' />
      : voice.microphone ? <VoiceInputMeter input={voice.microphone} feedback={voice.feedback} /> : <AudioLines size={16} className='shrink-0' />}
    {voice.muted && <span role='status'>Microphone muted</span>}
    <span role='status' className={voice.microphone && !voice.error ? 'sr-only' : undefined}>{voice.error || text}</span>
    {voice.error && <button type='button' aria-label='Dismiss voice error' onClick={() => voice.setError('')}><X size={16} /></button>}
    {voice.idleWarning !== null && <div className='flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1'>
      <span role='status' className='sr-only'>Voice call will end soon due to inactivity.</span>
      <span role='timer' className='tabular-nums'>Voice call ends in {voice.idleWarning}s</span>
      <button type='button' className='min-h-11 rounded-xl bg-black/10 px-3 font-medium hover:opacity-80 focus-visible:outline-2 dark:bg-white/15'
        style={secondaryStyle} onClick={voice.stayConnected}>Stay connected</button>
    </div>}
  </div>
}

export function VoiceRow({ entry, branch }: { entry: VoiceEntry; branch?: (content: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(entry.text)
  const [busy, setBusy] = useState(false)
  const { color } = useAgentCardTheme()
  const user = entry.kind === 'user'
  const notice = !user && entry.kind !== 'assistant'
  const handoff = entry.kind === 'handoff'
  const Icon = handoff ? ArrowRightLeft : AudioLines
  return <div role={handoff ? 'status' : undefined} aria-label={handoff ? 'Voice handoff' : undefined} className={`my-2 flex items-center gap-2 break-words ${user ? 'ml-auto w-fit max-w-[90%] rounded-2xl bg-black/5 px-3 py-2 dark:bg-white/10' : 'px-1'} ${notice ? 'text-sm' : ''} text-neutral-800 dark:text-neutral-100`}
    style={{ color: color('toolJobsPrimaryText'), backgroundColor: user ? color('agentsGridUserMessageBg') : undefined }}>
    {notice && <Icon size={15} className='shrink-0' aria-hidden='true' />}
    {editing && branch ? <div className='w-[min(22rem,65vw)] space-y-2'>
      <textarea aria-label='Edit voice message for branch' autoFocus rows={3} value={draft} disabled={busy}
        onChange={event => setDraft(event.target.value)} className='block w-full rounded-lg border border-current bg-transparent p-2' />
      <div className='flex justify-end gap-3 text-sm'>
        <button type='button' disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
        <button type='button' disabled={busy || !draft.trim()} onClick={async () => {
          setBusy(true)
          try { if (await branch(draft.trim())) setEditing(false) } finally { setBusy(false) }
        }}>Create branch</button>
      </div>
    </div> : <><span className='min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]'>{!notice && <span className='sr-only'>{user ? 'You: ' : 'Voice: '}</span>}{entry.text}</span>
    {branch && <button type='button' aria-label='Branch voice message' title='Branch message' className='shrink-0 rounded-full p-1 hover:bg-black/10 dark:hover:bg-white/15'
      onClick={() => { setDraft(entry.text); setEditing(true) }}><GitBranch size={16} /></button>}</>}
  </div>
}
