// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_TYPE, OPEN_SESSION, packFrame, unpackFrame } from '../site/src/link/frame.js';
import { crc16, decodeBits, encodeBits, encodeTones } from '../site/src/phy/coding.js';
import { spectrumDb } from '../site/src/diag/spectrum.js';
import { ChirpFinder, demodulate, measure, modulate, receive as receiveFrame } from '../site/src/phy/modem.js';
import { PROFILES, TEST_BAND_PROFILES, toneHz } from '../site/src/phy/profiles.js';
import { ROOMS, addNoise, makeRandom, throughRoom } from '../tools/channel.mjs';

const [N, R, W, E] = PROFILES;
const ALL = [...PROFILES, ...TEST_BAND_PROFILES];
const label = (p) => p.name + (p.testBand ? ' test band' : '');
const randomFrame = (random) => Uint8Array.from({ length: 7 }, () => 256 * random());

test('profiles match the table in the architecture', () => {
  const table = PROFILES.map((p) => [p.name, p.low, p.high, p.tones, p.sets, p.spacing, p.symbolLength, p.symbols, p.bits, p.slotLength]);
  assert.deepEqual(table, [
    ['N', 17500, 19500, 8, 1, 250, 192, 42, 126, 10112],
    ['R', 17500, 19500, 16, 1, 125, 384, 31, 124, 13952],
    ['W', 16500, 19500, 16, 1, 187.5, 256, 31, 124, 9984],
    ['E', 16500, 19500, 32, 2, 93.75, 512, 31, 124, 17920],
  ]);
  assert.deepEqual(TEST_BAND_PROFILES.map((p) => [p.low, p.high]), [[6000, 8000], [6000, 8000], [6000, 9000], [6000, 9000]]);
  assert.equal(toneHz(N, 0), 17625);
  assert.equal(toneHz(N, 7), 19375);
});

// ---- Coding: vectors from outside this code -----------------------------------

test('CRC-16 gives the published check values', () => {
  const digits = new TextEncoder().encode('123456789');
  assert.equal(crc16(digits, 0xffff), 0x29b1); // CRC-16/IBM-3740
  assert.equal(crc16(digits, 0), 0x31c3); // CRC-16/XMODEM
});

test('one set bit gives the two generators, interleaved as specified', () => {
  // Only the first bit is 1, so each output is that generator's digits, newest bit first: 171 and 133 octal.
  const g171 = [1, 1, 1, 1, 0, 0, 1];
  const g133 = [1, 0, 1, 1, 0, 1, 1];
  const frame = Uint8Array.of(0x80, 0, 0, 0, 0, 0, 0);
  for (const p of PROFILES) {
    const expected = new Uint8Array(p.bits);
    for (let t = 0; t < 7; t++) {
      expected[(37 * 2 * t) % p.bits] = g171[t];
      expected[(37 * (2 * t + 1)) % p.bits] = g133[t];
    }
    assert.deepEqual(encodeBits(frame, p), expected, p.name);
  }
});

test('fixed vector: a DIAG frame and its tones', () => {
  const frame = packFrame({ type: 7, sender: 0, cycle: 1, body: 0x12345678 }, OPEN_SESSION);
  assert.equal(Buffer.from(frame).toString('hex'), 'e112345678' + VECTOR.crc);
  for (const p of PROFILES) {
    assert.equal(Array.from(encodeTones(frame, p), (t) => t.toString(32)).join(''), VECTOR[p.name], p.name);
  }
});
// Produced by a separate implementation in Python, which shares no code with this one.
const VECTOR = { crc: '347d', N: '604305673422646475423265676220776054762301', R: 'c66718e845427c7bef84137c2539dff', W: 'c66718e845427c7bef84137c2539dff',
  E: 'odcf2hsh8b85epensvg927ep4b6jqvu' };

test('interleaving uses every position once, and decoding undoes encoding', () => {
  const random = makeRandom(1);
  for (const p of PROFILES) {
    assert.equal(new Set(Array.from({ length: p.bits }, (_, i) => (37 * i) % p.bits)).size, p.bits);
    for (let i = 0; i < 50; i++) {
      const frame = randomFrame(random);
      const soft = Array.from(encodeBits(frame, p), (b) => 1 - 2 * b);
      assert.deepEqual(decodeBits(soft, p), frame);
      // The code's free distance is 10, so any 4 wrong bits are corrected.
      for (let k = 0; k < 4; k++) soft[Math.floor(random() * soft.length)] *= -1;
      assert.deepEqual(decodeBits(soft, p), frame);
    }
  }
});

test('frames pack and unpack, and only the right session can read them', () => {
  const fields = { type: FRAME_TYPE.GAME, sender: 5, cycle: 3, body: 0xfedcba98 };
  const frame = packFrame(fields, 0x1234);
  assert.equal(frame.length, 7);
  assert.deepEqual(unpackFrame(frame, 0x1234), fields);
  assert.equal(unpackFrame(frame, 0x1235), null);
  frame[3] ^= 1;
  assert.equal(unpackFrame(frame, 0x1234), null);
});

// ---- Sound -------------------------------------------------------------------------

test('the sound has the right length and peak, and stays in its band', () => {
  const random = makeRandom(2);
  for (const p of ALL) {
    const sound = modulate(randomFrame(random), p);
    assert.equal(sound.length, p.frameLength);
    const peak = sound.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(peak <= 0.7 && peak > 0.69, `${peak}`);
    const quiet = modulate(randomFrame(random), p, -24).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(Math.abs(quiet - 0.7 * 10 ** (-24 / 20)) < 0.001);
    // Audible leakage below the band would be heard as clicks and buzz.
    for (let from = 0; from + 2048 <= sound.length; from += 512) {
      const { freqs, db } = spectrumDb(sound.subarray(from, from + 2048), 48000, 2048);
      const leak = Math.max(...db.filter((_, i) => freqs[i] < p.low - 2500));
      assert.ok(leak < -50, `${label(p)}: ${leak} dB`);
    }
  }
});

test('the first sample and the edges of every symbol are near zero', () => {
  const sound = modulate(randomFrame(makeRandom(3)), N);
  for (const at of [0, 1023, 1024, 1024 + 191, 1024 + 192, sound.length - 1]) assert.ok(Math.abs(sound[at]) < 0.01, `${at}`);
});

/** One frame through a room, received with the arrival searched for. */
function receive(p, random, { room = 'none', snrDb = 40, speed = 0, levelDb = 0 } = {}) {
  const frame = randomFrame(random);
  const sent = new Float32Array(4000 + p.slotLength + 2000);
  sent.set(modulate(frame, p, levelDb), 4000);
  const heard = addNoise(throughRoom(sent, ROOMS[room], random, { speed }), snrDb, random);
  const finder = new ChirpFinder(p, 961);
  const { at, rho } = finder.find(heard.subarray(3520, 3520 + finder.span));
  const received = demodulate(heard, 3520 + at, p);
  const good = received.frame.every((b, i) => b === frame[i]);
  return { good, rho, error: 3520 + at - 4000, ...measure(heard, 3520 + at, p, received, frame) };
}

test('every profile, also in the test band, gets through a quiet room', () => {
  const random = makeRandom(4);
  for (const p of ALL) {
    for (let i = 0; i < 10; i++) {
      const r = receive(p, random);
      assert.ok(r.good, label(p));
      assert.ok(Math.abs(r.error) <= 1, `${label(p)}: ${r.error} samples off`);
      assert.ok(r.rho > 0.9);
      assert.equal(r.bitErrorRatio, 0);
    }
  }
});

test('one reflection stronger than the direct sound does no harm', () => {
  const random = makeRandom(10);
  for (const p of PROFILES) {
    const finder = new ChirpFinder(p, 961);
    let lost = 0;
    for (let i = 0; i < 20; i++) {
      const frames = [randomFrame(random), randomFrame(random)];
      const sent = new Float32Array(2 * p.slotLength + 2000);
      frames.forEach((f, k) => sent.set(modulate(f, p), k * p.slotLength));
      const heard = addNoise(throughRoom(sent, ROOMS.bounce, random), 20, random);
      const from = p.slotLength - 480;
      const { at, strongest } = finder.find(heard.subarray(from, from + finder.span));
      const { accepted } = receiveFrame(heard, { at: from + at, strongest: from + strongest }, p,
        (frame) => frame.every((b, k) => b === frames[1][k]));
      if (!accepted) lost++;
    }
    assert.ok(lost <= 1, `${p.name}: ${lost} of 20 lost`);
  }
});

test('profile E takes turns with two sets of tones', () => {
  const random = makeRandom(12);
  for (let i = 0; i < 20; i++) encodeTones(randomFrame(random), E).forEach((tone, s) => assert.equal(tone % 2, s % 2));
});

test('profile E gets through echo that defeats the others, as when hand-held over a hard floor', () => {
  const random = makeRandom(13);
  const lost = (p, room, speed) => {
    const finder = new ChirpFinder(p, 961);
    let count = 0;
    for (let i = 0; i < 40; i++) {
      const frame = randomFrame(random);
      const sent = new Float32Array(2 * p.slotLength + 2000);
      sent.set(modulate(randomFrame(random), p));
      sent.set(modulate(frame, p), p.slotLength);
      const heard = addNoise(throughRoom(sent, ROOMS[room], random, { speed }), 14, random);
      const from = p.slotLength - 480;
      const { at, strongest } = finder.find(heard.subarray(from, from + finder.span));
      if (!receiveFrame(heard, { at: from + at, strongest: from + strongest }, p, (f) => f.every((b, k) => b === frame[k])).accepted) count++;
    }
    return count;
  };
  assert.ok(lost(N, 'tile', 0) > 20);
  assert.ok(lost(E, 'tile', 0) <= 2);
  assert.ok(lost(E, 'tile', 0.3) <= 2);
  assert.ok(lost(E, 'table', 0.3) <= 2);
  assert.ok(lost(R, 'table', 0) <= 12, 'without allowing for echo that lingers, R loses about 28% here');
});

test('digital silence gives a frame of nonsense, not NaN', () => {
  for (const p of PROFILES) assert.ok(demodulate(new Float32Array(p.slotLength), 0, p).soft.every(Number.isFinite));
});

test('a steady tone beside the band hardly changes the SNR', () => {
  const random = makeRandom(11);
  const frame = randomFrame(random);
  const signal = new Float32Array(W.slotLength);
  signal.set(modulate(frame, W, -24));
  const clean = addNoise(signal, 34, random);
  const snr = (heard) => measure(heard, 0, W, demodulate(heard, 0, W), frame).snrDb;
  const whistle = clean.map((v, i) => v + 0.03 * Math.sin((2 * Math.PI * 15734 * i) / 48000));
  assert.ok(Math.abs(snr(whistle) - snr(clean)) < 1.5, `${snr(whistle)} against ${snr(clean)}`);
});

test('measured SNR is right with and without echo, and does not count echo as noise', () => {
  const random = makeRandom(5);
  for (const p of PROFILES) {
    const inBand = 10 * Math.log10(2000 / (p.high - p.low));
    for (const [room, slack] of [['none', 1], ['near', 2]]) {
      for (const snrDb of [3, 12]) {
        const mean = Array.from({ length: 12 }, () => receive(p, random, { room, snrDb }).snrDb).reduce((a, b) => a + b) / 12;
        assert.ok(Math.abs(mean - (snrDb + inBand)) < slack, `${p.name} ${room}: ${mean} for ${snrDb + inBand}`);
      }
    }
  }
  assert.ok(receive(N, random, { room: 'room', snrDb: 30 }).snrDb > 18, 'echo does not cap it at the pass mark');
});

test('SNR reads 0 dB or less when there is only noise', () => {
  const random = makeRandom(6);
  for (const p of PROFILES) {
    const heard = addNoise(new Float32Array(p.slotLength), 0, random);
    const received = demodulate(heard, 0, p);
    // Judged against the frame that was sent, as LINK does.
    assert.ok(measure(heard, 0, p, received, randomFrame(random)).snrDb < 0);
  }
});

test('delay spread follows the echo, and Doppler shift is measured', () => {
  const random = makeRandom(7);
  const mean = (values) => values.reduce((a, b) => a + b) / values.length;
  const spread = (room) => mean(Array.from({ length: 12 }, () => receive(R, random, { room }).delaySpreadMs));
  const [none, near, room] = [spread('none'), spread('near'), spread('room')];
  assert.ok(none < 0.2 && near > 1 && near < 5 && room > near + 1.5, `${none} ${near} ${room}`);

  // The whole sound played 0.1% fast: +18.5 Hz at the middle of the band.
  const frame = randomFrame(random);
  const sound = modulate(frame, R);
  const fast = Float32Array.from({ length: R.slotLength }, (_, i) => {
    const x = i * 1.001;
    let v = 0; // band-limited interpolation
    for (let k = Math.floor(x) - 15; k <= Math.floor(x) + 16; k++) {
      const d = x - k;
      const window = 0.5 + 0.5 * Math.cos((Math.PI * d) / 16.5);
      v += (sound[k] ?? 0) * window * (d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d));
    }
    return v;
  });
  const received = demodulate(fast, 0, R);
  assert.deepEqual(received.frame, frame);
  const { freqOffsetHz } = measure(fast, 0, R, received, frame);
  assert.ok(Math.abs(freqOffsetHz - 18.5) < 2.5, `${freqOffsetHz}`);
});

test('noise is not taken for a preamble, and the first arrival wins over a stronger echo', () => {
  const random = makeRandom(8);
  const finder = new ChirpFinder(N, 6145);
  for (let i = 0; i < 40; i++) {
    for (const { rho } of finder.findAll(addNoise(new Float32Array(finder.span), 0, random), 0.4)) assert.ok(rho < 0.55, `${rho}`);
  }
  const sound = modulate(randomFrame(random), N);
  const signal = new Float32Array(finder.span);
  for (let i = 0; i < 1024; i++) {
    signal[2000 + i] += 0.7 * sound[i];
    signal[2150 + i] += sound[i];
  }
  const { at } = finder.find(addNoise(signal, 20, random));
  assert.ok(Math.abs(at - 2000) < 12, `${at}`);
});
