// SPDX-License-Identifier: GPL-3.0-or-later
// Session, link and modem together, behind messages, with real sound in the simulated room.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../site/src/link/link.js';
import { Station } from '../site/src/session/station.js';
import { PROFILES } from '../site/src/phy/profiles.js';
import { makeAir } from '../tools/air.mjs';
import { makeRandom } from '../tools/channel.mjs';

test('two stations meet, play and agree, by sound alone', async () => {
  const air = makeAir({ seed: 4 });
  const devices = [0, 1].map((index) => {
    const phone = air.addPhone({ delayMs: 90 + 100 * index, ppm: 30 * index });
    const device = { state: null, match: null, heard: 0, events: [] };
    const lostAt = 20 + 15 * index;
    device.station = new Station({
      random: makeRandom(index + 1),
      emit(message) {
        if (message.type === 'play') return phone.send(message);
        const plain = structuredClone(message);
        if (plain.type === 'state') device.state = plain.state;
        if (plain.type === 'match') device.match = plain;
        if (plain.type === 'heard') device.heard++;
        if (plain.type === 'event') device.events.push(plain.code);
        if (plain.type === 'want') {
          const lost = (phone.now - device.match.startAt) / 4800 >= lostAt;
          queueMicrotask(() => device.station.receive({ type: 'net', id: plain.id, phase: lost ? 1 : 0, bits: lost ? lostAt : 0 }));
        }
      },
    });
    phone.connect(device.station);
    return device;
  });
  const until = async (seconds, done) => {
    for (let i = 0; i < seconds * 10 && !done(); i++) await air.run(0.1);
    assert.ok(done(), devices.map(({ state }) => state?.phase).join());
  };
  const both = (phase) => () => devices.every(({ state }) => state?.phase === phase);
  const [host, guest] = devices;

  host.station.receive({ type: 'host', gameId: 1, profileId: PROFILES[0].id });
  await until(8, () => host.state?.phase === 'lobby');
  guest.station.receive({ type: 'join' });
  await until(15, () => guest.state?.phase === 'lobby');
  assert.equal(guest.state.code, host.state.code);
  assert.equal(guest.state.profile, 'N');
  for (const { station } of devices) station.receive({ type: 'ready', ready: true });
  await until(15, both('match'));
  await until(15, both('lobby'));
  for (const { state, match, heard, events } of devices) {
    assert.deepEqual(state.result, { winner: 1, order: [1, 0], final: true });
    assert.equal(match.seed, host.match.seed);
    assert.ok(heard >= 5);
    assert.deepEqual(events, []);
  }
  guest.station.receive({ type: 'leave' });
  await until(5, () => guest.state.phase === 'ended');
  await until(2, () => host.state.players.length === 1);
});

test('the station tells gaps that matter from those that do not, and its own clipping from that of others', () => {
  const events = [];
  const calls = [];
  const station = new Station({ random: makeRandom(1), emit: (message) => { if (message.type === 'event') events.push(message.code); } });
  const loud = (start, value = 1) => station.receive({ type: 'capture', start, samples: new Float32Array(1024).fill(value) });
  station.receive({ type: 'gap', at: 0, length: 5000 }); // nothing to lose yet
  loud(0);
  loud(1024);
  loud(50000, 0.5);
  loud(51024, -1);
  assert.deepEqual(events, ['A09', 'A09'], 'once a second at most');

  station.receive({ type: 'host', gameId: 1, profileId: PROFILES[0].id, force: true });
  const { skew, hearsItself } = Link.prototype;
  Link.prototype.skew = (samples) => calls.push(samples);
  Link.prototype.hearsItself = () => true;
  try {
    station.receive({ type: 'gap', at: 100000, length: 128 });
    assert.deepEqual(calls, []);
    station.receive({ type: 'gap', at: 100128, length: 4800 });
    assert.deepEqual(calls, [0], 'the grid stays, but is no longer sure');
    loud(200000);
    assert.equal(events.length, 2, 'its own sound');
  } finally {
    Object.assign(Link.prototype, { skew, hearsItself });
  }
});
