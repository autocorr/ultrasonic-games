// SPDX-License-Identifier: GPL-3.0-or-later
// A windowed magnitude spectrum for display. Pure JavaScript.

import { fft } from '../phy/fft.js';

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
