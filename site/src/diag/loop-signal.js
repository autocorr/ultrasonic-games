// SPDX-License-Identifier: GPL-3.0-or-later
// LOOP test: the stimulus a phone plays to itself and the analysis of what its microphone heard.
// Pure DSP. Anything that was not really heard is reported as null.

import { fft } from './spectrum.js';

const TONES_HZ = [15000, 16000, 17000, 17500, 18000, 18500, 19000, 19500, 20000];
const PEAK = 0.7;
const CHIRP = { length: 1024, f0: 6000, f1: 8000 };
// Uneven spacing, so that a wrong delay cannot line up with more than one chirp.
const CHIRP_AT_S = [0, 0.13, 0.31];
const LEAD_S = 0.7;
const TONE_MARGIN_S = 0.02; // tones are measured this far inside their edges
const BESIDE_HZ = [200, 300, 400, 600, 700, 800]; // where noise is sampled either side of a playing tone
const MAX_DELAY_S = 1;

// Detection thresholds on the normalised matched filter (1 = a perfect copy, noise is about 0.15).
// Because it is normalised, a faint isolated echo also scores near 1, so it only gates presence:
// the choice between arrivals is made on amplitude.
const EACH_CHIRP_MIN = 0.3;
const MEAN_CHIRP_MIN = 0.4;
const EARLY_PEAK_MIN = 0.3; // an earlier arrival must look like a chirp on its own
const EARLY_PEAK_AMPLITUDE = 0.35; // and be at least this fraction of the strongest
const MIN_AMPLITUDE = 3e-5; // -90 dBFS: below this a "match" is numerical residue

const CLIP_LEVEL = 0.99;
const WINDOW = 1024;
const FULL_SCALE_POWER = 0.5; // mean square of a full-scale sine

function ramp(i, length, edge) {
  const d = Math.min(i, length - 1 - i);
  return d >= edge ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * (d + 0.5)) / edge);
}

function makeChirp(sampleRate) {
  const out = new Float32Array(CHIRP.length);
  const sweep = ((CHIRP.f1 - CHIRP.f0) * sampleRate) / CHIRP.length;
  for (let i = 0; i < out.length; i++) {
    const t = i / sampleRate;
    out[i] = PEAK * ramp(i, out.length, 64) * Math.sin(2 * Math.PI * (CHIRP.f0 * t + 0.5 * sweep * t * t));
  }
  return out;
}

/**
 * @param {number} sampleRate
 * @param {number} [levelDb] transmit level (architecture 4.1): 0 is the 0.7 peak, negative is quieter
 * @returns {{samples: Float32Array, layout: {
 *   sampleRate: number, length: number, silence: {start: number, length: number},
 *   chirp: {length: number, f0: number, f1: number, starts: number[], endStarts: number[]},
 *   tones: {freq: number, start: number, length: number}[]}}}
 */
export function makeLoopStimulus(sampleRate, levelDb = 0) {
  const gain = 10 ** (Math.min(0, levelDb) / 20);
  const at = (seconds) => Math.round(seconds * sampleRate);
  const lead = at(LEAD_S);
  const starts = CHIRP_AT_S.map((s) => lead + at(s));
  const toneLength = at(0.15);
  const toneGap = at(0.1);
  let position = starts[starts.length - 1] + CHIRP.length + at(0.2);
  const tones = TONES_HZ.map((freq) => {
    const tone = { freq, start: position, length: toneLength };
    position += toneLength + toneGap;
    return tone;
  });
  // The same chirps again, to show whether the delay held while the tones played.
  const endStarts = CHIRP_AT_S.map((s) => position + at(s));
  const length = endStarts[endStarts.length - 1] + CHIRP.length + at(MAX_DELAY_S + 0.05);
  const samples = new Float32Array(length);
  const chirp = makeChirp(sampleRate);
  for (const start of [...starts, ...endStarts]) samples.set(chirp, start);
  const edge = at(0.01);
  for (const tone of tones) {
    for (let i = 0; i < tone.length; i++) {
      samples[tone.start + i] = PEAK * ramp(i, tone.length, edge) * Math.sin((2 * Math.PI * tone.freq * i) / sampleRate);
    }
  }
  for (let i = 0; i < length; i++) samples[i] *= gain;
  return {
    samples,
    layout: { sampleRate, length, silence: { start: 0, length: lead }, chirp: { ...CHIRP, starts, endStarts }, tones },
  };
}

/**
 * Normalised matched filter of `signal` against the chirp, both limited to the chirp's band.
 * rho[i] is near 1 where the signal from i onwards is a scaled copy of the chirp;
 * amplitude[i] is the scale of that copy.
 */
function matchedFilter(signal, sampleRate) {
  const chirp = makeChirp(sampleRate);
  let size = 1;
  while (size < signal.length + chirp.length) size *= 2;
  const xr = new Float64Array(size);
  const xi = new Float64Array(size);
  const hr = new Float64Array(size);
  const hi = new Float64Array(size);
  xr.set(signal);
  hr.set(chirp);
  fft(xr, xi);
  fft(hr, hi);

  // Analytic (positive-frequency only) signals, so magnitudes are envelopes, not carrier ripples.
  const bandR = new Float64Array(size);
  const bandI = new Float64Array(size);
  const corrR = new Float64Array(size);
  const corrI = new Float64Array(size);
  const edge = 300;
  const low = CHIRP.f0 - edge;
  const high = CHIRP.f1 + edge;
  let chirpEnergy = 0;
  for (let k = 1; k < size / 2; k++) {
    const f = (k * sampleRate) / size;
    if (f <= low - edge || f >= high + edge) continue;
    const outside = f < low ? low - f : f > high ? f - high : 0;
    const gain = 0.5 + 0.5 * Math.cos((Math.PI * outside) / edge);
    const br = xr[k] * gain;
    const bi = xi[k] * gain;
    const cr = hr[k] * gain;
    const ci = hi[k] * gain;
    bandR[k] = 2 * br;
    bandI[k] = 2 * bi;
    corrR[k] = 2 * (br * cr + bi * ci);
    corrI[k] = 2 * (bi * cr - br * ci);
    chirpEnergy += (2 * (cr * cr + ci * ci)) / size;
  }
  fft(bandR, bandI, true);
  fft(corrR, corrI, true);

  const energy = new Float64Array(size + 1);
  for (let i = 0; i < size; i++) energy[i + 1] = energy[i] + (bandR[i] * bandR[i] + bandI[i] * bandI[i]) / 2;

  const rho = new Float64Array(signal.length);
  const amplitude = new Float64Array(signal.length);
  for (let i = 0; i + chirp.length <= signal.length; i++) {
    const match = Math.hypot(corrR[i], corrI[i]);
    const local = energy[i + chirp.length] - energy[i];
    if (local > 0 && match / chirpEnergy >= MIN_AMPLITUDE) {
      rho[i] = match / Math.sqrt(chirpEnergy * local);
      amplitude[i] = match / chirpEnergy;
    }
  }
  return { rho, amplitude };
}

function maxIn(values, from, to) {
  let index = -1;
  let value = 0;
  for (let i = Math.max(0, from); i <= Math.min(values.length - 1, to); i++) {
    if (values[i] > value) {
      value = values[i];
      index = i;
    }
  }
  return { index, value };
}

/** Earliest clear arrival before the strongest one: the direct path may be weaker than an echo. */
function firstArrival({ rho, amplitude }, strongest, sampleRate) {
  const lookBack = Math.round(0.05 * sampleRate);
  const mainLobe = Math.round(0.0012 * sampleRate);
  const threshold = EARLY_PEAK_AMPLITUDE * strongest.value;
  for (let i = Math.max(1, strongest.index - lookBack); i < strongest.index - mainLobe; i++) {
    if (rho[i] >= EARLY_PEAK_MIN && amplitude[i] >= threshold &&
        amplitude[i] >= maxIn(amplitude, i - mainLobe, i + mainLobe).value) return i;
  }
  return strongest.index;
}

/** Delay of each chirp in samples, or null if the three are not all convincingly present. */
function findChirps(samples, start, playStart, { starts, length }, sampleRate) {
  const maxDelay = Math.round(MAX_DELAY_S * sampleRate);
  const jitter = Math.round(0.025 * sampleRate);
  // Index in the capture where the first chirp would sit with zero delay.
  const origin = playStart + starts[0] - start;
  const span = starts[starts.length - 1] - starts[0] + maxDelay + jitter + length;
  const segment = new Float64Array(span + length);
  for (let i = 0; i < segment.length; i++) {
    const j = origin - length + i;
    if (j >= 0 && j < samples.length) segment[i] = samples[j] * Math.min(1, i / 256, (segment.length - 1 - i) / 256);
  }
  const filtered = matchedFilter(segment, sampleRate);
  // Amplitude of everything that looks enough like a chirp; zero elsewhere.
  const gated = filtered.amplitude.map((a, i) => (filtered.rho[i] >= EACH_CHIRP_MIN ? a : 0));
  const offsets = starts.map((s) => length + s - starts[0]);

  // Tolerate a couple of milliseconds of disagreement between chirps when picking the delay.
  const slack = Math.round(0.002 * sampleRate);
  const near = offsets.map((offset) => {
    const out = new Float64Array(maxDelay + 1);
    for (let d = 0; d <= maxDelay; d++) {
      const i = offset + d;
      const v = gated[i] || 0;
      if (v === 0) continue;
      for (let k = Math.max(0, d - slack); k <= Math.min(maxDelay, d + slack); k++) {
        // Slightly favour exact alignment, so the best delay is a sharp point.
        const weighted = v * (1 - (0.05 * Math.abs(k - d)) / slack);
        if (weighted > out[k]) out[k] = weighted;
      }
    }
    return out;
  });
  let best = 0;
  let bestScore = 0;
  for (let d = 0; d <= maxDelay; d++) {
    let score = 0;
    for (const values of near) score += values[d];
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  if (bestScore === 0) return null;

  // Look for an earlier arrival in the average of the three chirps: an echo pattern repeats from
  // chirp to chirp, noise does not.
  const average = (values) => {
    const out = new Float64Array(maxDelay + 1);
    for (let d = 0; d <= maxDelay; d++) {
      for (const offset of offsets) out[d] += (values[offset + d] || 0) / offsets.length;
    }
    return out;
  };
  const combined = { rho: average(filtered.rho), amplitude: average(filtered.amplitude) };
  const strongest = maxIn(combined.amplitude, best - slack, best + slack);
  const first = strongest.index < 0 ? best : firstArrival(combined, strongest, sampleRate);

  const delays = [];
  let total = 0;
  for (const offset of offsets) {
    // A chirp close to the expected place wins over a stronger one further away (an echo).
    let peak = maxIn(gated, offset + best - slack, offset + best + slack);
    if (peak.index < 0) peak = maxIn(gated, offset + best - jitter, offset + best + jitter);
    if (peak.index < 0) return null;
    total += filtered.rho[peak.index];
    const early = maxIn(gated, offset + first - slack, offset + first + slack);
    delays.push((first < best - slack && early.index >= 0 ? early.index : peak.index) - offset);
  }
  if (total / offsets.length < MEAN_CHIRP_MIN) return null;
  if (delays.some((d) => d < -slack || d > maxDelay + jitter)) return null;
  // Chirps that all disagree are not a measurement.
  const sorted = [...delays].sort((a, b) => a - b);
  if (Math.min(sorted[1] - sorted[0], sorted[2] - sorted[1]) > slack) return null;
  return delays.map((d) => Math.max(0, d));
}

/**
 * Mean power spectrum of overlapping Hann windows over [from, from + length), or null if the capture
 * does not cover that range. bins[k] sums to the signal's mean square over all k.
 */
function powerSpectrum(samples, from, length) {
  if (from < 0 || from + length > samples.length || length < WINDOW) return null;
  const bins = new Float64Array(WINDOW / 2);
  const re = new Float64Array(WINDOW);
  const im = new Float64Array(WINDOW);
  const hop = WINDOW / 2;
  const count = Math.floor((length - WINDOW) / hop) + 1;
  let squares = 0;
  for (let i = 0; i < WINDOW; i++) squares += (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW)) ** 2;
  for (let w = 0; w < count; w++) {
    for (let i = 0; i < WINDOW; i++) {
      re[i] = samples[from + w * hop + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW));
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 1; k < WINDOW / 2; k++) bins[k] += (2 * (re[k] * re[k] + im[k] * im[k])) / (WINDOW * squares * count);
  }
  return bins;
}

function bandPower(bins, sampleRate, low, high) {
  const perBin = sampleRate / WINDOW;
  let power = 0;
  for (let k = Math.ceil(low / perBin); k < bins.length && k * perBin < high; k++) power += bins[k];
  return power;
}

/** Whether any of the given [from, length] stretches reaches full scale. */
function clips(samples, stretches) {
  return stretches.some(([from, length]) => {
    for (let i = Math.max(0, from); i < Math.min(samples.length, from + length); i++) {
      if (Math.abs(samples[i]) >= CLIP_LEVEL) return true;
    }
    return false;
  });
}

/**
 * The usable end of the silent lead-in, as [from, length]. Some microphones deliver exact zeros while
 * starting, or between sounds; that is no signal, not low noise. Null if too little real audio is left.
 */
function realSilence(samples, from, length, sampleRate) {
  if (from < 0 || from + length > samples.length) return null;
  const longRun = Math.round(0.01 * sampleRate);
  let begin = from;
  let zeros = 0;
  for (let i = from; i < from + length; i++) {
    zeros = samples[i] === 0 ? zeros + 1 : 0;
    if (zeros >= longRun) begin = i + 1;
  }
  const left = from + length - begin;
  return left >= 0.15 * sampleRate ? [begin, left] : null;
}

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

/** Mean power of a sinusoid at `freq` estimated over overlapping Hann windows. */
function tonePower(samples, from, length, freq, sampleRate) {
  const hop = WINDOW / 2;
  const count = Math.floor((length - WINDOW) / hop) + 1;
  const step = (2 * Math.PI * freq) / sampleRate;
  const table = new Float64Array(WINDOW * 2);
  let gain = 0;
  for (let i = 0; i < WINDOW; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WINDOW);
    gain += w;
    table[2 * i] = w * Math.cos(step * i);
    table[2 * i + 1] = w * Math.sin(step * i);
  }
  let power = 0;
  for (let n = 0; n < count; n++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < WINDOW; i++) {
      const v = samples[from + n * hop + i];
      re += v * table[2 * i];
      im += v * table[2 * i + 1];
    }
    power += (2 * (re * re + im * im)) / (gain * gain);
  }
  return power / count;
}

/**
 * Analyses a recording of the LOOP stimulus.
 * @param {object} input
 * @param {Float32Array} input.samples captured audio
 * @param {number} input.start sample counter of samples[0]
 * @param {number} input.playStart sample counter at which the stimulus was scheduled
 * @param {object} input.layout from makeLoopStimulus
 * @param {number} input.sampleRate
 * @returns {{heard: boolean, delayMs: number|null, delayVarMs: number|null, snrDb: (number|null)[],
 *   noiseFloorDbfs: number|null, clipped: boolean}}
 *   delayVarMs is the spread between all six chirps, or null if the last three were not heard, so that the
 *   delay is unconfirmed. SNR uses the louder of the noise before and beside each tone. snrDb entries are
 *   never below 0: 0 means the tone was at or under the noise. An entry is null only if it could not be
 *   measured (the recording ends too early, or was digital silence); all are null when the chirps were not
 *   heard, or when the delay moved so far that the tones cannot be located.
 */
export function analyzeLoop({ samples, start, playStart, layout, sampleRate }) {
  const origin = playStart - start;
  // The lead-in is silent whatever the delay, because nothing can arrive before it is played.
  const silence = realSilence(samples, origin + layout.silence.start, layout.silence.length, sampleRate);
  const noise = silence && powerSpectrum(samples, ...silence);
  const hasNoise = noise !== null;
  const floor = hasNoise ? bandPower(noise, sampleRate, 17500, 19500) : 0;
  const result = {
    heard: false,
    delayMs: null,
    delayVarMs: null,
    snrDb: layout.tones.map(() => null),
    noiseFloorDbfs: floor > 0 ? 10 * Math.log10(floor / FULL_SCALE_POWER) : null,
    clipped: clips(samples, [[origin, layout.length]]),
  };

  const { chirp } = layout;
  const delays = findChirps(samples, start, playStart, chirp, sampleRate);
  if (!delays) return result;
  const delay = median(delays);
  const margin = Math.round(TONE_MARGIN_S * sampleRate);
  result.heard = true;
  result.delayMs = (delay / sampleRate) * 1000;
  // A knock between the sounds spoils nothing, so only clipping during them counts.
  result.clipped = clips(samples, [
    ...[...chirp.starts, ...chirp.endStarts].map((s) => [origin + s + delay, chirp.length]),
    ...layout.tones.map((t) => [origin + t.start + delay, t.length]),
  ]);
  const endDelays = findChirps(samples, start, playStart, { ...chirp, starts: chirp.endStarts }, sampleRate);
  if (endDelays) {
    const all = [...delays, ...endDelays];
    result.delayVarMs = ((Math.max(...all) - Math.min(...all)) / sampleRate) * 1000;
    if (Math.abs(median(endDelays) - delay) > margin) return result;
  }
  if (!hasNoise) return result;

  // Equivalent noise bandwidth of one Hann window is 1.5 bins.
  const toneBandwidth = (1.5 * sampleRate) / WINDOW;
  result.snrDb = layout.tones.map((tone) => {
    const from = origin + tone.start + delay + margin;
    const length = tone.length - 2 * margin;
    if (from < 0 || from + length > samples.length) return null;
    const measured = tonePower(samples, from, length, tone.freq, sampleRate);
    // At least 16-bit quantisation noise, so a gated microphone cannot produce a huge ratio.
    const band = Math.max(bandPower(noise, sampleRate, tone.freq - 1000, tone.freq + 1000), 1e-11);
    const quiet = tonePower(samples, ...silence, tone.freq, sampleRate);
    const floorHere = Math.max(quiet, (band * toneBandwidth) / 2000);
    // Noise next to the tone while it plays. It can be louder than during the silence: noise suppression
    // often mutes silence but not sound, and rooms change.
    let beside = 0;
    for (const hz of BESIDE_HZ) {
      beside += tonePower(samples, from, length, tone.freq - hz, sampleRate) +
        tonePower(samples, from, length, tone.freq + hz, sampleRate);
    }
    beside /= 2 * BESIDE_HZ.length;
    // A tone is a narrow peak, well above what was there during silence.
    const detected = measured >= 4 * floorHere && measured >= 4 * beside;
    const excess = detected ? measured - floorHere : measured - Math.max(floorHere, beside);
    const noisePower = Math.max(band, (beside * 2000) / toneBandwidth);
    return excess > noisePower ? 10 * Math.log10(excess / noisePower) : 0;
  });
  return result;
}
