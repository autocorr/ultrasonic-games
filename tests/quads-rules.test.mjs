// SPDX-License-Identifier: GPL-3.0-or-later
// Quads: pieces, turning, locking, clearing and determinism.
import test from "node:test";
import assert from "node:assert/strict";
import quads from "../site/src/games/quads/index.js";
import { COLUMNS, JUNK, KIND, LINK, PIECES, ROWS, VISIBLE_ROWS, kicks } from "../site/src/games/quads/pieces.js";
import { CLEAR_TICKS, LOCK_MOVES, LOCK_TICKS, fits, kindOf, linksOf, speedOf } from "../site/src/games/quads/rules.js";
import { makeStream, matchSeed, mix32, random } from "../site/src/shared/random.js";

/** A game whose board is drawn from the top down ("." empty, anything else filled), with one chosen piece falling. */
function setUp(picture, { kind = "T", turn = 0, x = 3, y = 18, ...options } = {}) {
  const state = quads.create({ seed: 1, ...options });
  picture.toReversed().forEach((line, row) => [...line].forEach((c, column) => {
    if (c !== ".") state.board[row * COLUMNS + column] = JUNK;
  }));
  state.height = picture.length;
  state.active = { kind: KIND[kind], turn, x, y };
  state.lowest = y;
  return state;
}
const picture = (state, rows) => Array.from({ length: rows }, (_, i) =>
  [...state.board.subarray((rows - 1 - i) * COLUMNS, (rows - i) * COLUMNS)].map((c) => (c ? (kindOf(c) === JUNK ? "x" : "o") : ".")).join(""));
const wait = (state, ticks, input) => { for (let i = 0; i < ticks; i++) quads.step(state, input); };
const cells = (state) => state.board.reduce((n, c) => n + (c ? 1 : 0), 0);

test("random numbers match the published algorithms", () => {
  // MurmurHash3 finalizer: fixed points and one value computed apart from this code.
  assert.equal(mix32(0), 0);
  assert.equal(mix32(1), 0x514e28b7);
  const s = makeStream(5, 1);
  const a = [random(s), random(s), random(s)];
  const again = makeStream(5, 1);
  assert.deepEqual([random(again), random(again), random(again)], a);
  assert.ok(a.every((v) => v >= 0 && v < 1) && new Set(a).size === 3);
  assert.notEqual(matchSeed(1, 1), matchSeed(1, 2));
});

test("each bag holds all seven pieces, and everyone gets the same order", () => {
  const order = (self) => {
    const s = quads.create({ seed: 77, self, roster: [0, 1, 4] });
    return [s.active.kind, ...s.next].slice(0, 7);
  };
  assert.deepEqual(order(0).toSorted(), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(order(0), order(4));
});

test("a piece has four linked cells in every direction, and four turns bring it back", () => {
  for (const { size, turns } of PIECES.slice(1)) {
    for (const turn of turns) {
      assert.equal(turn.length, 4);
      assert.equal(turn.filter((c) => c.marked).length, 1);
      assert.ok(turn.every((c) => c.x >= 0 && c.x < size && c.y >= 0 && c.y < size));
      const links = turn.reduce((n, c) => n + [1, 2, 4, 8].filter((b) => c.links & b).length, 0);
      assert.equal(links, size === 2 ? 8 : 6);
    }
    const key = (t) => t.map((c) => `${c.x},${c.y}`).sort().join(" ");
    assert.equal(new Set(turns.map(key)).size, size === 2 ? 1 : 4);
  }
  // Clockwise: an upward T points right next.
  assert.deepEqual(PIECES[KIND.T].turns[1].map((c) => [c.x, c.y]).sort(), [[1, 0], [1, 1], [1, 2], [2, 1]]);
});

test("kicks match the published tables, both ways", () => {
  // Copied from the Super Rotation System tables, not from the code: 0>1, 1>2, 2>3, 3>0, then the ways back.
  const tables = {
    T: ["00 -10 -11 0-2 -1-2", "00 10 1-1 02 12", "00 10 11 0-2 1-2", "00 -10 -1-1 02 -12",
      "00 10 1-1 02 12", "00 -10 -11 0-2 -1-2", "00 -10 -1-1 02 -12", "00 10 11 0-2 1-2"],
    I: ["00 -20 10 -2-1 12", "00 -10 20 -12 2-1", "00 20 -10 21 -1-2", "00 10 -20 1-2 -21",
      "00 20 -10 21 -1-2", "00 10 -20 1-2 -21", "00 -20 10 -2-1 12", "00 -10 20 -12 2-1"],
  };
  const text = (kind, turn, by) => kicks(KIND[kind], turn, by).map(([x, y]) => `${x + 0}${y + 0}`).join(" ");
  for (const [kind, rows] of Object.entries(tables)) {
    for (let turn = 0; turn < 4; turn++) {
      assert.equal(text(kind, turn, 1), rows[turn], `${kind} ${turn} clockwise`);
      assert.equal(text(kind, (turn + 1) % 4, -1), rows[4 + turn], `${kind} back to ${turn}`);
    }
  }
});

test("kicks: turning back undoes turning, and a long piece climbs off the wall", () => {
  for (const kind of [KIND.T, KIND.I]) {
    for (let turn = 0; turn < 4; turn++) {
      const there = kicks(kind, turn, 1);
      const back = kicks(kind, (turn + 1) % 4, -1);
      there.forEach(([x, y], i) => assert.deepEqual([x + back[i][0], y + back[i][1]], [0, 0]));
    }
  }
  const s = setUp([], { kind: "I", turn: 1, x: -2, y: 5 });
  assert.ok(fits(s, s.active));
  quads.step(s, { rotate: 1 });
  assert.deepEqual([s.active.turn, s.active.x], [2, 0]);
});

test("moves stop at walls, and a large drag goes as far as it can", () => {
  const s = setUp([], { kind: "O", x: 4, y: 10 });
  quads.step(s, { shift: -9 });
  assert.equal(s.active.x, 0);
  quads.step(s, { shift: 25 });
  assert.equal(s.active.x, COLUMNS - 2);
});

test("a piece falls once a second at level 1, faster when pulled, and locks after resting", () => {
  const s = setUp([], { kind: "O", x: 4, y: 3 });
  wait(s, 59);
  assert.equal(s.active.y, 3);
  wait(s, 1);
  assert.equal(s.active.y, 2);
  wait(s, 6, { soft: true });
  assert.equal(s.active.y, 0);
  assert.equal(s.pieces, 0);
  wait(s, LOCK_TICKS - 2);
  assert.equal(s.pieces, 0);
  wait(s, 2);
  assert.equal(s.pieces, 1);
});

test("moving on the floor delays the lock, but only so many times", () => {
  const s = setUp([], { kind: "O", x: 4, y: 0 });
  let moves = 0;
  while (!s.pieces) {
    quads.step(s, { shift: moves % 2 ? 1 : -1 });
    wait(s, s.pieces ? 0 : 20);
    moves++;
    assert.ok(moves < 30);
  }
  assert.ok(Math.abs(moves - LOCK_MOVES) <= 1, `${moves}`);
});

test("reaching a new lowest row gives the moves back", () => {
  // On a ledge until the moves are nearly used up, then off it and down one row.
  const s = setUp(["xxxx......", "xxxx......"].slice(0, 1), { kind: "O", x: 2, y: 1 });
  for (let i = 0; i < LOCK_MOVES - 2; i++) quads.step(s, { shift: i % 2 ? 1 : -1 });
  s.active.x = 3;
  quads.step(s, { shift: 1 });
  wait(s, 60);
  assert.equal(s.active?.y, 0);
  for (let i = 0; i < 6; i++) quads.step(s, { shift: i % 2 ? 1 : -1 });
  assert.equal(s.pieces, 0);
});

test("a new piece shows on the board at once, in the middle", () => {
  for (let seed = 0; seed < 20; seed++) {
    const { active } = quads.create({ seed });
    const cells = PIECES[active.kind].turns[0].map((c) => [active.x + c.x, active.y + c.y]);
    assert.equal(Math.min(...cells.map((c) => c[1])), VISIBLE_ROWS - 1);
    assert.ok([3, 4].includes(Math.min(...cells.map((c) => c[0]))));
  }
});

test("hold swaps once per piece", () => {
  const s = quads.create({ seed: 3 });
  const [first, second] = [s.active.kind, s.next[0]];
  quads.step(s, { hold: true });
  assert.deepEqual([s.held, s.active.kind], [first, second]);
  quads.step(s, { hold: true });
  assert.deepEqual([s.held, s.active.kind], [first, second]);
  quads.step(s, { drop: true });
  quads.step(s, { hold: true });
  assert.equal(s.active.kind, first);
});

test("full rows vanish after a pause, and a cut piece becomes the shape that remains", () => {
  const s = setUp(["xxxxxxxxx."], { kind: "I", turn: 1, x: 7, y: 5 });
  quads.step(s, { drop: true });
  assert.deepEqual(s.clearing.rows, [0]);
  assert.equal(s.rows, 1);
  assert.equal(s.active, null);
  wait(s, CLEAR_TICKS);
  assert.equal(s.clearing, null);
  assert.deepEqual(picture(s, 4), ["..........", ".........o", ".........o", ".........o"]);
  assert.equal(s.height, 3);
  const column = [0, 1, 2].map((row) => linksOf(s.board[row * COLUMNS + 9]));
  assert.deepEqual(column, [LINK.up, LINK.up | LINK.down, LINK.down]);
});

test("rows that are not neighbours clear together", () => {
  const s = setUp(["xxxxxxxxx.", "xxxx.xxxx.", "xxxxxxxxx."], { kind: "I", turn: 1, x: 7, y: 8 });
  quads.step(s, { drop: true });
  assert.deepEqual(s.clearing.rows, [0, 2]);
  wait(s, CLEAR_TICKS);
  assert.deepEqual(picture(s, 3), ["..........", ".........o", "xxxx.xxxxo"]);
});

test("moves made while rows vanish reach the next piece", () => {
  const s = setUp(["xxxxxxxxx."], { kind: "I", turn: 1, x: 7, y: 5 });
  quads.step(s, { drop: true });
  const from = (COLUMNS - PIECES[s.next[0]].size) >> 1;
  quads.step(s, { shift: 2 });
  wait(s, CLEAR_TICKS);
  assert.equal(s.active.x, from + 2);
});

test("turns and holds made while rows vanish reach the next piece too", () => {
  const cleared = () => {
    const s = setUp(["xxxxxxxxx."], { kind: "I", turn: 1, x: 7, y: 5 });
    quads.step(s, { drop: true });
    return s;
  };
  const turned = cleared();
  turned.next[0] = KIND.T;
  quads.step(turned, { rotate: 1 });
  wait(turned, CLEAR_TICKS);
  assert.equal(turned.active.turn, 1);
  const held = cleared();
  const [first, second] = held.next;
  quads.step(held, { hold: true });
  wait(held, CLEAR_TICKS);
  assert.deepEqual([held.held, held.active.kind], [first, second]);
});

test("moving after the turn is no longer a spin", () => {
  const spun = () => {
    const s = setUp(["..x.......", "..........", "..x......."], { kind: "T", turn: 0, x: 2, y: 5 });
    Object.assign(s, { spin: "full" });
    return s;
  };
  const slid = spun();
  quads.step(slid, { shift: 1 });
  assert.equal(slid.spin, "none");
  const fell = spun();
  quads.step(fell, { drop: true });
  assert.equal(fell.notice, null, "a drop that moves the piece is not a spin");
});

test("spins: a T turned into a tight place counts, one that is dropped in does not", () => {
  const slot = ["xxx.......", "xx...xxxxx", "xxx.xxxxxx"];
  // Pointing right in the slot, then turned to point down.
  const s = setUp(slot, { kind: "T", turn: 1, x: 2, y: 0 });
  assert.ok(fits(s, s.active));
  quads.step(s, { rotate: 1 });
  assert.equal(s.spin, "full");
  quads.step(s, { drop: true });
  assert.equal(s.notice.spin, "full");
  assert.equal(s.notice.rows, 2);

  const dropped = setUp(["xx...xxxxx", "xxx.xxxxxx"], { kind: "T", turn: 2, x: 2, y: 9 });
  quads.step(dropped, { drop: true });
  assert.deepEqual([dropped.notice.rows, dropped.notice.spin], [2, "none"]);
});

test("small spin: the T points at an open corner", () => {
  // Turned back against the left wall. The wall fills both corners behind it, and one of the two in front is open.
  const s = setUp([".x........", "..........", ".........."], { kind: "T", turn: 2, x: 0, y: 0 });
  quads.step(s, { rotate: -1 });
  assert.deepEqual([s.active.turn, s.active.x, s.spin], [1, -1, "mini"]);
});

test("the last offset takes a T down under an overhang, for three rows", () => {
  const s = setUp(["...x......", "xxx...xxxx", "xxx.xxxxxx", "xxx..xxxxx", "xxx.xxxxxx"], { kind: "T", turn: 0, x: 3, y: 2 });
  assert.ok(fits(s, s.active));
  quads.step(s, { rotate: 1 });
  assert.deepEqual([s.active.x, s.active.y, s.spin], [2, 0, "full"]);
  quads.step(s, { drop: true });
  assert.deepEqual([s.notice.rows, s.notice.spin], [3, "full"]);
  // It counts in full even with one corner in front open.
  const open = setUp(["...x......", "xxx...xxxx", "xxx.xxxxxx", "xxx..xxxxx", "xxx..xxxxx"], { kind: "T", turn: 0, x: 3, y: 2 });
  quads.step(open, { rotate: 1 });
  assert.deepEqual([open.active.x, open.active.y, open.spin], [2, 0, "full"]);
});

test("a piece that cannot enter, or that locks above the board, ends the game", () => {
  const blocked = setUp(Array(20).fill("xxxxxx...."), { kind: "O", x: 8, y: 10 });
  quads.step(blocked, { drop: true });
  assert.equal(blocked.phase, 0, "spawning just above a full stack is allowed");
  quads.step(blocked, { drop: true });
  assert.equal(blocked.phase, 1);
  assert.equal(blocked.lostAtTick, 2);
  const frozen = structuredClone(blocked);
  wait(blocked, 10, { drop: true, hold: true });
  assert.deepEqual(blocked.board, frozen.board);
});

test("a piece that locks wholly above the board ends the game, even if it fills a row there", () => {
  const above = (row20) => {
    const s = setUp([row20, ...Array(20).fill("xxxxxxxx..")], { kind: "O", x: 0, y: 20 });
    s.active.x = 0;
    quads.step(s, { drop: true });
    return s;
  };
  assert.equal(above("..........").phase, 1);
  assert.equal(above("..xxxxxxxx").phase, 1);
});

test("alone, the level rises every ten rows and the fall time shrinks to one tick", () => {
  const s = quads.create({ seed: 1 });
  assert.equal(speedOf(s).level, 1);
  s.rows = 10;
  assert.equal(speedOf(s).level, 2);
  s.rows = 500;
  assert.deepEqual([speedOf(s).level, speedOf(s).fall], [11, 1]);
});

test("the score grows with the level", () => {
  const score = (rows) => {
    const s = setUp(["xxxxxxxxx."], { kind: "I", turn: 1, x: 7, y: 5 });
    s.rows = rows;
    quads.step(s, { drop: true });
    return s.score;
  };
  assert.deepEqual([score(0), score(40)], [10, 50]);
});

test("the same seed and inputs give the same game, and nothing is lost or created", () => {
  const inputs = makeStream(9, 9);
  const log = Array.from({ length: 12000 }, () => {
    const r = random(inputs);
    return r < 0.02 ? { drop: true } : r < 0.06 ? { rotate: r < 0.04 ? 1 : -1 } : r < 0.14 ? { shift: r < 0.1 ? -1 : 1 } : r < 0.145 ? { hold: true } : { soft: r > 0.7 };
  });
  const play = (seed) => {
    const s = quads.create({ seed });
    for (const input of log) {
      const before = cells(s);
      const { pieces, rows } = s;
      quads.step(s, input);
      if (s.pieces !== pieces && s.phase === 0) assert.equal(cells(s), before + 4);
      assert.ok(s.rows >= rows);
      if (s.active) assert.ok(fits(s, s.active));
      const top = s.board.findLastIndex(Boolean);
      assert.equal(s.height, Math.floor(top / COLUMNS) + 1);
    }
    return s;
  };
  for (const seed of [1, 22, 333, 4444]) {
    const a = play(seed);
    assert.ok(a.pieces >= 10, `${a.pieces}`);
    assert.deepEqual(play(seed), a);
  }
});

test("links always agree between neighbours, whatever is cleared or pushed up", () => {
  const s = quads.create({ seed: 5, self: 0, roster: [0, 1] });
  const bot = quads.makeBot({ seed: 5, self: 0, skill: 0 });
  for (let i = 0; i < 20000 && s.phase === 0; i++) {
    if (i % 600 === 599) s.junk.push({ from: 1, rows: 1 + (i % 3), stage: 2, age: 0 });
    quads.step(s, bot.play(s));
    for (let row = 0; row < ROWS; row++) {
      for (let x = 0; x < COLUMNS; x++) {
        const at = s.board[row * COLUMNS + x];
        const right = x + 1 < COLUMNS ? s.board[row * COLUMNS + x + 1] : 0;
        const up = row + 1 < ROWS ? s.board[(row + 1) * COLUMNS + x] : 0;
        assert.equal(Boolean(linksOf(at) & LINK.right), Boolean(linksOf(right) & LINK.left));
        assert.equal(Boolean(linksOf(at) & LINK.up), Boolean(linksOf(up) & LINK.down));
      }
    }
  }
  assert.ok(s.pieces > 30);
});
