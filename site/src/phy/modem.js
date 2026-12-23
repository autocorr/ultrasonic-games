// SPDX-License-Identifier: GPL-3.0-or-later
// Frame bytes to sound and back (architecture section 5). Pure JavaScript.

import { decodeBits, encodeBits, encodeTones } from './coding.js';
import { fft } from './fft.js';
import { createMatchedFilter } from './matched-filter.js';
import { CHIRP_LENGTH, GUARD_LENGTH, PEAK, RAMP_LENGTH, SAMPLE_RATE, toneHz } from './profiles.js';

/** @typedef {import('./profiles.js').Profile} Profile */

// ---- Sending ------------------------------------------------------------------

function ramp(i, length) {
  const d = Math.min(i, length - 1 - i);
  return d >= RAMP_LENGTH ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * (d + 0.5)) / RAMP_LENGTH);
}

function makeChirp({ low, high }) {
  const out = new Float64Array(CHIRP_LENGTH);
  const cycles = low / SAMPLE_RATE;
  const sweep = (high - low) / SAMPLE_RATE / CHIRP_LENGTH;
  for (let i = 0; i < CHIRP_LENGTH; i++) out[i] = ramp(i, CHIRP_LENGTH) * Math.sin(2 * Math.PI * (cycles * i + 0.5 * sweep * i * i));
  return out;
}

/**
 * @param {Uint8Array} frame 7 bytes
 * @param {Profile} profile
 * @param {number} [levelDb] transmit level (section 4.1): 0 is the 0.7 peak, negative is quieter
 * @returns {Float32Array} preamble and data; the sender stays silent for the guard that follows
 */
export function modulate(frame, profile, levelDb = 0) {
  const gain = PEAK * 10 ** (Math.min(0, levelDb) / 20);
  const { symbolLength } = profile;
  const out = new Float32Array(profile.frameLength);
  makeChirp(profile).forEach((v, i) => { out[i] = gain * v; });
  encodeTones(frame, profile).forEach((tone, s) => {
    const step = (2 * Math.PI * toneHz(profile, tone)) / SAMPLE_RATE;
    const at = CHIRP_LENGTH + s * symbolLength;
    for (let i = 0; i < symbolLength; i++) out[at + i] = gain * ramp(i, symbolLength) * Math.sin(step * i);
  });
  return out;
}

// ---- Finding the preamble --------------------------------------------------------

// The direct path may be weaker than an echo, so an earlier arrival counts if it is at least this fraction
// of the strongest and looks like a chirp on its own.
const EARLY_AMPLITUDE = 0.5;
const EARLY_RHO = 0.3;
const LOOK_BACK = 480; // 10 ms
const MAIN_LOBE = 40; // samples; the chirp's correlation peak is about 24 wide

/** Finds preambles of one band. Profiles N and R share a preamble. */
export class ChirpFinder {
  /**
   * @param {Profile} profile
   * @param {number} length how many starting positions one search covers
   */
  constructor(profile, length) {
    this.length = length;
    this.filter = createMatchedFilter({
      template: makeChirp(profile), low: profile.low, high: profile.high,
      sampleRate: SAMPLE_RATE, length: length + CHIRP_LENGTH - 1,
    });
  }

  /** How many samples `find` and `findAll` need. */
  get span() {
    return this.length + CHIRP_LENGTH - 1;
  }

  /**
   * The best match in `signal`.
   * @param {ArrayLike<number>} signal `span` samples
   * @returns {{at: number, rho: number}} index of the first clear arrival, and how chirp-like the strongest
   *   is: 1 is a perfect copy, noise is about 0.3
   */
  find(signal) {
    const { rho, amplitude } = this.filter(signal);
    let peak = 0;
    for (let i = 1; i < amplitude.length; i++) if (amplitude[i] > amplitude[peak]) peak = i;
    return { at: firstArrival(rho, amplitude, peak), rho: rho[peak] };
  }

  /**
   * Every place that looks like a preamble, at least a preamble's length apart, in order.
   * @param {ArrayLike<number>} signal `span` samples
   * @param {number} minRho
   */
  findAll(signal, minRho) {
    const { rho, amplitude } = this.filter(signal);
    const found = [];
    for (let i = 0; i < this.length; i++) {
      if (rho[i] < minRho) continue;
      let peak = i;
      for (let k = i; k < Math.min(this.length, i + CHIRP_LENGTH / 2); k++) if (amplitude[k] > amplitude[peak]) peak = k;
      found.push({ at: firstArrival(rho, amplitude, peak), rho: rho[peak] });
      i = peak + CHIRP_LENGTH;
    }
    return found;
  }
}

function firstArrival(rho, amplitude, peak) {
  for (let i = Math.max(1, peak - LOOK_BACK); i < peak - MAIN_LOBE; i++) {
    if (rho[i] < EARLY_RHO || amplitude[i] < EARLY_AMPLITUDE * amplitude[peak]) continue;
    let top = i;
    for (let k = i; k <= Math.min(peak, i + MAIN_LOBE); k++) if (amplitude[k] > amplitude[top]) top = k;
    return top;
  }
  return peak;
}

// ---- Receiving --------------------------------------------------------------------

const tables = new Map();

/** cos and sin of every tone over one symbol. */
function toneTable(profile) {
  const key = `${profile.low}/${profile.high}/${profile.tones}`;
  let table = tables.get(key);
  if (!table) {
    const { tones, symbolLength } = profile;
    table = { cos: new Float64Array(tones * symbolLength), sin: new Float64Array(tones * symbolLength) };
    for (let k = 0; k < tones; k++) {
      const step = (2 * Math.PI * toneHz(profile, k)) / SAMPLE_RATE;
      for (let i = 0; i < symbolLength; i++) {
        table.cos[k * symbolLength + i] = Math.cos(step * i);
        table.sin[k * symbolLength + i] = Math.sin(step * i);
      }
    }
    tables.set(key, table);
  }
  return table;
}

/** Correlates each symbol with each tone, keeping the two halves apart to see phase drift. */
function correlate(signal, at, profile) {
  const { tones, symbols, symbolLength } = profile;
  const { cos, sin } = toneTable(profile);
  const energy = new Float64Array(symbols * tones);
  const halves = new Float64Array(4 * symbols * tones);
  const half = symbolLength / 2;
  for (let s = 0; s < symbols; s++) {
    const from = at + CHIRP_LENGTH + s * symbolLength;
    for (let k = 0; k < tones; k++) {
      const row = k * symbolLength;
      let r0 = 0; let i0 = 0; let r1 = 0; let i1 = 0;
      for (let i = 0; i < half; i++) {
        const a = signal[from + i];
        const b = signal[from + half + i];
        r0 += a * cos[row + i];
        i0 -= a * sin[row + i];
        r1 += b * cos[row + half + i];
        i1 -= b * sin[row + half + i];
      }
      const cell = s * tones + k;
      energy[cell] = (r0 + r1) ** 2 + (i0 + i1) ** 2;
      halves.set([r0, i0, r1, i1], 4 * cell);
    }
  }
  return { energy, halves };
}

/** One confidence per transmitted bit: positive means 0. */
function softBits(energy, { tones, symbols, bitsPerSymbol, bits }) {
  const soft = new Float64Array(bits);
  for (let s = 0; s < symbols; s++) {
    for (let j = 0; j < bitsPerSymbol; j++) {
      const mask = 1 << (bitsPerSymbol - 1 - j);
      let zero = 0;
      let one = 0;
      for (let k = 0; k < tones; k++) {
        const e = energy[s * tones + k];
        if (k & mask) one = Math.max(one, e);
        else zero = Math.max(zero, e);
      }
      soft[s * bitsPerSymbol + j] = Math.sqrt(zero) - Math.sqrt(one);
    }
  }
  return soft;
}

/**
 * Receives the frame whose preamble starts at `at`. Always gives bytes: the caller checks the CRC.
 * @param {ArrayLike<number>} signal must reach at least profile.frameLength past `at`
 * @param {number} at
 * @param {Profile} profile
 */
export function demodulate(signal, at, profile) {
  if (at < 0 || at + profile.frameLength > signal.length) throw new RangeError('the frame is not all in the signal');
  const { energy, halves } = correlate(signal, at, profile);
  const soft = softBits(energy, profile);
  return { frame: decodeBits(soft, profile), energy, halves, soft };
}

// ---- Measuring (section 5.3) -------------------------------------------------------

const WINDOW = 1024;
/** Noise is measured this far outside the band, on both sides: echoes of the tones cannot reach there. */
const BESIDE_HZ = [500, 1000];
const HANN = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));

/** Sum of |FFT|^2 from f0 to f1, and the number of bins. */
function binSum(re, im, f0, f1) {
  let sum = 0;
  let count = 0;
  for (let k = Math.ceil((f0 * WINDOW) / SAMPLE_RATE); (k * SAMPLE_RATE) / WINDOW <= f1; k++) {
    sum += re[k] * re[k] + im[k] * im[k];
    count++;
  }
  return { sum, count };
}

/** Noise power per Hz close to the band while the data plays, as mean square. */
function noiseDensity(signal, at, { low, high, frameLength }) {
  let sum = 0;
  let count = 0;
  for (let from = at + CHIRP_LENGTH; from + WINDOW <= at + frameLength; from += WINDOW / 2) {
    const re = Float64Array.from(HANN, (w, i) => w * signal[from + i]);
    const im = new Float64Array(WINDOW);
    fft(re, im);
    for (const [f0, f1] of [[low - BESIDE_HZ[1], low - BESIDE_HZ[0]], [high + BESIDE_HZ[0], high + BESIDE_HZ[1]]]) {
      const bins = binSum(re, im, f0, f1);
      sum += bins.sum;
      count += bins.count;
    }
  }
  // White noise of variance v gives v * sum(w^2) in each bin, and has v / (rate / 2) per Hz.
  return sum / count / (0.375 * WINDOW) / (SAMPLE_RATE / 2);
}

/**
 * @param {ArrayLike<number>} signal
 * @param {number} at where the preamble starts
 * @param {Profile} profile
 * @param {ReturnType<typeof demodulate>} received
 * @param {Uint8Array} frame what was really sent, or the best guess: `received.frame`
 * @returns {{snrDb: number, freqOffsetHz: number, bitErrorRatio: number, delaySpreadMs: number|null}}
 *   snrDb is tone power over the noise beside the band, scaled to the band's width; at least -20. Echo is not
 *   noise here. Above about 20 dB it reads low, because the tones themselves spill a little beyond the band. bitErrorRatio is before error correction. delaySpreadMs is the energy still arriving during
 *   the guard over the power during the data: the mean delay of the echoes, up to 21 ms. Null if the
 *   signal ends before the guard does.
 */
export function measure(signal, at, profile, received, frame) {
  const { tones, symbols, symbolLength, low, high, frameLength } = profile;
  const sent = encodeTones(frame, profile);
  const density = noiseDensity(signal, at, profile);

  let energy = 0;
  let crossR = 0;
  let crossI = 0;
  sent.forEach((tone, s) => {
    const cell = s * tones + tone;
    energy += received.energy[cell];
    const [r0, i0, r1, i1] = received.halves.subarray(4 * cell, 4 * cell + 4);
    crossR += r0 * r1 + i0 * i1;
    crossI += r0 * i1 - i0 * r1;
  });
  const noiseEnergy = density * (SAMPLE_RATE / 2) * symbolLength;
  const envelope = symbolLength - RAMP_LENGTH; // sum of the symbol's shape
  const tonePower = (2 * (energy / symbols - noiseEnergy)) / envelope ** 2;
  // Never less than the noise of 16-bit samples, so a gated microphone cannot give a huge ratio.
  const noise = Math.max(density * (high - low), 1e-11);

  const bits = encodeBits(frame, profile);
  let wrong = 0;
  for (let i = 0; i < bits.length; i++) if ((received.soft[i] < 0 ? 1 : 0) !== bits[i]) wrong++;

  let delaySpreadMs = null;
  const end = at + frameLength;
  if (end + GUARD_LENGTH <= signal.length) {
    const re = Float64Array.from({ length: WINDOW }, (_, i) => signal[end + i]);
    const im = new Float64Array(WINDOW);
    fft(re, im);
    const { sum, count } = binSum(re, im, low - 100, high + 100);
    const after = (2 * sum) / WINDOW - (2 * count * density * SAMPLE_RATE) / 2; // energy over the guard
    // Power while the data plays, averaged over the symbols' shape.
    let during = 0;
    for (const e of received.energy) during += e;
    during = (2 * (during / symbols - tones * noiseEnergy)) / symbolLength ** 2;
    delaySpreadMs = during > 0 ? Math.min(GUARD_LENGTH, Math.max(0, after / during)) / 48 : null;
  }

  return {
    snrDb: tonePower > 0.01 * noise ? 10 * Math.log10(tonePower / noise) : -20,
    freqOffsetHz: (Math.atan2(crossI, crossR) * SAMPLE_RATE) / (Math.PI * symbolLength),
    bitErrorRatio: wrong / bits.length,
    delaySpreadMs,
  };
}
