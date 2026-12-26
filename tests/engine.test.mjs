// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { openAudio, AudioError } from '../site/src/audio/engine.js';
import { supportedPaths } from '../site/src/audio/paths.js';

let Processor;
globalThis.AudioWorkletProcessor = class { port = {}; };
globalThis.registerProcessor = (name, ctor) => { Processor = ctor; };
globalThis.currentFrame = 0;
await import('../site/src/audio/worklet.js');

/** Fake browser. The worklet node runs the real processor; output is looped back to input. */
function fakeBrowser(options = {}) {
  const {
    deviceRate = 48000, forcedRate = null, micError = null, sourceError = null,
    settings = { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    audioSession = null, sinks = null, signal = () => 0.01, workletError = null, resume = () => true,
  } = options;
  const log = [];
  const contexts = [];
  const track = { stopped: false, getSettings: () => ({ ...settings }), stop() { this.stopped = true; } };
  const world = { log, contexts, track, element: null, node: null, frame: 0, delay: 512 };

  class Context {
    constructor(init) {
      this.sampleRate = init?.sampleRate ? forcedRate ?? init.sampleRate : deviceRate;
      this.state = 'suspended';
      this.baseLatency = 0.005;
      this.destination = {};
      this.audioWorklet = { addModule: async () => { if (workletError) throw workletError; } };
      log.push(`context ${init?.sampleRate ?? 'default'}`);
      contexts.push(this);
    }
    resume() {
      log.push('resume');
      if (!resume(world)) return new Promise(() => {}); // as iOS does without a tap
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      log.push('close');
      return new Promise((resolve) => setImmediate(() => { this.state = 'closed'; log.push('closed'); resolve(); }));
    }
    createMediaStreamSource() {
      if (sourceError) throw sourceError;
      return { connect() {}, disconnect() {} };
    }
    createMediaStreamDestination() { return { stream: {} }; }
  }

  class Node {
    constructor(context) {
      this.context = context;
      const processor = new Processor();
      const post = (data) => queueMicrotask(() => this.port.onmessage?.({ data }));
      processor.port = { postMessage: post };
      this.processor = processor;
      this.port = { onmessage: null, postMessage: (data) => processor.onMessage(data) };
      this.connected = false;
      world.node = this;
    }
    connect() {
      this.connected = true;
      setImmediate(() => world.render(16));
    }
    disconnect() { this.connected = false; }
  }

  const line = new Map();
  world.render = (quanta) => {
    for (let q = 0; q < quanta && world.node.connected; q++) {
      const input = new Float32Array(128);
      for (let i = 0; i < 128; i++) input[i] = line.get(world.frame + i) ?? signal(world.frame + i);
      const out = new Float32Array(128);
      globalThis.currentFrame = world.frame;
      world.node.processor.process([[input]], [[out]]);
      out.forEach((v, i) => { if (v) line.set(world.frame + i + world.delay, v); });
      world.frame += 128;
    }
    return new Promise((resolve) => setImmediate(resolve));
  };

  class Element {
    constructor() { world.element = this; this.sink = null; this.paused = true; }
    play() { log.push('element play'); this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  if (sinks) {
    Element.prototype.setSinkId = function setSinkId(id) { this.sink = id; return Promise.resolve(); };
  }

  world.globals = {
    isSecureContext: true,
    AudioContext: Context,
    AudioWorkletNode: Node,
    HTMLMediaElement: Element,
    Audio: Element,
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          log.push('getUserMedia');
          world.constraints = constraints.audio;
          if (micError) throw micError;
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
        enumerateDevices: async () => sinks ?? [],
      },
      ...(audioSession ? { audioSession } : {}),
    },
  };
  return world;
}

const named = (name) => Object.assign(new Error(name), { name });
const open = (world, extra) => openAudio({ globals: world.globals, timeoutMs: 500, ...extra });
const rejectsWith = (promise, code) =>
  assert.rejects(promise, (e) => e instanceof AudioError && e.code === code);

test('context is created and resumed synchronously, before anything is awaited', async () => {
  const world = fakeBrowser();
  const opening = open(world);
  assert.deepEqual(world.log, ['context default', 'resume', 'getUserMedia']);
  const session = await opening;
  assert.equal(session.sampleRate, 48000);
  assert.ok(session.now() > 0);
  assert.equal(session.baseLatencyMs, 5);
  assert.equal(session.outputLatencyMs, null);
  assert.deepEqual(world.constraints, { echoCancellation: false, noiseSuppression: false, autoGainControl: false });
  await session.close();
});

test('play and capture round trip; late play is refused; close is clean and idempotent', async () => {
  const world = fakeBrowser({ signal: () => 0 });
  const session = await open(world);
  const blocks = [];
  session.onCapture((b) => blocks.push(b));
  const at = session.now() + 1000;
  const samples = Float32Array.of(0.5, 0.25);
  const played = session.play(samples, at);
  const late = session.play(samples, 3);
  await world.render(64);
  assert.deepEqual(await played, { started: true, late: false });
  assert.deepEqual(await late, { started: false, late: true });
  assert.equal(samples.length, 2); // the caller's buffer is not transferred
  const all = blocks.flatMap((b) => [...b.samples]);
  assert.equal(blocks[0].start + all.indexOf(0.5), at + world.delay);

  const pending = session.play(samples, session.now() + 1e6);
  const closed = assert.rejects(pending, AudioError);
  const first = session.close();
  assert.equal(session.close(), first);
  await first;
  await closed;
  assert.equal(world.track.stopped, true);
  assert.equal(world.contexts[0].state, 'closed');
  await assert.rejects(session.play(samples, 0), AudioError);
});

test('reopens at 48 kHz when the device rate differs', async () => {
  const world = fakeBrowser({ deviceRate: 44100 });
  const session = await open(world);
  assert.deepEqual(world.log.filter((l) => l.startsWith('context')), ['context default', 'context 48000']);
  assert.equal(world.contexts[0].state, 'closed');
  assert.equal(session.sampleRate, 48000);
  await session.close();
});

test('A03 when the rate stays wrong, and when the microphone cannot be connected', async () => {
  const wrong = fakeBrowser({ deviceRate: 44100, forcedRate: 44100 });
  await rejectsWith(open(wrong), 'A03');
  await new Promise(setImmediate);
  assert.ok(wrong.contexts.every((c) => c.state === 'closed'));

  const firefox = fakeBrowser({ sourceError: named('NotSupportedError') });
  await rejectsWith(open(firefox), 'A03');
  assert.equal(firefox.track.stopped, true);
  assert.equal(firefox.contexts[0].state, 'closed');
});

test('failures carry their codes and leave nothing open', async () => {
  for (const [options, code] of [
    [{ micError: named('NotAllowedError') }, 'A01'],
    [{ micError: named('NotFoundError') }, 'A02'],
    [{ workletError: new Error('nope') }, 'S03'],
  ]) {
    const world = fakeBrowser({ audioSession: { type: 'auto' }, ...options });
    await rejectsWith(open(world, { path: 1 }), code);
    assert.equal(world.contexts[0].state, 'closed');
    assert.equal(world.globals.navigator.audioSession.type, 'auto');
  }
  const insecure = fakeBrowser();
  insecure.globals.isSecureContext = false;
  await rejectsWith(open(insecure), 'S01');
  const noMic = fakeBrowser();
  delete noMic.globals.navigator.mediaDevices;
  await rejectsWith(open(noMic), 'S02');
  const old = fakeBrowser();
  delete old.globals.AudioWorkletNode;
  await rejectsWith(open(old), 'S03');
});

test('a worklet that never delivers audio is a failure, not a session', async () => {
  const world = fakeBrowser();
  world.render = () => {};
  await rejectsWith(open(world, { timeoutMs: 30 }), 'A05');
  assert.equal(world.track.stopped, true);
});

test('path 1 sets the audio session type before opening and restores it', async () => {
  const audioSession = { type: 'auto' };
  const world = fakeBrowser({ audioSession });
  const session = await open(world, { path: 1 });
  assert.equal(audioSession.type, 'play-and-record');
  await session.close();
  assert.equal(audioSession.type, 'auto');
});

test('path 2 plays through a media element on the loudspeaker', async () => {
  const sinks = [
    { kind: 'audiooutput', deviceId: 'ear', label: 'Speaker earpiece' },
    { kind: 'audiooutput', deviceId: 'spk', label: 'Speakerphone' },
  ];
  const world = fakeBrowser({ sinks });
  const session = await open(world, { path: 2 });
  assert.equal(world.element.sink, 'spk');
  assert.equal(session.sinkLabel, 'Speakerphone');
  assert.ok(world.log.indexOf('element play') < world.log.indexOf('getUserMedia'));
  await session.close();
  assert.equal(world.element.paused, true);
});

test('path 3 turns echo cancellation on and does not report it; other paths report A04', async () => {
  const events = [];
  const onEvent = (e) => events.push(e.code);
  const settings = { echoCancellation: true };
  const three = fakeBrowser({ settings });
  const a = await open(three, { path: 3, onEvent });
  assert.equal(three.constraints.echoCancellation, true);
  assert.deepEqual(events, []);
  const b = await open(fakeBrowser({ settings }), { onEvent });
  assert.deepEqual(events, ['A04']);
  await a.close();
  await b.close();
});

test('silent microphone, clipping and interruption are reported without flooding', async () => {
  const events = [];
  const onEvent = (e) => events.push(e.code);
  const quiet = fakeBrowser({ signal: () => 0 });
  const a = await open(quiet, { onEvent });
  await quiet.render(1000); // about 2.7 s
  assert.deepEqual(events, ['A06']);
  await a.close();

  events.length = 0;
  const loud = fakeBrowser({ signal: () => 1 });
  const b = await open(loud, { onEvent });
  await loud.render(1000);
  assert.ok(events.every((c) => c === 'A09'));
  assert.ok(events.length >= 2 && events.length <= 3, `${events.length}`);
  events.length = 0;
  loud.contexts[0].state = 'interrupted';
  loud.contexts[0].onstatechange();
  assert.deepEqual(events, ['A05']);
  await b.close();
});

test('optional paths are offered only where supported', () => {
  assert.deepEqual(supportedPaths({ navigator: {} }), [0, 3]);
  const full = fakeBrowser({ audioSession: { type: 'auto' }, sinks: [] });
  assert.deepEqual(supportedPaths(full.globals), [0, 1, 2, 3]);
  assert.deepEqual(supportedPaths(fakeBrowser().globals), [0, 3]);
});

test('a context that starts only once the microphone is open still works', async () => {
  const world = fakeBrowser({ resume: (w) => w.log.filter((l) => l === 'resume').length > 1 });
  const session = await open(world);
  assert.deepEqual(world.log, ['context default', 'resume', 'getUserMedia', 'resume']);
  await session.close();
});

test('a context that never starts fails with A05 and says that a tap may help', async () => {
  const world = fakeBrowser({ resume: () => false });
  await assert.rejects(open(world, { timeoutMs: 30 }), (e) => e.code === 'A05' && e.needsTap === true);
  assert.equal(world.track.stopped, true);
  const denied = fakeBrowser({ micError: named('NotAllowedError') });
  await assert.rejects(open(denied), (e) => e.code === 'A01' && e.needsTap === false);
});

test('an unanswered permission prompt ends in A01, and a late answer does not keep the microphone', async () => {
  const world = fakeBrowser();
  let answer;
  world.globals.navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => { answer = resolve; });
  await rejectsWith(open(world, { permissionMs: 20 }), 'A01');
  assert.equal(world.contexts[0].state, 'closed');
  answer({ getTracks: () => [world.track], getAudioTracks: () => [world.track] });
  await new Promise(setImmediate);
  assert.equal(world.track.stopped, true);
});

test('a worklet file or output selection that never answers is a failure, not a hang', async () => {
  const world = fakeBrowser();
  const { AudioContext } = world.globals;
  world.globals.AudioContext = class extends AudioContext {
    constructor(init) { super(init); this.audioWorklet = { addModule: () => new Promise(() => {}) }; }
  };
  await rejectsWith(open(world, { timeoutMs: 10 }), 'S03');
  const routed = fakeBrowser({ sinks: [] });
  routed.globals.HTMLMediaElement.prototype.setSinkId = () => new Promise(() => {});
  await rejectsWith(open(routed, { path: 2, timeoutMs: 20 }), 'A05');
});

test('closing restores the audio session only after the context has closed', async () => {
  const world = fakeBrowser();
  const { log } = world;
  let type = 'auto';
  world.globals.navigator.audioSession = {
    get type() { return type; },
    set type(value) { type = value; log.push(`type ${value}`); },
  };
  const session = await open(world, { path: 1 });
  await session.close();
  assert.deepEqual(log.slice(-3), ['close', 'closed', 'type auto']);
});

test('a second port reaches the worklet, and the microphone ending is told', async () => {
  const world = fakeBrowser();
  const session = await open(world);
  assert.equal(session.context, world.contexts[0]);
  const heard = [];
  const port = { postMessage: (m) => heard.push(m.type) };
  session.connect(port);
  await world.render(16);
  assert.ok(heard.includes('capture'));
  let ended = 0;
  session.onMicrophoneEnd(() => { ended++; });
  world.track.onended();
  assert.equal(ended, 1);
  await session.close();
});
