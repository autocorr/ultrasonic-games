// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLoopStimulus, analyzeLoop } from '../site/src/diag/loop-signal.js';
import { fft } from '../site/src/diag/spectrum.js';

const RATE = 48000;
const { samples: stimulus, layout } = makeLoopStimulus(RATE);
const PLAY_START = 96000;
const START = PLAY_START - 4800;

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addNoise(x, rms, seed) {
  const r = random(seed);
  for (let i = 0; i < x.length; i++) {
    x[i] += rms * Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
  }
  return x;
}

/** A capture of the stimulus through `taps` [delaySamples, gain], after a loopback delay. */
function capture({ delay = 4800, gain = 0.1, noise = 0.001, taps = [[0, 1]], seed = 1 } = {}) {
  const out = new Float32Array(stimulus.length + 9600);
  for (const [extra, g] of taps) {
    const offset = PLAY_START - START + delay + extra;
    for (let i = 0; i < stimulus.length && i + offset < out.length; i++) out[i + offset] += gain * g * stimulus[i];
  }
  return addNoise(out, noise, seed);
}

const analyze = (x) => analyzeLoop({ samples: x, start: START, playStart: PLAY_START, layout, sampleRate: RATE });

/** Zero-phase filter keeping only what is below `cutoff`. */
function lowPass(x, cutoff) {
  const size = 2 ** Math.ceil(Math.log2(x.length));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(x);
  fft(re, im);
  for (let k = 0; k < size; k++) {
    if ((Math.min(k, size - k) * RATE) / size > cutoff) re[k] = im[k] = 0;
  }
  fft(re, im, true);
  return Float32Array.from(re.subarray(0, x.length));
}

function assertNothingHeard(result) {
  assert.equal(result.heard, false);
  assert.equal(result.delayMs, null);
  assert.equal(result.delayVarMs, null);
  assert.deepEqual(result.snrDb, Array(9).fill(null));
}

test('stimulus has the specified layout and level', () => {
  assert.ok(layout.silence.length >= 0.6 * RATE);
  assert.equal(layout.chirp.starts.length, 3);
  assert.equal(layout.chirp.length, 1024);
  assert.equal(layout.tones.length, 9);
  assert.ok(stimulus.subarray(0, layout.silence.length).every((v) => v === 0));
  const lastTone = layout.tones.at(-1);
  assert.equal(layout.chirp.endStarts.length, 3);
  assert.ok(layout.chirp.endStarts[0] > lastTone.start + lastTone.length);
  assert.ok(stimulus.length - (layout.chirp.endStarts[2] + layout.chirp.length) >= RATE);
  let peak = 0;
  for (const v of stimulus) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.69 && peak <= 0.7001, `${peak}`);
});

test('measures a known delay, SNR and noise floor', () => {
  for (const [delay, noise] of [[0, 0.02], [4800, 0.02], [31234, 0.05], [48000, 0.02]]) {
    const result = analyze(capture({ delay, noise }));
    assert.equal(result.heard, true);
    assert.ok(Math.abs(result.delayMs - delay / 48) < 0.2, `${result.delayMs} for ${delay}`);
    assert.ok(result.delayVarMs < 0.2);
    // Tone amplitude 0.07; white noise of 24 kHz bandwidth, of which 2 kHz counts.
    const snr = 10 * Math.log10(0.07 ** 2 / 2 / (noise ** 2 / 12));
    for (const value of result.snrDb) assert.ok(Math.abs(value - snr) < 1.5, `${value} vs ${snr}`);
    const floor = 10 * Math.log10(noise ** 2 / 12 / 0.5);
    assert.ok(Math.abs(result.noiseFloorDbfs - floor) < 1, `${result.noiseFloorDbfs} vs ${floor}`);
    assert.equal(result.clipped, false);
  }
});

test('noise, silence and a wrong tone yield nulls, never numbers', () => {
  for (const seed of [2, 3, 4, 5]) assertNothingHeard(analyze(capture({ gain: 0, noise: 0.05, seed })));
  const silent = analyze(new Float32Array(stimulus.length + 9600));
  assertNothingHeard(silent);
  assert.equal(silent.noiseFloorDbfs, null);
  for (const freq of [440, 7000]) {
    const tone = Float32Array.from({ length: stimulus.length + 9600 },
      (_, i) => 0.5 * Math.sin((2 * Math.PI * freq * i) / RATE));
    assertNothingHeard(analyze(tone));
    assertNothingHeard(analyze(addNoise(tone, 0.001, 6)));
  }
});

test('a marginal signal gives the right delay or none', () => {
  for (let seed = 10; seed < 22; seed++) {
    const delay = 4800 + seed * 971;
    const result = analyze(capture({ delay, noise: 0.3, seed }));
    if (result.heard) assert.ok(Math.abs(result.delayMs - delay / 48) < 2, `seed ${seed}: ${result.delayMs}`);
  }
});

test('reverberation: delay is the first arrival, even when an echo is stronger', () => {
  const taps = [[0, 1], [240, 2], [700, -1], [1500, 0.8], [4000, 0.4], [9000, 0.2]];
  const result = analyze(capture({ taps, noise: 0.003 }));
  assert.equal(result.heard, true);
  assert.ok(Math.abs(result.delayMs - 100) < 1, `${result.delayMs}`);
});

test('a channel cut off at 16 kHz: delay measured, high tones reported as 0 dB', () => {
  const x = addNoise(lowPass(capture({ noise: 0 }), 16500), 0.001, 7);
  const result = analyze(x);
  assert.equal(result.heard, true);
  assert.ok(Math.abs(result.delayMs - 100) < 0.2);
  assert.ok(result.snrDb[0] > 30 && result.snrDb[1] > 30);
  assert.deepEqual(result.snrDb.slice(2), Array(7).fill(0));
});

test('a change of delay between chirps shows as variation', () => {
  const x = capture();
  const late = PLAY_START - START + 4800 + layout.chirp.starts[2] - 500;
  x.copyWithin(late + 240, late, late + 3000); // the third chirp arrives 5 ms later
  const result = analyze(x);
  assert.equal(result.heard, true);
  assert.ok(Math.abs(result.delayVarMs - 5) < 0.3, `${result.delayVarMs}`);
  assert.ok(Math.abs(result.delayMs - 100) < 0.3);
});

test('clipping is flagged and does not prevent measurement', () => {
  const x = capture({ gain: 3 }).map((v) => Math.max(-1, Math.min(1, v)));
  const result = analyze(x);
  assert.equal(result.clipped, true);
  assert.equal(result.heard, true);
  assert.ok(Math.abs(result.delayMs - 100) < 0.2);
});

test('a truncated recording leaves the missing tones unmeasured', () => {
  const end = PLAY_START - START + 4800 + layout.tones[4].start;
  const result = analyze(capture().slice(0, end));
  assert.equal(result.heard, true);
  assert.ok(result.snrDb.slice(0, 4).every((v) => v !== null));
  assert.deepEqual(result.snrDb.slice(4), Array(5).fill(null));
});

test('a noise burst or interference over a missing tone does not look like a tone', () => {
  const x = addNoise(lowPass(capture({ noise: 0 }), 16500), 0.001, 8);
  const at = PLAY_START - START + 4800;
  const burst = addNoise(new Float32Array(layout.tones[4].length), 0.1, 9); // over 18 kHz only
  burst.forEach((v, i) => { x[at + layout.tones[4].start + i] += v; });
  for (let i = 0; i < x.length; i++) x[i] += 0.01 * Math.sin((2 * Math.PI * 19000 * i) / RATE); // steady 19 kHz
  const result = analyze(x);
  assert.equal(result.heard, true);
  assert.equal(result.snrDb[4], 0);
  assert.ok(result.snrDb[6] < 5, `${result.snrDb[6]}`);
  assert.ok(result.snrDb.every((v) => v !== null));
});

test('the transmit level scales the stimulus and nothing else', () => {
  const quiet = makeLoopStimulus(RATE, -18);
  assert.deepEqual(quiet.layout, layout);
  const ratio = 10 ** (-18 / 20);
  for (let i = 0; i < stimulus.length; i += 997) assert.ok(Math.abs(quiet.samples[i] - ratio * stimulus[i]) < 1e-6);
  let peak = 0;
  for (const v of makeLoopStimulus(RATE, 6).samples) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak <= 0.7001, 'never above the limit');
});

/** Noise in 2 kHz around each tone, against tone amplitude 0.07: what an honest reading should say. */
const honest = (rms) => 10 * Math.log10(0.07 ** 2 / 2 / (rms ** 2 / 12));
const LEAD_END = PLAY_START - START + layout.silence.length;

test('noise that is quieter in the lead-in than during the tones does not inflate the SNR', () => {
  // Noise suppression that mutes silence, or a room that gets louder, by 20 and 30 dB.
  for (const [factor, noise] of [[0.1, 0.03], [0.0316, 0.03], [0.1, 0.1]]) {
    const hush = addNoise(new Float32Array(stimulus.length + 9600), noise, 31);
    for (let i = 0; i < LEAD_END + 4000; i++) hush[i] *= factor;
    const result = analyze(capture({ noise: 0 }).map((v, i) => v + hush[i]));
    assert.equal(result.heard, true);
    for (const value of result.snrDb) {
      assert.ok(Math.abs(value - Math.max(0, honest(noise))) < 3, `${value} vs ${honest(noise)}`);
    }
  }
});

test('zeros from a starting microphone are not taken for low noise', () => {
  const late = capture({ noise: 0.03 });
  late.fill(0, 0, PLAY_START - START + 0.5 * RATE); // 0.2 s of real audio is left
  const result = analyze(late);
  for (const value of result.snrDb) assert.ok(Math.abs(value - honest(0.03)) < 3, `${value}`);
  assert.ok(Math.abs(result.noiseFloorDbfs - 10 * Math.log10(0.03 ** 2 / 12 / 0.5)) < 1.5, `${result.noiseFloorDbfs}`);
  late.fill(0, 0, LEAD_END - 1000);
  assert.equal(analyze(late).noiseFloorDbfs, null);
  assert.deepEqual(analyze(late).snrDb, Array(9).fill(null));
});

/** Everything heard from `at` (stimulus time) onwards arrives `shift` samples later. */
function shiftedFrom(at, shift) {
  const x = capture({ noise: 0 });
  const from = PLAY_START - START + 4800 + at;
  const y = x.slice();
  y.fill(0, from, Math.max(from, from + shift));
  y.set(x.subarray(from, x.length - Math.max(0, shift)), from + shift);
  return addNoise(y, 0.001, 12);
}

test('a delay that shifts after the opening chirps is seen, and cannot pass as weak tones', () => {
  const at = layout.tones[2].start - 2000;
  for (const ms of [8, -8]) {
    const small = analyze(shiftedFrom(at, ms * 48));
    assert.ok(Math.abs(small.delayVarMs - 8) < 0.5, `${small.delayVarMs}`);
    assert.ok(small.snrDb.every((v) => v > 20));
  }
  const large = analyze(shiftedFrom(at, 120 * 48));
  assert.equal(large.heard, true);
  assert.ok(Math.abs(large.delayVarMs - 120) < 0.5, `${large.delayVarMs}`);
  assert.deepEqual(large.snrDb, Array(9).fill(null));
});

test('closing chirps that are missing leave the delay unconfirmed', () => {
  const x = capture();
  x.fill(0, PLAY_START - START + 4800 + layout.chirp.endStarts[0] - 100);
  const result = analyze(addNoise(x, 0.0001, 13));
  assert.equal(result.heard, true);
  assert.equal(result.delayVarMs, null);
});

test('clipping counts only while the test is sounding', () => {
  const x = capture();
  const at = PLAY_START - START + 4800;
  x[at + layout.tones[3].start - 2000] = 1; // a knock in a gap
  assert.equal(analyze(x).clipped, false);
  x[at + layout.tones[3].start + 2000] = 1;
  assert.equal(analyze(x).clipped, true);
});
