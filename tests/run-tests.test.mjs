// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioError } from '../site/src/audio/engine.js';
import { EventLog } from '../site/src/diag/events.js';
import { decodeReport } from '../site/src/diag/report.js';
import { ALL_LEVELS, SEARCH_LEVELS } from '../site/src/diag/levels.js';
import {
  TestRunner, describeEnv, describeLoop, loopEvents, loopPasses, searchLevel,
} from '../site/src/diag/run-tests.js';

// ---- Level search, with made-up measurements --------------------------------

const heard = (snr, extra = {}) => ({
  heard: true, delayMs: 100, delayVarMs: 0, snrDb: Array(9).fill(snr), noiseFloorDbfs: -90, clipped: false, ...extra,
});
const unheard = (extra = {}) => ({
  heard: false, delayMs: null, delayVarMs: null, snrDb: Array(9).fill(null), noiseFloorDbfs: -90, clipped: false, ...extra,
});
/** Runs a search over measurements given per level; `tried` lists the levels used. */
async function search(byLevel, levels) {
  const tried = [];
  const found = await searchLevel(async (level) => { tried.push(level); return byLevel(level); }, levels);
  return { ...found, tried, codes: loopEvents(found).map((e) => e.code) };
}

test('levels are the ones the architecture lists', () => {
  assert.deepEqual([...SEARCH_LEVELS], [-24, -18, -12, -6, 0]);
  assert.deepEqual([...ALL_LEVELS], [-30, -27, -24, -21, -18, -15, -12, -9, -6, -3, 0]);
  assert.ok(ALL_LEVELS.every((l) => !Object.is(l, -0)));
});

test('search stops at the first level when that passes', async () => {
  const s = await search(() => heard(20));
  assert.deepEqual([s.tried, s.levelDb, s.reason, s.codes], [[-24], -24, 'pass', []]);
});

test('search rises until it passes, and quiet failures on the way are not faults', async () => {
  const s = await search((level) => (level < -18 ? unheard() : heard(level + 24)));
  assert.deepEqual([s.tried, s.levelDb, s.reason, s.codes], [[-24, -18, -12], -12, 'pass', []]);
  assert.equal(s.result.snrDb[4], 12);
});

test('never passing ends at 0 dB: P03 if weak, A07 if not heard at all', async () => {
  const weak = await search(() => heard(5));
  assert.deepEqual([weak.tried, weak.levelDb, weak.reason, weak.codes], [[...SEARCH_LEVELS], 0, 'last', ['P03']]);
  const deaf = await search(() => unheard());
  assert.deepEqual([deaf.levelDb, deaf.reason, deaf.codes], [0, 'last', ['A07']]);
  const noisy = await search(() => heard(5, { noiseFloorDbfs: -45 }));
  assert.deepEqual(noisy.codes, ['P03', 'P01']);
});

test('clipping stops the search, and too quiet is not claimed', async () => {
  const s = await search((level) => heard(5, { clipped: level === -12 }));
  assert.deepEqual([s.tried, s.reason, s.codes], [[-24, -18, -12, -12], 'clipped', []]);
  const passing = await search(() => heard(20, { clipped: true }));
  assert.equal(passing.reason, 'pass');
});

test('one knock or glitch repeats the level instead of ending the search', async () => {
  let first = true;
  const once = (bad) => (level) => {
    if (level !== -24 || !first) return heard(level + 32);
    first = false;
    return bad;
  };
  const knock = await search(once(unheard({ clipped: true })));
  assert.deepEqual([knock.tried, knock.levelDb, knock.reason], [[-24, -24, -18], -18, 'pass']);
  first = true;
  const jump = await search(once(heard(null, { delayVarMs: 120 })));
  assert.deepEqual([jump.tried, jump.levelDb, jump.reason, jump.codes], [[-24, -24, -18], -18, 'pass', ['A08']]);
});

test('an unconfirmed or jumping delay never passes, and is described as such', async () => {
  const open = await search(() => heard(20, { delayVarMs: null }));
  assert.equal(open.reason, 'last');
  assert.match(describeLoop(open).headline, /not confirmed/);
  const lost = await search(() => heard(null, { delayVarMs: 120 }));
  assert.equal(lost.reason, 'last');
  assert.match(describeLoop(lost).headline, /jumped/);
  assert.deepEqual(lost.codes, ['A08']);
});

test('hearing nothing on path 3 is expected, so it raises no event and asks for nothing', async () => {
  const found = await searchLevel(async () => unheard());
  assert.deepEqual(loopEvents(found, 3), []);
  assert.deepEqual(loopEvents(found, 0).map((e) => e.code), ['A07']);
  assert.match(describeLoop(found, 3).headline, /as expected/);
  assert.equal(describeLoop(found, 3).advice, '');
});

test('one chosen level below 0 dB raises neither A07 nor P03', async () => {
  for (const result of [heard(3), unheard()]) {
    const s = await search(() => result, [-18]);
    assert.deepEqual([s.tried, s.levelDb, s.reason, s.codes], [[-18], -18, 'last', []]);
  }
  assert.deepEqual((await search(() => unheard(), [0])).codes, ['A07']);
});

test('an error during a measurement ends the search with that error', async () => {
  let count = 0;
  const failing = searchLevel(async () => {
    if (++count === 3) throw new AudioError('A05', 'gone');
    return heard(0);
  });
  await assert.rejects(failing, (e) => e.code === 'A05');
  assert.equal(count, 3);
});

test('a delay that moves by more than 4 ms, within a run or between levels, is A08', async () => {
  assert.deepEqual((await search(() => heard(20, { delayVarMs: 5 }))).codes, ['A08']);
  const moving = await search((level) => (level === 0 ? heard(20, { delayMs: 130 }) : heard(5)));
  assert.deepEqual(moving.codes, ['A08']);
  assert.deepEqual((await search((l) => (l === 0 ? heard(20, { delayMs: 103 }) : heard(5)))).codes, []);
});

test('passing needs every tone from 17.5 to 19.5 kHz and no others', () => {
  assert.equal(loopPasses(heard(0, { snrDb: [0, 0, 0, 12, 12, 12, 12, 12, 0] })), true);
  for (let i = 3; i <= 7; i++) {
    for (const bad of [11.9, null]) {
      const snrDb = Array(9).fill(30);
      snrDb[i] = bad;
      assert.equal(loopPasses(heard(0, { snrDb })), false);
    }
  }
  assert.equal(loopPasses(unheard()), false);
});

test('readings say what was reached, and never round a miss up to a pass', () => {
  const pass = describeLoop({ levelDb: -12, result: heard(20), reason: 'pass' });
  assert.equal(pass.verdict, 'ok');
  assert.equal(pass.headline, 'Pass at −12 dB');
  assert.equal(pass.advice, '');
  const result = heard(0, { snrDb: [30, 30, 30, 20, 14, 11.9, 3, 0, null] });
  const weak = describeLoop({ levelDb: 0, result, reason: 'last' });
  assert.equal(weak.reading, 'Reached 12 dB: 17.5, 18 kHz. Too weak: 18.5 (11 dB), 19 (3 dB), 19.5 (0 dB or below). ' +
    'Delay 100 ms, steady.');
  assert.match(weak.advice, /media volume one step/);
  // Volume is only suggested once the app's own level is at its limit.
  for (const r of [heard(3), unheard()]) {
    assert.doesNotMatch(describeLoop({ levelDb: -6, result: r, reason: 'last' }).advice, /volume/);
  }
  assert.match(describeLoop({ levelDb: 0, result: unheard(), reason: 'last' }).advice, /volume one step/);
  assert.match(describeLoop({ levelDb: 0, result: heard(null), reason: 'last' }).headline, /not measured/i);
});

// ---- The whole runner, with a simulated device ------------------------------

const ENV = {
  os: 'android', engine: 'gecko', version: 150, https: true, mic: true, worklet: true, offline: true,
  audioSession: false, setSinkId: false, wakeLock: true, installed: false, ecOff: true, nsOff: true,
  contextRate: 48000, micRate: 48000, baseLatencyMs: 10, outputLatencyMs: 40,
};
const DELAY = 4800;

/** A session whose microphone hears its own playback, faster than real time. */
function fakeSession({
  gain = 0.1, noise = 0.0005, onBlock = () => {}, stallAfter = Infinity, lateTimes = 0, zerosFor = 0,
} = {}) {
  const rate = 48000;
  const listeners = new Set();
  const playing = [];
  let now = 0;
  let seed = 7;
  const session = {
    sampleRate: rate, closed: false, blocks: 0, played: [], asked: [],
    now: () => now,
    onCapture(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    play(samples, at) {
      session.asked.push(at - now);
      if (session.asked.length <= lateTimes) return Promise.resolve({ started: false, late: true });
      session.played.push(samples.reduce((m, v) => Math.max(m, v), 0));
      playing.push({ samples: samples.slice(), at: at + DELAY });
      return Promise.resolve({ started: true, late: false });
    },
    async close() { session.closed = true; },
  };
  const tick = () => {
    if (session.closed) return;
    for (let n = 0; n < 16 && session.blocks < stallAfter; n++) {
      const samples = new Float32Array(1024);
      for (let i = 0; i < 1024; i++) {
        seed = (seed * 48271) % 2147483647;
        samples[i] = noise * (seed / 1073741824 - 1);
        if (now + i < zerosFor) samples[i] = 0;
        for (const p of playing) samples[i] += gain * (p.samples[now + i - p.at] ?? 0);
      }
      const start = now;
      now += 1024;
      session.blocks++;
      for (const cb of [...listeners]) cb({ start, samples });
      onBlock(session.blocks, session);
    }
    setImmediate(tick);
  };
  setImmediate(tick);
  return session;
}

function bench({ open, ...deps } = {}) {
  const sessions = [];
  const out = { sessions, opened: [], results: [], progress: [], taps: [], locks: 0, log: new EventLog() };
  out.runner = new TestRunner({
    openAudio: async ({ path, onEvent }) => {
      out.opened.push(path);
      assert.ok(sessions.every((s) => s.closed), 'the previous session is closed first');
      const session = await open?.({ path, onEvent, attempt: out.opened.length }) ?? fakeSession();
      sessions.push(session);
      return session;
    },
    log: out.log,
    collect: async (session) => (session ? ENV : { ...ENV, ecOff: null, nsOff: null, contextRate: null, micRate: null,
      baseLatencyMs: null, outputLatencyMs: null }),
    keepAwake: async () => { out.locks++; return { release: async () => { out.locks--; } }; },
    askTap: (message, action) => { if (message) out.taps.push(message); out.tap = action; if (message) out.onTap?.(); },
    onResult: (r) => out.results.push(r),
    onProgress: (p) => { out.progress.push(p); },
    stallMs: 5000, // a busy computer must not look like lost audio
    ...deps,
  });
  return out;
}
const shape = (b) => b.results.map((r) => [r.test, r.path, r.event]);
async function assertIdle(b) {
  await new Promise(setImmediate);
  assert.equal(b.runner.busy, false);
  assert.ok(b.sessions.every((s) => s.closed));
  assert.equal(b.locks, 0);
  assert.equal(b.progress.at(-1), null);
}

test('run everything: ENV then LOOP per path, one report each, sessions closed in between', async () => {
  const b = bench();
  const running = b.runner.runAll([0, 3]);
  assert.deepEqual(b.opened, [0], 'opened inside the tap, before anything is awaited');
  assert.equal(b.runner.busy, true);
  assert.equal(await b.runner.runEnv(), false, 'no overlapping run');
  await running;
  assert.deepEqual(shape(b), [['ENV', null, null], ['LOOP', 0, null], ['LOOP', 3, null]]);
  assert.deepEqual(b.opened, [0, 3]);
  const loop = decodeReport(b.results[2].code).values;
  assert.equal(loop.path, 3);
  assert.equal(loop.levelDb, -24);
  assert.equal(loop.delayMs, 100);
  assert.equal(b.results[2].verdict, 'ok');
  assert.equal(b.log.summary(), '');
  await assertIdle(b);
});

test('the reported level is the last one played, and playback gets louder only as far as needed', async () => {
  const b = bench({ open: () => fakeSession({ gain: 0.03, noise: 0.005 }) });
  await b.runner.runLoop(0);
  const { values } = decodeReport(b.results[0].code);
  const played = b.sessions[0].played.map((peak) => Math.round(20 * Math.log10(peak / 0.7)) || 0);
  assert.deepEqual(played, SEARCH_LEVELS.slice(0, played.length));
  assert.ok(played.length > 1 && played.length < 5, `${played}`);
  assert.equal(values.levelDb, played.at(-1));
  assert.equal(b.results[0].verdict, 'ok');
  assert.equal(b.log.summary(), '');
  await assertIdle(b);
});

test('playback that would start late is scheduled again further ahead, then given up as A10', async () => {
  const b = bench({ open: () => fakeSession({ lateTimes: 2 }) });
  await b.runner.runLoop(0);
  const [first, second, third] = b.sessions[0].asked;
  assert.ok(first < second && second < third);
  assert.equal(b.results[0].verdict, 'ok');
  assert.equal(decodeReport(b.results[0].code).values.delayMs, 100);
  const never = bench({ open: () => fakeSession({ lateTimes: Infinity }) });
  await never.runner.runLoop(0);
  assert.deepEqual(shape(never), [['LOOP', 0, 'A10']]);
  await assertIdle(never);
});

test('a page already hidden when audio opens is an interruption', async () => {
  const b = bench({ isHidden: () => true, askTap: null });
  await b.runner.runLoop(0);
  assert.deepEqual(shape(b), [['LOOP', 0, 'A05']]);
  assert.equal(b.sessions[0].played.length, 0);
  await assertIdle(b);
});

test('a microphone that starts with silence does not pass at too low a level', async () => {
  const level = async (zerosFor) => {
    const b = bench({ open: () => fakeSession({ gain: 0.03, noise: 0.005, zerosFor }) });
    await b.runner.runLoop(0);
    return decodeReport(b.results[0].code).values.levelDb;
  };
  assert.equal(await level(0.75 * 48000), await level(0));
});

test('a chosen level is played once', async () => {
  const b = bench();
  await b.runner.runLoop(3, -9);
  assert.equal(b.sessions[0].played.length, 1);
  assert.equal(decodeReport(b.results[0].code).values.levelDb, -9);
  await assertIdle(b);
});

test('nothing heard gives a decodable report and A07', async () => {
  const b = bench({ open: () => fakeSession({ gain: 0 }) });
  await b.runner.runLoop(0);
  const { values } = decodeReport(b.results[0].code);
  assert.equal(values.levelDb, 0);
  assert.deepEqual(values.snrDb, Array(9).fill(null));
  assert.equal(b.log.summary(), 'A07');
  await assertIdle(b);
});

test('stopped midway: no report, no event, everything released', async () => {
  const b = bench({ open: () => fakeSession({ gain: 0, onBlock: (n) => { if (n === 400) b.runner.stop(); } }) });
  await b.runner.runAll([0, 3]);
  assert.deepEqual(shape(b), [['ENV', null, null]]);
  assert.ok(b.sessions[0].played.length >= 1 && b.sessions[0].played.length < 5);
  assert.deepEqual(b.opened, [0]);
  assert.equal(b.log.summary(), '');
  await assertIdle(b);
});

test('a later path that wants a tap gets one and continues', async () => {
  const wants = Object.assign(new AudioError('A05', 'suspended'), { needsTap: true });
  const b = bench({ open: ({ attempt }) => { if (attempt === 2) throw wants; } });
  b.onTap = () => setImmediate(() => {
    const before = b.opened.length;
    b.tap();
    assert.equal(b.opened.length, before + 1, 'opened inside the tap');
  });
  await b.runner.runAll([0, 3]);
  assert.equal(b.taps.length, 1);
  assert.deepEqual(b.opened, [0, 3, 3]);
  assert.deepEqual(shape(b).at(-1), ['LOOP', 3, null]);
  assert.equal(b.log.summary(), '', 'not a fault if the tap helped');
  await assertIdle(b);
});

test('stop while waiting for a tap', async () => {
  const b = bench({ open: () => { throw Object.assign(new AudioError('A05', 'x'), { needsTap: true }); } });
  b.onTap = () => setImmediate(() => b.runner.stop());
  await b.runner.runAll([0]);
  assert.deepEqual(b.results, []);
  await assertIdle(b);
});

test('denied microphone: ENV code still given, one A01, no further prompts', async () => {
  const b = bench({ open: () => { throw new AudioError('A01', 'denied'); } });
  await b.runner.runAll([0, 1, 3]);
  assert.deepEqual(b.opened, [0]);
  assert.deepEqual(shape(b), [['ENV', null, 'A01'], ['LOOP', 0, 'A01']]);
  assert.equal(decodeReport(b.results[0].code).values.contextRate, null);
  assert.equal(b.log.summary(), 'A01');
  await assertIdle(b);
});

test('one failing path does not stop the others', async () => {
  const b = bench({ open: ({ path }) => { if (path === 1) throw new AudioError('A03', 'rate'); } });
  await b.runner.runAll([0, 1, 3]);
  assert.deepEqual(shape(b), [['ENV', null, null], ['LOOP', 0, null], ['LOOP', 1, 'A03'], ['LOOP', 3, null]]);
  await assertIdle(b);
});

test('hidden page mid-test: asks for a tap, then repeats only what is missing', async () => {
  let once = true;
  const b = bench({ open: () => fakeSession({
    onBlock: (n) => { if (n === 150 && once) { once = false; b.runner.interrupt('the page was hidden'); } },
  }) });
  b.onTap = () => setImmediate(() => b.tap());
  await b.runner.runAll([0]);
  assert.deepEqual(shape(b), [['ENV', null, null], ['LOOP', 0, null]]);
  assert.equal(b.log.summary(), 'A05');
  await assertIdle(b);
});

test('interrupted twice, or without a way to ask: A05 is shown', async () => {
  const cut = ({ onEvent }) => fakeSession({ onBlock: (n) => { if (n === 150) onEvent({ code: 'A05', detail: 'call' }); } });
  const b = bench({ open: cut });
  b.onTap = () => setImmediate(() => b.tap());
  await b.runner.runLoop(0);
  assert.deepEqual(shape(b), [['LOOP', 0, 'A05']]);
  assert.equal(b.log.summary(), 'A05x2');
  await assertIdle(b);
});

test('audio that stops flowing ends in A05, not a hang', async () => {
  const b = bench({ open: () => fakeSession({ stallAfter: 100 }), askTap: null, stallMs: 200 });
  await b.runner.runAll([0]);
  assert.deepEqual(shape(b), [['ENV', null, null], ['LOOP', 0, 'A05']]);
  await assertIdle(b);
});

test('recording hands over exactly the time asked for; listening lasts until stopped', async () => {
  const b = bench();
  let got;
  await b.runner.record(0, (samples, rate) => { got = [samples.length, rate]; }, 2);
  assert.deepEqual(got, [96000, 48000]);
  let blocks = 0;
  const l = bench({ onAudio: () => { if (++blocks === 50) l.runner.stop(); } });
  await l.runner.listen(0);
  assert.ok(blocks >= 50);
  assert.deepEqual(l.results, []);
  await assertIdle(l);
});

test('an unexpected error is shown, not swallowed', async () => {
  const b = bench({ collect: async () => { throw new Error('boom'); } });
  await b.runner.runEnv();
  assert.match(b.results[0].reading, /boom/);
  await assertIdle(b);
});

test('ENV reading names what is still on', () => {
  assert.equal(describeEnv(ENV).verdict, 'ok');
  const on = describeEnv({ ...ENV, ecOff: false, nsOff: null });
  assert.equal(on.verdict, 'warn');
  assert.match(on.reading, /Firefox 150 on Android, 48 kHz, echo cancellation still on, noise suppression not reported/);
});

// ---- NET, with a made-up station --------------------------------------------

/**
 * A station that plays a two-device session: it answers `host` or `join` with a lobby, runs a match once
 * everyone is ready, hears the other device, and ends the match 60 s later. Time passes slot by slot.
 */
function fakeStation({ hosting, onEvent, gameId = 15, peerFrom = 1, vanish = false }) {
  const listeners = new Map();
  const slotLength = 17920;
  const self = hosting ? 0 : 1;
  const me = { id: self, self: true, ready: false, lost: false };
  const peer = { id: 1 - self, self: false, ready: hosting, lost: false };
  let now = 0;
  let startAt = null;
  let count = 0;
  let state = { phase: 'idle', profile: 'E', code: null, self: null, gameId, players: [], ended: null, result: null, missing: [] };
  const station = {
    sent: [], wants: [], closed: false, readNet: null,
    now: () => now,
    on(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
      return () => listeners.get(type).delete(callback);
    },
    send(message) {
      station.sent.push(message);
      if (message.type === 'host' || message.type === 'join') {
        setImmediate(() => {
          update({ phase: 'lobby', code: 'ABCD', self, players: hosting ? [me] : [me, peer] });
          if (hosting && count >= 0) setImmediate(() => update({ players: [me, peer] }));
          tick();
        });
      }
      if (message.type === 'ready') {
        me.ready = true;
        peer.ready = true;
        setImmediate(() => update({}));
      }
    },
    async close() { station.closed = true; },
  };
  const emit = (message) => { for (const callback of [...listeners.get(message.type) ?? []]) callback(message); };
  const update = (changes) => {
    state = { ...state, ...changes };
    emit({ type: 'state', state });
  };
  const tick = () => {
    if (station.closed || ++count > 2000) return;
    now += slotLength;
    // A joiner's host starts a few slots after it is ready.
    if (startAt === null && me.ready && peer.ready && count > 4) {
      startAt = now + slotLength;
      emit({ type: 'match', roster: [0, 1], self, startAt, gameId });
      update({ phase: 'countdown', countdown: 3 });
      update({ phase: 'match' });
    }
    const inMatch = startAt !== null && now > startAt && !state.result;
    const player = count % 2;
    const seconds = (now - startAt) / 48000;
    if (inMatch && vanish && seconds > 20) {
      update({ ended: 'host-lost', phase: 'ended' });
    } else if (inMatch) {
      if (player === self) station.wants.push(station.readNet());
      const heard = player !== self && count >= peerFrom;
      if (heard) {
        const lostNow = seconds >= 60;
        emit({ type: 'heard', sender: player, phase: lostNow ? 1 : 0, bits: lostNow ? 600 : Math.floor(seconds * 100) - 40, at: now });
      }
      emit({ type: 'slot', layout: 'match', player, sent: player === self, late: false, heard: heard || player === self,
        preamble: heard, snrDb: heard ? 15 : null, offset: player === self ? 24 : null });
      if (seconds > 62) update({ phase: 'result', result: { winner: 'draw', final: true, order: [0, 1] } });
    } else {
      emit({ type: 'slot', layout: 'lobby', player, sent: player === self, late: false, heard: player !== self,
        preamble: true, snrDb: 15, offset: 0 });
    }
    setImmediate(tick);
  };
  onEvent({ code: 'A08', detail: 'moved while starting' });
  return station;
}

function netBench(options = {}, deps = {}) {
  const b = bench({
    openStation: async ({ path, onEvent }) => {
      b.opened.push(path);
      b.station = fakeStation({ onEvent, ...options });
      return b.station;
    },
    onSlot: (message) => b.slots.push(message),
    askTap: (message, action, label) => {
      if (!message) return;
      b.taps.push(label);
      setImmediate(action);
    },
    ...deps,
  });
  b.slots = [];
  return b;
}

test('NET host: starts when told, measures the match, gives a report and leaves', async () => {
  const b = netBench({ hosting: true });
  const running = b.runner.netHost(0, 3);
  assert.deepEqual(b.opened, [0], 'opened inside the tap');
  await running;
  assert.deepEqual(b.station.sent, [{ type: 'host', gameId: 15, profileId: 3 }, { type: 'ready', ready: true }]);
  assert.deepEqual(b.taps, ['Start with 2 devices']);
  assert.equal(b.results.length, 1);
  const [result] = b.results;
  assert.equal(result.verdict, 'ok', result.reading);
  const read = decodeReport(result.code).values;
  assert.deepEqual([read.players, read.slot, read.profile], [2, 0, 'E']);
  assert.deepEqual(read.lossPct, [null, 0, null, null, null, null]);
  assert.equal(read.recalibrations, 1);
  assert.deepEqual(b.station.wants.at(-1), { phase: 1, bits: 600 });
  assert.equal(b.log.summary(), 'A08');
  assert.ok(b.station.closed);
  assert.equal(b.slots[0], null);
  assert.ok(b.slots.length > 100);
  assert.ok(b.progress.some((p) => p?.message.includes('Code ABCD, 2 devices. 30 s left.')));
  await assertIdle(b);
});

test('NET join: ready at once, and lost frames show in the report', async () => {
  const b = netBench({ hosting: false, peerFrom: 90 });
  await b.runner.netJoin(0);
  assert.deepEqual(b.station.sent, [{ type: 'join' }, { type: 'ready', ready: true }]);
  assert.deepEqual(b.taps, []);
  const read = decodeReport(b.results[0].code).values;
  assert.equal(read.slot, 1);
  assert.ok(read.lossPct[0] > 40 && read.lossPct[0] < 60, `${read.lossPct[0]}`);
  assert.equal(b.results[0].verdict, 'bad');
});

test('NET: a host that goes silent partway gives a report marked as cut short', async () => {
  const b = netBench({ hosting: false, vanish: true });
  await b.runner.netJoin(0);
  assert.equal(b.results[0].headline, 'Cut short');
  assert.ok(decodeReport(b.results[0].code));
  assert.match(b.results[0].reading, /host was not heard/);
  assert.ok(b.station.closed);
});

test('NET join refuses a group that is in a game', async () => {
  const b = netBench({ hosting: false, gameId: 1 });
  await b.runner.netJoin(0);
  assert.deepEqual(b.station.sent, [{ type: 'join' }]);
  assert.deepEqual([b.results[0].headline, b.results[0].code], ['That group is in a game', null]);
  assert.ok(b.station.closed);
  await assertIdle(b);
});

test('NET: stop, a hidden page and a dead worker all close the station', async () => {
  const during = async (act) => {
    let slots = 0;
    const b = netBench({ hosting: false }, { onSlot: () => { if (++slots === 40) act(b); } });
    await b.runner.netJoin(0);
    assert.ok(b.station.closed);
    await assertIdle(b);
    return shape(b);
  };
  assert.deepEqual(await during((b) => b.runner.stop()), []);
  assert.deepEqual(await during((b) => b.runner.interrupt('the page was hidden')), [['NET', 0, 'A05']]);
  let onEvent;
  const b = netBench({ hosting: false }, {
    openStation: async (options) => {
      ({ onEvent } = options);
      b.station = fakeStation({ hosting: false, onEvent });
      return b.station;
    },
    onSlot: (message) => { if (message) onEvent({ code: 'S06', detail: 'died' }); },
  });
  await b.runner.netJoin(0);
  assert.deepEqual(shape(b), [['NET', 0, 'S06']]);
  assert.equal(b.log.summary(), 'A08 S06');
});

test('NET: a station that cannot open is reported', async () => {
  const b = netBench({}, { openStation: async () => { throw new AudioError('S06', 'no worker'); } });
  await b.runner.netJoin(0);
  assert.deepEqual(shape(b), [['NET', 0, 'S06']]);
  await assertIdle(b);
});
