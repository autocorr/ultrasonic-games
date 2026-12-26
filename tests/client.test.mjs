// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStation } from '../site/src/session/client.js';
import { AudioError } from '../site/src/audio/engine.js';

const tick = () => new Promise(setImmediate);

/** An audio session and a worker that record what is done to them, and a clock in milliseconds. */
function setup({ wires = true, passesPorts = true, starts = true } = {}) {
  const world = { ms: 0, sleptMs: 0, log: [], posted: [], played: [], closed: 0, terminated: 0, counter: 4800 };
  world.context = Object.assign(new EventTarget(), {
    state: 'running', currentTime: 0.1, resume: async () => {},
  });
  world.page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const listeners = new Set();
  world.audio = {
    sampleRate: 48000,
    context: world.context,
    now: () => world.counter,
    onCapture: (f) => { listeners.add(f); return () => listeners.delete(f); },
    onMicrophoneEnd: (f) => { world.endMicrophone = f; },
    connect(port) {
      if (!passesPorts) throw new DOMException('cannot be transferred', 'DataCloneError');
      world.port = port;
    },
    play: async (samples, at) => { world.played.push(at); return { started: false, late: true }; },
    close: async () => { world.closed++; },
  };
  world.worker = {
    postMessage(message) {
      world.posted.push(message);
      if (message.type === 'port' && wires) world.reply({ type: 'wired' });
    },
    terminate() { world.terminated++; },
  };
  world.reply = (data) => queueMicrotask(() => world.worker.onmessage({ data }));
  world.options = {
    page: world.page,
    clock: () => world.ms,
    wallClock: () => world.ms + world.sleptMs,
    openAudio: async () => { world.log.push('audio'); return world.audio; },
    makeWorker: () => { world.log.push('worker'); if (starts) world.reply({ type: 'up' }); return world.worker; },
  };
  /** Lets both clocks run for `ms` and delivers the block that ends now, `lateMs` after it did. */
  world.flow = (ms, lateMs = 0) => {
    world.ms += ms;
    world.context.currentTime += ms / 1000;
    world.counter += ms * 48;
    const block = { start: world.counter - ms * 48, samples: new Float32Array(ms * 48) };
    world.ms += lateMs;
    for (const f of listeners) f(block);
    world.ms -= lateMs;
  };
  world.visibility = (state) => {
    world.page.visibilityState = state;
    world.page.dispatchEvent(new Event('visibilitychange'));
  };
  world.state = async (phase) => { world.reply({ type: 'state', state: { phase } }); await tick(); };
  world.of = (type) => world.posted.filter((m) => m.type === type);
  return world;
}

const open = (world, extra) => openStation({ ...world.options, ...extra });

test('the worker is made and audio opened before anything is awaited, and the port joins them', async () => {
  const world = setup();
  const opening = open(world);
  assert.deepEqual(world.log, ['worker', 'audio']);
  const station = await opening;
  assert.equal(world.of('port').length, 1);
  assert.ok(world.port);
  world.flow(20);
  assert.equal(world.of('capture').length + world.of('relay').length, 0);
  await station.close();
});

for (const [name, options] of [['cannot be passed on', { passesPorts: false }], ['stays silent', { wires: false }]]) {
  test(`when the port ${name}, the page relays audio both ways`, async () => {
    const world = setup(options);
    const station = await open(world);
    assert.equal(world.of('relay').length, 1);
    world.flow(20);
    world.flow(20);
    world.ms += 100;
    world.counter += 4800; // a block was skipped
    world.flow(20);
    assert.deepEqual(world.of('capture').map((m) => m.start), [4800, 5760, 11520]);
    assert.deepEqual(world.of('gap'), [{ type: 'gap', at: 6720, length: 4800 }]);
    world.reply({ type: 'play', id: 3, at: 20000, samples: new Float32Array(4) });
    await tick();
    await tick();
    assert.deepEqual(world.played, [20000]);
    assert.deepEqual(world.of('played'), [{ type: 'played', id: 3, late: true }]);
    await station.close();
  });
}

test('a worker that cannot start is S06, and audio that opens afterwards is closed', async () => {
  const thrown = setup();
  await assert.rejects(open(thrown, { makeWorker: () => { throw new Error('no modules'); } }), { code: 'S06' });
  assert.deepEqual(thrown.log, []);

  const world = setup({ starts: false });
  let arrive;
  const opening = open(world, { openAudio: () => new Promise((resolve) => { arrive = resolve; }) });
  world.worker.onerror({ message: 'import failed' });
  await assert.rejects(opening, (e) => e instanceof AudioError && e.code === 'S06');
  arrive(world.audio);
  await tick();
  assert.equal(world.closed, 1);
  assert.equal(world.terminated, 1);

  const denied = setup();
  await assert.rejects(open(denied, { openAudio: async () => { throw new AudioError('A01', 'no'); } }), { code: 'A01' });
  assert.equal(denied.terminated, 1);
});

test('events and a later worker death reach onEvent; messages reach their listeners', async () => {
  const world = setup();
  const events = [];
  const station = await open(world, { onEvent: (e) => events.push(e.code) });
  const slots = [];
  const off = station.on('slot', (m) => slots.push(m.slot));
  world.reply({ type: 'slot', slot: 1 });
  world.reply({ type: 'event', code: 'L03', detail: '' });
  await tick();
  off();
  world.reply({ type: 'slot', slot: 2 });
  await tick();
  world.worker.onerror({ message: 'out of memory' });
  world.reply({ type: 'crash', detail: 'again' });
  await tick();
  assert.deepEqual(slots, [1]);
  assert.deepEqual(events, ['L03', 'S06']);
  assert.deepEqual([station.state.phase, station.state.ended], ['ended', 'crashed']);
  await station.close();
});

test('a want is answered only if the game can say something', async () => {
  const world = setup();
  const station = await open(world);
  const want = async (id) => { world.reply({ type: 'want', id }); await tick(); };
  await want(1);
  station.readNet = () => { throw new Error('game bug'); };
  const reported = [];
  globalThis.reportError = (error) => reported.push(error.message);
  await want(2);
  delete globalThis.reportError;
  station.readNet = () => ({ phase: 1, bits: 77 });
  await want(3);
  assert.deepEqual(world.of('net'), [{ type: 'net', id: 3, phase: 1, bits: 77 }]);
  assert.deepEqual(reported, ['game bug']);
  await station.close();
});

test('a standstill of the audio clock is sent as skew; a hidden page that kept running is not', async () => {
  const world = setup();
  const station = await open(world);
  for (let i = 0; i < 10; i++) world.flow(20);
  world.visibility('hidden');
  for (let i = 0; i < 100; i++) world.flow(20);
  world.visibility('visible');
  world.flow(20);
  assert.deepEqual(world.of('skew'), []);

  // A call: the context stops, the page is hidden, and 5 s later both come back.
  world.context.state = 'interrupted';
  world.context.dispatchEvent(new Event('statechange'));
  world.visibility('hidden');
  world.ms += 1000;
  world.sleptMs += 4000; // the steady clock stops while the device sleeps
  world.context.state = 'running';
  world.context.dispatchEvent(new Event('statechange'));
  world.visibility('visible');
  world.flow(20);
  world.flow(20);
  assert.deepEqual(world.of('skew'), [{ type: 'skew', samples: 240000 }]);
  await station.close();
});

test('audio that does not come back, or a lost microphone, is told as audio-lost', async (t) => {
  const world = setup();
  const station = await open(world);
  const lost = [];
  station.on('audio-lost', (m) => lost.push(m.detail));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resumed = 0;
  world.context.resume = async () => { resumed++; };
  world.visibility('hidden');
  world.context.state = 'suspended';
  world.context.dispatchEvent(new Event('statechange'));
  t.mock.timers.tick(10000);
  assert.deepEqual(lost, []); // hidden: nothing to be done yet
  world.visibility('visible');
  assert.equal(resumed, 1);
  t.mock.timers.tick(2000);
  assert.deepEqual(lost, ['audio context stayed suspended']);
  world.endMicrophone();
  assert.deepEqual(lost.slice(1), ['microphone stopped']);
  await station.close();
  assert.equal(world.of('leave').length, 0); // nothing can be sent any more
});

test('close sends leave, waits for the session to end, and is safe twice', async (t) => {
  const world = setup();
  const station = await open(world);
  await world.state('lobby');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = station.close();
  assert.equal(station.close(), closing);
  assert.equal(world.of('leave').length, 1);
  await world.state('lobby');
  assert.equal(world.closed, 0);
  await world.state('ended');
  await closing;
  assert.deepEqual([world.closed, world.terminated], [1, 1]);
});

test('close gives up on LEAVE after 6 s, and does not wait without a session', async (t) => {
  const stuck = setup();
  const a = await open(stuck);
  await stuck.state('match');
  const idle = setup();
  const b = await open(idle);
  await b.close();
  assert.equal(idle.closed, 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = a.close();
  t.mock.timers.tick(5999);
  await tick();
  assert.equal(stuck.closed, 0);
  t.mock.timers.tick(1);
  await closing;
  assert.equal(stuck.closed, 1);
});

test('clipping is left to the station, which knows its own sound', async () => {
  const world = setup();
  const events = [];
  const { openAudio } = world.options;
  let report;
  world.options.openAudio = (options) => { report = options.onEvent; return openAudio(options); };
  const station = await openStation({ ...world.options, onEvent: ({ code }) => events.push(code) });
  report({ code: 'A09', detail: '' });
  report({ code: 'A10', detail: '' });
  world.reply({ type: 'event', code: 'A09', detail: '3 clipped samples' });
  await tick();
  assert.deepEqual(events, ['A10', 'A09']);
  await station.close();
});

test('now() follows the worklet counter smoothly through late blocks and a standstill', async () => {
  const world = setup();
  world.context.currentTime = 0; // the estimate must not depend on it
  const station = await open(world);
  const epoch = world.counter - world.ms * 48;
  let last = 0;
  let worst = 0;
  const check = (truth) => {
    const now = station.now();
    assert.ok(now >= last, 'ran backwards');
    last = now;
    worst = Math.max(worst, Math.abs(now - truth));
  };
  for (let i = 0; i < 200; i++) {
    world.flow(21, i % 7 === 1 ? 0 : (i * 13) % 40); // blocks arrive 0 to 39 ms after they end
    check(world.counter);
    world.ms += 10;
    check(world.counter + 480);
    world.ms -= 10;
  }
  assert.ok(worst < 0.03 * 48000, `${worst} samples off`);

  world.ms += 4000; // the audio clock stands still
  assert.ok(station.now() - world.counter <= 0.1 * 48000 + 1);
  for (let i = 0; i < 10; i++) world.flow(21);
  assert.ok(Math.abs(station.now() - world.counter) < 480, `${station.now() - world.counter}`);
  assert.ok(world.counter - world.ms * 48 < epoch); // it really did stand still
  await station.close();
});
