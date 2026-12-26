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
const PEAK_RHO = 0.75; // the strongest arrival looks at least this much like a chirp, compared with the best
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
   * @returns {{at: number, strongest: number, rho: number}} index of the first clear arrival and of the
   *   strongest, often the same, and how chirp-like the strongest is: 1 is a perfect copy, noise is about 0.3.
   *   Neither arrival is always the right one to receive from: see `receive`.
   */
  find(signal) {
    const { rho, amplitude } = this.filter(signal);
    // Not simply the strongest: the last tones of a louder phone's frame, just before, can be stronger than a preamble.
    const least = PEAK_RHO * rho.reduce((a, b) => Math.max(a, b), 0);
    let peak = 0;
    for (let i = 1; i < amplitude.length; i++) if (rho[i] >= least && (rho[peak] < least || amplitude[i] > amplitude[peak])) peak = i;
    return { at: firstArrival(rho, amplitude, peak), strongest: peak, rho: rho[peak] };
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
      found.push({ at: firstArrival(rho, amplitude, peak), strongest: peak, rho: rho[peak] });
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

// Echo of a tone is still there while the next symbol plays. This share of what a tone's cell held one symbol ago
// is expected to linger. In simulated rooms any value from 0.15 to 0.35 does about equally well.
const LINGER = 0.25;
// A cell never counts as quieter than this share of a tone. Without it, a receiver that follows a strong reflection takes
// the next symbol, which reaches it early by the direct way, for the present one. More of it costs the gain from LINGER.
const UNEXPLAINED = 0.02;
const LEAST_ENERGY = 1e-12; // far below any real noise: only keeps digital silence from dividing by zero
const MAX_CONFIDENCE = 12; // so that a few cells that echo or a click has spoilt cannot outvote the rest

/** log(exp(a) + exp(b)) */
const logAdd = (a, b) => Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));

/**
 * One confidence per transmitted bit: positive means 0. Each is a log-likelihood ratio, taking a cell's energy as
 * exponentially distributed (many echoes add up to that) about the noise, what lingers there, and the tone if sent.
 */
function softBits(energy, { tones, sets, symbols, bitsPerSymbol, bits }) {
  // A fifth of exponentially distributed values are below 0.223 of their mean, and most cells hold no tone.
  const noise = [...energy].sort((a, b) => a - b)[Math.floor(energy.length / 5)] / 0.223 + LEAST_ENERGY;
  const tone = energy.reduce((a, b) => a + b, 0) / symbols;
  const soft = new Float64Array(bits);
  for (let s = 0; s < symbols; s++) {
    const zero = new Float64Array(bitsPerSymbol).fill(-Infinity);
    const one = new Float64Array(bitsPerSymbol).fill(-Infinity);
    for (let choice = 0; choice < tones / sets; choice++) {
      const cell = s * tones + choice * sets + (s % sets);
      const without = noise + UNEXPLAINED * tone + (s ? LINGER * energy[cell - tones] : 0);
      const likelihood = energy[cell] * (1 / without - 1 / (tone + without)) - Math.log(tone / without + 1);
      for (let j = 0; j < bitsPerSymbol; j++) {
        const side = choice & (1 << (bitsPerSymbol - 1 - j)) ? one : zero;
        side[j] = side[j] === -Infinity ? likelihood : logAdd(side[j], likelihood);
      }
    }
    for (let j = 0; j < bitsPerSymbol; j++) {
      soft[s * bitsPerSymbol + j] = Math.max(-MAX_CONFIDENCE, Math.min(MAX_CONFIDENCE, zero[j] - one[j]));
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

/**
 * Receives from the strongest arrival and, if that fails, from the first. With one strong reflection only the
 * strongest works; with many small ones the first is often better.
 * @param {ArrayLike<number>} signal
 * @param {{at: number, strongest: number}} found from ChirpFinder, as indices into `signal`
 * @param {Profile} profile
 * @param {(frame: Uint8Array) => any} accept gives something truthy for a valid frame
 * @returns {{at: number, received: ReturnType<typeof demodulate>, accepted: any}} if neither was accepted,
 *   the one from the strongest arrival
 */
export function receive(signal, found, profile, accept) {
  let result = null;
  for (const at of new Set([found.strongest, found.at])) {
    const received = demodulate(signal, at, profile);
    const accepted = accept(received.frame);
    if (accepted || !result) result = { at, received, accepted };
    if (accepted) break;
  }
  return result;
}

// ---- Measuring (section 5.3) -------------------------------------------------------

const WINDOW = 1024;
/** Noise is measured this far outside the band, on both sides: echoes of the tones cannot reach there. */
const BESIDE_HZ = [500, 1000];
const HANN = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));
const BIN_HZ = SAMPLE_RATE / WINDOW;
/** Never less than the noise of 16-bit samples, so a gated microphone cannot give a huge ratio. */
const LEAST_NOISE = 1e-11;

/** |FFT|^2 of one window, for the bins from f0 to f1. */
function binPowers(re, im, f0, f1) {
  const out = [];
  for (let k = Math.ceil(f0 / BIN_HZ); k * BIN_HZ <= f1; k++) out.push(re[k] * re[k] + im[k] * im[k]);
  return out;
}

function windowed(signal, from) {
  const re = Float64Array.from(HANN, (w, i) => w * signal[from + i]);
  const im = new Float64Array(WINDOW);
  fft(re, im);
  return [re, im];
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

/** Mean of noise from its middle value, so that one foreign tone among the bins does not count. */
function typicalPower(values) {
  const n = values.length;
  const middle = n >> 1;
  let expected = 0; // of the middle one of n exponentially distributed values with mean 1
  for (let i = n - middle; i <= n; i++) expected += 1 / i;
  return [...values].sort((a, b) => a - b)[middle] / expected;
}

// White noise of variance v gives v * sum(w^2) in each bin, and has v / (rate / 2) per Hz.
const perHz = (binPower) => binPower / (0.375 * WINDOW) / (SAMPLE_RATE / 2);

/** Noise power per Hz close to the band while the data plays, as mean square. */
function noiseBeside(signal, at, { low, high, frameLength }) {
  const powers = [];
  for (let from = at + CHIRP_LENGTH; from + WINDOW <= at + frameLength; from += WINDOW / 2) {
    const bins = windowed(signal, from);
    powers.push(typicalPower(binPowers(...bins, low - BESIDE_HZ[1], low - BESIDE_HZ[0])),
      typicalPower(binPowers(...bins, high + BESIDE_HZ[0], high + BESIDE_HZ[1])));
  }
  return perHz(mean(powers));
}

/**
 * Noise power in the profile's band while nobody sends.
 * @param {ArrayLike<number>} silence at least 1024 samples
 * @param {Profile} profile
 */
export function bandNoise(silence, { low, high }) {
  const powers = [];
  for (let from = 0; from + WINDOW <= silence.length; from += WINDOW / 2) {
    powers.push(mean(binPowers(...windowed(silence, from), low, high)));
  }
  return perHz(mean(powers)) * (high - low);
}

/**
 * Everything about one received frame except what depends on which noise is counted: see `rate`.
 * @param {ArrayLike<number>} signal
 * @param {number} at where the preamble starts
 * @param {Profile} profile
 * @param {ReturnType<typeof demodulate>} received
 * @param {Uint8Array} frame what was really sent, or the best guess: `received.frame`
 * @returns {{freqOffsetHz: number, bitErrorRatio: number, contrast: number, parts: object}}
 *   bitErrorRatio is before error correction. contrast is the energy where the sent tones should be over that
 *   at the other tones: 1 if they are not there at all.
 */
export function inspect(signal, at, profile, received, frame) {
  const { tones, symbols, symbolLength, low, high, frameLength } = profile;
  const sent = encodeTones(frame, profile);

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
  const total = received.energy.reduce((a, b) => a + b, 0);

  const bits = encodeBits(frame, profile);
  let wrong = 0;
  for (let i = 0; i < bits.length; i++) if ((received.soft[i] < 0 ? 1 : 0) !== bits[i]) wrong++;

  let guard = null;
  const end = at + frameLength;
  if (end + GUARD_LENGTH <= signal.length) {
    const re = Float64Array.from({ length: WINDOW }, (_, i) => signal[end + i]);
    const im = new Float64Array(WINDOW);
    fft(re, im);
    const powers = binPowers(re, im, low - 100, high + 100);
    guard = { energy: 2 * mean(powers) * powers.length / WINDOW, width: powers.length * BIN_HZ };
  }
  return {
    freqOffsetHz: (Math.atan2(crossI, crossR) * SAMPLE_RATE) / (Math.PI * symbolLength),
    bitErrorRatio: wrong / bits.length,
    contrast: total > energy ? (energy * (tones - 1)) / (total - energy) : 1,
    parts: { profile, sent: energy / symbols, total: total / symbols, noise: noiseBeside(signal, at, profile) * (high - low), guard },
  };
}

/**
 * SNR and delay spread of an inspected frame.
 * @param {ReturnType<typeof inspect>["parts"]} parts
 * @param {number} [silentNoise] from `bandNoise`, if known. The louder of this and the noise beside the band
 *   counts: noise inside the band cannot be told from echo while a frame plays.
 * @returns {{snrDb: number, delaySpreadMs: number|null}}
 *   snrDb is tone power over noise across the band; at least -20. Echo is not noise here. Above about 20 dB it
 *   reads low, because the tones themselves spill a little beyond the band. delaySpreadMs is the energy still
 *   arriving during the guard over the power during the data: the mean delay of the echoes, up to 21 ms. Null
 *   if the signal ended before the guard did.
 */
export function rate({ profile, sent, total, noise, guard }, silentNoise = 0) {
  const { tones, symbolLength, low, high } = profile;
  const counted = Math.max(noise, silentNoise, LEAST_NOISE);
  const perTone = (counted / (high - low)) * (SAMPLE_RATE / 2) * symbolLength; // noise energy in one cell
  const tonePower = (2 * (sent - perTone)) / (symbolLength - RAMP_LENGTH) ** 2; // sum of the symbol's shape
  let delaySpreadMs = null;
  if (guard) {
    const after = guard.energy - ((counted * guard.width) / (high - low)) * GUARD_LENGTH;
    // Power while the data plays, averaged over the symbols' shape.
    const during = (2 * (total - tones * perTone)) / symbolLength ** 2;
    if (during > 0) delaySpreadMs = Math.min(GUARD_LENGTH, Math.max(0, after / during)) / (SAMPLE_RATE / 1000);
  }
  return { snrDb: tonePower > 0.01 * counted ? 10 * Math.log10(tonePower / counted) : -20, delaySpreadMs };
}

/** `inspect` and `rate` together, for a frame on its own. */
export function measure(signal, at, profile, received, frame) {
  const { parts, ...values } = inspect(signal, at, profile, received, frame);
  return { ...values, ...rate(parts) };
}
