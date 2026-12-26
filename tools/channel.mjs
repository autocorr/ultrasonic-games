// SPDX-License-Identifier: GPL-3.0-or-later
// A simulated room between two phones, for tests and tools/sim-link.mjs. Seeded, so results repeat.

import { fft } from "../site/src/phy/fft.js";

const RATE = 48000;
const SPEED_OF_SOUND = 343;

/** Rooms: direct sound over echo energy (dB) and time for echoes to fall 60 dB (s). */
export const ROOMS = {
  none: { directDb: 99, t60: 0.2 },
  near: { directDb: 6, t60: 0.2 },
  room: { directDb: 0, t60: 0.25 },
  /** Fitted to field tests of 2026-12-25: a table with one device facing away, and hand-held over tile. */
  table: { directDb: -3, t60: 0.25 },
  tile: { directDb: -5, t60: 0.12 },
  hard: { directDb: -5, t60: 0.35 },
  /** One reflection stronger than the direct sound, as when a phone faces away from the other. */
  bounce: { directDb: 6, t60: 0.2, bounceDb: 5, bounceMs: 5 },
};

/** Uniform numbers in [0, 1). */
export function makeRandom(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const gaussian = (random) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

/** Quick noise for long recordings: sample `i` of a gaussian sequence that repeats only after minutes. */
export function noiseTable(seed) {
  const random = makeRandom(seed);
  // Two loops whose lengths share no factor.
  const [a, b] = [65521, 32749].map((length) => Float32Array.from({ length }, () => gaussian(random) / Math.SQRT2));
  return (i) => a[i % a.length] + b[i % b.length];
}

/**
 * Direct sound plus decaying noise-like echoes. With `speed`, the direct path and three groups of echoes each
 * get their own Doppler shift, as from a phone moving at that speed.
 * @param {Float32Array} signal
 * @param {{directDb: number, t60: number}} room
 * @param {() => number} random
 * @param {{speed?: number, extra?: number}} [options] extra: samples added at the end; at most 0.6 * t60 is used
 * @returns {Float64Array}
 */
export function throughRoom(signal, { directDb, t60, bounceDb, bounceMs }, random, { speed = 0, extra = 0 } = {}) {
  if (bounceMs) {
    // The reflection reaches the other phone with its own small echoes, like the direct sound.
    const direct = throughRoom(signal, { directDb, t60 }, random, { speed, extra });
    const late = new Float32Array(signal.length);
    late.set(signal.subarray(0, signal.length - Math.round((bounceMs * RATE) / 1000)), Math.round((bounceMs * RATE) / 1000));
    const loud = 10 ** (bounceDb / 20);
    return throughRoom(late, { directDb, t60 }, random, { speed, extra }).map((v, i) => (v * loud + direct[i]) / Math.hypot(1, loud));
  }
  const tail = Math.floor(0.6 * t60 * RATE);
  let size = 1;
  while (size < signal.length + tail) size *= 2;
  const out = new Float64Array(signal.length + extra);
  const decay = Math.log(1000) / (t60 * RATE);
  const START = 96; // first echo, 2 ms after the direct sound
  const energy = Array.from({ length: tail - START }, (_, i) => Math.exp(-2 * decay * (i + START))).reduce((a, b) => a + b);
  const scale = Math.sqrt(10 ** (-directDb / 10) / energy);

  const spectrum = { re: new Float64Array(size), im: new Float64Array(size) };
  spectrum.re.set(signal);
  fft(spectrum.re, spectrum.im);
  // Keep positive frequencies only, so that a Doppler shift is a rotation.
  for (let k = 1; k < size / 2; k++) { spectrum.re[k] *= 2; spectrum.im[k] *= 2; }
  spectrum.re.fill(0, size / 2 + 1);
  spectrum.im.fill(0, size / 2 + 1);

  const add = (re, im) => {
    // The shift is right at the 18.5 kHz band centre and close elsewhere in the band.
    const step = (2 * Math.PI * 18500 * (speed / SPEED_OF_SOUND) * (2 * random() - 1)) / RATE;
    const phase = 2 * Math.PI * random();
    for (let i = 0; i < Math.min(size, out.length); i++) out[i] += re[i] * Math.cos(step * i + phase) - im[i] * Math.sin(step * i + phase);
  };
  const direct = { re: spectrum.re.slice(), im: spectrum.im.slice() };
  fft(direct.re, direct.im, true);
  add(direct.re, direct.im);
  if (directDb >= 90) return out;
  const groups = speed ? 3 : 1;
  for (let g = 0; g < groups; g++) {
    const hr = new Float64Array(size);
    const hi = new Float64Array(size);
    for (let i = START + g; i < tail; i += groups) hr[i] = scale * Math.exp(-decay * i) * gaussian(random);
    fft(hr, hi);
    for (let k = 0; k <= size / 2; k++) {
      const r = hr[k] * spectrum.re[k] - hi[k] * spectrum.im[k];
      hi[k] = hr[k] * spectrum.im[k] + hi[k] * spectrum.re[k];
      hr[k] = r;
    }
    hr.fill(0, size / 2 + 1);
    hi.fill(0, size / 2 + 1);
    fft(hr, hi, true);
    add(hr, hi);
  }
  return out;
}

/** Adds white noise at `snrDb` below a tone of amplitude `peak`, counted in `bandwidth` Hz. */
export function addNoise(signal, snrDb, random, { peak = 0.7, bandwidth = 2000 } = {}) {
  const sigma = Math.sqrt(((peak * peak) / 2 / 10 ** (snrDb / 10)) * (RATE / 2 / bandwidth));
  return Float32Array.from(signal, (v) => v + sigma * gaussian(random));
}
