import { afterEach, expect, it, vi } from 'vitest'
import { createVoiceInput, defaultFiltering, readFiltering, saveFiltering } from './voiceInput'
import worklet from './voiceFilter.worklet.js?raw'

afterEach(() => vi.unstubAllGlobals())

it('stores a renderer-local preference, including off, and rejects out-of-range values', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, val: string) => storage.set(key, val) })
  expect(readFiltering()).toBe(defaultFiltering)
  for (const n of [0, 40, 100]) { saveFiltering(n); expect(readFiltering()).toBe(n) }
  for (const raw of ['-5', '110', 'NaN', '']) {
    storage.set('voice:noiseFiltering', raw)
    expect(readFiltering()).toBe(defaultFiltering)
  }
})

// Run the shipped worklet under a deterministic 128-frame Web Audio harness.
function createFilter(strength: number) {
  const levels: number[] = []
  class Processor { port = { postMessage: (value: { level: number }) => levels.push(value.level) } }
  const register = vi.fn()
  new Function('AudioWorkletProcessor', 'sampleRate', 'registerProcessor', worklet)(Processor, 48000, register)
  const Filter = register.mock.calls[0][1]
  const filter = new Filter({ processorOptions: { strength } })
  let seed = 33, n = 0
  function run(blocks: number, noise: number, signal = 0) {
    const input = new Float32Array(128 * blocks), output = new Float32Array(input.length)
    for (let i = 0; i < input.length; i++, n++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      input[i] = (seed / 2147483648 - 1) * noise + signal * Math.sin(2 * Math.PI * 505 * n / 48000)
    }
    for (let i = 0; i < input.length; i += 128) {
      filter.process([[input.subarray(i, i + 128)]], [[output.subarray(i, i + 128)]])
    }
    const tail = output.subarray(2048)
    return { input, output, rms: Math.sqrt(tail.reduce((s, v) => s + v * v, 0) / tail.length) }
  }
  return { run, levels, cutoff: (cutoff: number) => filter.port.onmessage({ data: { cutoff } }), set: (value: number) => filter.port.onmessage({ data: value }) }
}

it('reduces steady noise, preserves foreground energy and adjusts without replacing the track', () => {
  const { run, set, levels } = createFilter(defaultFiltering / 100)
  run(750, 0) // muted setup must not train the filter
  run(375, 0.012)
  const normal = run(375, 0.012).rms
  const speech = run(375, 0.012, 0.009).rms
  expect(speech).toBeGreaterThan(normal * 5)
  set(0)
  const off = run(375, 0.012)
  expect(normal).toBeLessThan(off.rms * 0.4)
  const error = off.output.subarray(2048).reduce((max, v, i) => Math.max(max, Math.abs(v - off.input[i + 1024])), 0)
  expect(error).toBeLessThan(0.00001)
  set(1)
  expect(run(375, 0.012).rms).toBeLessThan(normal)
  expect(levels.length).toBeGreaterThan(50)
  expect(levels.every(level => typeof level === 'number' && Number.isFinite(level))).toBe(true)
})

it('cuts loud sustained fan noise to digital silence after each utterance and reopens without replacing the track', () => {
  const { run, cutoff, levels } = createFilter(1)
  cutoff(0.015)
  run(375, 0.05)
  for (let i = 0; i < 3; i++) {
    expect(run(180, 0.05).rms).toBe(0)
    expect(run(100, 0.05, 0.1).rms).toBeGreaterThan(0.02)
    run(180, 0.05)
    expect(levels.at(-1)).toBe(0)
  }
  cutoff(0.2)
  expect(run(200, 0.05, 0.1).rms).toBe(0)
  cutoff(0)
  expect(run(200, 0.05, 0.1).rms).toBeGreaterThan(0)
})

it('activates audio synchronously on a mobile tap and closes the graph on permission denial', async () => {
  const close = vi.fn(), resume = vi.fn(async () => {})
  const getUserMedia = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
  vi.stubGlobal('navigator', { userAgent: 'Android', mediaDevices: { getUserMedia } })
  vi.stubGlobal('window', { isSecureContext: true })
  vi.stubGlobal('AudioWorkletNode', class {})
  vi.stubGlobal('AudioContext', class { resume = resume; close = close })
  const opening = createVoiceInput('', new AbortController().signal)
  expect(resume).toHaveBeenCalledOnce()
  expect(getUserMedia).toHaveBeenCalledOnce()
  await expect(opening).rejects.toThrow('Android')
  expect(close).toHaveBeenCalledOnce()
})
