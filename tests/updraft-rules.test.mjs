// SPDX-License-Identifier: GPL-3.0-or-later
// The block-lifting rules, junk, attacks and whole matches.
import test from "node:test";
import assert from "node:assert/strict";
import updraft from "../site/src/games/updraft/index.js";
import { COLUMNS, GRACE_TICKS, JUNK, KINDS, VISIBLE_ROWS, addDrop, attackOf, canShoot, create, findLines, heightOf, newBlock, speedOf, step, weightOf } from "../site/src/games/updraft/rules.js";
import { receiveJunk } from "../site/src/games/shared/versus.js";
import { makePractice } from "../site/src/session/practice.js";

const VERSUS = { seed: 1, self: 0, roster: [0, 1] };
/** A game with this ground. Rows are given from the top down; `.` is empty. No new blocks come. */
function game(rows, options = { seed: 1 }) {
  const state = create(options);
  state.ground = Array.from({ length: COLUMNS }, () => []);
  for (const row of [...rows].reverse()) [...row].forEach((c, x) => c !== "." && state.ground[x].push(newBlock(state, Number(c))));
  state.untilDrop = 1e9;
  return state;
}
const kinds = (state, x) => state.ground[x].map((block) => block.kind).join("");
const run = (state, ticks, input) => {
  const events = [];
  for (let i = 0; i < ticks; i++) {
    step(state, i ? undefined : input);
    events.push(...state.events);
  }
  return events;
};
const slide = (x, y, to, finger = 0) => ({ moves: [{ finger, grab: { x: x + 0.5, y: y + 0.5 } }, { finger, to }, { finger, lift: true }] });
const of = (events, type) => events.filter((e) => e.type === type);
const count = (state) => [...state.ground, ...state.rafts.flatMap((r) => r.parts.map((p) => p.blocks))].flat().length + state.shots.length + state.drops.length;

/** Nothing may overlap, float or repeat. */
function sound(state) {
  const ids = new Set();
  const spans = Array.from({ length: COLUMNS }, (_, x) => [[0, state.ground[x].length]]);
  const all = [...state.ground.flat(), ...state.shots.map((s) => s.block), ...state.drops.map((d) => d.block)];
  for (const raft of state.rafts) {
    for (const { x, low, blocks } of raft.parts) {
      assert.ok(Number.isInteger(low) && blocks.length > 0);
      spans[x].push([raft.y + low, raft.y + low + blocks.length]);
      all.push(...blocks);
    }
  }
  for (const column of spans) {
    column.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < column.length; i++) assert.ok(column[i][0] >= column[i - 1][1] - 0.3, JSON.stringify(column));
  }
  for (const { id, kind } of all) {
    assert.ok(!ids.has(id) && kind >= 1 && kind <= JUNK);
    ids.add(id);
  }
}

test("the start and the blocks dealt are the same for all, with nothing in line", () => {
  for (let seed = 1; seed < 40; seed++) {
    const [a, b] = [0, 1].map((self) => create({ seed, self, roster: [0, 1] }));
    assert.deepEqual(a.ground, b.ground);
    assert.deepEqual(findLines(a.ground), []);
    run(a, 200);
    run(b, 200);
    assert.deepEqual(a.drops, b.drops);
  }
});

test("a block slides past others in its column, stops at the ends, and never moves sideways", () => {
  const state = game(["4.......", "3.......", "2.......", "1......."]);
  run(state, 30, slide(0, 0, 2));
  assert.equal(kinds(state, 0), "2314");
  run(state, 60, slide(0, 0, 9));
  assert.equal(kinds(state, 0), "3142");
  assert.equal(state.fingers[0], null, "it does not try for ever");
  run(state, 60, slide(0, 3, -1));
  assert.equal(kinds(state, 0), "3124");
});

test("two fingers move two blocks; a finger beside a block still finds it", () => {
  const state = game(["2....4..", "1....3.."]);
  run(state, 20, { moves: [...slide(0, 0, 1, 0).moves, ...slide(5, 0, 1, 1).moves] });
  assert.deepEqual([kinds(state, 0), kinds(state, 5)], ["21", "43"]);
  run(state, 20, { moves: [{ finger: 0, grab: { x: 0.5, y: 2.3 } }, { finger: 0, to: -1 }, { finger: 0, lift: true }] });
  assert.equal(kinds(state, 0), "12");
});

test("lines are three or more, across or up; weights, burners and moving blocks are in none", () => {
  const lines = (rows, change = () => {}) => {
    const state = game(rows);
    change(state);
    return findLines(state.ground).length;
  };
  assert.equal(lines(["11......"]), 0);
  assert.equal(lines(["1111...."]), 4);
  assert.equal(lines(["1.......", "1.......", "1......."]), 3);
  assert.equal(lines(["1.......", "1.......", "111....."]), 5, "both at once count their corner once");
  assert.equal(lines(["777....."]), 0);
  assert.equal(lines(["111....."], (s) => (s.ground[1][0].hot = 5)), 0);
  assert.equal(lines(["111....."], (s) => (s.ground[1][0].slide = 2)), 0);
});

test("a line lifts what lies on it and leaves what is below and beside", () => {
  const state = game(["234.....", "111.....", "2345...."]);
  const events = run(state, 1);
  assert.deepEqual(of(events, "lift"), [{ type: "lift", size: 3, links: 1 }]);
  assert.equal(weightOf(state.rafts[0]), 6);
  assert.deepEqual([0, 1, 2, 3].map((x) => kinds(state, x)), ["2", "3", "4", "5"]);
  assert.ok(state.rafts[0].y > 0);
});

test("a heavy raft rises less; it comes down, and its burners become blocks again", () => {
  const top = (rows) => {
    const state = game(rows);
    let highest = 0;
    for (let i = 0; i < 1000 && (!i || state.rafts.length); i++) {
      step(state);
      for (const raft of state.rafts) highest = Math.max(highest, raft.y);
    }
    return { state, highest };
  };
  const heavy = top(["232.....", "454.....", "323.....", "545.....", "111....."]);
  const heavier = top(["454.....", "232.....", "454.....", "323.....", "545.....", "111....."]);
  assert.ok(Math.abs(heavy.highest - heightOf(15, { lift: speedOf(heavy.state).lift })) < 0.2, `${heavy.highest}`);
  assert.ok(heavier.highest < heavy.highest);
  assert.equal(count(heavy.state), 15);
  assert.equal(heavy.state.ground[0][0].hot > 0, true);
  run(heavy.state, 101);
  assert.ok(heavy.state.ground.flat().every((block) => !block.hot && block.kind <= KINDS));
});

test("another line in flight pushes the raft again, and harder", () => {
  const state = game(["232.....", "455.....", "544.....", "323.....", "111....."]);
  run(state, 20);
  const { v, y } = state.rafts[0];
  const again = run(state, 10, { moves: [{ finger: 0, grab: { x: 0.5, y: y + 2.5 } }, { finger: 0, to: 1 }, { finger: 0, lift: true }] });
  assert.equal(of(again, "lift").length, 1);
  assert.deepEqual([of(again, "lift")[0].links, of(again, "lift")[0].size], [2, 6]);
  assert.ok(state.rafts[0].v > v);
  assert.equal(state.longest, 2);
  assert.ok(heightOf(10, { links: 2 }) > heightOf(10) && heightOf(10, { size: 4 }) > heightOf(10));
});

test("what passes the top is gone, once, and scores", () => {
  const state = game(Array.from({ length: 9 }, (_, y) => (y === 0 ? "111....." : y % 2 ? "234....." : "456.....")));
  const events = run(state, 400);
  const flights = of(events, "clear");
  assert.equal(flights.length, 1);
  assert.equal(flights[0].size, 3);
  assert.equal(state.cleared, 3);
  assert.equal(count(state), 24);
  assert.ok(state.score > 0);
});

test("a raft in two halves lands column by column", () => {
  const state = game(["111.....", "2344....", "3455...."]);
  state.ground[0].splice(0, 1); // the first column has further to fall
  state.ground[0].push(newBlock(state, 6));
  state.rafts.push({ y: 0.5, v: -0.01, links: 1, gone: 0, parts: [
    { x: 6, low: 0, blocks: [newBlock(state, 1)] }, { x: 7, low: 3, blocks: [newBlock(state, 2)] }] });
  const events = run(state, 300);
  assert.ok(of(events, "lock").length >= 2);
  assert.deepEqual([kinds(state, 6), kinds(state, 7)], ["1", "2"]);
});

test("rafts that meet go on as one, with the lines of both", () => {
  const state = game(["111....."]);
  state.rafts.push({ y: 0, v: 0, links: 2, gone: 0, parts: [{ x: 0, low: 3, blocks: [newBlock(state, 3)] }, { x: 5, low: 4, blocks: [newBlock(state, 4)] }] });
  for (let i = 0; i < 100 && state.rafts.length !== 1; i++) step(state);
  run(state, 1);
  for (let i = 0; i < 100 && state.rafts.length > 1; i++) {
    step(state);
    sound(state);
  }
  assert.equal(state.rafts.length, 1);
  assert.equal(state.rafts[0].links, 3);
  assert.equal(weightOf(state.rafts[0]), 5);
});

const flick = (x, y) => ({ moves: [{ finger: 0, grab: { x: x + 0.5, y: y + 0.5 } }, { finger: 0, to: 1 }, { finger: 0, flick: true, lift: true }] });
/** Two blocks in column 0 below a raft over columns 0 to 2. */
function under(raft = [[1, 2], [3, 1], [4, 1]]) {
  const state = game(["5.......", "6......."]);
  state.rafts.push({ y: 6, v: 0, links: 1, gone: 0, parts: raft.map((kinds, x) => ({ x, low: 0, blocks: kinds.map((kind) => newBlock(state, kind)) })) });
  return state;
}

test("a flick shoots the top block at the raft, which takes it in from below", () => {
  const state = under([[2, 3], [3, 4], [4, 6]]);
  const events = run(state, 40, flick(0, 1));
  assert.equal(of(events, "shoot").length, 1);
  assert.equal(kinds(state, 0), "6");
  assert.deepEqual(state.rafts[0].parts.map((part) => part.blocks.map((block) => block.kind).join("")), ["523", "34", "46"]);
  assert.equal(count(state), 8);
  sound(state);
});

test("the column a shot moves up can make a line at once", () => {
  const state = under(); // moved up a row, the 1 on the left stands beside the other two
  const [lift] = of(run(state, 40, flick(0, 1)), "lift");
  assert.deepEqual([lift.size, lift.links], [3, 2]);
});

test("a shot gives a raft a push, a light one more", () => {
  const speed = (kinds) => {
    const state = under([kinds]);
    for (let i = 0; i < 60 && state.rafts[0].parts[0].blocks.length === kinds.length; i++) step(state, i ? undefined : flick(0, 1));
    return state.rafts[0].v;
  };
  assert.ok(speed([2]) > speed([2, 3, 2, 3]) && speed([2, 3, 2, 3]) > 0);
});

test("only a top block with a raft above it can be shot; weights, burners and lower blocks stay", () => {
  const alone = game(["5.......", "6......."]);
  run(alone, 60, flick(0, 1));
  assert.equal(kinds(alone, 0), "65");
  assert.equal(alone.fingers[0], null);
  const below = under();
  assert.equal(of(run(below, 20, { moves: [{ finger: 0, grab: { x: 0.5, y: 0.5 } }, { finger: 0, to: 3 }, { finger: 0, flick: true, lift: true }] }), "shoot").length, 0);
  assert.equal(kinds(below, 0), "56", "it only moves up its column");
  assert.equal(canShoot(under(), 0), true);
  assert.equal(canShoot(under(), 5), false);
  for (const change of [{ kind: JUNK }, { hot: 9 }]) {
    const state = under();
    Object.assign(state.ground[0][1], change);
    assert.equal(canShoot(state, 0), false, JSON.stringify(change));
  }
});

test("a shot whose raft has gone falls back; a key shoots from the frame's column", () => {
  const state = under();
  step(state, { cursor: { x: -9, y: 0 }, shoot: true });
  assert.equal(state.shots.length, 1);
  state.rafts.length = 0;
  run(state, 60);
  assert.equal(kinds(state, 0), "65");
});

test("a line lifts a stack of ten blocks over the top from half way up", () => {
  const state = game(["232.....", "4.......", "545.....", "111.....", "232.....", "323.....", "545.....", "454.....", "232.....", "323....."]);
  const events = run(state, 400);
  assert.ok(of(events, "clear")[0]?.size >= 7);
});

test("new blocks land on a raft as well as on the ground, and pass over full columns", () => {
  const state = game(["2.......", "3......."]);
  state.rafts.push({ y: 5, v: 0.05, links: 1, gone: 0, parts: [{ x: 0, low: 0, blocks: [newBlock(state, 1)] }] });
  addDrop(state, 0, 4);
  addDrop(state, 1, 5);
  run(state, 60);
  assert.equal(state.rafts[0].parts[0].blocks.length, 2);
  run(state, 80);
  assert.equal(kinds(state, 1), "5");

  const full = game(Array.from({ length: VISIBLE_ROWS }, (_, y) => (y % 2 ? "1212121." : "3434343.")));
  for (let i = 0; i < 5; i++) {
    full.untilDrop = 1;
    step(full);
  }
  assert.ok(full.drops.length === 5 && full.drops.every((drop) => drop.x === 7));
});

test("hurry brings more blocks, falling faster", () => {
  const drops = (input) => {
    const state = create({ seed: 3 });
    let seen = 0;
    for (let i = 0; i < 120; i++) {
      const before = state.lastId;
      step(state, input);
      seen += state.lastId - before;
    }
    return seen;
  };
  assert.ok(drops({ hurry: true }) >= 4 * drops({}));
});

test("a column at the top costs the game after a while, and lifting it saves it", () => {
  const rows = Array.from({ length: VISIBLE_ROWS }, (_, y) => (y % 2 ? "1......." : "2......."));
  const state = game(rows);
  const events = run(state, GRACE_TICKS - 1);
  assert.equal(of(events, "danger").length, 1);
  assert.equal(state.phase, 0);
  run(state, 1);
  assert.equal(state.phase, 1);

  const saved = game(rows);
  run(saved, 200);
  for (const y of [3, 4, 5]) saved.ground[0][y].kind = 3;
  run(saved, 5);
  assert.equal(saved.topped, false);
  assert.equal(saved.grace, GRACE_TICKS);
});

test("attacks: twelve blocks a unit, one more for each further line, then the bonuses", () => {
  for (const [flight, want] of [[{ size: 11, chain: 1 }, 0], [{ size: 12, chain: 1 }, 1], [{ size: 24, chain: 3 }, 4], [{ size: 0, chain: 4 }, 0],
    [{ size: 4, chain: 1, attackers: 3 }, 0], [{ size: 12, chain: 1, attackers: 2 }, 2], [{ size: 48, chain: 1, badges: 4 }, 8]]) {
    assert.equal(attackOf(flight), want, JSON.stringify(flight));
  }
});

test("weights fall after both warnings, cannot be moved, and break open once they have flown", () => {
  const state = game(["2345....", "1121...."], VERSUS);
  receiveJunk(state, 1, 2);
  const { stage } = speedOf(state);
  const early = run(state, 2 * stage - 1);
  assert.equal(of(early, "junk").length, 0);
  const events = run(state, 200);
  assert.equal(of(events, "junk").length, 1);
  assert.equal(state.lastJunkFrom, 1);
  assert.ok(state.ground.every((column) => column.filter((b) => b.kind === JUNK).length === 1), "spread evenly");
  run(state, 60, slide(0, 1, 1));
  assert.equal(kinds(state, 0), `12${JUNK}`);

  state.ground[2][0].kind = 1;
  state.ground[2][1].kind = 6;
  run(state, 300);
  assert.deepEqual([0, 1, 2].map((x) => state.ground[x].filter((b) => b.kind === JUNK).length), [0, 0, 0]);
  assert.equal(state.ground[4].at(-1).kind, JUNK, "those left lying stay weights");
});

test("a big flight blocks junk first and sends the rest", () => {
  const state = game(["454.....", "111....."], VERSUS);
  receiveJunk(state, 1, 1);
  state.rafts.push({ y: 11.5, v: 0.2, links: 3, gone: 0, parts: [{ x: 6, low: -11, blocks: Array.from({ length: 12 }, () => newBlock(state, 2)) }] });
  state.rafts[0].parts[0].blocks.forEach((block, n) => (block.kind = 1 + (n % 2)));
  const flight = of(run(state, 200), "clear").find(({ size }) => size > 6); // the line on the ground has a small one of its own
  assert.equal(flight.size, 12);
  assert.deepEqual([flight.cancelled, flight.sent], [1, 2]);
});

test("keys: the frame appears, stays on the board, and swaps the two blocks in it", () => {
  const state = game(["2.......", "1......."]);
  step(state, { cursor: { x: -9, y: -9 } });
  assert.deepEqual(state.cursor, { x: 0, y: 0 });
  run(state, 10, { swap: true });
  assert.equal(kinds(state, 0), "21");
  step(state, { cursor: { x: 99, y: 99 } });
  assert.deepEqual(state.cursor, { x: COLUMNS - 1, y: VISIBLE_ROWS - 2 });
  run(state, 30, { swap: true });
  assert.equal(state.wantSwap, 0, "with no blocks there it gives up");
});

test("the level follows blocks sent off alone, and all pauses shrink", () => {
  const first = speedOf(create({ seed: 1 }));
  const late = speedOf(Object.assign(create({ seed: 1 }), { cleared: 9999 }));
  assert.equal(first.level, 1);
  assert.equal(late.level, 11);
  for (const what of ["deal", "cool", "grace"]) assert.ok(late[what] < first[what] * 0.5, what);
});

test("it begins easy and gets harder step by step, alone and in a match", () => {
  const solo = Array.from({ length: 11 }, (_, n) => speedOf(Object.assign(create({ seed: 1 }), { cleared: 50 * n })));
  const match = Array.from({ length: 11 }, (_, n) => speedOf(Object.assign(create(VERSUS), n ? { speedFrom: 0, tick: 60 * (20 * n - 10) } : {})));
  for (const [levels, firstKinds] of [[solo, 4], [match, 5]]) {
    assert.deepEqual(levels.map((s) => s.level), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    assert.equal(levels[0].kinds, firstKinds);
    assert.equal(levels.at(-1).kinds, KINDS);
    assert.ok(levels[0].lift > 1.2 && levels.at(-1).lift === 1);
    for (let n = 1; n < levels.length; n++) {
      const [a, b] = [levels[n - 1], levels[n]];
      assert.ok(b.deal < a.deal && b.deal >= a.deal * 0.65, `pace at level ${n + 1}: a step, not a jump`);
      assert.ok(b.lift <= a.lift && a.lift - b.lift < 0.1);
      assert.ok(b.kinds - a.kinds <= 1 && b.kinds >= a.kinds);
    }
  }
  const kinds = (options) => new Set(create(options).ground.flat().map((block) => block.kind));
  for (let seed = 1; seed < 20; seed++) assert.ok(Math.max(...kinds({ seed })) <= 4 && Math.max(...kinds({ ...VERSUS, seed })) <= 5);
});

test("random play never breaks the board", () => {
  let n = 12345;
  const random = (m) => ((n = (Math.imul(n, 1103515245) + 12345) >>> 0) >>> 8) % m;
  for (let seed = 1; seed <= 10; seed++) {
    const state = create({ ...VERSUS, seed });
    for (let i = 0; i < 5000 && !state.phase; i++) {
      const input = {};
      if (random(5) === 0) input.moves = [{ finger: random(4), grab: { x: random(90) / 10 - 0.5, y: random(130) / 10 } }];
      if (random(4) === 0) (input.moves ??= []).push({ finger: random(4), to: random(15) - 7 });
      if (random(20) === 0) (input.moves ??= []).push({ finger: random(4), lift: true });
      if (random(8) === 0) (input.moves ??= []).push({ finger: random(4), flick: true, lift: true });
      if (random(30) === 0) input.swap = true;
      if (random(30) === 0) input.shoot = true;
      if (random(30) === 0) input.cursor = { x: random(5) - 2, y: random(5) - 2 };
      if (random(500) === 0) receiveJunk(state, 1, 1 + random(6));
      if (random(10) === 0) input.hurry = true;
      step(state, input);
      sound(state);
    }
  }
});

test("whole matches with 20% frame loss end, repeat exactly, and everyone agrees who lost", () => {
  const play = (seed) => {
    const match = makePractice({ game: updraft, seed, bots: 1 + (seed % 5), skill: seed % 3, loss: 0.2 });
    const me = updraft.makeBot({ seed: seed + 100, self: 0, skill: 1 });
    for (let ticks = 0; match.states.filter((s) => s.phase === 0).length > 1; ticks++) {
      assert.ok(ticks < 36000, "the match must end");
      match.tick(me.play(match.state));
      if (ticks % 16 === 0) match.states.forEach(sound);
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

test("solo games end, and skill counts: better computers win more often", () => {
  for (let seed = 1; seed <= 3; seed++) {
    const state = create({ seed });
    const bot = updraft.makeBot({ seed, self: 0, skill: 2 });
    while (!state.phase && state.tick < 60000) step(state, bot.play(state));
    assert.equal(state.phase, 1);
  }
  let wins = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const match = makePractice({ game: updraft, seed, bots: 1, skill: 0 });
    const hard = updraft.makeBot({ seed, self: 0, skill: 2 });
    while (match.states.every((s) => s.phase === 0)) match.tick(hard.play(match.state));
    if (match.result().place === 1) wins++;
  }
  assert.ok(wins >= 25, `${wins} of 40`); // about 7 in 10 over many more games
});
