import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { VoiceEntry, VoiceScope } from '../../../../shared/voice'
import { VoiceCall } from '../features/chats/voiceCall'
import { stopOnMobileHide, type VoiceDevice } from '../features/chats/voiceAudio'
import { readVoiceIdleMinutes, saveVoiceIdleMinutes, type VoiceIdleMinutes } from '../features/chats/voiceIdleTimeout'
import type { VoiceInput } from '../features/chats/voiceInput'
import type { VoiceFeedback } from '../features/chats/voiceTurnMonitor'
import { localApi } from '../utils/api'
import { isOpenAIAuthenticated } from '../features/chats/chatgptAccount'

const empty: VoiceEntry[] = []
type State = 'idle' | 'preparing' | 'live' | 'reconnecting'

export function useVoiceSession(scope: VoiceScope, path: readonly string[], available: boolean) {
  const key = JSON.stringify([scope.conversationId, scope.lineageId])
  const [state, setState] = useState<State>('idle')
  const [error, setError] = useState('')
  const [microphone, setMicrophone] = useState<VoiceInput | null>(null)
  const [muted, setMuted] = useState(false)
  const [idleMinutes, setIdleMinutes] = useState(readVoiceIdleMinutes)
  const [idleWarning, setIdleWarning] = useState<number | null>(null)
  const [playbackBlocked, setPlaybackBlocked] = useState(false)
  const [feedback, setFeedback] = useState<VoiceFeedback>('')
  const [history, setHistory] = useState({ key, entries: empty })
  const [partial, setPartial] = useState({ user: '', assistant: '' })
  const [segment, setSegment] = useState('')
  const [preview, setPreview] = useState<VoiceEntry | null>(null)
  const [spoken, setSpoken] = useState<ReadonlySet<string>>(new Set())
  const call = useRef<VoiceCall | null>(null)
  const current = useRef(scope)
  const delegate = useRef<(text: string, id: string) => Promise<unknown>>(async () => {})
  const active = state === 'live' || state === 'reconnecting'
  const entries = history.key === key ? history.entries : empty
  useLayoutEffect(() => {
    const before = current.current
    current.current = scope
    const adopting = before.conversationId === scope.conversationId && !before.lineageId && !!scope.lineageId
    if (adopting && call.current) setHistory(old => ({ ...old, key }))
    else if (!available || before.lineageId !== scope.lineageId || before.conversationId !== scope.conversationId) {
      call.current?.end()
      setPreview(null)
      setError('')
    }
  }, [key, available])
  useEffect(() => {
    if (!available || !scope.conversationId || call.current) return
    const controller = new AbortController()
    void localApi.post<{ entries: VoiceEntry[] }>('/voice/history', scope, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && !call.current) setHistory({ key, entries: result.entries })
    }).catch(() => { /* A branch may still be materializing. Never hide rows without an authoritative history. */ })
    return () => controller.abort()
  }, [key, available, state === 'idle'])
  useEffect(() => {
    const stop = () => call.current?.end()
    const auth = () => { if (!isOpenAIAuthenticated()) stop() }
    const unsubscribe = window.electronAPI?.onVoiceSuspend?.(stop)
    const removeVisibility = stopOnMobileHide(stop)
    window.addEventListener('pagehide', stop)
    window.addEventListener('managed-auth-changed', auth)
    return () => {
      removeVisibility?.()
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('managed-auth-changed', auth)
      unsubscribe?.()
      stop()
    }
  }, [])

  function start(provider: string, modelName: string) {
    if (call.current || !available) return
    setError('')
    setState('preparing')
    const live = new VoiceCall(event => {
      if (call.current !== live) return
      const owner = JSON.stringify([current.current.conversationId, current.current.lineageId])
      switch (event.type) {
        case 'ready': setSegment(event.segment); setHistory({ key: owner, entries: event.entries }); break
        case 'connection': setState(event.reconnecting ? 'reconnecting' : 'live'); break
        case 'entry': setHistory(old => ({ key: owner, entries: [...old.entries, event.entry] })); break
        case 'partial': setPartial(old => ({ ...old, [event.role]: event.text })); break
        case 'delegate':
          setSpoken(old => new Set(old).add(event.text))
          void delegate.current(event.text, event.id).catch(() => {
            if (call.current === live) {
              live.unconfirmed(event.id)
              setError('Could not confirm the voice request. Check the agent before retrying.')
            }
          })
          break
        case 'closed':
          call.current = null
          setMuted(false)
          setState('idle'); setPartial({ user: '', assistant: '' }); setSegment(''); setSpoken(new Set())
          if (event.error) setError(event.error)
          break
      }
    }, mic => { if (call.current === live) setMicrophone(mic) },
    status => { if (call.current === live) setFeedback(status) },
    blocked => { if (call.current === live) setPlaybackBlocked(blocked) },
    seconds => { if (call.current === live) setIdleWarning(seconds) }, idleMinutes)
    call.current = live
    void live.run({ ...scope, provider, modelName, anchor: path.at(-1) ?? null })
  }

  function changeIdleMinutes(minutes: VoiceIdleMinutes) {
    setIdleMinutes(minutes)
    call.current?.setIdleMinutes(minutes)
    saveVoiceIdleMinutes(minutes)
  }

  const projection = useMemo(() => {
    const selected = new Set(path)
    const hidden = new Map<string, VoiceEntry>()
    const runs = new Map<string, VoiceEntry>()
    const rows: VoiceEntry[] = []
    for (const entry of entries) {
      if (entry.anchor && !selected.has(entry.anchor)) continue
      if (entry.kind === 'hidden' && entry.anchor) hidden.set(entry.anchor, entry)
      else if (entry.kind === 'run' && entry.streamId) runs.set(entry.streamId, entry)
      else rows.push(entry)
    }
    return { hidden, runs: [...runs.values()].reverse(), rows }
  }, [entries, path])
  return { state, active, start, stop: () => call.current?.end(), error, setError, segment, ...projection,
    muted, toggleMute: () => { if (call.current) setMuted(call.current.toggleMute()) },
    playbackBlocked, resumeAudio: () => void call.current?.playReply(),
    idleMinutes, changeIdleMinutes, idleWarning, stayConnected: () => call.current?.stayConnected(),
    microphone, feedback, changeDevice: async (kind: VoiceDevice, id: string) => { await call.current?.changeDevice(kind, id) },
    partial, delegate, preview, setPreview, available, spoken }
}
