// SPDX-License-Identifier: GPL-3.0-or-later
// The link layer when a phone is lost, late, or does not hear itself, and when it is called at odd moments.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MS, N, codes, healthy, near, pair } from './link-harness.mjs';

test('losing the session after a pause is reported once', async () => {
  const [world, phones] = await pair(N);
  phones[0].playing = false;
  phones[1].link.skew(1000);
  await world.run(12);
  assert.deepEqual(codes(phones[1]), ['L05']);
});

test('a phone that plays too late reads its payloads earlier', async () => {
  const [world, phones] = await pair(N);
  phones[1].lag = 100 * MS;
  await world.run(6);
  assert.deepEqual(codes(phones[1]), ['L06', 'L06']);
  assert.deepEqual(phones[1].ends.filter(({ late }) => late).map(({ sent, heard }) => [sent, heard]), [[false, false], [false, false]]);
  healthy(phones, 16, 'read earlier');
});

test('when own frames are not heard, chirps take their place, ever louder, and then only rarely', async () => {
  const [world, phones] = await pair(N);
  const own = phones[1];
  own.loud = 0;
  const from = own.ends.length;
  await world.run(16);
  assert.deepEqual(codes(own), ['A07']);
  const slots = own.ends.slice(from).filter(({ slot }) => slot % 2);
  assert.ok(slots.filter(({ sent }) => !sent).length <= 4, 'few payloads are given up');
  own.loud = 0.5;
  own.delay += 40 * MS;
  await world.run(4);
  healthy(phones, 6, 'heard again');
});

test('a phone whose chirps replace a payload finds a delay that moved beyond what its frames show', async () => {
  const [world, phones] = await pair(N);
  phones[1].loud = 0;
  await world.run(1.2); // three transmissions
  phones[1].delay += 12 * MS;
  await world.run(0.4);
  phones[1].loud = 0.5;
  await world.run(3);
  healthy(phones, 4, 'measured again');
});

test('a phone knows which sound is its own', async () => {
  const [world, phones] = await pair(N);
  const { link, played, delay } = phones[1];
  const { at, length } = played.at(-1);
  assert.ok(link.hearsItself(at + delay, at + delay + 1024));
  assert.ok(link.hearsItself(at + delay + length - 1024, at + delay + length));
  assert.ok(!link.hearsItself(at + delay + N.slotLength + 1024, at + delay + N.slotLength + 2048), 'the slot of the other');
  await world.run(1);
});

test('the calls are safe in any order', async () => {
  const [world, phones] = await pair(N);
  const { link } = phones[1];
  link.skew(3000);
  link.skew(100);
  link.search();
  link.skew(500);
  assert.equal(link.timeOf(3), null);
  assert.equal(link.profile, null);
  const again = link.calibrate();
  assert.equal(link.calibrate(), again);
  link.skew(0);
  await world.run(4);
  near((await again).delay - phones[1].delay, 5, 'delay');
  healthy(phones, 4, 'after everything');

  // From inside every callback.
  let calls = 0;
  for (const name of ['onApproach', 'frameFor', 'onSlotEnd', 'onHeard']) {
    const before = phones[1][name];
    phones[1][name] = (...values) => {
      phones[1][name] = before;
      calls++;
      link[calls % 2 ? 'skew' : 'search'](1000);
      return before.apply(phones[1], values);
    };
    await world.run(3);
  }
  assert.equal(calls, 4);
  healthy(phones, 4, 'after calls from inside');
});
