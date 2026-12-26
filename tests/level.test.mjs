// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { Level } from '../site/src/session/level.js';

/** A level that someone answered at the first probe: -15 dB, and in use since slot 0. */
function answered(profile = 'N') {
  const level = new Level(profile);
  level.probe();
  level.answered();
  level.sent(0);
  return level;
}
const at = (slot, listeners = [1]) => ({ slot, age: 12, listeners });

test('probes take turns until someone answers, then only louder ones are left', () => {
  const level = new Level('N');
  assert.deepEqual(Array.from({ length: 6 }, () => level.probe()), [-18, -12, -6, 0, -18, -12]);
  assert.equal(level.db, null);
  level.answered();
  assert.equal(level.db, -9, 'above the louder of the two latest');
  assert.deepEqual(new Set(Array.from({ length: 4 }, () => level.probe())), new Set([-6, 0]));
  level.answered();
  assert.equal(level.db, -9);
});

test('one weak listener raises the level, only all together lower it', () => {
  const level = answered();
  level.report(1, 26, at(20, [1, 2]));
  assert.equal(level.db, -15, 'nothing known of the other one');
  level.report(2, 12, at(21, [1, 2]));
  assert.equal(level.db, -12);
  level.sent(24);
  level.report(1, 26, at(44, [1, 2]));
  level.report(2, 20, at(45, [1, 2]));
  assert.equal(level.db, -12, 'exactly 6 dB to spare is not enough');
  level.report(2, 22, at(50, [1, 2]));
  assert.equal(level.db, -15);
});

test('a report from before the last change took effect counts for nothing', () => {
  const level = answered();
  level.report(1, 4, at(15));
  assert.equal(level.db, -15, 'too early to be about this level');
  level.report(1, 4, at(16));
  assert.equal(level.db, -12);
  level.report(1, 4, at(17));
  assert.equal(level.db, -12, 'not sent at the new level yet');
  level.sent(18);
  level.report(1, 4, at(30));
  assert.equal(level.db, -12);
  level.report(1, 4, at(34));
  assert.equal(level.db, -9);
});

test('the level stays between -30 and 0 dB, and too weak is told apart from one bad report', () => {
  const level = answered();
  let slot = 0;
  const report = (snrDb) => {
    level.sent(slot);
    level.report(1, snrDb, at(slot += 20));
  };
  for (let i = 0; i < 10; i++) report(28);
  assert.equal(level.db, -30);
  for (let i = 0; i < 10; i++) report(null);
  assert.equal(level.db, 0);
  report(16);
  report(16);
  report(16);
  assert.equal(level.tooWeak, false);
  report(10);
  assert.equal(level.tooWeak, false);
  report(null);
  assert.equal(level.tooWeak, true);
  level.forget(1);
  assert.equal(level.tooWeak, false);
});

test('in a match two masks in a row from one player raise the level, and nothing lowers it', () => {
  const level = answered();
  level.mask(1, false, 4);
  level.mask(2, false, 5);
  level.mask(1, true, 7);
  level.mask(1, false, 10);
  assert.equal(level.db, -15);
  level.mask(1, false, 13);
  assert.equal(level.db, -12);
  level.sent(14);
  for (let slot = 20; slot < 200; slot += 3) level.mask(1, true, slot);
  assert.equal(level.db, -12);
});
