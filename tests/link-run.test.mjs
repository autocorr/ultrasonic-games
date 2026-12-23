// SPDX-License-Identifier: GPL-3.0-or-later
// LINK through the whole runner: two simulated devices in one room.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioError } from '../site/src/audio/engine.js';
import { EventLog } from '../site/src/diag/events.js';
import { decodeReport } from '../site/src/diag/report.js';
import { TestRunner } from '../site/src/diag/run-tests.js';
import { gaussian, makeRandom } from '../tools/channel.mjs';

/** Two devices in one room, their sample counters unrelated. Either hears the other and itself. */
function twoDevices({ gain = 0.1 } = {}) {
  const random = makeRandom(9);
  const make = (offset) => {
    const device = { offset, listeners: new Set(), playing: [], session: null };
    device.open = async ({ path }) => {
      device.session = {
        path, sampleRate: 48000, now: () => time + device.offset,
        onCapture(cb) { device.listeners.add(cb); return () => device.listeners.delete(cb); },
        play: async (samples, at) => {
          if (at < time + device.offset) return { started: false, late: true };
          device.playing.push({ at: at - device.offset, samples: Float32Array.from(samples) });
          return { started: true, late: false };
        },
        close: async () => { device.listeners.clear(); device.playing = []; },
      };
      return device.session;
    };
    return device;
  };
  let time = 0;
  const devices = [make(1000), make(5000000)];
  const tick = () => {
    if (finished) return;
    const sounds = devices.map(({ playing }) => {
      const out = new Float32Array(1024);
      for (const p of playing) for (let i = 0; i < 1024; i++) out[i] += p.samples[time + i - p.at] ?? 0;
      return out;
    });
    const start = time;
    time += 1024;
    devices.forEach((d, i) => {
      d.playing = d.playing.filter((p) => p.at + p.samples.length > time);
      const samples = sounds[1 - i].map((v) => v * gain + 0.0005 * gaussian(random));
      for (const cb of [...d.listeners]) cb({ start: start + d.offset, samples });
    });
    setImmediate(tick);
  };
  let finished = false;
  setImmediate(tick);
  const runners = devices.map((device) => {
    const out = { results: [], progress: [], log: new EventLog() };
    out.runner = new TestRunner({
      openAudio: device.open, log: out.log, collect: async () => ({}), stallMs: 2000, linkWaitS: 20,
      onResult: (r) => out.results.push(r), onProgress: (p) => out.progress.push(p),
    });
    return out;
  });
  return { runners, end: () => { finished = true; } };
}

test('two devices: one sends, the other gives a code for each profile', async () => {
  const { runners: [a, b], end } = twoDevices();
  const listening = b.runner.linkListen(0);
  const sending = a.runner.linkSend(1, { profileIds: [0, 1, 2] });
  await listening;
  a.runner.stop();
  await sending;
  end();
  assert.deepEqual(b.results.map((r) => [r.title, r.path, r.verdict]), [['LINK N', 0, 'ok'], ['LINK R', 0, 'ok'], ['LINK W', 0, 'ok']]);
  for (const { code } of b.results) {
    const { values } = decodeReport(code);
    assert.deepEqual([values.path, values.senderPath, values.levelDb, values.lost, values.rawBerPct], [0, 1, -24, 0, 0]);
  }
  assert.deepEqual(a.results, [], 'stopping the sender is not a result');
  assert.equal(b.log.summary() + a.log.summary(), '');
  assert.ok(b.progress.some((p) => /Receiving R at/.test(p?.message)));
  assert.ok(a.progress.some((p) => /Sending W at/.test(p?.message)));
  assert.equal(b.progress.at(-1), null);
});

test('a sender left alone plays the whole run and says so', async () => {
  const { runners: [a], end } = twoDevices();
  await a.runner.linkSend(0, { profileIds: [2] });
  end();
  assert.deepEqual(a.results.map((r) => [r.title, r.headline]), [['LINK sender', 'All sent']]);
});

test('listening in vain ends by itself, without a code', async () => {
  const { runners: [, b], end } = twoDevices();
  await b.runner.linkListen(0);
  end();
  assert.deepEqual(b.results.map((r) => [r.headline, r.code, r.event]), [['No frames received', null, null]]);
});

test('audio trouble ends LINK with its event', async () => {
  const log = new EventLog();
  const results = [];
  const runner = new TestRunner({ openAudio: async () => { throw new AudioError('A01', 'denied'); }, log, collect: async () => ({}), onResult: (r) => results.push(r) });
  await runner.linkListen(0);
  await runner.linkSend(0, { profileIds: [0] });
  assert.deepEqual(results.map((r) => r.event), ['A01', 'A01']);
  assert.equal(log.summary(), 'A01x2');
});
