import { useEffect, useRef, useState } from 'react'
import { Mic, Volume2 } from 'lucide-react'
import { microphoneDenied, microphoneUnavailable, saveVoiceDevice, stopOnMobileHide, testVoiceOutput, voiceDevice, type VoiceDevice } from '../../features/chats/voiceAudio'
import { voiceIdleMinutes, type VoiceIdleMinutes } from '../../features/chats/voiceIdleTimeout'
import { createVoiceInput, defaultCutoff, readCutoff, saveCutoff, defaultFiltering, readFiltering, saveFiltering, type VoiceInput } from '../../features/chats/voiceInput'
import type { useVoiceSession } from '../../hooks/useVoiceSession'
import { VoiceInputMeter } from '../ChatPane/VoiceInputMeter'
import type { SettingsSectionThemeColors } from './settingsSectionTheme'

export type VoiceSettingsSession = Pick<ReturnType<typeof useVoiceSession>, 'state' | 'microphone' | 'muted' | 'changeDevice' | 'idleMinutes' | 'changeIdleMinutes'>

export function VoiceDeviceSettings({ voice, colors }: { voice: VoiceSettingsSession; colors: SettingsSectionThemeColors | null }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [chosen, setChosen] = useState(() => ({ input: voiceDevice('input'), output: voiceDevice('output') }))
  const [error, setError] = useState('')
  const [changing, setChanging] = useState(false)
  const [testing, setTesting] = useState<VoiceDevice | null>(null)
  const [sample, setSample] = useState<VoiceInput | null>(null)
  const [filtering, setFiltering] = useState(readFiltering)
  const [cutoff, setCutoff] = useState(readCutoff)
  const lastCutoff = useRef(cutoff || defaultCutoff)
  function adjustCutoff(db: number) {
    if (db) lastCutoff.current = db
    setCutoff(db)
    input?.setCutoff(db)
    try { saveCutoff(db) } catch { setError('Could not save mic auto-cut.') }
  }
  const test = useRef<AbortController | null>(null)
  const call = voice.state !== 'idle'
  const canRoute = typeof HTMLMediaElement.prototype.setSinkId === 'function'
  const issue = microphoneUnavailable()
  const canCapture = !issue
  const [permission, setPermission] = useState<PermissionState>()
  const input = voice.microphone ?? sample

  function adjustFiltering(value: number) {
    setFiltering(value)
    input?.setFiltering(value)
    try { saveFiltering(value) } catch (err) { setError((err as Error).message) }
  }

  useEffect(() => {
    if (!canCapture || window.electronAPI || !navigator.permissions?.query) return
    let active = true
    let status: PermissionStatus | undefined
    const refresh = () => { if (active) setPermission(status?.state) }
    // Querying is optional and must never prompt. Older Safari versions reject
    // this descriptor; getUserMedia on an explicit tap is still authoritative.
    void Promise.resolve().then(() => navigator.permissions.query({ name: 'microphone' as PermissionName })).then(result => {
      if (!active) return
      status = result
      refresh()
      status.addEventListener?.('change', refresh)
    }).catch(() => {})
    return () => { active = false; status?.removeEventListener?.('change', refresh) }
  }, [canCapture])

  useEffect(() => {
    const media = navigator.mediaDevices
    if (!media?.enumerateDevices) return
    let version = 0
    const refresh = async () => {
      const current = ++version
      try {
        const list = await media.enumerateDevices()
        if (version === current) setDevices(list.filter(item => item.deviceId && item.deviceId !== 'default'))
      } catch { if (version === current) setError('Cannot list audio devices. Check microphone access.') }
    }
    void refresh()
    media.addEventListener('devicechange', refresh)
    return () => { version++; media.removeEventListener('devicechange', refresh) }
  }, [input])

  function stopTest() {
    test.current?.abort()
    test.current = null
    setTesting(null)
    setSample(null)
  }

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onVoiceSuspend?.(stopTest)
    const removeVisibility = stopOnMobileHide(stopTest)
    window.addEventListener('pagehide', stopTest)
    return () => {
      removeVisibility?.()
      unsubscribe?.()
      window.removeEventListener('pagehide', stopTest)
      test.current?.abort()
    }
  }, [])
  useEffect(() => { if (call) stopTest() }, [call])

  async function startTest(kind: VoiceDevice) {
    if (test.current || call) return
    const controller = test.current = new AbortController()
    const { signal } = controller
    setTesting(kind)
    setError('')
    try {
      if (kind === 'output') {
        await testVoiceOutput(chosen.output, signal)
        if (!signal.aborted) stopTest()
        return
      }
      const mic = await createVoiceInput(chosen.input, signal)
      if (signal.aborted) return
      const timeout = setTimeout(stopTest, 15000)
      signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
      mic.onFailure = message => { if (!signal.aborted) { stopTest(); setError(message) } }
      mic.setEnabled(true)
      setSample(mic)
    } catch (err) {
      if (!signal.aborted) {
        stopTest()
        setError(err instanceof Error && !(err instanceof DOMException) ? err.message : 'Audio test failed. Check your device settings.')
      }
    }
  }

  async function choose(kind: VoiceDevice, id: string) {
    stopTest()
    setError('')
    setChanging(true)
    try {
      await voice.changeDevice(kind, id)
      setChosen(previous => ({ ...previous, [kind]: id }))
      saveVoiceDevice(kind, id)
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not switch devices.') }
    finally { setChanging(false) }
  }

  const controlStyle = colors ? { backgroundColor: colors.buttonBg, color: colors.buttonText } : undefined
  return <section aria-label='Voice' className='space-y-3 rounded-2xl bg-neutral-50/70 p-3 text-sm text-stone-800 dark:bg-neutral-900/10 dark:text-stone-100'
    style={colors ? { backgroundColor: colors.cardBg, color: colors.titleText } : undefined}>
    <h3 className='font-medium'>Voice</h3>
    <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
      {(['input', 'output'] as const).map(kind => {
        const input = kind === 'input'
        const Icon = input ? Mic : Volume2
        const options = devices.filter(device => device.kind === (input ? 'audioinput' : 'audiooutput'))
        const selected = chosen[kind]
        const supported = input ? canCapture : canRoute
        const unavailable = selected && (!supported || !options.some(device => device.deviceId === selected))
        const label = input ? 'Microphone' : 'Speaker'
        return <div className='min-w-0 space-y-1.5' key={kind}>
          <label htmlFor={`voice-${kind}`} className='flex items-center gap-1.5'><Icon size={15} aria-hidden='true' />{label}</label>
          <div className='flex items-center gap-2'>
            <select id={`voice-${kind}`} value={selected} style={controlStyle}
              className='min-w-0 flex-1 truncate rounded-xl bg-white/80 px-3 py-2 dark:bg-white/10 dark:[color-scheme:dark]'
              disabled={changing || (call && voice.state !== 'live') || (!supported && !selected)}
              onChange={event => void choose(kind, event.currentTarget.value)}>
              <option value=''>System default</option>
              {unavailable && <option value={selected} disabled>Saved device unavailable</option>}
              {supported && options.map((device, index) => <option key={device.deviceId} value={device.deviceId}>
                {device.label || `${label} ${index + 1}`}
              </option>)}
            </select>
            {!call && <button type='button' aria-label={testing === kind ? 'Stop audio test' : `Test ${label.toLowerCase()}`}
              disabled={changing || (testing && testing !== kind) || (input && !canCapture) || (!input && !supported && !!selected)}
              className='shrink-0 rounded-full bg-white/80 px-3 py-2 font-medium hover:opacity-80 disabled:opacity-50 dark:bg-white/10'
              style={controlStyle} onClick={() => testing === kind ? stopTest() : void startTest(kind)}>
              {testing === kind ? 'Stop' : 'Test'}
            </button>}
          </div>
        </div>
      })}
    </div>
    <div className='flex flex-wrap items-center justify-between gap-2'>
      <label htmlFor='voice-idle-timeout'>Auto-end voice call</label>
      <select id='voice-idle-timeout' value={voice.idleMinutes} style={controlStyle}
        className='min-w-0 rounded-xl bg-white/80 px-3 py-2 dark:bg-white/10 dark:[color-scheme:dark]'
        onChange={event => {
          setError('')
          try { voice.changeIdleMinutes(Number(event.currentTarget.value) as VoiceIdleMinutes) }
          catch { setError('Could not save the voice auto-end setting.') }
        }}>
        {voiceIdleMinutes.map(minutes => <option key={minutes} value={minutes}>
          {minutes ? `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : 'Never'}
        </option>)}
      </select>
    </div>
    <div className='space-y-1'>
      <div className='flex items-center gap-2'>
        <label className='min-w-0 flex-1' htmlFor='voice-noise-filter'>Background noise filtering</label>
        <output htmlFor='voice-noise-filter' className='tabular-nums'>{filtering ? `${filtering}%` : 'Off'}</output>
        <button type='button' onClick={() => adjustFiltering(defaultFiltering)} style={controlStyle}
          className='rounded-full bg-white/80 px-3 py-1 text-xs font-medium hover:opacity-80 focus-visible:outline-2 dark:bg-white/10'>Reset</button>
      </div>
      <input id='voice-noise-filter' type='range' min={0} max={100} step={5} value={filtering}
        aria-valuetext={filtering ? `${filtering}%` : 'Off'} aria-describedby='voice-noise-help'
        className='block h-6 w-full cursor-pointer accent-blue-700 dark:accent-sky-400'
        style={colors ? { accentColor: colors.primaryButtonBg } : undefined}
        onChange={event => adjustFiltering(event.currentTarget.valueAsNumber)} />
      <p id='voice-noise-help' className='text-xs'>Lower for quiet voices. Raise to reduce steady background noise.</p>
    </div>
    <div className='space-y-1'>
      <div className='flex flex-wrap items-center gap-2'>
        <button type='button' role='switch' aria-label='Mic auto-cut' aria-checked={!!cutoff} style={controlStyle}
          className='rounded-full bg-white/80 px-3 py-1 font-medium dark:bg-white/10'
          onClick={() => adjustCutoff(cutoff ? 0 : lastCutoff.current)}>Mic auto-cut: {cutoff ? 'On' : 'Off'}</button>
        <output className='ml-auto tabular-nums' htmlFor='voice-cutoff'>{cutoff ? `${cutoff} dB` : 'Off'}</output>
        <button type='button' aria-label='Reset mic cutoff' style={controlStyle} className='rounded-full bg-white/80 px-3 py-1 text-xs dark:bg-white/10'
          onClick={() => adjustCutoff(defaultCutoff)}>Reset</button>
      </div>
      <input id='voice-cutoff' type='range' aria-label='Mic cutoff threshold' min={-72} max={-12} step={1}
        value={cutoff || lastCutoff.current} disabled={!cutoff} aria-valuetext={`${cutoff || lastCutoff.current} dB`}
        style={colors ? { accentColor: colors.primaryButtonBg } : undefined}
        className='block h-6 w-full cursor-pointer accent-blue-700 disabled:opacity-50 dark:accent-sky-400'
        onChange={event => adjustCutoff(event.currentTarget.valueAsNumber)} />
      <p className='text-xs'>Move right until fan noise shows “Mic cut”. Move left if your voice doesn’t open the mic.</p>
    </div>
    {voice.muted ? <p role='status'>Microphone muted</p> : input && <VoiceInputMeter input={input} tuning />}
    {issue ? <p>{issue}</p> : !input && !testing && !call && !error && (
      permission === 'denied' ? <p>{microphoneDenied()}</p> : permission === 'granted' ? <p>Microphone access allowed on this device.</p> :
        !devices.some(item => item.kind === 'audioinput' && item.label) && <p>Tap Test to allow microphone access on this device.</p>
    )}
    {!canRoute && <p>Choose the speaker in your system settings.</p>}
    {error && <p role='alert'>{error}</p>}
  </section>
}
