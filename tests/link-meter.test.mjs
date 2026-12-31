// SPDX-License-Identifier: GPL-3.0-or-later
// Losses in both directions, the log of matches and its codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkMeter, adviseLink, linkBars } from '../site/src/diag/link-meter.js';
import { MatchLog, matchLines, storedMatches } from '../site/src/diag/match-log.js';
import { decodeReport } from '../site/src/diag/report.js';
import { unheardEntry } from '../site/src/diag/slot-view.js';

const RATE = 48000;
const at = (seconds) => Math.round(seconds * RATE);

function fakeStorage(start = {}) {
  const items = { ...start };
  return { items, getItem: (key) => items[key] ?? null, setItem: (key, value) => { items[key] = value; } };
}

function fakeStation() {
  const listeners = {};
  return {
    time: 0,
    now() { return this.time; },
    on(type, callback) {
      (listeners[type] ??= new Set()).add(callback);
      return () => listeners[type].delete(callback);
    },
    emit(type, message = {}, seconds = null) {
      if (seconds !== null) this.time = at(seconds);
      listeners[type]?.forEach((callback) => callback({ type, ...message }));
    },
  };
}

const slot = (player, heard = true) => ({ layout: 'match', player, sent: false, late: false, heard, preamble: heard, snrDb: heard ? 12.5 : null, offset: null });
const MATCH = { matchNumber: 7, gameId: 1, roster: [0, 1], self: 0, startAt: 0 };
const state = (extra) => ({ state: { profile: 'E', levelDb: -12, matchNumber: 7, self: 0, phase: 'match', result: null, ended: null, ...extra } });

/** A cycle each second; `heard` and `heardUs` say what gets through in it. */
function cycles(receive, count, { heard = () => true, heardUs = () => true, from = 1 } = {}) {
  for (let t = from; t < from + count; t++) {
    if (heard(t)) receive('heard', { sender: 1, heardUs: heardUs(t) }, t);
    receive('slot', slot(1, heard(t)), t);
  }
}

function meter() {
  const m = new LinkMeter('E');
  m.receive({ type: 'match', ...MATCH }, 0);
  return [m, (type, message, seconds) => m.receive({ type, ...message }, at(seconds))];
}

test('losses are told apart by direction, with the longest silence in each', () => {
  const [mine, feedMine] = meter();
  cycles(feedMine, 41, { heardUs: (t) => t < 11 || t > 18 });
  const theirs = mine.result(at(41));
  assert.equal(theirs.lossPct[1], 0);
  assert.equal(theirs.missedPct[1], 20);
  assert.equal(theirs.silenceS[1], 1);
  assert.equal(theirs.silenceOfUsS[1], 9);
  assert.match(adviseLink(theirs), /Player 2 often misses this phone/);

  const [other, feedOther] = meter();
  cycles(feedOther, 40, { heard: (t) => t < 11 || t > 18 });
  const ours = other.result(at(40));
  assert.equal(ours.lossPct[1], 20);
  assert.equal(ours.missedPct[1], 0);
  assert.equal(ours.silenceS[1], 9);
  assert.equal(ours.silenceOfUsS[1], 0);
  assert.match(adviseLink(ours), /This phone often misses Player 2/);
  assert.equal(linkBars(ours), 1);
});

test('nothing is known before the first frames, and an old frame format counts for nothing', () => {
  const [m, feed] = meter();
  assert.equal(linkBars(m.result(0)), null);
  assert.match(adviseLink(m.result(0)), /first messages/);
  feed('heard', { sender: 1 }, 1);
  feed('heard', { sender: 5, heardUs: false }, 1);
  assert.deepEqual(m.result(at(1)).missedPct, Array(6).fill(null));
});

test('a player who left is not expected any more; one who fell silent goes on being silent', () => {
  for (const fallen of [false, true]) {
    const [m, feed] = meter();
    cycles(feed, 10);
    cycles(feed, 8, { from: 11, heard: () => false });
    if (fallen) feed('event', { code: 'L03', detail: { player: 1 } }, 18);
    feed('lost', { player: 1 }, 18);
    cycles(feed, 12, { from: 19, heard: () => false });
    const { lossPct, silenceS } = m.result(at(30));
    assert.equal(Math.round(lossPct[1]), 44);
    assert.equal(silenceS[1], fallen ? 20 : 1);
    if (!fallen) continue;
    cycles(feed, 1, { from: 31 });
    assert.equal(Math.round(m.result(at(31)).lossPct[1]), Math.round(800 / 19), 'counted again once heard');
  }
});

function logged(storage = fakeStorage()) {
  const log = new MatchLog({ nameOf: () => 'Quads', storage, clock: () => new Date(2026, 11, 31, 21, 5).getTime() });
  const station = fakeStation();
  const stop = log.follow(station);
  station.emit('state', state({ phase: 'countdown' }), 0);
  station.emit('match', MATCH);
  return { log, station, stop, storage, last: () => decodeReport(log.matches[0].code).values };
}

test('a match gives one code, saved while it runs and closed by its result', () => {
  const { log, station, storage, last } = logged();
  assert.equal(last().ending, 'playing');
  cycles((type, message, t) => station.emit(type, message, t), 40, { heardUs: (t) => t % 4 !== 0 });
  log.event({ code: 'A10', detail: 'x' });
  const kept = decodeReport(storedMatches(storage)[0].code).values;
  assert.ok(kept.ending === 'playing' && kept.seconds >= 25, 'a page that is killed leaves this');
  station.emit('state', state({ phase: 'result', result: { winner: 1, order: [1, 0], final: false } }), 40);
  assert.equal(last().ending, 'playing', 'not final yet');
  station.emit('state', state({ phase: 'result', result: { winner: 1, order: [1, 0], final: true } }), 41);
  station.emit('state', state({ phase: 'ended', ended: 'left' }), 42);
  const end = last();
  assert.deepEqual([end.gameId, end.matchNumber, end.seconds, end.ending, end.profile, end.slot, end.players], [1, 7, 41, 'lost', 'E', 0, 2]);
  assert.deepEqual([end.lossPct[1], end.missedPct[1], end.levelDb, end.snrDb, end.underruns], [0, 26, -12, 12, 1]);
  assert.deepEqual(matchLines(storedMatches(storage)), ['Quads 7  12-31 21:05  A10', log.matches[0].code]);
  assert.equal(log.figures().missedPct[1] > 25, true, 'the figures stay after the match');
});

test('every way a match can break off is named', () => {
  const ends = [
    ['won', (s) => s.emit('state', state({ result: { winner: 0, final: true } }))],
    ['draw', (s) => s.emit('state', state({ result: { winner: 'draw', final: true } }))],
    ['no winner', (s) => s.emit('state', state({ result: { winner: 'none', final: true } }))],
    ['crashed', (s) => s.emit('state', state({ phase: 'ended', ended: 'crashed' }))],
    ['host left', (s) => s.emit('state', state({ phase: 'ended', ended: 'host-lost' }))],
    ['lost touch', (s) => s.emit('state', state({ phase: 'ended', ended: 'lost-touch' }))],
    ['sound lost', (s) => s.emit('audio-lost')],
    ['left', (s, stop) => stop()],
  ];
  for (const [ending, act] of ends) {
    const { station, stop, last } = logged();
    station.time = at(5);
    act(station, stop);
    stop();
    assert.equal(last().ending, ending);
  }
});

test('ten matches are kept, and storage that is blocked or damaged does no harm', () => {
  const storage = fakeStorage();
  for (let i = 0; i < 12; i++) logged(storage).stop();
  assert.equal(storedMatches(storage).length, 10);
  assert.deepEqual(storedMatches(fakeStorage({ 'ultrasonic-games:matches': '{"a":' })), []);
  assert.deepEqual(storedMatches(fakeStorage({ 'ultrasonic-games:matches': '[1,{"name":2}]' })), []);
  const blocked = { getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); } };
  const { stop, log } = logged(blocked);
  stop();
  assert.equal(log.matches.length, 1);
  assert.deepEqual(storedMatches(), [], 'no storage at all');
  log.event({ code: 'nonsense' });
  assert.equal(log.events.summary(), '');
});

test('a player who missed us speaks of the frame a cycle ago, not of the one just sent', () => {
  const entries = [{ slot: 4, mark: 'sent' }, { slot: 5, mark: 'heard' }, { slot: 6, mark: 'sent' }];
  assert.equal(unheardEntry(entries), entries[0]);
  assert.equal(unheardEntry([...entries, { slot: 7, mark: 'heard' }]).slot, 6);
  assert.equal(unheardEntry([]), null);
});
