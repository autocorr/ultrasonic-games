// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCK_GAP, LinkListener, describeLink, linkEvents, linkFrame, linkPasses, makePlan, readLinkFrame, renderBlock,
} from '../site/src/diag/link.js';
import { PROFILES, TEST_BAND_PROFILES } from '../site/src/phy/profiles.js';
import { ROOMS, gaussian, makeRandom, throughRoom } from '../tools/channel.mjs';

// ---- The plan and its frames -----------------------------------------------------

test('a run goes up in level, with every profile at each', () => {
  const { blocks, length, mask } = makePlan({ profileIds: [2, 0], senderPath: 3 });
  assert.deepEqual(blocks.slice(0, 3).map((b) => [b.profile.name, b.levelDb]), [['N', -24], ['W', -24], ['N', -18]]);
  assert.equal(blocks.length, 10);
  assert.equal(blocks[1].offset, 64 * 10112 + BLOCK_GAP);
  assert.equal(length, 5 * (64 * (10112 + 9984) + 2 * BLOCK_GAP));
  assert.equal(mask, 0b110101);
  assert.throws(() => makePlan({ profileIds: [] }), RangeError);
});

test('every frame of a run is different and says where it belongs', () => {
  for (const testBand of [false, true]) {
    const plan = makePlan({ profileIds: [0, 1, 2], testBand, senderPath: 1 });
    for (const block of plan.blocks) {
      const seen = new Set();
      for (let n = 0; n < 64; n++) {
        const frame = linkFrame(plan, block, n);
        seen.add(frame.join());
        assert.deepEqual(readLinkFrame(frame, block.profile), { n, levelDb: block.levelDb, mask: plan.mask });
        assert.equal(readLinkFrame(frame, (testBand ? PROFILES : TEST_BAND_PROFILES)[0]), null, 'wrong band');
      }
      assert.equal(seen.size, 64);
    }
  }
  const only = makePlan({ profileIds: [0] });
  assert.equal(readLinkFrame(linkFrame(only, only.blocks[0], 5), PROFILES[1]), null, 'a profile that is not in the run');
});

// ---- Listening, with made-up air ----------------------------------------------------

/**
 * Plays a run to a listener. `gain(block)` is the loss on the way; noise is its standard deviation.
 * `skip`: samples the sender's clock loses partway; `drift`: the sender's clock, parts per million fast.
 */
function listen({ profileIds = [0, 1, 2], testBand = false, senderPath = 0, gain = () => 0.1, noise = 0.0005, room = null,
  lead = 70000, startAt = 0, stopAfter = Infinity, drift = 0, skip = null, seed = 1 } = {}) {
  const plan = makePlan({ profileIds, testBand, senderPath });
  const random = makeRandom(seed);
  const results = [];
  const listener = new LinkListener({ onResult: (r) => results.push(r) });
  let position = startAt;
  let sent = 0;
  const push = (sound) => {
    for (let i = 0; i < sound.length && !listener.done; i += 1024) {
      const samples = Float32Array.from(sound.subarray(i, i + 1024), (v) => v + noise * gaussian(random));
      listener.feed({ start: position, samples });
      position += samples.length;
    }
  };
  push(new Float32Array(lead));
  for (const block of plan.blocks) {
    if (listener.done) break;
    let sound = new Float32Array(block.length);
    if (block.index < stopAfter) sound.set(renderBlock(plan, block));
    sent++;
    if (room) sound = Float32Array.from(throughRoom(sound, ROOMS[room], random));
    const g = gain(block);
    if (drift) sound = Float32Array.from({ length: sound.length }, (_, i) => {
      const x = i * (1 + drift / 1e6);
      const k = Math.floor(x);
      return (sound[k] ?? 0) + (x - k) * ((sound[k + 1] ?? 0) - (sound[k] ?? 0));
    });
    if (skip && block.index === skip.block) sound = Float32Array.from([...sound.subarray(0, skip.at), ...sound.subarray(skip.at + skip.length)]);
    push(sound.map((v) => v * g));
  }
  push(new Float32Array(60000));
  return { results, listener, sent, summary: results.map((r) => [r.profile.name, r.levelDb, r.lost]) };
}

test('a good link passes every profile at the quietest level, and the listener then finishes', () => {
  const { results, summary, listener, sent } = listen({ senderPath: 2, gain: () => 0.03 });
  assert.deepEqual(summary, [['N', -24, 0], ['R', -24, 0], ['W', -24, 0]]);
  assert.ok(listener.done);
  assert.ok(sent <= 4);
  for (const r of results) {
    assert.ok(r.passed && !r.missedStart);
    assert.deepEqual([r.senderPath, r.preambles, r.rawBer], [2, 64, 0]);
    // 0.7 * 0.03 at -24 dB against 0.0005 of noise over 24 kHz.
    const expected = 20 * Math.log10((0.021 * 10 ** (-24 / 20)) / 0.0005 / Math.SQRT2) + 10 * Math.log10(24000 / (r.profile.high - r.profile.low));
    assert.ok(Math.abs(r.snrMedianDb - expected) < 1.5, `${r.snrMedianDb} for ${expected}`);
    assert.ok(r.snrP10Db <= r.snrMedianDb);
  }
});

test('a weak link passes at the first level that is loud enough, not before', () => {
  const { results, summary } = listen({ profileIds: [0], gain: () => 0.004 });
  assert.equal(summary.length, 1);
  assert.equal(summary[0][1], -18);
  assert.ok(results[0].passed && !results[0].missedStart);
});

test('too weak at every level: the 0 dB block is reported, with P03', () => {
  const { results, listener } = listen({ profileIds: [0], gain: () => 0.00026 });
  assert.ok(listener.done);
  assert.deepEqual([results.length, results[0].levelDb, results[0].passed], [1, 0, false]);
  assert.ok(results[0].lost > 3 && results[0].lost < 64, `${results[0].lost}`);
  assert.ok(results[0].snrMedianDb > -4 && results[0].snrMedianDb < 2, `${results[0].snrMedianDb}`);
  assert.deepEqual(linkEvents(results[0]).map((e) => e.code), ['P03']);
});

test('losses before the first readable frame of a block count', () => {
  // Nothing gets through for the first 20 frames of the block.
  const plan = makePlan({ profileIds: [0] });
  const sound = renderBlock(plan, plan.blocks[0]);
  sound.fill(0, 0, 20 * 10112);
  const random = makeRandom(3);
  const results = [];
  const listener = new LinkListener({ onResult: (r) => results.push(r) });
  const all = new Float32Array(50000 + 2 * plan.length);
  all.set(sound, 50000);
  for (let i = 0; i < all.length && !listener.done; i += 1024) {
    listener.feed({ start: i, samples: Float32Array.from(all.subarray(i, i + 1024), (v) => v * 0.1 + 0.0005 * gaussian(random)) });
  }
  assert.ok(listener.done, 'ends once the sender is clearly gone');
  assert.deepEqual([results.length, results[0].levelDb, results[0].lost, results[0].passed], [1, -24, 20, false]);
  assert.match(describeLink(results[0]).advice, /sender stopped/);
  assert.deepEqual(linkEvents(results[0]), [], 'not a fault: louder levels were never sent');
});

test('listening from the middle of a block measures the next one and says that a level was missed', () => {
  const { summary, results } = listen({ profileIds: [0], lead: 3000, startAt: 987654321 });
  assert.equal(summary[0][1], -24, 'a run that begins just after listening does is complete');
  assert.equal(results[0].missedStart, false);
  const plan = makePlan({ profileIds: [0] });
  const late = [];
  const listener = new LinkListener({ onResult: (r) => late.push(r) });
  const random = makeRandom(4);
  let at = 5000;
  for (const block of plan.blocks.slice(0, 3)) {
    const sound = new Float32Array(block.length);
    sound.set(renderBlock(plan, block));
    for (let i = block.index ? 0 : 200000; i < sound.length && !listener.done; i += 1024) {
      const samples = Float32Array.from(sound.subarray(i, i + 1024), (v) => v * 0.1 + 0.0005 * gaussian(random));
      listener.feed({ start: at, samples });
      at += samples.length;
    }
  }
  assert.deepEqual(late.map((r) => [r.levelDb, r.lost, r.missedStart]), [[-18, 0, true]]);
  assert.match(describeLink(late[0]).advice, /missed/);
});

test('different clocks, room echo and skipped audio do not lose the sender', () => {
  assert.deepEqual(listen({ drift: 200, room: 'near' }).results.map((r) => r.passed), [true, true, true]);
  const { results } = listen({ profileIds: [0], skip: { block: 0, at: 30 * 10112 + 300, length: 2048 } });
  assert.ok(results[0].lost <= 5, `${results[0].lost}`); // the damaged frame, and those until the search widens
});

test('the test band is recognised without being told', () => {
  const { results, summary } = listen({ testBand: true });
  assert.deepEqual(summary, [['N', -24, 0], ['R', -24, 0], ['W', -24, 0]]);
  assert.ok(results.every((r) => r.profile.testBand));
});

test('one profile that never gets through does not hold up or spoil the others', () => {
  const { summary } = listen({ gain: (b) => (b.profile.name === 'W' ? 0 : 0.1) });
  assert.deepEqual(summary.slice(0, 2), [['N', -24, 0], ['R', -24, 0]]);
  assert.deepEqual(summary[2], ['W', -24, 64]);
});

test('noise alone is never taken for a sender', () => {
  const random = makeRandom(5);
  const listener = new LinkListener({ onResult: () => assert.fail('a result from noise') });
  for (let i = 0; i < 1500; i++) listener.feed({ start: 1024 * i, samples: Float32Array.from({ length: 1024 }, () => 0.1 * gaussian(random)) });
  assert.equal(listener.locked, false);
  assert.equal(listener.strayPreambles, 0);
});

test('pass mark and advice', () => {
  assert.ok(linkPasses({ lost: 3 }) && !linkPasses({ lost: 4 })); // 5% of 64 is 3.2
  const failed = { profile: PROFILES[1], levelDb: 0, lost: 20, passed: false, snrMedianDb: 20, snrP10Db: -3, preambles: 60,
    delaySpreadMs: 12, rawBer: 0.1, missedStart: false };
  assert.match(describeLink(failed).advice, /echo/);
  assert.deepEqual(linkEvents(failed).map((e) => e.code), ['P02']);
  assert.match(describeLink({ ...failed, snrMedianDb: 5 }).advice, /closer/);
  assert.match(describeLink(failed).reading, /worst tenth of frames 0 dB or below/);
});
