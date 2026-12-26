// SPDX-License-Identifier: GPL-3.0-or-later
// The link layer when timing breaks: delays that jump, audio that is skipped or stands still.
import test from 'node:test';
import assert from 'node:assert/strict';
import { E, MS, N, codes, healthy, near, pair } from './link-harness.mjs';

test('a jump of the loopback delay is noticed and corrected from the own frames', async () => {
  for (const jump of [6, -15, 110]) {
    const [world, phones] = await pair(N);
    phones[1].delay += jump * MS;
    await world.run(5);
    healthy(phones, 8, `${jump} ms`);
    near(phones[1].link.delay - phones[1].delay, 10, 'delay');
    assert.deepEqual(codes(phones[1]).filter((code) => code !== 'L06'), ['A08']);
  }
});

test('audio skipped without notice, by either phone, is made good', async () => {
  for (const [profile, skipped, who, seconds] of [[N, 3000, 0, 8], [N, 25000, 1, 8], [E, 9000, 1, 12]]) {
    const [world, phones] = await pair(profile, { seed: 3 });
    phones[who].skip(skipped);
    await world.run(seconds);
    healthy(phones, 6, `${profile.name}, ${skipped} samples, phone ${who}`);
  }
});

test('two phones that talk at the same time find each other: one of them leaves out a payload to listen', async () => {
  for (const [profile, late] of [[N, 0], [N, 1], [E, 0], [E, 1]]) {
    const [world, phones] = await pair(profile, { seed: 2 });
    phones[late].skip(profile.slotLength + 40 * MS); // from now on both send at nearly the same time
    const before = phones.map(({ heard }) => heard.length);
    await world.run((7 * 2 * profile.slotLength) / 48000);
    phones.forEach(({ heard }, i) => assert.ok(heard.length > before[i], `${profile.name}, phone ${i}`));
    assert.ok(!phones.some((phone) => codes(phone).includes('L05')));
    await world.run(4);
    healthy(phones, 4, `${profile.name}, ${late}`);
  }
});

test('blocks of audio that never come cost only the slots they were in', async () => {
  const [world, phones] = await pair(N);
  const ended = phones[1].ends.length;
  phones[1].deafTo = phones[1].fed + 60 * 1024;
  await world.run(6);
  healthy(phones, 8, 'after the gap');
  const slots = phones[1].ends.slice(ended).map(({ slot }) => slot);
  assert.deepEqual(slots, slots.map((_, i) => slots[0] + i));
});

test('after audio stood still nothing is sent until a frame restores the grid', async () => {
  for (const who of [0, 1]) {
    const [world, phones] = await pair(N);
    const phone = phones[who];
    phone.skip(2 * 1000 * MS);
    phone.link.skew(2 * 1000 * MS + 5000);
    assert.ok(phone.link.unsure);
    const played = phone.played.length;
    const slot = phone.ends.at(-1).slot;
    phones[1 - who].playing = false;
    await world.run(4);
    assert.equal(phone.played.length, played);
    assert.ok(phone.link.unsure);
    assert.ok(phone.ends.at(-1).slot >= slot + 17, 'slots go on');
    phones[1 - who].playing = true;
    await world.run(4);
    assert.ok(!phone.link.unsure);
    healthy(phones, 6, `phone ${who}`);
  }
});
