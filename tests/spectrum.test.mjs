// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { spectrumDb } from '../site/src/diag/spectrum.js';
import { fft } from '../site/src/phy/fft.js';

test('a full-scale sine reads 0 dB at its frequency and little elsewhere', () => {
  const x = Float32Array.from({ length: 4096 }, (_, i) => Math.sin((2 * Math.PI * 18000 * i) / 48000));
  const { freqs, db } = spectrumDb(x, 48000, 2048);
  assert.equal(db.length, 1025);
  const peak = db.indexOf(Math.max(...db));
  assert.equal(freqs[peak], 18000);
  assert.ok(Math.abs(db[peak]) < 0.1);
  assert.ok(db.every((v, k) => Math.abs(freqs[k] - 18000) < 100 || v < -100));
});

test('silence and short input are handled', () => {
  assert.ok(spectrumDb(new Float32Array(10), 48000, 64).db.every((v) => v === -160));
});

test('inverse restores the input; bad sizes are rejected', () => {
  const re = Float64Array.from({ length: 256 }, (_, i) => Math.cos(i * i));
  const original = [...re];
  const im = new Float64Array(256);
  fft(re, im);
  fft(re, im, true);
  re.forEach((v, i) => assert.ok(Math.abs(v - original[i]) < 1e-9));
  assert.throws(() => fft(new Float64Array(100), new Float64Array(100)), RangeError);
});
