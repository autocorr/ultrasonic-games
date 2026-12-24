// SPDX-License-Identifier: GPL-3.0-or-later
// The block-swapping rules, junk, attacks and whole matches.
import test from "node:test";
import assert from "node:assert/strict";
import trios from "../site/src/games/trios/index.js";
import { COLUMNS, GRACE_TICKS, JUNK, MODE, ROWS, VISIBLE_ROWS, addSlab, attackOf, canSwap, create, findMatches, speedOf, step } from "../site/src/games/trios/rules.js";
import { applyNet, pendingRows, readNet, receiveJunk } from "../site/src/games/shared/versus.js";
import { makePractice } from "../site/src/session/practice.js";

/** A game with this board. Rows are given from the top down; `.` is empty. The stack is kept from rising. */
function game(rows, options = { seed: 1 }) {
  const state = create(options);
  state.kind.fill(0);
  [...rows].reverse().forEach((row, y) => [...row].forEach((c, x) => (state.kind[y * COLUMNS + x] = c === "." ? 0 : Number(c))));
  state.stop = 1e9;
  return state;
}
const show = (state, count) => Array.from({ length: count }, (_, i) =>
  [...state.kind.subarray((count - 1 - i) * COLUMNS, (count - i) * COLUMNS)].map((k) => k || ".").join(""));
const run = (state, ticks, input) => {
  const events = [];
  for (let i = 0; i < ticks; i++) {
    step(state, i ? undefined : input);
    events.push(...state.events);
  }
  return events;
};
const drag = (x, y, to, finger = 0) => ({ moves: [{ finger, grab: { x: x + 0.5, y: y + 0.5 } }, { finger, to }, { finger, lift: true }] });
const tap = (x, y) => ({ moves: [{ finger: 0, grab: { x, y } }, { finger: 0, by: x % 1 < 0.5 ? -1 : 1 }] });
const clears = (events) => events.filter((e) => e.type === "clear");

test("the start and every row dealt are the same for all, with nothing in line", () => {
  for (let seed = 1; seed < 40; seed++) {
    const a = create({ seed, self: 0, roster: [0, 1] });
    const b = create({ seed, self: 1, roster: [0, 1] });
    assert.deepEqual([a.kind, a.coming], [b.kind, b.coming]);
    assert.deepEqual(findMatches(a), []);
    assert.ok(a.coming.every((k, x) => k >= 1 && k <= 5 && k !== a.coming[x - 1]));
    assert.ok(a.height === 6);
  }
});

test("a tap swaps with the nearer side, and at the edge with the only one", () => {
  for (const [x, want] of [[2.2, "132124"], [2.8, "123214"], [0.1, "213124"], [5.9, "123142"]]) {
    const state = game(["123124"]);
    if (want === "123214") state.kind.set([1, 2, 3, 1, 2, 4]);
    run(state, 8, tap(x, 0.5));
    const at = Math.floor(x);
    const other = x % 1 < 0.5 ? (at ? at - 1 : 1) : at < 5 ? at + 1 : 4;
    const expected = [1, 2, 3, 1, 2, 4];
    [expected[at], expected[other]] = [expected[other], expected[at]];
    assert.deepEqual([...state.kind.subarray(0, 6)], expected, `tap at ${x}`);
  }
});

test("a dragged block passes others, crosses gaps, and falls where the finger stops", () => {
  const state = game(["5.....", "123124"]);
  state.kind.set([4, 1, 2, 1, 2, 4], 0);
  run(state, 60, drag(0, 1, 4));
  assert.deepEqual(show(state, 2), ["....5.", "412124"]);
  const over = game(["5.....", "1.....", "2...3."]);
  run(over, 100, drag(0, 2, 4));
  assert.deepEqual(show(over, 3), ["......", "1...5.", "2...3."]);
});

test("a finger keeps its block while the stack rises, and lets go when it clears", () => {
  const state = game(["112345", "334512"]);
  state.stop = 0;
  step(state, { moves: [{ finger: 2, grab: { x: 2.5, y: 1.5 } }] });
  assert.deepEqual([state.fingers[2].x, state.fingers[2].y], [2, 1]);
  state.rise = 0.999;
  step(state);
  assert.equal(state.fingers[2].y, 2);
  assert.equal(state.kind[2 * COLUMNS + 2], 2);
  state.kind[2 * COLUMNS + 2] = 1;
  step(state);
  assert.equal(state.fingers[2], null);
});

test("two fingers swap at once", () => {
  const state = game(["123454"]);
  step(state, { moves: [...drag(0, 0, 1, 0).moves, ...drag(3, 0, 4, 1).moves] });
  run(state, 6);
  assert.deepEqual(show(state, 1), ["213544"]);
});

test("a finger just above a block takes it; clearing blocks and junk cannot be taken", () => {
  const state = game(["123454"]);
  step(state, { moves: [{ finger: 0, grab: { x: 1.5, y: 1.3 } }] });
  assert.equal(state.fingers[0].y, 0);
  step(state, { moves: [{ finger: 0, grab: { x: 1.5, y: 1.6 } }] });
  assert.equal(state.fingers[0].y, 1);
  addSlab(state, { x: 0, y: 1, w: 6, h: 1, from: 1 });
  step(state, { moves: [{ finger: 0, grab: { x: 1.5, y: 1.5 } }] });
  assert.equal(state.fingers[0], null);
  assert.equal(canSwap(state, 0, 1), false);
  assert.equal(canSwap(state, 4, 0), true);
  assert.equal(canSwap(game(["1...23"]), 1, 0), false, "two empty cells");
});

test("three in a line clear, across and up, and crossing lines clear as one", () => {
  const across = game(["112134"]);
  const [clear] = clears(run(across, 20, drag(3, 0, 2)));
  assert.deepEqual([clear.size, clear.chain], [3, 1]);
  run(across, 100);
  assert.deepEqual(show(across, 1), ["...234"]);
  assert.equal(across.cleared, 3);
  assert.equal(findMatches(game(["1.....", "1.....", "1....."])).length, 3);
  assert.equal(findMatches(game(["1.....", "1.....", "111..."])).length, 5);
  assert.equal(findMatches(game(["11.11."])).length, 0);
});

test("blocks falling from a clear make a chain; blocks that a swap dropped do not", () => {
  const linked = game(["..2...", "..1...", "..1...", "221..."]);
  const events = clears(run(linked, 300));
  assert.deepEqual(events.map((c) => [c.size, c.chain]), [[3, 1], [3, 2]]);
  assert.equal(linked.longest, 2);
  assert.equal(linked.chain, 1, "the chain is over");
  assert.ok(linked.kind.every((k) => !k));
  const dropped = game(["2.....", "4.22.."]);
  assert.deepEqual(clears(run(dropped, 100, drag(0, 1, 1))).map((c) => c.chain), [1]);
});

test("attack table, in half rows", () => {
  const cases = [[3, 1, 0], [4, 1, 1], [5, 1, 2], [6, 1, 3], [3, 2, 2], [3, 3, 3], [4, 4, 5]];
  for (const [size, chain, want] of cases) assert.equal(attackOf({ size, chain }), want);
  assert.equal(attackOf({ size: 3, chain: 1, attackers: 3, badges: 4 }), 0, "a plain clear sends nothing");
  assert.equal(attackOf({ size: 4, chain: 1, attackers: 2 }), 2);
  assert.equal(attackOf({ size: 5, chain: 2, badges: 4 }), 8);
});

test("junk warns, waits for a chain to end, falls from above and stops the rise until it lands", () => {
  const state = game(["112345", "334512"], { seed: 3, self: 0, roster: [0, 1] });
  receiveJunk(state, 1, 5);
  receiveJunk(state, 1, 2);
  assert.deepEqual(state.junk.map((j) => j.rows), [7], "joined while it has not begun its second warning");
  assert.equal(pendingRows(state), 4);
  run(state, 299);
  assert.equal(state.slabs.length, 0);
  assert.equal(state.junk[0].stage, 1);
  const events = run(state, 80);
  assert.deepEqual(state.slabs.map(({ y, w, h }) => [y, w, h]), [[2, 6, 3], [5, 3, 1]]);
  assert.equal(events.filter((e) => e.type === "junk").length, 2);
  assert.equal(state.height, 6);
  assert.equal(state.lastJunkFrom, 1);
});

test("a clear opens the lowest row of the junk it touches, and of junk touching that", () => {
  const state = game(["112145"]);
  addSlab(state, { x: 0, y: 1, w: 6, h: 2, from: 1 });
  addSlab(state, { x: 0, y: 3, w: 3, h: 1, from: 1 });
  run(state, 10, drag(3, 0, 2));
  assert.ok(state.slabs.every((s) => s.opening && s.reveal.length === s.w));
  assert.ok(state.slabs.every((s) => s.reveal.every((k, n) => k >= 1 && k <= 5 && k !== s.reveal[n - 1])));
  const reveal = state.slabs[0].reveal.slice();
  run(state, 95);
  assert.equal(state.slabs.length, 1);
  assert.equal(state.slabs[0].h, 1);
  const seen = [...state.kind].filter((k) => k && k !== JUNK).length;
  assert.ok(seen >= 3 + reveal.length, `${seen} blocks`);
  // Nothing hangs in the air afterwards.
  run(state, 400);
  settled(state);
});

/** Everything rests on something, and slabs and cells agree. */
function settled(state) {
  const junk = new Set();
  for (const s of state.slabs) for (let y = s.y; y < s.y + s.h; y++) for (let x = s.x; x < s.x + s.w; x++) junk.add(y * COLUMNS + x);
  state.kind.forEach((k, i) => {
    assert.equal(k === JUNK, junk.has(i), `cell ${i}`);
    if (k && k !== JUNK && state.mode[i] === MODE.rest && i >= COLUMNS) assert.ok(state.kind[i - COLUMNS] || state.mode[i - COLUMNS] === MODE.swap, `block ${i} rests on air`);
  });
}

test("the stack rises, faster when raised, and pauses after a big clear", () => {
  const state = create({ seed: 5 });
  const { rise } = speedOf(state);
  run(state, rise + 1);
  assert.equal(state.raised, 1);
  run(state, 13, { raise: true });
  assert.equal(state.raised, 2, "one press raises a whole row");
  run(state, 30);
  assert.equal(state.raised, 2);
  const paused = game(["..1...", "11.113"]);
  paused.stop = 0;
  const [clear] = clears(run(paused, 40));
  assert.equal(clear.size, 5);
  assert.equal(paused.stop, 60);
  const from = paused.rise;
  run(paused, 60);
  assert.equal(paused.rise, from);
  run(paused, 120);
  assert.ok(paused.rise > from);
});

test("touching the top starts the clock; a clear or a lower stack gives time back", () => {
  const tall = () => {
    const state = game(Array.from({ length: VISIBLE_ROWS }, (_, y) => (y % 2 ? "121212" : "343434")));
    state.stop = 0;
    return state;
  };
  const lost = tall();
  assert.ok(run(lost, GRACE_TICKS - 1).some((e) => e.type === "danger"));
  assert.equal(lost.phase, 0);
  assert.equal(lost.raised, 0, "it does not rise, not even when asked to");
  run(lost, 1);
  assert.deepEqual([lost.phase, lost.lostAtTick], [1, GRACE_TICKS]);
  const saved = tall();
  run(saved, 100);
  saved.kind.fill(0, 6 * COLUMNS);
  run(saved, 2);
  assert.equal(saved.grace, GRACE_TICKS);
  assert.equal(saved.topped, false);
});

test("keys: a frame moves and swaps, and rises with the stack", () => {
  const state = game(["123454"]);
  step(state, { cursor: { x: -9, y: -9 } });
  assert.deepEqual(state.cursor, { x: 0, y: 0 });
  run(state, 8, { swap: true });
  assert.deepEqual(show(state, 1), ["213454"]);
  state.stop = 0;
  state.rise = 0.9999;
  step(state);
  assert.equal(state.cursor.y, 1);
});

test("the state on the air counts half rows sent and whole rows waiting", () => {
  const roster = [0, 1];
  const [a, b] = roster.map((self) => create({ seed: 1, self, roster }));
  a.lines[1].total = 5;
  a.lines[1].sends = 0;
  applyNet(b, 0, 0, readNet(a));
  assert.equal(b.junk[0].rows, 5);
  applyNet(a, 1, 0, readNet(b));
  assert.deepEqual([a.peers[1].pending, a.peers[1].height], [3, 6]);
});

test("a block kept in the air by a finger does not hold up the game", () => {
  for (const every of [10, 14]) {
    const state = game(["342.55", "431.44", "341.55", "431.44", "341.55"], { seed: 2, self: 0, roster: [0, 1] });
    state.stop = 0;
    receiveJunk(state, 1, 4);
    let landed = false;
    // The 1s clear, the 2 above them hangs from tick 65 on: hold it there, over the gap of two columns.
    for (let i = 1; i <= 1500 && !state.phase; i++) {
      const moves = [];
      if (i === 70) moves.push({ finger: 0, grab: { x: 2.5, y: 4.5 } });
      if (i > 70 && (i - 72) % every === 0) moves.push({ finger: 0, to: ((i - 72) / every) % 2 ? 2 : 3 });
      step(state, { moves });
      landed ||= state.slabs.length > 0;
    }
    assert.ok(state.raised >= 2 && landed, `every ${every}: ${state.raised} rows, junk ${landed}`);
  }
});

test("a clear elsewhere during a chain is no link", () => {
  const state = game(["..2...", "..1...", "..1...", "221343", "343434"]);
  const seen = [];
  for (let i = 0; i < 200; i++) {
    step(state);
    const [clear] = clears(state.events);
    if (!clear) continue;
    seen.push([clear.size, clear.chain]);
    if (seen.length === 2) state.kind.set([5, 5, 5], 3 + 2 * COLUMNS); // a line elsewhere, while the chain goes on
  }
  assert.deepEqual(seen, [[3, 1], [3, 2], [3, 1]]);
});

test("a falling block passes a swap below it without leaving the chain", () => {
  for (let at = 50; at <= 66; at++) {
    const state = game(["..2...", "..1...", ".51...", "221..4"]);
    const events = [];
    for (let i = 0; i < 300; i++) {
      step(state, i === at ? drag(1, 1, 3) : undefined);
      events.push(...clears(state.events));
    }
    assert.deepEqual(events.map((c) => c.chain), [1, 2], `swap at ${at}`);
  }
});

test("a raise pressed during a clear follows it; one pressed before does not cost the pause", () => {
  const during = game(["111234", "343434"]);
  during.stop = 0;
  run(during, 20);
  run(during, 100, { raise: true });
  assert.equal(during.raised, 1);
  const before = game(["..1...", "11.113", "343434"]);
  before.stop = 0;
  run(before, 6);
  run(before, 10, { raise: true });
  assert.equal(before.stop, 60);
  run(before, 85);
  assert.ok(before.stop > 0 && before.raised === 0);
});

test("two fingers on one row do not fight", () => {
  const state = game(["123454"]);
  const hold = (finger, x) => ({ finger, grab: { x: x + 0.5, y: 0.5 } });
  step(state, { moves: [hold(0, 1), hold(1, 3), { finger: 0, to: 3 }] });
  const swaps = run(state, 200).filter((e) => e.type === "swap").length;
  assert.ok(swaps <= 4, `${swaps} swaps`);
});

test("a slow finger takes a block over a gap; letting go drops it at once", () => {
  const board = ["5.....", "1....4", "2....3"];
  const slow = game(board);
  step(slow, { moves: [{ finger: 0, grab: { x: 0.5, y: 2.5 } }] });
  for (let to = 1; to <= 5; to++) {
    step(slow, { moves: [{ finger: 0, to }] });
    run(slow, 22);
  }
  run(slow, 40);
  assert.deepEqual(show(slow, 3), [".....5", "1....4", "2....3"]);
  const quick = game(board);
  step(quick, { moves: [{ finger: 0, grab: { x: 0.5, y: 2.5 } }, { finger: 0, to: 1 }] });
  run(quick, 5);
  run(quick, 16, { moves: [{ finger: 0, lift: true }] });
  assert.equal(quick.kind[1], 5);
});

test("pauses: longer for a chain, shorter at a higher level, and a clear at the top gives a little time back", () => {
  const [plain, big] = [{ size: 3 }, { size: 4 }].map(({ size }) => {
    const state = game(size === 3 ? ["..2...", "..1...", "..1...", "221343"] : ["..2...", "1112.."]);
    state.stop = 0;
    return state;
  });
  run(plain, 140);
  assert.equal(plain.longest, 2);
  assert.ok(plain.stop > 30 && big.longest === 1);
  assert.ok(plain.score >= 110, "a chain scores more than its blocks");
  const first = speedOf(create({ seed: 1 }));
  const late = speedOf(Object.assign(create({ seed: 1 }), { cleared: 9999 }));
  for (const what of ["flash", "stop", "grace"]) assert.ok(late[what] <= first[what] * 0.21, what);
  assert.ok(late.pop < first.pop);

  const top = game(Array.from({ length: VISIBLE_ROWS }, (_, y) => (y % 2 ? "121212" : "343434")));
  top.stop = 0;
  run(top, 100);
  assert.equal(top.grace, GRACE_TICKS - 100);
  top.kind.set([5, 5, 5], 0);
  step(top);
  assert.equal(top.grace, GRACE_TICKS - 40);
});

test("the warning sounds even if the stack reaches the top during a pause", () => {
  const state = game(Array.from({ length: VISIBLE_ROWS }, (_, y) => (y % 2 ? "121212" : "343434")));
  state.stop = 60;
  assert.equal(run(state, 209).filter((e) => e.type === "danger").length, 1);
  assert.equal(state.phase, 0);
  run(state, 1);
  assert.equal(state.phase, 1);
});

test("junk waits while blocks clear, and half rows come down on either side", () => {
  const state = game(["111345", "343434"], { seed: 1, self: 0, roster: [0, 1] });
  state.junk.push({ from: 1, rows: 2, stage: 2, age: 0 });
  run(state, 50);
  assert.ok(state.mode.includes(MODE.clear));
  assert.equal(state.slabs.length, 0);
  run(state, 40);
  assert.equal(state.slabs.length, 1);
  const sides = new Set();
  for (let seed = 1; seed < 20; seed++) {
    const one = game(["343434"], { seed, self: 0, roster: [0, 1] });
    one.junk.push({ from: 1, rows: 1, stage: 2, age: 0 });
    run(one, 3);
    sides.add(one.slabs[0].x);
  }
  assert.deepEqual([...sides].sort(), [0, 3]);
});

test("a falling block can be swapped; opened junk continues the chain", () => {
  const air = game(["5.....", "......", "......", "......", "......", "......"]);
  run(air, 14);
  const y = Math.floor(air.kind.indexOf(5) / COLUMNS);
  assert.equal(air.mode[y * COLUMNS], MODE.fall);
  assert.equal(canSwap(air, 0, y), true);
  const hung = game(["5.....", "......"]);
  step(hung);
  assert.equal(canSwap(hung, 0, 1), false, "but not one that is about to fall");
  const state = game(["111345"]);
  addSlab(state, { x: 0, y: 1, w: 6, h: 1, from: 1 });
  run(state, 20);
  state.slabs[0].reveal = [1, 1, 3, 2, 2, 2]; // the 2s stay on the blocks below them
  assert.deepEqual(clears(run(state, 150)).map((c) => c.chain), [2]);
});

test("random play never breaks the board", () => {
  let n = 12345;
  const random = (m) => (n = (Math.imul(n, 1103515245) + 12345) >>> 0) % m;
  for (let seed = 1; seed <= 12; seed++) {
    const state = create({ seed, self: 0, roster: [0, 1] });
    for (let i = 0; i < 5000 && !state.phase; i++) {
      const input = {};
      if (random(5) === 0) input.moves = [{ finger: random(4), grab: { x: random(70) / 10 - 0.5, y: random(130) / 10 } }];
      if (random(4) === 0) (input.moves ??= []).push({ finger: random(4), to: random(8) - 1 });
      if (random(9) === 0) (input.moves ??= []).push({ finger: random(4), by: random(2) ? 1 : -1 });
      if (random(400) === 0) receiveJunk(state, 1, 1 + random(9));
      if (random(60) === 0) input.raise = true;
      step(state, input);
      settled(state);
      assert.ok(state.height <= ROWS);
      for (const held of state.fingers) if (held) assert.ok(held.x >= 0 && held.x < COLUMNS && held.y >= 0 && held.y < VISIBLE_ROWS);
    }
    assert.ok(state.cleared >= 0);
  }
});

test("whole matches with 20% frame loss end, repeat exactly, and everyone agrees who lost", () => {
  const play = (seed) => {
    const match = makePractice({ game: trios, seed, bots: 1 + (seed % 5), skill: seed % 3, loss: 0.2 });
    const me = trios.makeBot({ seed: seed + 100, self: 0, skill: 1 });
    const living = () => match.states.filter((s) => s.phase === 0);
    let ticks = 0;
    for (; living().length > 1; ticks++) {
      assert.ok(ticks < 36000, "the match must end");
      match.tick(me.play(match.state));
    }
    for (let i = 0; i < 1200; i++) match.tick({});
    return match;
  };
  for (let seed = 1; seed <= 10; seed++) {
    const { states } = play(seed);
    for (const loser of states.filter((s) => s.phase)) {
      for (const other of states) {
        if (other === loser || (other.phase && other.lostAtTick < loser.lostAtTick)) continue;
        assert.equal(other.peers[loser.self].phase, 1);
        assert.equal(other.peers[loser.self].lostTo, loser.lostTo);
      }
    }
    if (seed < 3) assert.deepEqual(play(seed).states, states);
  }
});

test("skill counts: better computers win more often", () => {
  let wins = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const match = makePractice({ game: trios, seed, bots: 1, skill: 0 });
    const hard = trios.makeBot({ seed, self: 0, skill: 2 });
    while (match.states.every((s) => s.phase === 0)) match.tick(hard.play(match.state));
    if (match.result().place === 1) wins++;
  }
  assert.ok(wins >= 10, `${wins} of 12`);
});
