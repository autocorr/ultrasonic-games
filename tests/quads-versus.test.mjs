// SPDX-License-Identifier: GPL-3.0-or-later
// Quads against others: attacks, junk, aiming, the 24-bit state, and whole matches over a lossy link.
import test from "node:test";
import assert from "node:assert/strict";
import quads from "../site/src/games/quads/index.js";
import { COLUMNS, JUNK } from "../site/src/games/quads/pieces.js";
import { CLEAR_TICKS, kindOf, speedOf } from "../site/src/games/quads/rules.js";
import { attackOf } from "../site/src/games/quads/attack.js";
import { AIM, attackersOf, badgesOf, launch, pendingRows, receiveJunk } from "../site/src/games/shared/versus.js";
import { makePractice } from "../site/src/session/practice.js";

const { applyNet, readNet, step } = quads;
const game = (self, roster = [0, 1, 2, 3], seed = 1) => quads.create({ seed, self, roster });
const tell = (from, to) => applyNet(to, from.self, from.phase, readNet(from));
/** Enough frames for every opponent's total to come round. */
const tellAll = (from, to) => { for (let i = 0; i < 20; i++) tell(from, to); };
const drop = (state) => {
  const { pieces } = state;
  while (state.pieces === pieces) step(state, { drop: true });
};

test("attack table", () => {
  const worth = (rows, more) => attackOf({ rows, ...more });
  assert.deepEqual([0, 1, 2, 3, 4].map((n) => worth(n)), [0, 0, 1, 2, 4]);
  assert.deepEqual([1, 2, 3].map((n) => worth(n, { spin: "full" })), [2, 4, 6]);
  assert.deepEqual([1, 2].map((n) => worth(n, { spin: "mini" })), [0, 1]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 30].map((combo) => worth(1, { combo })), [0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5, 5, 5]);
  assert.equal(worth(4, { backToBack: true }), 5);
  assert.equal(worth(1, { perfect: true }), 4);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((attackers) => worth(1, { attackers })), [0, 0, 1, 3, 5, 7]);
  // Seven rows and half as much again is ten, rounded down.
  assert.equal(worth(3, { spin: "full", backToBack: true, badges: 2 }), 10);
  assert.equal(worth(3, { spin: "full", backToBack: true, combo: 10, badges: 9, perfect: true, attackers: 5 }), 20);
});

test("an attack cancels own junk first, oldest first", () => {
  const s = game(0, [0, 1]);
  receiveJunk(s, 1, 3);
  receiveJunk(s, 1, 2);
  assert.deepEqual(launch(s, 4), { cancelled: 4, sent: 0 });
  assert.deepEqual(s.junk.map((j) => j.rows), [1]);
  assert.deepEqual(launch(s, 4), { cancelled: 1, sent: 3 });
  assert.equal(s.lines[1].total, 3);
});

test("no more than twelve rows can wait", () => {
  const s = game(0, [0, 1]);
  receiveJunk(s, 1, 10);
  receiveJunk(s, 1, 10);
  receiveJunk(s, 1, 10);
  assert.equal(pendingRows(s), 12);
  assert.equal(s.junk.length, 2);
});

test("junk warns for two stages, waits its turn, and enters only on a landing without a clear", () => {
  const s = game(0, [0, 1]);
  receiveJunk(s, 1, 2);
  receiveJunk(s, 1, 3);
  for (let i = 0; i < 149; i++) step(s, {});
  assert.equal(s.junk[0].stage, 0);
  for (let i = 0; i < 149; i++) step(s, {});
  assert.equal(s.junk[0].stage, 1);
  assert.deepEqual([s.junk[1].stage, s.junk[1].age], [0, 0]);
  s.active.y = 5;
  drop(s);
  assert.equal(s.junk.length, 2, "not yet");
  step(s, {});
  assert.equal(s.junk[0].stage, 2);
  const before = s.height;
  drop(s);
  assert.equal(s.junk.length, 1);
  assert.ok(s.height > before);
  const bottom = [...s.board.subarray(0, COLUMNS)];
  assert.equal(bottom.filter((c) => kindOf(c) === JUNK).length, 9);
  assert.equal(bottom.indexOf(0), [...s.board.subarray(COLUMNS, 2 * COLUMNS)].indexOf(0), "one attack has one gap");

  // Clearing holds it back.
  s.junk[0].stage = 2;
  s.board.fill(0);
  s.board.fill(JUNK, 0, 9);
  s.active = { kind: 1, turn: 1, x: 7, y: 10 };
  drop(s);
  assert.equal(s.junk.length, 1);
  for (let i = 0; i < CLEAR_TICKS; i++) step(s, {});
  assert.equal(s.junk.length, 1);
});

test("junk that blocks the way in, or pushes blocks out of the top, ends the game and credits its sender", () => {
  for (const [column, height] of [[4, 18], [0, 30]]) {
    const s = game(0, [0, 1, 2]);
    for (let row = 0; row < height; row++) s.board[row * COLUMNS + column] = JUNK;
    s.junk.push({ from: 2, rows: 12, stage: 2, age: 0 });
    s.active = { kind: 2, turn: 0, x: 8, y: 10 };
    drop(s);
    assert.deepEqual([s.phase, s.lostTo], [1, 2]);
  }
});

test("the state survives the trip, for every pair of players", () => {
  for (const self of [0, 1, 2, 3, 4, 5]) {
    const roster = [0, 1, 2, 3, 4, 5];
    const s = game(self, roster);
    s.aim = AIM.attackers;
    s.aims = s.opponents.filter((p) => p % 2 === 0);
    s.height = 20;
    receiveJunk(s, s.opponents[0], 12);
    for (const to of s.opponents) {
      const t = game(to, roster);
      const bits = readNet(s);
      assert.ok(Number.isInteger(bits) && bits >= 0 && bits < 2 ** 24);
      applyNet(t, self, 0, bits);
      assert.deepEqual([t.peers[self].height, t.peers[self].pending, t.peers[self].aims], [20, 12, s.aims]);
      assert.equal(attackersOf(t).includes(self), to % 2 === 0);
    }
  }
});

test("a new attack goes in the next frame, and totals make up for lost frames without repeating", () => {
  const [a, b, c] = [game(0), game(1), game(2)];
  tellAll(a, b);
  tellAll(a, c);
  a.aim = 1;
  launch(a, 4);
  let bits = readNet(a);
  for (let i = 0; i < 3; i++) applyNet(b, 0, 0, bits);
  applyNet(c, 0, 0, bits);
  assert.deepEqual([pendingRows(b), pendingRows(c)], [4, 0]);
  // The frames after these attacks are lost; a much later one carries all of it.
  launch(a, 3);
  launch(a, 2);
  for (let i = 0; i < 50; i++) readNet(a);
  tellAll(a, b);
  assert.equal(pendingRows(b), 9);
  // 128 rows later the total has wrapped.
  for (let i = 0; i < 32; i++) {
    b.junk = [];
    launch(a, 4);
    for (let n = 0; n < 6; n++) tell(a, b);
    assert.equal(pendingRows(b), 4);
  }
});

test("a wild total is not believed alone, but a real jump is on the second frame", () => {
  const b = game(1);
  const frame = (total) => (1 << 21) | (total << 14);
  applyNet(b, 0, 0, frame(3));
  assert.equal(pendingRows(b), 3);
  applyNet(b, 0, 0, frame(90));
  assert.equal(pendingRows(b), 3);
  applyNet(b, 0, 0, frame(4));
  assert.equal(pendingRows(b), 4, "the wild one is forgotten");
  applyNet(b, 0, 0, frame(50));
  applyNet(b, 0, 0, frame(50));
  assert.equal(pendingRows(b), 12);
  b.junk = [];
  // One bad frame moved the baseline forward; two good ones bring it back, without junk.
  applyNet(b, 0, 0, frame(60));
  b.junk = [];
  applyNet(b, 0, 0, frame(50));
  applyNet(b, 0, 0, frame(50));
  assert.equal(pendingRows(b), 0);
  applyNet(b, 0, 0, frame(52));
  assert.equal(pendingRows(b), 2);
});

test("aim: each choice picks the right players, and a dead target is replaced", () => {
  const s = game(0);
  const others = [1, 2, 3].map((p) => game(p));
  const hear = () => others.forEach((o) => tellAll(o, s));
  others[0].height = 3;
  others[1].height = 12;
  others[1].aims = [3];
  others[0].aims = others[2].aims = [0];
  others[0].aim = others[2].aim = 0;
  others[1].aim = 3;
  hear();
  step(s, { aim: AIM.finish });
  assert.deepEqual(s.aims, [2]);
  step(s, { aim: AIM.attackers });
  assert.deepEqual(s.aims, [1, 3]);
  launch(s, 5);
  assert.equal(s.lines[1].total + s.lines[3].total, 5, "shared, not doubled");
  launch(s, 5);
  assert.deepEqual([s.lines[1].total, s.lines[3].total], [5, 5], "the odd row alternates");
  step(s, { aim: 3 });
  assert.deepEqual(s.aims, [3]);
  others[2].phase = 1;
  others[2].lostTo = 1;
  hear();
  assert.ok([1, 2].includes(s.aims[0]), "someone else for now");
  others[2].phase = 0;
  hear();
  assert.deepEqual(s.aims, [3], "back again");
  others[2].phase = 1;
  hear();
  step(s, { aim: AIM.badges });
  assert.deepEqual(s.aims, [1], "the only one with a badge");
});

test("badges: a finished player's badges pass on, however often the news is heard", () => {
  const s = game(0);
  const others = [1, 2, 3].map((p) => game(p));
  const lose = (loser, to) => Object.assign(loser, { phase: 1, lostAtTick: 600, lostTo: to, lostBadges: badgesOf(loser, loser.self) });
  lose(others[1], 1); // 2 finished by 1
  tellAll(others[1], s);
  tellAll(others[1], others[0]);
  assert.equal(badgesOf(s, 1), 1);
  assert.equal(badgesOf(others[0], 1), 1, "1 counts its own the same way");
  lose(others[0], 0); // then 1 by us
  tellAll(others[0], s);
  assert.equal(badgesOf(s, 0), 2);
  assert.equal(s.peers[1].lostAt, 100);
});

test("badges stay as they were at the loss, and outlast the loser leaving", () => {
  const s = game(0);
  const [one, two, three] = [1, 2, 3].map((p) => game(p));
  const lose = (loser, to) => {
    loser.lastJunkFrom = to;
    for (let row = 0; row < 30; row++) loser.board[row * COLUMNS + 4] = JUNK;
    drop(loser);
    if (loser.phase === 0) drop(loser);
    assert.equal(loser.phase, 1);
  };
  // 1 falls to 2, then 2 falls to junk 1 had sent before. Neither count may chase the other.
  lose(one, 2);
  tell(one, two);
  lose(two, 1);
  for (let i = 0; i < 10; i++) for (const [from, to] of [[one, two], [two, one], [one, s], [two, s], [one, three], [two, three]]) tell(from, to);
  assert.deepEqual([one.lostBadges, two.lostBadges], [0, 1]);
  assert.deepEqual([badgesOf(s, 2), badgesOf(s, 1)], [1, 2]);

  // A rival who holds two badges falls to us and then leaves, or is lost by the link.
  const us = game(0);
  applyNet(us, 1, 1, (0 << 21) | (2 << 16) | 50);
  assert.equal(badgesOf(us, 0), 3);
  applyNet(us, 1, 2, 7 << 21);
  assert.equal(badgesOf(us, 0), 3);
  applyNet(us, 2, 2, 7 << 21);
  assert.equal(badgesOf(us, 0), 3, "leaving alone gives nobody a badge");
});

test("constant attacks on one player do not hide an attack on another", () => {
  const [a, b] = [game(0), game(1)];
  a.aim = 1;
  launch(a, 4);
  for (let i = 0; i < 3; i++) readNet(a); // all lost
  a.aim = 2;
  let heard = 0;
  for (; heard < 12 && !pendingRows(b); heard++) {
    launch(a, 1);
    tell(a, b);
  }
  assert.equal(pendingRows(b), 4);
});

test("a solo game has a state to send too", () => {
  assert.ok(readNet(quads.create({ seed: 1 })) < 2 ** 24);
});

test("junk close to entering still gives its second warning when the pace jumps", () => {
  const s = game(0, [0, 1]);
  s.tick = 90 * 60;
  s.speedFrom = 0;
  receiveJunk(s, 1, 2);
  for (let i = 0; i < 80; i++) step(s, {});
  assert.equal(s.junk[0].stage, 0);
  s.speedFrom = -60 * 60; // level 7 and above
  step(s, {});
  assert.equal(s.junk[0].stage, 1);
  for (let i = 0; i < 29; i++) step(s, {});
  assert.equal(s.junk[0].stage, 1);
});

test("a clear in play counts combos, back to back, a clean board, attackers and badges", () => {
  /** Clears `rows` rows with a long piece and returns what was sent. */
  const clear = (s, rows, { rest = true } = {}) => {
    s.board.fill(0);
    for (let row = 0; row < rows; row++) s.board.fill(JUNK, row * COLUMNS, row * COLUMNS + 9);
    if (rest) s.board[6 * COLUMNS] = JUNK;
    s.active = { kind: 1, turn: 1, x: 7, y: 10 };
    const before = s.sent;
    drop(s);
    for (let i = 0; i < CLEAR_TICKS; i++) step(s, {});
    return s.sent - before;
  };
  const miss = (s) => {
    s.board.fill(0);
    s.active = { kind: 2, turn: 0, x: 0, y: 5 };
    drop(s);
  };
  const s = game(0);
  assert.equal(clear(s, 4), 4);
  miss(s);
  assert.equal(s.combo, -1);
  assert.equal(clear(s, 4), 5, "back to back");
  assert.equal(clear(s, 2), 2, "a combo of one");
  miss(s);
  assert.equal(clear(s, 4), 4, "the double ended back to back");
  miss(s);
  assert.equal(clear(s, 4, { rest: false }), 9, "clean board, and back to back again");
  miss(s);
  s.peers[1].aims = [0];
  s.peers[2].aims = [0];
  assert.equal(clear(s, 2), 2, "two attackers");
  miss(s);
  applyNet(s, 3, 1, (0 << 21) | (1 << 16));
  assert.equal(clear(s, 2), 3, "and two badges");
});

test("after an attack, random aim moves on; the weakest counts pending junk; the dead get no frames", () => {
  const s = game(0, [0, 1, 2, 3, 4, 5]);
  const aims = new Set();
  for (let i = 0; i < 40; i++) {
    launch(s, 1);
    aims.add(s.aims[0]);
  }
  assert.equal(aims.size, 5);
  s.peers[2].height = 5;
  s.peers[4].height = 3;
  s.peers[4].pending = 9;
  step(s, { aim: AIM.finish });
  assert.deepEqual(s.aims, [4]);
  step(s, { aim: AIM.badges });
  const tied = new Set(Array.from({ length: 40 }, () => (launch(s, 1), s.aims[0])));
  assert.equal(tied.size, 5, "nobody has a badge, so all are equal");
  applyNet(s, 1, 1, 7 << 21);
  applyNet(s, 3, 2, 7 << 21);
  const to = new Set(Array.from({ length: 40 }, () => readNet(s) >>> 21));
  assert.deepEqual([...to].sort(), [2, 4, 5]);
});

test("the open column mostly stays, and sometimes moves", () => {
  const s = game(0, [0, 1]);
  const gaps = [];
  for (let i = 0; i < 300; i++) {
    s.board.fill(0);
    s.active = { kind: 2, turn: 0, x: 0, y: 5 };
    s.junk = [{ from: 1, rows: 1, stage: 2, age: 0 }];
    drop(s);
    gaps.push(s.board.subarray(0, COLUMNS).indexOf(0));
  }
  const moves = gaps.filter((g, i) => i && g !== gaps[i - 1]).length;
  assert.ok(moves > 60 && moves < 120, `${moves}`);
  assert.equal(new Set(gaps).size, COLUMNS);
});

test("practice loses frames as asked, and equal losses are a draw", () => {
  const heard = (loss) => {
    let n = 0;
    const counting = { ...quads, applyNet: (...args) => { n++; applyNet(...args); } };
    const match = makePractice({ game: counting, seed: 3, bots: 2, skill: 0, loss });
    for (let i = 0; i < 3000; i++) match.tick({});
    return n;
  };
  const all = heard(0);
  assert.ok(Math.abs(heard(0.5) / all - 0.5) < 0.1);
  const match = makePractice({ game: quads, seed: 3, bots: 2 });
  const [me, one, two] = match.states;
  assert.deepEqual(match.result(), { place: 1, draw: true });
  me.lostAtTick = 600;
  assert.deepEqual(match.result(), { place: 3, draw: false });
  one.lostAtTick = 605;
  assert.deepEqual(match.result(), { place: 2, draw: true });
  two.lostAtTick = 400;
  assert.deepEqual(match.result(), { place: 1, draw: true });
  one.lostAtTick = 500;
  assert.deepEqual(match.result(), { place: 1, draw: false });
});

test("the pace rises when half are out or after 90 seconds, and junk then comes sooner", () => {
  const s = game(0);
  step(s, {});
  assert.deepEqual(speedOf(s), { level: 1, fall: 60, soft: 3, stage: 150 });
  for (const p of [1, 2]) applyNet(s, p, 1, 7 << 21);
  step(s, {});
  assert.equal(s.speedFrom, s.tick);
  assert.equal(speedOf(s).stage, 90);
  const at = (seconds) => speedOf({ ...s, tick: s.speedFrom + seconds * 60 });
  assert.deepEqual([9, 10, 30, 110, 190, 900].map((t) => at(t).level), [1, 2, 3, 7, 11, 11]);
  assert.equal(at(110).stage, 30);
  const two = game(0, [0, 1]);
  two.tick = 90 * 60 - 1;
  step(two, {});
  assert.notEqual(two.speedFrom, null);
});

test("whole matches with 20% frame loss end, everyone agrees who lost, and junk is conserved", () => {
  for (const [bots, seed, skill] of [[1, 1, 2], [2, 2, 1], [3, 3, 1], [5, 4, 1], [5, 5, 2]]) {
    const match = makePractice({ game: quads, seed, bots, skill, loss: 0.2 });
    const me = quads.makeBot({ seed: 50 + seed, self: 0, skill });
    const { states } = match;
    let after = 0;
    while (after < 1500) {
      match.tick(me.play(match.state));
      for (const s of states) assert.ok(pendingRows(s) <= 12);
      if (states.filter((s) => s.phase === 0).length <= 1) after++;
      assert.ok(match.state.tick < 60 * 600, "the match ends");
    }
    for (const s of states) {
      for (const p of s.opponents) {
        const truth = states[p];
        assert.equal(s.peers[p].phase, truth.phase);
        if (truth.phase) {
          assert.equal(s.peers[p].lostTo, truth.lostTo);
          assert.equal(s.peers[p].lostAt, Math.floor(truth.lostAtTick / 6));
        } else if (s.phase === 0) assert.equal(s.peers[p].total, truth.lines[s.self].total);
      }
    }
    const { place } = match.result();
    assert.ok(place >= 1 && place <= states.length);
    for (const s of states) assert.ok(badgesOf(s, s.self) < states.length || s.phase === 1);
  }
});

test("a practice match is repeatable", () => {
  const run = () => {
    const match = makePractice({ game: quads, seed: 8, bots: 2, skill: 2 });
    for (let i = 0; i < 6000; i++) match.tick(i % 90 === 0 ? { drop: true } : {});
    return match.states;
  };
  assert.deepEqual(run(), run());
});
