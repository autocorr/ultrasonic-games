// SPDX-License-Identifier: GPL-3.0-or-later
// Small radix-2 FFT and a windowed magnitude spectrum. Pure JavaScript.

const twiddles = new Map();

function twiddle(size) {
  let t = twiddles.get(size);
  if (!t) {
    t = { cos: new Float64Array(size / 2), sin: new Float64Array(size / 2) };
    for (let i = 0; i < size / 2; i++) {
      t.cos[i] = Math.cos((2 * Math.PI * i) / size);
      t.sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
    twiddles.set(size, t);
  }
  return t;
}

/**
 * In-place complex FFT. `inverse` conjugates the transform and divides by the length.
 * @param {Float64Array} re
 * @param {Float64Array} im
 * @param {boolean} [inverse]
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n < 2 || (n & (n - 1)) !== 0 || im.length !== n) throw new RangeError('FFT size must be a power of two');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const { cos, sin } = twiddle(n);
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const step = n / size;
    for (let base = 0; base < n; base += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sign * sin[k * step];
        const a = base + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Hann-windowed spectrum of the newest `size` samples (zero-padded at the front if there are fewer).
 * A full-scale sine at a bin centre reads 0 dB; silence reads -160 dB.
 * @param {ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {number} [size] power of two
 * @returns {{freqs: Float32Array, db: Float32Array}} size/2 + 1 bins
 */
export function spectrumDb(samples, sampleRate, size = 2048) {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const offset = samples.length - size;
  let gain = 0;
  for (let i = 0; i < size; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
    gain += w;
    if (i + offset >= 0) re[i] = w * samples[i + offset];
  }
  fft(re, im);
  const freqs = new Float32Array(size / 2 + 1);
  const db = new Float32Array(size / 2 + 1);
  for (let k = 0; k <= size / 2; k++) {
    freqs[k] = (k * sampleRate) / size;
    const amplitude = (2 * Math.hypot(re[k], im[k])) / gain;
    db[k] = amplitude > 1e-8 ? 20 * Math.log10(amplitude) : -160;
  }
  return { freqs, db };
}
