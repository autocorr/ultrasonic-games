// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChirpFinder, modulate, receive } from '../site/src/phy/modem.js';
import { PROFILES } from '../site/src/phy/profiles.js';
import { makeAir } from '../tools/air.mjs';

/** A phone with something connected that records everything. */
function listener(air, options) {
  const phone = air.addPhone(options);
  const messages = [];
  const audio = new Float32Array(48000 * 8);
  phone.connect({
    receive(m) {
      messages.push(m);
      if (m.type === 'capture') audio.set(m.samples, m.start - phone.start);
    },
  });
  /** What was captured from counter `at`. */
  const heard = (at, length) => {
    const from = Math.floor(at) - phone.start;
    return audio.slice(from, from + length);
  };
  return { phone, messages, heard, of: (type) => messages.filter((m) => m.type === type) };
}
const play = (phone, samples, after = 4800, id = 1) => {
  const at = phone.now + after;
  phone.send({ type: 'play', id, at, samples });
  return at;
};
const tone = (hz, length, peak = 0.5) => Float32Array.from({ length }, (_, i) => peak * Math.sin((2 * Math.PI * hz * i) / 48000));
const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
const loudest = (x) => x.reduce((best, v, i) => (Math.abs(v) > Math.abs(x[best]) ? i : best), 0);
const click = Float32Array.of(0.7);
const QUIET = -Infinity;

test('a sound is heard by oneself after the round trip and by another a metre later, in that one\'s counter', async () => {
  const air = makeAir({ seed: 3, room: null, noiseDb: QUIET });
  const a = listener(air, { delayMs: 100 });
  const b = listener(air, { delayMs: 300 });
  await air.run(0.1);
  const at = play(a.phone, click);
  await air.run(0.6);
  assert.deepEqual(a.of('played'), [{ type: 'played', id: 1, late: false }]);
  // Out 50 ms, then 10 cm and in 50 ms.
  assert.equal(loudest(a.heard(at, 20000)), 4800 + 14);
  // Out 50 ms, 1 m, in 150 ms: 9740 samples of air time after the counter of `a` was `at`.
  const inB = air.heardAt(a.phone, at, b.phone);
  assert.ok(Math.abs(inB - b.phone.start - (at - a.phone.start) - 9740) < 1e-6);
  const found = b.heard(inB - 100, 200);
  assert.equal(loudest(found), Math.round(inB) - Math.floor(inB - 100));
  assert.ok(Math.abs(Math.max(...found) / 0.7 - 0.1) < 0.005, 'the path is -20 dB');
});

test('capture comes in contiguous 1024-sample blocks, and in bursts if asked', async () => {
  const air = makeAir({ seed: 1, room: null });
  const a = listener(air, {});
  const b = listener(air, { blockMs: 200 });
  await air.run(0.19);
  assert.equal(b.messages.length, 0);
  await air.run(0.81);
  for (const { phone, of } of [a, b]) {
    of('capture').forEach((m, i) => {
      assert.equal(m.samples.length, 1024);
      assert.equal(m.start, phone.start + i * 1024);
    });
  }
  assert.ok(a.of('capture').length >= 46);
  assert.ok(b.of('capture').length >= 37);
});

test('a clock that runs fast is heard earlier by the drift it has gathered', async () => {
  const air = makeAir({ seed: 2, room: null, noiseDb: QUIET });
  const a = listener(air, { ppm: 200 });
  const b = listener(air, { ppm: -100 });
  await air.run(0.1);
  /** How much later than `a` played it, on each one's counter, `b` hears a click. */
  const offset = async (id) => {
    const at = play(a.phone, click, 4800, id);
    await air.run(0.6);
    const where = Math.floor(air.heardAt(a.phone, at, b.phone)) - 50;
    return where + loudest(b.heard(where, 100)) - b.phone.start - (at - a.phone.start);
  };
  const offsets = [await offset(1)];
  await air.run(4.1);
  offsets.push(await offset(2));
  // Over 4.7 s the two counters part by 300 ppm: 68 samples.
  const apart = 300e-6 * 4.7 * 48000;
  assert.ok(Math.abs(offsets[0] - offsets[1] - apart) < 3, `${offsets} should be ${apart} apart`);
});

test('a 19 kHz tone survives both resamplings within 1 dB', async () => {
  const air = makeAir({ seed: 4, room: null, noiseDb: QUIET });
  const a = listener(air, { ppm: 87 });
  const b = listener(air, { ppm: -43, delayMs: 217.3 });
  await air.run(0.1);
  const at = play(a.phone, tone(19000, 24000));
  await air.run(1);
  const level = rms(b.heard(air.heardAt(a.phone, at, b.phone) + 2000, 19200));
  const lossDb = 20 * Math.log10(level / (0.5 * Math.SQRT1_2 * 0.1));
  assert.ok(Math.abs(lossDb) < 1, `${lossDb} dB`);
});

test('a sound asked for too late is refused, and a muted or lost one is not heard', async () => {
  const air = makeAir({ seed: 5, room: null, noiseDb: QUIET, loss: 1 });
  const a = listener(air, {});
  const b = listener(air, {});
  await air.run(0.1);
  a.phone.send({ type: 'play', id: 1, at: a.phone.now - 1, samples: tone(18000, 4800) });
  await air.run(0.5);
  assert.deepEqual(a.of('played'), [{ type: 'played', id: 1, late: true }]);
  assert.equal(rms(a.heard(a.phone.start, 24000)), 0);
  const at = play(a.phone, tone(18000, 4800), 4800, 2);
  await air.run(0.5);
  assert.ok(rms(a.heard(at + 7300, 4000)) > 0.05, 'loss does not touch one\'s own speaker');
  assert.equal(rms(b.heard(b.phone.start, 48000)), 0);
  a.phone.mute(true);
  const muted = play(a.phone, tone(18000, 4800), 4800, 3);
  await air.run(0.5);
  assert.equal(rms(a.heard(muted + 7300, 4000)), 0);
});

test('a suspended phone\'s counter stands still and it is told; a skip leaves a gap', async () => {
  const air = makeAir({ seed: 6, room: null });
  const a = listener(air, {});
  await air.run(0.5);
  const before = a.phone.now;
  a.phone.suspend(1000);
  await air.run(1);
  assert.equal(a.phone.now, before);
  await air.run(0.1);
  assert.deepEqual(a.of('skew'), [{ type: 'skew', samples: 48000 }]);
  assert.ok(a.phone.now - before < 4928);
  const then = a.phone.now;
  a.phone.skip(100);
  await air.run(0.2);
  const [gap] = a.of('gap');
  assert.equal(gap.at, then);
  assert.ok(gap.length >= 4672 && gap.length <= 4928);
});

/** Sends one frame from each of the given phones at the same air time and decodes what a third hears. */
async function frames(senders, { room = 'near', gains = [], seed = 7 } = {}) {
  const profile = PROFILES[3];
  const air = makeAir({ seed, room });
  const c = listener(air, { ppm: -30 });
  const phones = Array.from({ length: senders }, (_, i) => listener(air, { ppm: 30, gainDb: gains[i] ?? 0 }));
  await air.run(0.1);
  const bytes = phones.map((_, i) => Uint8Array.from({ length: 7 }, (__, k) => 37 * (i + 1) + k));
  const at = phones.map(({ phone }, i) => play(phone, modulate(bytes[i], profile), 4800, i));
  await air.run(1);
  const finder = new ChirpFinder(profile, 961);
  const from = Math.round(air.heardAt(phones[0].phone, at[0], c.phone)) - 480;
  const signal = c.heard(from, profile.frameLength + 2000);
  const found = finder.find(signal.subarray(0, finder.span));
  const got = bytes.map((b) => Boolean(receive(signal, found, profile, (f) => f.every((v, k) => v === b[k])).accepted));
  return { got, timing: found.strongest - 480 };
}

test('a modulated frame decodes through a room, where it is expected', async () => {
  const { got, timing } = await frames(1);
  assert.deepEqual(got, [true]);
  assert.ok(Math.abs(timing) <= 3, `${timing}`);
});

test('two phones at once collide, unless one is much the louder', async () => {
  assert.deepEqual((await frames(2)).got, [false, false]);
  assert.deepEqual((await frames(2, { gains: [0, -30] })).got, [true, false]);
});

test('the same seed gives the same sound', async () => {
  const run = async () => {
    const air = makeAir({ seed: 8, room: 'room' });
    const a = listener(air, {});
    const b = listener(air, {});
    await air.run(0.1);
    play(a.phone, tone(18000, 4800));
    await air.run(0.4);
    return b.heard(b.phone.start, 19000);
  };
  assert.deepEqual(await run(), await run());
});
