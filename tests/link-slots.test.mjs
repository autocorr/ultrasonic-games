// SPDX-License-Identifier: GPL-3.0-or-later
// The link layer when nothing goes wrong: phones find each other's grid and stay on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_TYPE, OPEN_SESSION, packFrame } from '../site/src/link/frame.js';
import { Grid } from '../site/src/link/grid.js';
import { modulate } from '../site/src/phy/modem.js';
import { makeRandom } from '../tools/channel.mjs';
import { E, MS, N, R, W, World, codes, gridErrors, lossOf, near, sendError, session } from './link-harness.mjs';

test('two phones stay on one grid for a minute with 100 ppm between their clocks', async () => {
  const world = new World();
  const phones = await session(world, N, [{ offset: 5000, delay: 60 * MS, ppm: 50 }, { offset: 900000, delay: 390 * MS, ppm: -50 }]);
  await world.run(6);
  for (let i = 0; i < 6; i++) {
    await world.run(10);
    near(gridErrors(phones)[0], 1, 'grid, ms');
    near(sendError(...phones), 1, 'sent, ms');
  }
  for (const phone of phones) {
    assert.equal(lossOf(phone, 280), 0);
    assert.deepEqual(codes(phone), []);
    const slots = phone.ends.map(({ slot }) => slot);
    assert.deepEqual(slots, slots.map((_, i) => slots[0] + i), 'every slot ends once, in order');
    assert.deepEqual(phone.asked, phone.asked.map((_, i) => phone.asked[0] + i), 'every slot is asked for once, in order');
    assert.deepEqual(phone.asked, phone.approached.slice(0, phone.asked.length));
    for (const { slot, sent, offset } of phone.ends.slice(-20)) {
      assert.equal(sent, slot % 2 === phone.self);
      near(offset, 60, 'offset of what is heard');
    }
  }
});

test('all profiles work, and a phone that searches for all of them finds the one in use', async () => {
  for (const profile of [N, R, W, E]) {
    const world = new World({ seed: 5 + profile.id });
    const phones = await session(world, profile, [{ delay: 150 * MS, burst: 2 }, { offset: 4321, delay: 80 * MS }, { offset: 77, delay: 300 * MS }]);
    await world.run(6);
    for (const phone of phones) {
      assert.equal(phone.link.profile, profile);
      assert.equal(lossOf(phone, 6), 0, `${profile.name}, phone ${phone.self}`);
      assert.ok(phone.heard.every((frame) => frame.profile === profile && frame.body % 3 === frame.sender && !frame.open));
      assert.equal(phone.heard.filter(({ slot }) => slot === null).length, phone.self ? 1 : 0, 'a frame is delivered once');
    }
  }
});

test('profile E holds in a room with strong echo', async () => {
  const world = new World({ seed: 2, room: 'tile', noise: 0.002 });
  const phones = await session(world, E, [{ delay: 100 * MS, ppm: 50 }, { offset: 300, delay: 200 * MS, ppm: -50 }]);
  await world.run(16);
  near(gridErrors(phones)[0], 1.5, 'grid, ms');
  for (const phone of phones) {
    assert.ok(lossOf(phone, 36) <= 0.08, `${lossOf(phone, 36)}`);
    assert.deepEqual(codes(phone), []);
  }
});

test('reflections taken for the direct sound do not drag the grid', () => {
  const random = makeRandom(8);
  for (const drift of [-11, 0, 11]) { // samples a cycle: 100 ppm in the lobby with profile E
    const grid = new Grid(480, 17920); // locked on a reflection, 10 ms late
    let start = 0;
    for (let cycle = 0; cycle < 400; cycle++) {
      start += drift;
      const reflected = random() < 0.4 ? 480 * random() : 0;
      grid.correct(start + cycle * 6 * 17920 + reflected - grid.timeOf(6 * cycle));
      if (cycle > 20) near(grid.origin - start, 4 * MS, `drift ${drift}, cycle ${cycle}`);
    }
  }
});

test('only frames of the own session and open ones are delivered', async () => {
  const world = new World();
  const phone = world.add();
  phone.onHeard = (frame) => { phone.heard.push(frame); };
  const say = (type, sessionId, body) => {
    const samples = modulate(packFrame({ type, sender: 1, cycle: 2, body }, sessionId), R);
    phone.sounds.push({ at: phone.now + 5000, samples: samples.map((v) => 0.1 * v) });
    return world.run(0.7);
  };
  await say(FRAME_TYPE.BEACON, OPEN_SESSION, 1);
  await say(FRAME_TYPE.MEMBER, 0x1234, 2);
  phone.link.sessionId = 0x1234;
  await say(FRAME_TYPE.MEMBER, 0x1234, 3);
  await say(FRAME_TYPE.MEMBER, 0x4321, 4);
  assert.deepEqual(phone.heard.map(({ body, open, slot, profile }) => [body, open, slot, profile]), [[1, true, null, R], [3, false, null, R]]);
  assert.ok(phone.heard[0].snrDb > 15);
});

test('a frame is found behind the echo of a louder one', async () => {
  let lost = 0;
  for (const seed of [1, 3]) {
    const world = new World({ seed, room: 'table' });
    const phones = await session(world, E, [{ delay: 100 * MS }, { delay: 150 * MS }, { delay: 200 * MS }]);
    await world.run(3);
    const far = phones[2];
    const { sound } = far;
    far.sound = (samples, at) => sound.call(far, samples.map((v) => v * 0.2), at); // 14 dB below the phone before it
    await world.run(16);
    lost += phones[0].ends.slice(-39).filter(({ slot, heard }) => slot % 3 === 2 && !heard).length;
  }
  assert.ok(lost <= 6, `${lost} of 26 lost`);
});
