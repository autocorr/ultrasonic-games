// SPDX-License-Identifier: GPL-3.0-or-later
// The lobby's words: link quality and the result of a match over sound.
import test from "node:test";
import assert from "node:assert/strict";
import quads from "../site/src/games/quads/index.js";
import { describeMatch, linkOf } from "../site/src/ui/friends.js";

const heard = (snrDb, heardAtDb, lost = false) => ({ snrDb, heardAtDb, lost });

test("the weaker direction decides how good a link is, against the profile's target", () => {
  assert.equal(linkOf(heard(null, null), "E")[0], 0);
  assert.equal(linkOf(heard(20, 20, true), "E")[0], 0);
  assert.equal(linkOf(heard(14, 4), "E")[0], 1);
  assert.match(linkOf(heard(14, 4), "E")[1], /closer/);
  assert.equal(linkOf(heard(14, null), "E")[0], 3, "one direction is all there is at first");
  assert.equal(linkOf(heard(14, 14), "E")[0], 3);
  assert.equal(linkOf(heard(14, 14), "N")[0], 2, "the narrow profile needs more");
});

test("a result says place and winner, and waits until it is final", () => {
  const state = quads.create({ seed: 1, self: 1, roster: [0, 1, 2] });
  const of = (result) => describeMatch(quads, { state, self: 1, result: () => result });
  const lost = of({ winner: 2, place: 2, of: 3, draw: false, final: false });
  assert.equal(lost.title, "You came 2nd of 3");
  assert.equal(lost.lines[0], "Player 3 won");
  assert.ok(lost.wait && lost.lines.some((line) => /Not final/.test(line)));
  const won = of({ winner: 1, place: 1, of: 3, draw: false, final: true });
  assert.deepEqual([won.title, won.wait], ["You won", false]);
  assert.ok(won.lines.every((line) => !/won|Not final/.test(line)));
  assert.equal(of({ winner: "draw", place: 1, of: 3, draw: true, final: true }).title, "A draw");
  assert.equal(of(null).main, "Continue");
});
