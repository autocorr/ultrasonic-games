// SPDX-License-Identifier: GPL-3.0-or-later
// Measuring the loopback delay with chirps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_TYPE, packFrame } from '../site/src/link/frame.js';
import { modulate } from '../site/src/phy/modem.js';
import { E, MS, N, World } from './link-harness.mjs';

/** Calibrates all these phones at the same time. */
async function measure(world, ...phones) {
  const results = phones.map(() => null);
  phones.forEach((phone, i) => phone.link.calibrate().then(
    ({ delay }) => { results[i] = { delay }; }, (error) => { results[i] = { error }; }));
  for (let i = 0; i < 30 && results.includes(null); i++) await world.run(0.25);
  return results;
}

test('the delay is found from 50 to 400 ms, in echo and noise', async () => {
  for (const [delay, options] of [[50, {}], [123, { room: 'hard' }], [270, { room: 'tile' }], [400, { room: 'hard', noise: 0.003 }]]) {
    const world = new World(options);
    const phone = world.add({ delay: delay * MS, offset: 1e6 * delay, profile: N });
    const [result] = await measure(world, phone);
    assert.ok(Math.abs(result.delay - delay * MS) < 10, `${delay} ms: ${result.delay / MS}`);
    assert.equal(phone.link.delay, result.delay);
  }
});

test('another phone that sends frames or calibrates at the same time does not disturb it', async () => {
  for (const profile of [N, E]) {
    const world = new World({ seed: 4 });
    const phones = [70, 240, 390].map((delay) => world.add({ delay: delay * MS, profile, loud: 0.15 }));
    // Frames of a fourth phone in every slot, as loud as the others' chirps at their loudest.
    for (let slot = 0; slot < 24; slot++) {
      const samples = modulate(packFrame({ type: FRAME_TYPE.GAME, sender: 0, cycle: slot & 3, body: slot }, 1), profile);
      for (const phone of phones) phone.sounds.push({ at: slot * profile.slotLength, samples: samples.map((v) => 0.05 * v) });
    }
    const results = await measure(world, ...phones);
    results.forEach((result, i) => assert.ok(Math.abs(result.delay - phones[i].delay) < 10, `${profile.name} ${i}: ${JSON.stringify(result)}`));
  }
});

test('a speaker that is not heard gives A07, and nothing else is taken for it', async () => {
  const world = new World({ noise: 0.01 });
  const phone = world.add({ loud: 0, profile: N });
  const [result] = await measure(world, phone);
  assert.equal(result.error.code, 'A07');
  assert.equal(phone.played.length, 4); // -18, -12, -6 and 0 dB
  assert.equal(phone.link.delay, null);
});
