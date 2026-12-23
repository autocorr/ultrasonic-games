// SPDX-License-Identifier: GPL-3.0-or-later
// LINK when things go wrong: senders that stop or restart, skipped audio, noise in the band.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_GAP, LinkListener, describeUnfinished, makePlan, renderBlock } from '../site/src/diag/link.js';
import { PROFILES } from '../site/src/phy/profiles.js';
import { noiseTable } from '../tools/channel.mjs';

/** Plays the pieces given, each [block index, first frame, frames] of a plan or a number of silent samples. */
function piecewise(profileIds, pieces, { gain = 0.1, noise = 0.0005, inBand = 0, seed = 3, filter = null } = {}) {
  const plan = makePlan({ profileIds });
  const hiss = noiseTable(seed);
  const other = noiseTable(seed + 1);
  const results = [];
  const unfinished = [];
  const listener = new LinkListener({ onResult: (r) => results.push(r), onUnfinished: (p) => unfinished.push(...p.map((q) => q.name)) });
  let at = 0;
  const hum = { a: 0, b: 0 };
  for (const piece of [50000, ...pieces]) {
    let sound;
    if (typeof piece === 'number') sound = new Float32Array(piece);
    else {
      const [index, first, count] = piece;
      const block = plan.blocks[index];
      const { slotLength } = block.profile;
      sound = new Float32Array(count * slotLength + (first + count === 64 ? BLOCK_GAP : 0));
      sound.set(renderBlock(plan, block).subarray(first * slotLength, (first + count) * slotLength));
      if (filter) sound = filter(sound, block);
    }
    for (let i = 0; i < sound.length && !listener.done; i += 1024) {
      const samples = Float32Array.from(sound.subarray(i, i + 1024), (v, k) => {
        // A resonance at 18.5 kHz, a few hundred hertz wide: noise that stays inside the band.
        const y = inBand * other(at + k) + 2 * 0.995 * Math.cos((2 * Math.PI * 18500) / 48000) * hum.a - 0.995 ** 2 * hum.b;
        hum.b = hum.a;
        hum.a = y;
        return v * gain + noise * hiss(at + k) + y;
      });
      listener.feed({ start: at, samples });
      at += samples.length;
    }
  }
  return { results, unfinished, listener, summary: results.map((r) => [r.profile.name, r.levelDb, r.lost]) };
}
const whole = (index) => [index, 0, 64];
const SILENCE = 75 * 48000;

test('losses before the first readable frame of a block count', () => {
  // Blocks 0 and 1 are at -24 and -18 dB. Only the end of the first gets through, so it fails, and the second passes.
  const { results } = piecewise([0], [20 * 10112, [0, 20, 44], whole(1)]);
  assert.deepEqual(results.map((r) => [r.levelDb, r.lost, r.missedStart]), [[-18, 0, false]]);
});

test('a stopped sender is not reported as a failed link', () => {
  for (const pieces of [[[0, 0, 40], SILENCE], [whole(0), [1, 0, 30], SILENCE]]) {
    const { results, unfinished, listener } = piecewise([0, 1, 2], pieces);
    assert.ok(listener.done);
    assert.deepEqual(results.map((r) => r.profile.name), pieces.length === 2 ? [] : ['N']);
    assert.deepEqual(unfinished, pieces.length === 2 ? ['N', 'R', 'W'] : ['R', 'W']);
  }
  assert.match(describeUnfinished([PROFILES[1], PROFILES[2]]).reading, /R and W/);
  // Stopped during the very last block.
  const last = piecewise([0], [...[0, 1, 2, 3].flatMap((i) => [[i, 0, 1], [i, 64, 0], 63 * 10112]), [4, 0, 40], SILENCE]);
  assert.deepEqual([last.results.length, last.unfinished], [0, ['N']]);
});

test('a restarted sender is followed from its new beginning', () => {
  const { summary, results, unfinished } = piecewise([0, 1, 2], [[0, 0, 40], 5 * 48000, whole(0), whole(1), whole(2)]);
  assert.deepEqual(summary, [['N', -24, 0], ['R', -24, 0], ['W', -24, 0]]);
  assert.ok(results.every((r) => !r.missedStart));
  assert.deepEqual(unfinished, []);
});

test('audio skipped without notice costs a frame or two, not the run', () => {
  for (const cut of [2000, 5000, 9000]) { // 42, 104 and 188 ms
    const { summary } = piecewise([0, 1], [whole(0), whole(1)], {
      filter: (sound, block) => (block.index ? sound : Float32Array.from([...sound.subarray(0, 303000), ...sound.subarray(303000 + cut)])),
    });
    assert.deepEqual(summary.map(([name, level]) => [name, level]), [['N', -24], ['R', -24]], `${cut}`);
    assert.ok(summary[0][2] <= 2, `${cut}: ${summary[0][2]}`);
    assert.equal(summary[1][2], 0);
  }
});

test('noise inside the band counts as noise, not as echo', () => {
  const { results } = piecewise([1], [whole(0)], { inBand: 0.00004 });
  const clean = piecewise([1], [whole(0)]);
  assert.ok(results[0].passed);
  assert.ok(results[0].snrMedianDb < clean.results[0].snrMedianDb - 5, `${results[0].snrMedianDb} against ${clean.results[0].snrMedianDb}`);
  assert.ok(results[0].delaySpreadMs < 1, `${results[0].delaySpreadMs}`);
});

test('a profile that only fails is still reported when another is read first', () => {
  // N is never readable; R is, at 0 dB only.
  const N = [0, 2, 4, 6, 8];
  const pieces = Array.from({ length: 10 }, (_, i) => (i === 9 ? whole(9) : 64 * (N.includes(i) ? 10112 : 13952) + BLOCK_GAP));
  const { results, unfinished } = piecewise([0, 1], pieces);
  assert.deepEqual(results.map((r) => [r.profile.name, r.levelDb, r.lost, r.passed]), [['R', 0, 0, true], ['N', 0, 64, false]]);
  assert.deepEqual(unfinished, []);
});
