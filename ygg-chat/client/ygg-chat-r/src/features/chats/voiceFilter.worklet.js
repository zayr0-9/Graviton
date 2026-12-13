// Mono streaming spectral subtraction. One 1024-sample window (~21 ms at 48 kHz),
// 50% overlap. Only a level measurement goes to the UI, never microphone samples.
const size = 1024
const hop = size / 2
const windowFn = Float32Array.from({ length: size }, (_, i) => Math.sin(Math.PI * i / size))
const cos = Float32Array.from({ length: hop }, (_, i) => Math.cos(2 * Math.PI * i / size))
const sin = Float32Array.from({ length: hop }, (_, i) => Math.sin(2 * Math.PI * i / size))

// In-place radix-2 transform. The inverse scaling is folded into overlap-add.
function transform(re, im, inverse) {
  for (let i = 1, j = 0; i < size; i++) {
    let bit = hop
    while (j & bit) { j ^= bit; bit >>= 1 }
    j ^= bit
    if (i >= j) continue
    const r = re[i], v = im[i]
    re[i] = re[j]; im[i] = im[j]; re[j] = r; im[j] = v
  }
  for (let half = 1; half < size; half *= 2) {
    const step = hop / half
    for (let i = 0; i < size; i += 2 * half) {
      for (let j = i, k = 0; j < i + half; j++, k += step) {
        const b = j + half, c = cos[k], s = inverse ? sin[k] : -sin[k]
        const r = c * re[b] - s * im[b], v = c * im[b] + s * re[b]
        re[b] = re[j] - r; im[b] = im[j] - v
        re[j] += r; im[j] += v
      }
    }
  }
}

class VoiceFilter extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.strength = processorOptions.strength
    this.cutoff = processorOptions.cutoff ?? 0
    this.port.onmessage = ({ data }) => {
      if (typeof data === 'number') this.strength = data
      else this.cutoff = data.cutoff
    }
    this.background = new Float32Array(75)
    this.openFrames = 0
    this.gain = this.cutoff ? 0 : 1
    this.rawEnergy = 0
    this.re = new Float32Array(size)
    this.im = new Float32Array(size)
    this.noise = new Float32Array(hop + 1)
    this.power = new Float32Array(hop + 1)
    this.input = new Float32Array(size)
    this.output = new Float32Array(size)
    this.offset = 0
    this.frames = 0
    this.hold = 0
    this.peak = 0
    this.energy = 0
    this.samples = 0
  }

  filter() {
    const { re, im, input, output, noise, power, strength } = this
    for (let i = 0; i < size; i++) re[i] = input[i] * windowFn[i]
    im.fill(0)
    transform(re, im, false)
    // Track the quiet floor independently in each band. Cap adaptation on loud
    // syllables so a sustained vowel doesn't immediately become background.
    // A disabled WebRTC track produces digital zeroes throughout negotiation.
    // Don't spend the initial calibration window on that artificial silence.
    let energy = 0
    for (let i = hop; i < size; i++) energy += input[i] * input[i]
    const learn = energy > 1e-8 && this.frames < 24
    const threshold = 1 + 4 * strength
    const floor = Math.pow(10, -3.5 * strength)
    let speechBins = 0
    let foreground = 0
    this.rawEnergy += energy
    for (let k = 0; k <= hop; k++) {
      const p = re[k] * re[k] + im[k] * im[k]
      power[k] += 0.3 * (p - power[k])
      // Unlike the denoiser, the gate needs an uncapped estimate: a loud
      // fan can exceed the subtraction cap indefinitely, especially at its harmonics.
      if (k >= 3 && k < this.background.length) {
        const base = this.background[k]
        foreground += Math.max(0, power[k] - 4 * base)
        if (learn) this.background[k] += (p - base) / (1 + this.frames)
        else this.background[k] += (power[k] - base) * (power[k] < base ? 0.1 : 0.009)
      }
      if (learn) noise[k] += (Math.min(p, 0.1) - noise[k]) / (1 + this.frames)
      else noise[k] += 0.035 * (Math.min(power[k], noise[k] * 1.35 + 0.0001, 0.1) - noise[k])
      if (k >= 3 && k < 75 && power[k] > 7 * noise[k] + 0.001) speechBins++
    }
    // Compare before makeup gain. A short release bridges consonants, then
    // send actual zeros without stopping the track (barge-in stays possible).
    const thresholdPower = this.cutoff * this.cutoff
    const above = energy / hop >= thresholdPower &&
      (this.frames < 3 || 4 * foreground / (size * size) >= thresholdPower * 0.35)
    this.openFrames = above && this.cutoff ? 28 : Math.max(0, this.openFrames - 1)
    // Ease suppression across neighboring consonants when voiced harmonics are
    // present. Avoid clipping quiet onsets with an all-or-nothing volume gate.
    this.hold = speechBins >= 2 ? 12 : Math.max(0, this.hold - 1)
    for (let k = 0; k <= hop; k++) {
      const ratio = (this.hold ? 1 + strength : threshold) * noise[k] / (power[k] + 1e-12)
      const gain = strength === 0 ? 1 : Math.max(floor, 1 - ratio)
      re[k] *= gain; im[k] *= gain
      if (k > 0 && k < hop) { re[size - k] = re[k]; im[size - k] = -im[k] }
    }
    transform(re, im, true)
    for (let i = 0; i < hop; i++) {
      output[i] = output[i + hop] + re[i] * windowFn[i] / size
      output[i + hop] = re[i + hop] * windowFn[i + hop] / size
    }
    input.copyWithin(0, hop)
    if (learn) this.frames++
  }

  process(inputs, outputs) {
    const samples = inputs[0][0], out = outputs[0][0]
    for (let i = 0; i < out.length; i++) {
      this.input[hop + this.offset] = samples?.[i] ?? 0
      const signal = this.output[this.offset]
      this.peak = Math.max(Math.abs(signal), this.peak * 0.9998)
      // Limit make-up gain and never boost loud samples or clip a peak.
      const boost = Math.min(1 + 4 * this.strength, 0.35 / (this.peak + 0.0001))
      const target = !this.cutoff || this.openFrames > 0 ? 1 : 0
      this.gain += Math.max(-1 / 240, Math.min(1 / 96, target - this.gain))
      const value = this.gain * Math.max(-1, Math.min(1, signal * Math.max(1, boost)))
      out[i] = value
      this.energy += value * value
      if (++this.offset === hop) { this.filter(); this.offset = 0 }
    }
    this.samples += out.length
    if (this.samples >= sampleRate * 0.08) {
      this.port.postMessage({ level: Math.sqrt(this.energy / this.samples),
        raw: Math.sqrt(this.rawEnergy / this.samples), cut: !!this.cutoff && this.gain === 0 })
      this.rawEnergy = 0
      this.samples = this.energy = 0
    }
    return true
  }
}
registerProcessor('graviton-voice-filter', VoiceFilter)
