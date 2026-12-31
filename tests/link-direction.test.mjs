// SPDX-License-Identifier: GPL-3.0-or-later
// One direction fails for a while, with real sound in the simulated room: each phone's code alone must say which one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MatchLog } from '../site/src/diag/match-log.js';
import { decodeReport } from '../site/src/diag/report.js';
import { PROFILES } from '../site/src/phy/profiles.js';
import { Station } from '../site/src/session/station.js';
import { makeAir } from '../tools/air.mjs';
import { makeRandom } from '../tools/channel.mjs';

test('a direction that fails for a while shows in the codes of both phones', async () => {
  const air = makeAir({ seed: 8 });
  const devices = [0, 1].map((index) => {
    const phone = air.addPhone({ delayMs: 100 + 60 * index });
    const listeners = {};
    const device = { phone, state: null };
    const log = new MatchLog({ nameOf: () => 'Test', storage: { getItem: () => null, setItem() {} } });
    device.station = new Station({
      random: makeRandom(index + 1),
      emit(message) {
        if (message.type === 'play') return phone.send(message);
        const plain = structuredClone(message);
        if (plain.type === 'state') device.state = plain.state;
        if (plain.type === 'event') log.event(plain);
        if (plain.type === 'want') queueMicrotask(() => device.station.receive({ type: 'net', id: plain.id, phase: 0, bits: 0 }));
        for (const callback of listeners[plain.type] ?? []) callback(plain);
      },
    });
    log.follow({ now: () => phone.now, on: (type, callback) => { (listeners[type] ??= []).push(callback); return () => {}; } });
    device.code = () => decodeReport(log.matches[0].code).values;
    phone.connect(device.station);
    return device;
  });
  const [host, guest] = devices;
  const until = async (seconds, done) => {
    for (let i = 0; i < seconds * 5 && !done(); i++) await air.run(0.2);
    assert.ok(done(), devices.map(({ state }) => state?.phase).join());
  };
  host.station.receive({ type: 'host', gameId: 1, profileId: PROFILES[0].id });
  await until(8, () => host.state?.phase === 'lobby');
  guest.station.receive({ type: 'join' });
  await until(15, () => guest.state?.phase === 'lobby');
  for (const { station } of devices) station.receive({ type: 'ready', ready: true });
  await until(15, () => devices.every(({ state }) => state.phase === 'match'));

  await air.run(8);
  guest.phone.setGain(-90, host.phone); // the host no longer hears the guest, who hears everything
  await air.run(2);
  guest.phone.setGain(0, host.phone);
  await air.run(8);

  const [atHost, atGuest] = devices.map(({ code }) => code());
  assert.ok(atHost.lossPct[1] >= 8 && atHost.missedPct[1] <= 4, JSON.stringify(atHost));
  assert.ok(atGuest.missedPct[0] >= 8 && atGuest.lossPct[0] <= 4, JSON.stringify(atGuest));
  assert.ok(Math.abs(atHost.lossPct[1] - atGuest.missedPct[0]) <= 6, 'both phones tell of the same loss');
  assert.ok(atHost.silenceS >= 2 && atHost.silenceS <= 3.5, `${atHost.silenceS} s`);
  assert.ok(atGuest.silenceOfUsS >= 2 && atGuest.silenceOfUsS <= 4, `${atGuest.silenceOfUsS} s`);
  assert.ok(atGuest.silenceS <= 1);
});
