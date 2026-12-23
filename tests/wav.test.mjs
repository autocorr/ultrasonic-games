// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../site/src/diag/wav.js';

test('writes a 16-bit mono WAV, clamping out-of-range and invalid samples', () => {
  const bytes = encodeWav(Float32Array.of(0, 1, -1, 2, -2, NaN, 0.5), 48000);
  const view = new DataView(bytes.buffer);
  const text = (at) => String.fromCharCode(...bytes.slice(at, at + 4));
  assert.deepEqual([text(0), text(8), text(12), text(36)], ['RIFF', 'WAVE', 'fmt ', 'data']);
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 14);
  const values = Array.from({ length: 7 }, (_, i) => view.getInt16(44 + i * 2, true));
  assert.deepEqual(values, [0, 32767, -32768, 32767, -32768, 0, 16384]);
});
