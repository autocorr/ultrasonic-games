// SPDX-License-Identifier: GPL-3.0-or-later
// Whole sessions of 2 to 6 phones in made-up air (fake-link.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Air, E, N, party, player } from './fake-link.mjs';
import { makeRandom } from '../tools/channel.mjs';
import { packBody, unpackBody } from '../site/src/link/bodies.js';
import { FRAME_TYPE as TYPE } from '../site/src/link/frame.js';
import { matchSeed } from '../site/src/shared/random.js';

const MS = 48;
const phase = (phone) => phone.state?.phase;
const all = (phones, wanted) => phones.every((phone) => phase(phone) === wanted);
const spread = (values) => Math.max(...values) - Math.min(...values);
const result = (phone) => phone.state.result && { winner: phone.state.result.winner, order: phone.state.result.order };
const self = (phone) => phone.state.self;
const codes = (phone) => phone.messages.filter(({ type }) => type === 'event').map(({ code }) => code);

/** Everyone in the lobby, nobody ready. */
async function lobby(options) {
  const air = await party({ matches: 0, ...options });
  const { phones } = air;
  assert.ok(await air.run(60, () => all(phones, 'lobby') && phones.every(({ state }) => state.players.length === phones.length)), 'all joined');
  return air;
}
const readyAll = (phones) => { for (const { session } of phones) session.ready({ ready: true }); };

/** Everyone in a match, which has run for some seconds. `lostAt`: by phone, in 0.1 s. */
async function inMatch({ lostAt = [], after = 3, ...options }) {
  const air = await lobby(options);
  air.phones.forEach((phone, i) => { phone.brain.lostAt = () => lostAt[i] ?? Infinity; });
  readyAll(air.phones);
  assert.ok(await air.run(60, () => all(air.phones, 'match')), 'the match began');
  await air.run(after);
  return air;
}

/** What must hold for every match, whatever was lost. */
function checkMatches(air, label) {
  const numbers = new Set(air.phones.flatMap(({ matches }) => matches.map(({ matchNumber }) => matchNumber)));
  for (const number of numbers) {
    const views = air.phones.flatMap(({ matches }) => matches.filter(({ matchNumber }) => matchNumber === number));
    assert.equal(new Set(views.map(({ seed, roster, gameId }) => JSON.stringify([seed, roster, gameId]))).size, 1, `${label}: one match`);
    assert.ok(spread(views.map(({ startsAt }) => startsAt)) < 12 * MS, `${label}: one start`);
    assert.equal(new Set(views.map((view) => view.self)).size, views.length, `${label}: different players`);
  }
}

test('2 to 6 phones play and play again: same seed, same start, same result, no collisions', async () => {
  for (const players of [2, 3, 4, 5, 6]) {
    for (const profile of [N, E]) {
      const air = await party({ seed: players, players, matches: 2, profile });
      const { phones } = air;
      for (const { brain, index } of phones) brain.lostAt = () => 100 + ((7 * index) % 6) * 30;
      await air.run(150, () => phones.every(({ matches }) => matches.length === 1) && all(phones, 'match'));
      const { collisions } = air;
      assert.ok(await air.run(200, () => all(phones, 'lobby')), 'back in the lobby');
      const [first] = phones;
      const order = [...phones].sort((a, b) => b.lostAt - a.lostAt).map(self);
      for (const phone of phones) {
        assert.equal(phone.state.result.final, true);
        assert.deepEqual(result(phone), { winner: order[0], order });
        assert.equal(phone.state.code, first.state.code);
        assert.ok(phone.matches[0].heard.length > 10);
      }
      assert.ok(await air.run(200, () => phones.every(({ matches }) => matches.length === 2) && all(phones, 'lobby')), 'played again');
      assert.equal(air.collisions, collisions);
      assert.notEqual(first.matches[0].seed, first.matches[1].seed);
      assert.deepEqual(first.matches[0].roster, [...Array(players).keys()]);
      checkMatches(air, `${players} players`);
      for (const phone of phones) assert.deepEqual(codes(phone), []);
    }
  }
});

test('any single frame may be lost', async () => {
  for (let lost = 0, more = true; more; lost++) {
    const air = await party({ seed: 5, players: 3, matches: 1, longest: 30 });
    let count = 0;
    const which = new Map();
    air.drop = (sound) => {
      if (!which.has(sound)) which.set(sound, count++);
      return which.get(sound) === lost;
    };
    const done = await air.run(120, () => air.phones.every(({ matches }) => matches.length === 1) && all(air.phones, 'lobby'));
    assert.ok(done, `without frame ${lost}: ${air.phones.map(phase)}`);
    checkMatches(air, `without frame ${lost}`);
    assert.equal(new Set(air.phones.map((phone) => JSON.stringify(result(phone)))).size, 1, `without frame ${lost}: one result`);
    more = lost < count;
  }
});

test('sessions hold when 20% of all frames are lost', async () => {
  let differ = 0;
  for (let seed = 1; seed <= 25; seed++) {
    const players = 2 + (seed % 5);
    const air = await party({ seed, players, loss: 0.2, matches: 1 });
    const settled = () => air.phones.every(({ state, matches }) => (matches.length === 1 && state.phase === 'lobby') || state.phase === 'ended');
    assert.ok(await air.run(240, settled), `seed ${seed}: ${air.phones.map(phase)}`);
    checkMatches(air, `seed ${seed}`);
    if (new Set(air.phones.filter((p) => p.matches.length).map((phone) => JSON.stringify(result(phone)))).size > 1) differ++;
  }
  assert.ok(differ <= 1, `${differ} matches ended differently`);
});

test('two phones want the last place: one gets it, the other is told', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const air = await lobby({ seed, players: 5 });
    const late = [air.add(), air.add()];
    for (const { session } of late) session.join();
    assert.ok(await air.run(90, () => late.some((p) => phase(p) === 'lobby') && late.some((p) => phase(p) === 'ended')), `seed ${seed}: ${late.map(phase)}`);
    const refused = late.find((p) => phase(p) === 'ended');
    assert.equal(refused.state.ended, 'full');
    assert.deepEqual(codes(refused), ['L07']);
    await air.run(5);
    assert.equal(air.phones[0].state.players.length, 6);
  }
});

test('a phone missing while arming is named, and the next try works', async () => {
  const air = await lobby({ seed: 3, players: 3 });
  const [host, , missing] = air.phones;
  readyAll(air.phones);
  await air.run(20, () => phase(host) === 'arming');
  air.drop = (sound, phone) => phone === host && sound.phone === missing;
  assert.ok(await air.run(30, () => phase(host) === 'lobby'));
  assert.deepEqual(host.state.missing, [self(missing)]);
  await air.run(3);
  assert.ok(air.phones.every(({ state, matches }) => state.phase === 'lobby' && !matches.length));
  assert.equal(host.state.players[0].ready, false);
  air.drop = () => false;
  await air.run(20, () => phase(missing) === 'joining');
  assert.ok(await air.run(20, () => all(air.phones, 'lobby')), 'the missing one joined again');
  await air.run(3);
  readyAll(air.phones);
  assert.ok(await air.run(30, () => all(air.phones, 'match')));
  checkMatches(air, 'second try');
});

test('a phone that takes back its ready stops the arming', async () => {
  const air = await lobby({ seed: 3, players: 3 });
  const [host, member] = air.phones;
  readyAll(air.phones);
  air.drop = (sound) => sound.type === TYPE.MEMBER && sound.phone === air.phones[2];
  await air.run(20, () => all([host, member], 'arming'));
  member.session.ready({ ready: false });
  assert.ok(await air.run(4, () => phase(host) === 'lobby'));
  assert.deepEqual(host.state.missing, [self(member)]);
});

test('missing the whole countdown: a late start at the right time', async () => {
  for (const players of [2, 3, 4, 5, 6]) {
    const air = await lobby({ seed: players, players });
    const late = air.phones[1];
    air.drop = (sound, phone) => phone === late && sound.type === TYPE.START && unpackBody(TYPE.START, sound.body).countdown < 15;
    readyAll(air.phones);
    assert.ok(await air.run(40, () => all(air.phones, 'match')), `${players} players`);
    assert.deepEqual(codes(late), ['G01']);
    checkMatches(air, `${players} players`);
  }
});

test('a phone that was away from the arming until well into the match joins it at the right time', async () => {
  for (const players of [2, 3, 4, 6]) {
    const air = await lobby({ seed: 30 + players, players });
    const away = air.phones[1];
    readyAll(air.phones);
    await air.run(20, () => phase(away) === 'arming');
    const others = air.phones.filter((phone) => phone !== away);
    assert.ok(await air.run(20, () => others.every(({ state }) => state.players.find(({ id }) => id === self(away)).armed)));
    away.hide();
    assert.ok(await air.run(20, () => all(others, 'match')));
    await air.run(players > 2 ? 4 : 2);
    away.show(150 * MS);
    assert.ok(await air.run(5, () => phase(away) === 'match'), `${players} players`);
    assert.deepEqual(codes(away), ['G01']);
    await air.run(3);
    checkMatches(air, `${players} players`);
  }
});

test('a member whose own slot is too soon after START answers in a free one, so arming takes one cycle', async () => {
  for (const players of [2, 3, 4]) {
    const air = await lobby({ seed: players, players, profile: E });
    readyAll(air.phones);
    assert.ok(await air.run(15, () => phase(air.phones[0]) === 'arming'));
    const { now: began, collisions } = air;
    assert.ok(await air.run(15, () => phase(air.phones[0]) === 'countdown'));
    assert.ok(air.now - began < 1.2 * 6 * E.slotLength, `${players} players: ${((air.now - began) / 6 / E.slotLength).toFixed(1)} cycles`);
    assert.equal(air.collisions, collisions);
  }
});

test('a match clock that contradicts the host is put right', async () => {
  const air = await lobby({ seed: 9, players: 3 });
  const [host, away] = air.phones;
  // While the host has not heard a player in the match, it names its cycle.
  air.drop = (sound, phone) => phone === host && sound.phone === away && sound.type === TYPE.GAME;
  readyAll(air.phones);
  assert.ok(await air.run(20, () => all(air.phones, 'match')));
  away.hide();
  await air.run(1);
  away.show(4 * 3 * N.slotLength); // four cycles wrong: GAME frames alone look the same
  await air.run(4);
  checkMatches(air, 'corrected');
  assert.ok(spread(air.phones.map((phone) => phone.startsAt())) < 12 * MS);
});

test('a player who falls silent is lost, and returns if the result is still open', async () => {
  const air = await inMatch({ seed: 2, players: 3 });
  const [host, other, gone] = air.phones;
  const clock = () => gone.startsAt();
  const before = clock();
  gone.hide();
  await air.run(12);
  for (const phone of [host, other]) {
    assert.deepEqual(phone.matches[0].lost, [self(gone)]);
    assert.deepEqual(codes(phone), ['L03']);
    assert.equal(phone.state.players.find(({ id }) => id === self(gone)).lost, true);
    assert.equal(phone.state.result, null);
  }
  gone.show(700 * MS); // it believes it was away a little longer
  assert.equal(gone.state.unsure, true);
  const heard = host.matches[0].heard.length;
  await air.run(4);
  assert.equal(gone.state.unsure, false);
  assert.ok(Math.abs(clock() - before) < 5 * MS, 'the match clock is right again');
  assert.ok(host.matches[0].heard.slice(heard).some(({ sender }) => sender === self(gone)));
  assert.ok(host.state.players.every(({ lost }) => !lost));
  assert.deepEqual(codes(gone), []);
});

test('two players out of touch: nobody wins, and back in time the match goes on', async () => {
  for (const vanishing of [0, 1]) {
    const air = await inMatch({ seed: 4, players: 2 });
    const gone = air.phones[vanishing];
    const left = air.phones[1 - vanishing];
    gone.hide();
    assert.ok(await air.run(5, () => codes(left).includes('L03')), 'missed');
    assert.equal(left.state.result, null);
    gone.show();
    assert.ok(await air.run(1.2, () => left.state.players.every(({ lost }) => !lost)), 'together again');
    await air.run(5);
    assert.ok(all(air.phones, 'match'));
    gone.off = true;
    assert.ok(await air.run(12, () => ['lobby', 'result'].includes(phase(left))));
    assert.deepEqual([left.state.result.winner, left.state.result.final], ['none', true]);
    if (vanishing === 0) {
      assert.ok(await air.run(40, () => phase(left) === 'ended'));
      assert.equal(left.state.ended, 'host-lost');
    }
  }
});

test('a phone that turns deaf does not win, and does not end the match of the others', async () => {
  for (const which of [0, 2]) {
    const air = await inMatch({ seed: 6 + which, players: 3, lostAt: [Infinity, 300, 400] });
    const deaf = air.phones[which];
    air.drop = (sound, phone) => phone === deaf;
    await air.run(9);
    assert.deepEqual([phase(deaf), deaf.state.result], ['match', null]);
    const hearing = air.phones.filter((phone) => phone !== deaf);
    if (which === 0) {
      assert.ok(await air.run(10, () => phase(deaf) === 'ended'));
      assert.equal(deaf.state.ended, 'lost-touch');
      assert.ok(all(hearing, 'match'), 'the others play on');
      const latest = self(air.phones[2]);
      assert.ok(await air.run(60, () => all(hearing, 'ended')));
      for (const phone of hearing) assert.deepEqual([phone.state.result.winner, phone.state.ended], [latest, 'host-left']);
    } else {
      assert.ok(await air.run(12, () => deaf.state.result));
      assert.equal(deaf.state.result.winner, 'none');
      assert.ok(all(hearing, 'match'), 'the others play on');
    }
  }
});

test('all lost: the latest wins, equal times are a draw, also when told apart only by others', async () => {
  const cases = [
    [[60, 62, 61], (ids) => ids[1]], // within one cycle
    [[62, 62, 40], () => 'draw'],
    [[50, 90, 51], (ids) => ids[1]],
  ];
  for (const [lostAt, winner] of cases) {
    const air = await inMatch({ seed: 8, players: 3, lostAt });
    assert.ok(await air.run(30, () => all(air.phones, 'lobby')));
    for (const phone of air.phones) assert.equal(result(phone).winner, winner(air.phones.map(self)));
    await air.run(5);
    for (const phone of air.phones) assert.deepEqual(codes(phone), []);
  }
});

test('different results are reported once', async () => {
  const air = await inMatch({ seed: 9, players: 3, lostAt: [50, 60, 30] });
  const [host, , wrong] = air.phones;
  // It never hears that the host has lost.
  air.drop = (sound, phone) => phone === wrong && sound.phone === host && sound.type === TYPE.GAME && unpackBody(TYPE.GAME, sound.body).phase === 1;
  assert.ok(await air.run(40, () => all(air.phones, 'lobby')));
  await air.run(20);
  assert.notDeepEqual(result(host), result(wrong));
  assert.ok(codes(host).filter((code) => code === 'G02').length === 1);
});

test('the host leaves: everyone is told, whatever the phase', async () => {
  const phases = {
    lobby: async (options) => lobby(options),
    arming: async (options) => {
      const air = await lobby(options);
      air.drop = (sound) => sound.type === TYPE.MEMBER && sound.phone === air.phones[2];
      readyAll(air.phones);
      await air.run(20, () => phase(air.phones[1]) === 'arming');
      return air;
    },
    countdown: async (options) => {
      const air = await lobby(options);
      readyAll(air.phones);
      await air.run(20, () => all(air.phones, 'countdown'));
      return air;
    },
  };
  for (const [name, reach] of Object.entries(phases)) {
    const air = await reach({ seed: 6, players: 3 });
    const [host, ...others] = air.phones;
    assert.equal(phase(host), name);
    host.session.leave();
    assert.ok(await air.run(8, () => all(air.phones, 'ended')), `${name}: ${air.phones.map(phase)}`);
    assert.deepEqual(air.phones.map(({ state }) => state.ended), ['left', 'host-left', 'host-left']);
    assert.deepEqual(codes(others[0]), [], name);
    // While arming, nobody hears this one: it is told that it is too weak.
    assert.deepEqual(codes(others[1]).filter((code) => name !== 'arming' || code !== 'P03'), [], name);
  }
});

test('the host leaves a match: the others play on, then the session ends', async () => {
  const air = await inMatch({ seed: 6, players: 3, lostAt: [undefined, 120, 150] });
  const [host, ...others] = air.phones;
  host.session.leave();
  await air.run(3);
  assert.equal(host.state.ended, 'left');
  assert.ok(all(others, 'match'));
  for (const phone of others) assert.deepEqual(phone.matches[0].lost, [0]);
  assert.ok(await air.run(30, () => all(others, 'ended')));
  for (const phone of others) {
    assert.equal(phone.state.ended, 'host-left');
    assert.equal(phone.state.result.winner, self(others[1]));
    assert.equal(phone.state.result.final, true);
  }
});

test('the host vanishes: nobody waits for ever', async () => {
  const start = {
    lobby: () => lobby({ seed: 7, players: 3 }),
    match: () => inMatch({ seed: 7, players: 3, lostAt: [undefined, 100, 130] }),
  };
  for (const reach of Object.values(start)) {
    const air = await reach();
    const [host, ...others] = air.phones;
    host.off = true;
    assert.ok(await air.run(60, () => all(others, 'ended')));
    for (const phone of others) assert.equal(phone.state.ended, 'host-lost');
  }
});

test('a member leaves: gone from the lobby, out of a match', async () => {
  const air = await lobby({ seed: 10, players: 4 });
  const [host, one, two, three] = air.phones;
  const others = [host, two, three];
  one.session.leave();
  await air.run(3);
  assert.equal(one.state.ended, 'left');
  for (const phone of others) assert.ok(!phone.state.players.some(({ id }) => id === self(one)));
  readyAll(others);
  assert.ok(await air.run(30, () => all(others, 'match')));
  await air.run(2);
  two.session.leave();
  await air.run(3);
  assert.equal(phase(host), 'match');
  assert.deepEqual(host.matches[0].lost, [self(two)]);
  three.session.leave();
  assert.ok(await air.run(8, () => phase(host) === 'lobby'));
  assert.equal(host.state.result.winner, 0);
  assert.deepEqual(codes(host), []);
  // The place is free again.
  one.session.join();
  assert.ok(await air.run(20, () => phase(one) === 'lobby'));
});

test('a phone that missed the end of the match comes back to the lobby', async () => {
  const air = await inMatch({ seed: 11, players: 4, lostAt: [40, 50, 80] });
  const [host, , , behind] = air.phones;
  let deaf = true;
  await air.run(3.5);
  air.drop = (sound, phone) => phone === behind && deaf;
  assert.ok(await air.run(30, () => phase(host) === 'lobby'));
  assert.equal(phase(behind), 'match');
  await air.run(1.5);
  deaf = false;
  assert.ok(await air.run(5, () => phase(behind) === 'lobby'));
  readyAll(air.phones);
  assert.ok(await air.run(30, () => all(air.phones, 'match')));
});

test('a member away for long is dropped, and joins again by itself in its old place', async () => {
  const air = await lobby({ seed: 12, players: 3 });
  const [host, member] = air.phones;
  const place = self(member);
  member.hide();
  await air.run(14);
  assert.equal(host.state.players.length, 2);
  assert.deepEqual(codes(host), ['L03']);
  member.show();
  assert.ok(await air.run(15, () => phase(member) === 'lobby'));
  assert.equal(self(member), place);
  await air.run(3);
  assert.equal(host.state.players.length, 3);

  // Unheard rather than away: it finds out from the roster.
  air.drop = (sound) => sound.phone === member;
  await air.run(14);
  assert.equal(phase(member), 'joining');
  air.drop = () => false;
  assert.ok(await air.run(15, () => phase(member) === 'lobby'));
});

test('a phone whose place was given away takes another', async () => {
  const air = await lobby({ seed: 13, players: 6 });
  const [host, away] = air.phones;
  const place = self(away);
  away.hide();
  await air.run(14);
  const newcomer = air.add();
  newcomer.session.join();
  assert.ok(await air.run(30, () => phase(newcomer) === 'lobby'));
  assert.equal(self(newcomer), place);
  away.show(null); // it noticed nothing
  air.phones[2].session.leave();
  assert.ok(await air.run(60, () => phase(away) === 'lobby' && self(away) !== place), `${phase(away)} ${self(away)}`);
  await air.run(5);
  assert.equal(new Set(host.state.players.map(({ id }) => id)).size, 6);
});

test('a member that believes it was away for long gets its place back, also in a full session', async () => {
  const air = await lobby({ seed: 27, players: 6 });
  const member = air.phones[2];
  const place = self(member);
  member.hide();
  await air.run(4);
  member.show(12000 * MS);
  assert.equal(phase(member), 'joining');
  assert.ok(await air.run(30, () => phase(member) === 'lobby'), `${phase(member)} ${member.state.ended}`);
  assert.equal(self(member), place);
});

test('the host was away: any frame gives it the grid back, and alone it goes on', async () => {
  const air = await lobby({ seed: 14, players: 2 });
  const [host, member] = air.phones;
  host.hide();
  await air.run(5);
  host.show(-400 * MS);
  assert.equal(host.state.unsure, true);
  assert.ok(await air.run(4, () => !host.state.unsure));
  await air.run(20);
  assert.ok(all(air.phones, 'lobby'));

  host.hide();
  await air.run(30);
  assert.equal(member.state.ended, 'host-lost');
  host.show();
  assert.ok(await air.run(4, () => !host.state.unsure));
  assert.equal(host.state.players.length, 1);
  member.session.join();
  assert.ok(await air.run(20, () => phase(member) === 'lobby'));
});

test('audio that skipped unnoticed: the phone finds the grid again', async () => {
  const air = await inMatch({ seed: 15, players: 3, after: 5 });
  for (const phone of air.phones) {
    const startsAt = phone.startsAt();
    phone.offset += 70 * MS;
    await air.run(9);
    assert.ok(spread(air.phones.map((other) => other.startsAt())) < 5 * MS, `phone ${phone.index}`);
    if (phone.index) assert.ok(Math.abs(phone.startsAt() - startsAt) < 5 * MS);
  }
  assert.ok(all(air.phones, 'match'));
});

test('a host that stalls unnoticed comes back before it counts as lost, also when it is off by whole slots', async () => {
  for (const profile of [N, E]) {
    for (const players of [2, 4, 6]) {
      for (const slots of [0.4, 1, 2]) {
        const air = await inMatch({ seed: 40 + players, players, profile });
        const [host, other] = air.phones;
        const before = other.startsAt();
        host.offset += slots * profile.slotLength;
        await air.run((9 * players * profile.slotLength) / 48000);
        const label = `${profile.name}, ${players} players, ${slots} slots`;
        assert.ok(spread(air.phones.map((phone) => phone.startsAt())) < 5 * MS, label);
        if (players > 2) assert.ok(Math.abs(other.startsAt() - before) < 5 * MS, `${label}: the others stay`);
        for (const phone of air.phones) assert.deepEqual(codes(phone), [], label);
      }
    }
  }
});

test('without the host, the others keep one grid for minutes', async () => {
  const air = await inMatch({ seed: 16, players: 3, ppm: 100 });
  air.phones[0].off = true;
  await air.run(400);
  const [, one, two] = air.phones;
  assert.ok(all([one, two], 'match'));
  assert.ok(spread([one, two].map((phone) => phone.startsAt())) < 5 * MS);
});

test('a host hears another session first, and may join it or go on', async () => {
  const air = await lobby({ seed: 17, players: 2 });
  const [host] = air.phones;
  const third = air.add();
  third.session.host({ gameId: 2, profileId: N.id });
  assert.ok(await air.run(5, () => phase(third) === 'found'));
  assert.deepEqual(codes(third), ['L01']);
  assert.equal(third.state.code, host.state.code);
  third.session.join();
  assert.ok(await air.run(20, () => phase(third) === 'lobby'));
  assert.equal(host.state.players.length, 3);
  assert.equal(third.state.gameId, 1);

  const fourth = air.add();
  fourth.session.host({ gameId: 2, profileId: N.id });
  await air.run(5, () => phase(fourth) === 'found');
  fourth.session.host({ gameId: 2, profileId: N.id, force: true });
  assert.equal(phase(fourth), 'lobby');
  assert.notEqual(fourth.state.code, host.state.code);
  await air.run(30);
  const heard = air.phones.map((phone) => codes(phone).filter((code) => code === 'P04').length);
  assert.equal(Math.max(...heard), 1, 'once for one other session');
});

test('a host finds a group whenever it begins to listen', async () => {
  const air = await lobby({ seed: 18, players: 3 });
  for (let i = 0; i < 12; i++) {
    await air.run(0.37);
    const other = air.add();
    other.session.host({ gameId: 2, profileId: N.id });
    await air.run(5, () => ['found', 'lobby'].includes(phase(other)));
    assert.equal(phase(other), 'found');
    other.off = true;
  }
});

test('joining: refused in a match, given up without an answer, no sound', async () => {
  const air = await inMatch({ seed: 18, players: 2 });
  const lost = await lobby({ seed: 18, players: 1 });
  const joiner = lost.add();
  lost.drop = (sound) => sound.phone === joiner;
  joiner.session.join();
  assert.ok(await lost.run(40, () => phase(joiner) === 'ended'));
  assert.equal(joiner.state.ended, 'timeout');
  assert.deepEqual(codes(joiner), ['L02']);

  const deaf = air.add();
  deaf.deaf = true;
  deaf.session.join();
  await air.run(2);
  assert.equal(deaf.state.ended, 'no-sound');

  const second = await lobby({ seed: 19, players: 2 });
  const late = second.add();
  second.drop = (sound) => sound.phone === late;
  late.session.join();
  await second.run(10, () => phase(late) === 'joining');
  readyAll(second.phones.slice(0, 2));
  assert.ok(await second.run(20, () => phase(late) === 'ended'));
  assert.equal(late.state.ended, 'in-match');
});

test('another version of the protocol is refused', async () => {
  const air = await lobby({ seed: 20, players: 1 });
  const { play } = air;
  air.play = (sound) => {
    if (sound.type === TYPE.BEACON) sound.body = packBody(TYPE.BEACON, { ...unpackBody(TYPE.BEACON, sound.body), version: 2 });
    play.call(air, sound);
  };
  const joiner = air.add();
  joiner.session.join();
  assert.ok(await air.run(10, () => phase(joiner) === 'ended'));
  assert.equal(joiner.state.ended, 'version');
  assert.deepEqual(codes(joiner), ['S05']);
});

test('the host changes the game: ready again, and all play that one', async () => {
  const air = await lobby({ seed: 21, players: 3 });
  const [host, one, two] = air.phones;
  one.session.ready({ ready: true });
  two.session.ready({ ready: true });
  await air.run(3);
  assert.ok(host.state.players.slice(1).every(({ ready }) => ready));
  host.session.game({ gameId: 2 });
  await air.run(3);
  assert.ok(air.phones.every(({ state }) => state.gameId === 2 && state.players.every(({ ready }) => !ready)));
  readyAll(air.phones);
  assert.ok(await air.run(20, () => all(air.phones, 'match')));
  assert.ok(air.phones.every(({ match }) => match.gameId === 2));
  one.session.game({ gameId: 3 });
  assert.equal(one.state.gameId, 2);
});

test('levels settle just above what the weakest listener needs', async () => {
  // Phone 2 is far from both others.
  const gain = (from, to) => (from === 2 || to === 2 ? 22 : 45);
  const air = await lobby({ seed: 22, players: 3, gain });
  await air.run(120);
  for (const { index, state } of air.phones) {
    const weakest = 22 + state.levelDb;
    assert.ok(weakest >= 13 && weakest <= 22, `phone ${index}: ${weakest} dB at the weakest listener`);
    assert.equal(state.tooWeak, false);
  }
  const near = await lobby({ seed: 23, players: 2, gain: () => 45 });
  await near.run(120);
  for (const { state } of near.phones) assert.ok(state.levelDb <= -21, `${state.levelDb} dB`);
  const far = await lobby({ seed: 24, players: 2, gain: () => 10 });
  await far.run(60);
  for (const phone of far.phones) {
    assert.deepEqual([phone.state.levelDb, phone.state.tooWeak], [0, true]);
    assert.deepEqual(codes(phone), ['P03']);
  }
});

test('a match gets louder when a phone moves away', async () => {
  let gain = 40;
  const air = await lobby({ seed: 25, players: 3, gain: (from) => (from ? 40 : gain) });
  await air.run(60);
  const [host, other] = air.phones;
  const before = air.phones.map(({ state }) => state.levelDb);
  readyAll(air.phones);
  await air.run(20, () => all(air.phones, 'match'));
  gain = 23;
  await air.run(8);
  assert.ok(host.state.levelDb > before[0] && host.state.levelDb <= -9, `${host.state.levelDb} dB`);
  assert.equal(other.state.levelDb, before[1]);
  assert.ok(all(air.phones, 'match'));
});

/** Read back from the four letters. */
const sessionIdOf = (messages) => [...messages.find(({ state }) => state?.code).state.code]
  .reduce((id, letter) => id * 16 + 'BCDFGHJKLMNPRSTV'.indexOf(letter), 0);

test('state goes out only when it changed, and slots go out one by one', async () => {
  const air = await party({ seed: 26, players: 3, matches: 1 });
  await air.run(80, () => air.phones.every(({ matches }) => matches.length === 1) && all(air.phones, 'lobby'));
  for (const { messages } of air.phones) {
    const states = messages.filter(({ type }) => type === 'state').map(({ state }) => JSON.stringify(state));
    assert.ok(states.every((state, i) => state !== states[i - 1]));
    const slots = messages.filter(({ type }) => type === 'slot').map(({ slot }) => slot);
    assert.ok(slots.every((slot, i) => !i || slot === slots[i - 1] + 1));
    const [match] = messages.filter(({ type }) => type === 'match');
    assert.equal(match.seed, matchSeed(sessionIdOf(messages), 1));
  }
});

test('no frame, however wrong, breaks a session', async () => {
  const random = makeRandom(99);
  for (let seed = 1; seed <= 12; seed++) {
    const air = await party({ seed, players: 3, matches: 1, longest: 60 });
    const forge = () => {
      for (const { link } of air.phones) {
        if (!link || link.origin === null && random() < 0.5) continue;
        const type = Math.floor(random() * 8);
        const body = Math.floor(random() * 2 ** 32);
        // Half of them claim to be from this very session.
        const own = type === TYPE.BEACON && random() < 0.5 && link.sessionId !== null;
        link.client.onHeard({
          slot: random() < 0.5 || link.origin === null ? null : Math.floor(link.slotAt(link.end)) - 1,
          arrival: link.end - 9000, profile: N, type, sender: Math.floor(random() * 8), cycle: Math.floor(random() * 4),
          body: own ? ((link.sessionId << 16) | (body & 0xffff)) >>> 0 : body, open: type === TYPE.BEACON || type === TYPE.DIAG, snrDb: 60 * random() - 20,
        });
      }
    };
    for (let i = 0; i < 300; i++) {
      await air.run(0.2);
      forge();
    }
    for (const { session } of air.phones) session.leave();
    assert.ok(await air.run(20, () => all(air.phones, 'ended')));
  }
});
