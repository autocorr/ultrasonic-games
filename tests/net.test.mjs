// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { NetMeter, describeNet, quantile } from '../site/src/diag/net.js';
import { decodeReport, encodeReport } from '../site/src/diag/report.js';
import { slotMark } from '../site/src/diag/slot-view.js';

const RATE = 48000;
const START = 1_000_000;
const at = (seconds) => START + Math.round(seconds * RATE);

function meter(roster = [0, 1], self = 0) {
  const m = new NetMeter();
  m.receive({ type: 'match', roster, self, startAt: START }, 0);
  return m;
}
const slot = (m, player, t, extra = {}) => m.receive(
  { type: 'slot', layout: 'match', player, sent: false, late: false, heard: true, preamble: true, snrDb: 10, offset: null, ...extra },
  at(t));
/** A frame read by its sender at `read` and by this device at `arrived`, both in match seconds. */
const frame = (m, sender, read, arrived) =>
  m.receive({ type: 'heard', sender, phase: 0, bits: Math.round(read * 100), at: at(arrived) }, at(arrived));
const lost = (m, sender, arrived) => m.receive({ type: 'heard', sender, phase: 1, bits: 600, at: at(arrived) }, at(arrived));
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);

test('quantiles of overlapping even spreads are exact', () => {
  close(quantile([{ from: 1, width: 2 }], 0.5), 2);
  // 1 unit of weight on 0..1 and 3 on 2..5: half of 4 lies a third into the second.
  close(quantile([{ from: 2, width: 3 }, { from: 0, width: 1 }], 0.5), 3);
  close(quantile([{ from: 0, width: 2 }, { from: 1, width: 2 }], 0.5), 1.5);
  close(quantile([{ from: 0, width: 1 }, { from: 5, width: 1 }], 0.5), 1);
  assert.equal(quantile([], 0.5), null);
});

test('latency counts every moment until the next payload arrives, weighted by time', () => {
  const m = meter();
  // A payload a second, each arriving 0.5 s after it was read, is latency evenly from 0.5 to 1.5 s.
  for (let t = 1; t <= 59; t++) frame(m, 1, t, t + 0.5);
  lost(m, 1, 60.5);
  const clean = m.result(at(61));
  close(clean.latencyMedianMs, 1000);
  close(clean.latencyP95Ms, 1450);
});

test('the time a frame is on the air counts: its payload is known only at the end', () => {
  const m = meter();
  // `at` is where the frame began, 0.35 s before it was read here.
  const send = (phase, bits, t) => m.receive({ type: 'heard', sender: 1, phase, bits, at: at(t + 0.15) }, at(t + 0.5));
  for (let t = 1; t <= 59; t++) send(0, 100 * t, t);
  send(1, 600, 60);
  close(m.result(at(61)).latencyMedianMs, 1000);
});

test('a lost frame is waited out: its actions arrive with the next one', () => {
  const m = meter();
  for (let t = 1; t <= 59; t++) if (t % 2 === 0) frame(m, 1, t, t + 0.5);
  lost(m, 1, 60.5);
  // Every other frame lost: evenly from 0.5 to 2.5 s.
  close(m.result(at(61)).latencyMedianMs, 1500);
});

test('the same payload again adds nothing', () => {
  const m = meter();
  for (let t = 1; t <= 59; t++) {
    frame(m, 1, t, t + 0.5);
    frame(m, 1, t, t + 0.9);
  }
  lost(m, 1, 60.5);
  lost(m, 1, 61.5);
  close(m.result(at(62)).latencyMedianMs, 1000);
});

test('loss is per peer over its match slots; own slots give the timing error', () => {
  const m = meter([0, 2, 3], 2);
  for (let i = 0; i < 20; i++) {
    slot(m, 0, i, { heard: i % 4 !== 0, snrDb: i % 4 !== 0 ? 12 : null });
    slot(m, 2, i, { sent: true, heard: false, offset: i === 7 ? -144 : 48 });
    slot(m, 3, i);
  }
  slot(m, 0, 60.5, { heard: false }); // after the test: not expected any more
  slot(m, 3, 5, { layout: 'lobby', heard: false });
  const r = m.result(at(61));
  assert.deepEqual(r.lossPct, [25, null, null, 0, null, null]);
  assert.equal(r.snrDb[0], 12);
  assert.equal(r.txErrorMs, 3);
  assert.deepEqual([r.slot, r.players], [2, 3]);
});

test('a peer that disappears is lost from then on, and its silence counts as waiting', () => {
  const m = meter();
  for (let t = 1; t <= 60; t++) slot(m, 1, t - 0.1, { heard: t <= 30 });
  for (let t = 1; t <= 30; t++) frame(m, 1, t, t + 0.5);
  const r = m.result(at(60));
  assert.equal(r.lossPct[1], 50);
  // Half of the actions took 0.5–1.5 s; the other half have been waiting 0–30 s. At L in between, 30(L − 0.5) + L = 30.
  close(r.latencyMedianMs, 45000 / 31);
  close(r.latencyP95Ms, 27000);
});

test('a late start counts from the first moment of the match', () => {
  const m = new NetMeter();
  slot(m, 0, 1, { heard: false }); // before the match is known: not counted
  m.receive({ type: 'match', roster: [0, 1], self: 1, startAt: START }, at(4));
  slot(m, 0, 4);
  frame(m, 0, 4, 4.5);
  const r = m.result(at(4.5));
  assert.equal(r.lossPct[0], 0);
  // The one payload read at 4 s carries actions from 0 to 4 s (0.5–4.5 s), and 0.5 s are still waiting.
  close(r.latencyMedianMs, 2250);
});

test('two and six devices give a report that decodes', () => {
  for (const players of [2, 6]) {
    const roster = [0, 1, 2, 3, 4, 5].slice(0, players);
    const m = meter(roster, 1);
    m.receive({ type: 'state', state: { profile: 'E' } }, 0);
    m.receive({ type: 'event', code: 'A08' }, 0);
    m.receive({ type: 'event', code: 'A10' }, 0);
    m.receive({ type: 'event', code: 'A10' }, 0);
    for (const id of roster) {
      slot(m, id, 1, { sent: id === 1, offset: id === 1 ? 0 : null });
      if (id !== 1) lost(m, id, 60.4);
    }
    const { roster: _, snrDb, seconds, ...values } = m.result(at(61));
    const read = decodeReport(encodeReport('NET', values)).values;
    assert.equal(read.players, players);
    assert.equal(read.slot, 1);
    assert.equal(read.profile, 'E');
    assert.deepEqual(read.lossPct, [0, null, 0, 0, 0, 0].map((v, i) => (i < players ? v : null)));
    assert.deepEqual([read.recalibrations, read.underruns], [1, 2]);
  }
});

test('the state is the match time in 10 ms, then lost at 60 s for good', () => {
  const m = meter();
  assert.deepEqual(new NetMeter().read(at(5)), { phase: 0, bits: 0 });
  assert.deepEqual(m.read(at(-2)), { phase: 0, bits: 0 });
  assert.deepEqual(m.read(at(12.345)), { phase: 0, bits: 1234 });
  assert.deepEqual(m.read(at(60.2)), { phase: 1, bits: 600 });
  m.receive({ type: 'clock', startAt: START + RATE }, 0);
  assert.deepEqual(m.read(at(60.3)), { phase: 1, bits: 600 });
});

test('Gate 3 verdicts', () => {
  const figures = (extra) => ({
    profile: 'E', slot: 0, roster: [0, 1, 2, 3], players: 4, lossPct: [null, 2, 9.4, 0, null, null],
    snrDb: [null, 9.9, 12, 20, null, null], txErrorMs: 1.2, latencyMedianMs: 900, latencyP95Ms: 1800,
    recalibrations: 0, underruns: 0, seconds: 61, ...extra,
  });
  const pass = describeNet(figures());
  assert.equal(pass.verdict, 'ok');
  assert.equal(pass.advice, '');
  assert.deepEqual(pass.devices[1], { name: 'Device 3', loss: '10%', snr: '12 dB' });
  assert.equal(describeNet(figures({ lossPct: [null, 10, 0, 0, null, null] })).headline, 'Too many frames lost');
  assert.equal(describeNet(figures({ lossPct: [null, 80, 0, 0, null, null] })).verdict, 'bad');
  assert.equal(describeNet(figures({ latencyMedianMs: 1200 })).headline, 'Too slow');
  assert.equal(describeNet(figures({ latencyMedianMs: 1200, players: 6 })).headline, 'Pass');
  assert.equal(describeNet(figures({ seconds: 30 })).headline, 'Cut short');
});

test('slot marks', () => {
  const s = { player: 1, sent: false, late: false, heard: false, preamble: false };
  assert.equal(slotMark(s, 0), 'missed');
  assert.equal(slotMark({ ...s, preamble: true }, 0), 'preamble');
  assert.equal(slotMark({ ...s, preamble: true, heard: true }, 0), 'heard');
  assert.equal(slotMark({ ...s, sent: true, heard: true }, 1), 'sent');
  assert.equal(slotMark({ ...s, late: true }, 1), 'late');
  assert.equal(slotMark(s, 1), null);
  assert.equal(slotMark({ ...s, player: null }, 0), null);
});
