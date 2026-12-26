// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';

let Processor;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { sent: [], onmessage: null, postMessage: (m) => this.port.sent.push(m) };
  }
};
globalThis.registerProcessor = (name, ctor) => { Processor = ctor; };
globalThis.currentFrame = 0;
await import('../site/src/audio/worklet.js');

/** Runs one render quantum at `frame`; returns the output channel. */
function quantum(node, frame, input, channels = 1) {
  globalThis.currentFrame = frame;
  const out = Array.from({ length: channels }, () => new Float32Array(128));
  assert.equal(node.process([input ? [input] : []], [out]), true);
  return channels === 1 ? out[0] : out;
}
const send = (node, message) => node.port.onmessage({ data: message });
const of = (node, type) => node.port.sent.filter((m) => m.type === type);

test('loopback with a known delay: playback and capture share one counter', () => {
  const node = new Processor();
  const delay = 1000;
  const at = 3001;
  const pulse = Float32Array.from({ length: 300 }, (_, i) => (i + 1) / 400);
  send(node, { type: 'play', id: 7, at, samples: pulse });
  const line = new Float32Array(20000);
  for (let frame = 0; frame < 8192; frame += 128) {
    const out = quantum(node, frame, line.slice(frame, frame + 128));
    line.set(out, frame + delay);
  }
  const captured = new Float32Array(8192);
  let next = 0;
  for (const block of of(node, 'capture')) {
    assert.equal(block.start, next);
    assert.equal(block.samples.length, 1024);
    captured.set(block.samples, block.start);
    next += block.samples.length;
  }
  assert.equal(next, 8192);
  assert.equal(captured.findIndex((v) => v !== 0), at + delay);
  assert.deepEqual(captured.slice(at + delay, at + delay + 300), pulse);
  assert.deepEqual(of(node, 'played'), [{ type: 'played', id: 7, late: false }]);
});

test('a request that is already late plays nothing', () => {
  const node = new Processor();
  quantum(node, 0);
  send(node, { type: 'play', id: 1, at: 127, samples: new Float32Array(4000).fill(0.5) });
  for (let frame = 128; frame < 1280; frame += 128) assert.ok(quantum(node, frame).every((v) => v === 0));
  assert.deepEqual(of(node, 'played'), [{ type: 'played', id: 1, late: true }]);
});

test('playback due exactly at the block being rendered is on time', () => {
  const node = new Processor();
  send(node, { type: 'play', id: 1, at: 128, samples: new Float32Array(4).fill(0.5) });
  quantum(node, 0);
  const out = quantum(node, 128);
  assert.deepEqual([...out.slice(0, 5)], [0.5, 0.5, 0.5, 0.5, 0]);
});

test('a missing input is recorded as silence and the counter stays contiguous', () => {
  const node = new Processor();
  for (let i = 0; i < 16; i++) quantum(node, i * 128, i < 8 ? new Float32Array(128).fill(0.25) : null);
  const blocks = of(node, 'capture');
  assert.deepEqual(blocks.map((b) => b.start), [0, 1024]);
  assert.ok(blocks[0].samples.every((v) => v === 0.25));
  assert.ok(blocks[1].samples.every((v) => v === 0));
});

test('a skipped stretch is reported, and playback stays on the timeline', () => {
  const node = new Processor();
  const ramp = Float32Array.from({ length: 1000 }, (_, i) => i / 2000);
  send(node, { type: 'play', id: 1, at: 0, samples: ramp });
  send(node, { type: 'play', id: 2, at: 300, samples: ramp });
  quantum(node, 0);
  const out = quantum(node, 640); // 512 samples never rendered
  assert.deepEqual(of(node, 'gap'), [{ type: 'gap', at: 128, length: 512 }]);
  // Item 2 missed its start entirely: it must not be played late.
  assert.equal(out[0], ramp[640]);
  assert.equal(of(node, 'played').find((m) => m.id === 2).late, true);
  const partial = of(node, 'capture')[0];
  assert.equal(partial.start, 0);
  assert.equal(partial.samples.length, 128);
});

test('overlapping playback never exceeds full scale, and all output channels match', () => {
  const node = new Processor();
  for (const id of [1, 2]) send(node, { type: 'play', id, at: 0, samples: new Float32Array(128).fill(0.7) });
  const [left, right] = quantum(node, 0, null, 2);
  assert.ok(left.every((v) => v === 1));
  assert.deepEqual(left, right);
});

function fakePort() {
  const port = { sent: [], onmessage: null, postMessage: (m) => port.sent.push(structuredClone(m)) };
  return port;
}

test('a second port gets the same audio, and each playback is answered on the port that asked', () => {
  const node = new Processor();
  const extra = fakePort();
  // As across a real port: a transfer takes the buffer away.
  node.port.postMessage = (m, transfer = []) => node.port.sent.push(structuredClone(m, { transfer }));
  send(node, { type: 'connect', port: extra });
  send(node, { type: 'play', id: 1, at: 128, samples: new Float32Array(4).fill(0.25) });
  extra.onmessage({ data: { type: 'play', id: 1, at: 128, samples: new Float32Array(4).fill(0.25) } });
  extra.onmessage({ data: { type: 'play', id: 2, at: -1, samples: new Float32Array(4) } });
  quantum(node, 0, new Float32Array(128).fill(0.5));
  assert.equal(quantum(node, 128)[0], 0.5); // both are played
  for (let frame = 384; frame < 1536; frame += 128) quantum(node, frame); // 256 to 383 skipped
  assert.deepEqual(of(node, 'played'), [{ type: 'played', id: 1, late: false }]);
  assert.deepEqual(of({ port: extra }, 'played'), [{ type: 'played', id: 2, late: true }, { type: 'played', id: 1, late: false }]);
  const audio = (port) => port.sent.filter((m) => m.type !== 'played');
  assert.deepEqual(audio(extra), audio(node.port));
  assert.deepEqual(audio(extra).map((m) => m.type), ['capture', 'gap', 'capture']);
  assert.equal(audio(extra)[0].samples[0], 0.5);
});
