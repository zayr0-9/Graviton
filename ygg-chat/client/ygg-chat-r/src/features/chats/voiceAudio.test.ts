import { afterEach, expect, it, vi } from 'vitest'
import { openMicrophone, routeVoiceOutput, saveVoiceDevice, voiceDevice } from './voiceAudio'

afterEach(() => vi.unstubAllGlobals())

function mockCapture(access = 'granted') {
  const track = { readyState: 'live', stop: vi.fn() }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const getUserMedia = vi.fn(async () => stream)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('window', { electronAPI: { requestVoiceMicrophone: async () => access } })
  return { track, stream, getUserMedia }
}

it.each(['denied', 'restricted'])('does not start capture when macOS reports %s', async status => {
  const { getUserMedia } = mockCapture(status)
  await expect(openMicrophone('', new AbortController().signal)).rejects.toThrow(status === 'denied' ? 'Privacy & Security' : 'restricted')
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('requests the exact selected mic, not an arbitrary fallback, and can restore the system default', async () => {
  const { getUserMedia } = mockCapture()
  const { signal } = new AbortController()
  await openMicrophone('external', signal)
  expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'external' }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
  await openMicrophone('', signal)
  expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
  getUserMedia.mockRejectedValueOnce(new DOMException('missing', 'OverconstrainedError'))
  await expect(openMicrophone('gone', signal)).rejects.toThrow('Microphone unavailable')
  expect(getUserMedia).toHaveBeenCalledTimes(3)
})

it('cancels before capture if the user hangs up while macOS is asking', async () => {
  const { getUserMedia } = mockCapture()
  const controller = new AbortController()
  const opening = openMicrophone('', controller.signal)
  controller.abort()
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('releases a stream that arrives after a cancelled test or call', async () => {
  const { getUserMedia, stream, track } = mockCapture()
  const controller = new AbortController()
  getUserMedia.mockImplementationOnce(async () => { controller.abort(); return stream })
  await expect(openMicrophone('', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(track.stop).toHaveBeenCalledOnce()
})

it('refuses missing tracks rather than connecting a silent call', async () => {
  const { track } = mockCapture()
  track.readyState = 'ended'
  await expect(openMicrophone('', new AbortController().signal)).rejects.toThrow('No active microphone')
  expect(track.stop).toHaveBeenCalledOnce()
})

it('routes replies, restores default output, and never falls back to a different speaker on error', async () => {
  const setSinkId = vi.fn()
  const audio = { sinkId: 'one', setSinkId } as unknown as HTMLAudioElement
  await routeVoiceOutput(audio, 'two')
  await routeVoiceOutput(audio, '')
  setSinkId.mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'))
  await expect(routeVoiceOutput(audio, 'gone')).rejects.toThrow('Speaker unavailable')
  expect(setSinkId.mock.calls).toEqual([['two'], [''], ['gone']])
  await routeVoiceOutput({} as HTMLAudioElement, '')
  await expect(routeVoiceOutput({} as HTMLAudioElement, 'one')).rejects.toThrow('System default')
})

it('remembers the two device preferences independently and clears overrides', () => {
  const values = new Map()
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) })
  saveVoiceDevice('input', 'desk')
  saveVoiceDevice('output', 'headset')
  expect(voiceDevice('input')).toBe('desk')
  saveVoiceDevice('input', '')
  expect(voiceDevice('input')).toBe('')
  expect(voiceDevice('output')).toBe('headset')
})

it('blocks insecure remote links and embedded documents without ever requesting permission', async () => {
  const { getUserMedia } = mockCapture()
  const signal = new AbortController().signal
  vi.stubGlobal('window', { isSecureContext: false })
  await expect(openMicrophone('', signal)).rejects.toThrow('HTTPS')
  vi.stubGlobal('window', { isSecureContext: true, top: {}, self: {} })
  await expect(openMicrophone('', signal)).rejects.toThrow('directly')
  vi.stubGlobal('window', { isSecureContext: true, document: { featurePolicy: { allowsFeature: () => false } } })
  await expect(openMicrophone('', signal)).rejects.toThrow('Permissions-Policy')
  expect(getUserMedia).not.toHaveBeenCalled()
})

it.each(['iPhone', 'Android'])('requests audio on the tap and gives %s permission recovery instructions', async userAgent => {
  const getUserMedia = vi.fn().mockRejectedValue(new DOMException('permission', 'NotAllowedError'))
  vi.stubGlobal('navigator', { userAgent, mediaDevices: { getUserMedia } })
  vi.stubGlobal('window', { isSecureContext: true })
  const opening = openMicrophone('', new AbortController().signal)
  expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.any(Object), video: false })
  await expect(opening).rejects.toThrow(userAgent)
})
