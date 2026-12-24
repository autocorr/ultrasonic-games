// SPDX-License-Identifier: GPL-3.0-or-later
// Touch and key input, layout and drawing.
import test from "node:test";
import assert from "node:assert/strict";
import quads from "../site/src/games/quads/index.js";
import { aimKey, describeClear } from "../site/src/games/quads/render.js";
import { AIM } from "../site/src/games/quads/versus.js";
import { makePractice } from "../site/src/session/practice.js";
import { Controls } from "../site/src/ui/controls.js";
import { soundFor } from "../site/src/ui/sounds.js";

const CELL = 26;
const make = () => new Controls({ cell: CELL, width: 360 });
/** Moves a finger in a straight line at 60 events a second. Returns what `up` returned and the inputs on the way. */
function swipe(controls, [x0, y0], [x1, y1], ms, { lift = true, id = 1, from = 0 } = {}) {
  const steps = Math.max(1, Math.round(ms / 16));
  const inputs = [];
  controls.down(id, x0, y0, from);
  for (let i = 1; i <= steps; i++) {
    const at = i / steps;
    controls.move(id, x0 + (x1 - x0) * at, y0 + (y1 - y0) * at, from + ms * at);
    inputs.push(controls.take(from + ms * at));
  }
  const tap = lift ? controls.up(id, x1, y1, from + ms) : null;
  inputs.push(controls.take(from + ms));
  return { tap, inputs, shift: inputs.reduce((n, i) => n + (i.shift ?? 0), 0) };
}

test("dragging moves one column per cell, either way and back", () => {
  assert.equal(swipe(make(), [100, 300], [100 + 3.4 * CELL, 300], 400).shift, 3);
  assert.equal(swipe(make(), [200, 300], [200 - 5.2 * CELL, 310], 500).shift, -5);
  const c = make();
  assert.equal(swipe(c, [100, 300], [100 + 3 * CELL, 300], 300, { lift: false }).shift, 3);
  c.move(1, 100, 300, 400);
  assert.equal(c.take(400).shift, -3);
});

test("a tap is reported, and turns by side", () => {
  const c = make();
  c.down(1, 300, 400, 0);
  assert.deepEqual(c.up(1, 303, 402, 90), { x: 300, y: 400 });
  c.turnAt(300);
  assert.equal(c.take(100).rotate, 1);
  c.turnAt(20);
  assert.equal(c.take(120).rotate, -1);
  c.down(1, 300, 400, 0);
  assert.equal(c.up(1, 300, 400, 900), null, "a long press does nothing");
});

test("a flick down drops, a flick up holds, and neither also pulls", () => {
  const down = swipe(make(), [200, 300], [206, 400], 120);
  assert.ok(down.inputs.at(-1).drop);
  assert.ok(down.inputs.every((i) => !i.soft && !i.shift && !i.hold));
  const up = swipe(make(), [200, 400], [190, 310], 120);
  assert.ok(up.inputs.at(-1).hold);
  assert.ok(up.inputs.every((i) => !i.drop && !i.soft));
});

test("a slow pull falls faster and never drops; a sideways flick never drops", () => {
  const pull = swipe(make(), [200, 300], [203, 420], 900);
  assert.ok(pull.inputs.some((i) => i.soft));
  assert.ok(pull.inputs.every((i) => !i.drop && !i.shift));
  const side = swipe(make(), [100, 300], [220, 340], 120);
  assert.equal(side.shift, 4);
  assert.ok(side.inputs.every((i) => !i.drop));
});

test("a finger still pulling when a piece lands does not rush the next one", () => {
  const c = make();
  swipe(c, [200, 300], [200, 400], 500, { lift: false });
  assert.equal(c.take(510).soft, true);
  c.newPiece(520);
  assert.equal(c.take(800).soft, false);
  c.move(1, 200, 440, 900);
  assert.equal(c.take(900).soft, true);
});

test("a drag can turn into a drop without lifting", () => {
  const c = make();
  swipe(c, [100, 300], [100 + 2 * CELL, 300], 300, { lift: false });
  for (let i = 1; i <= 6; i++) c.move(1, 152, 300 + 18 * i, 300 + 16 * i);
  c.up(1, 152, 408, 396);
  assert.equal(c.take(400).drop, true);
});

test("a flick begun on one piece never drops or holds the next", () => {
  for (const y of [420, 180]) {
    const c = make();
    c.down(1, 200, 300, 0);
    const at = (i) => 300 + ((y - 300) * i) / 6;
    for (let i = 1; i <= 3; i++) c.move(1, 200, at(i), i * 16);
    c.newPiece(50);
    for (let i = 4; i <= 6; i++) c.move(1, 200, at(i), i * 16);
    c.up(1, 200, y, 97);
    const input = c.take(100);
    assert.ok(!input.drop && !input.hold);
  }
  // Moving the new piece first makes the gesture its own.
  const c = make();
  swipe(c, [100, 300], [100 + CELL, 300], 100, { lift: false });
  c.newPiece(110);
  for (let i = 1; i <= 4; i++) c.move(1, 126 + 7 * i, 300, 110 + 16 * i);
  for (let i = 1; i <= 6; i++) c.move(1, 154, 300 + 16 * i, 180 + 16 * i);
  c.up(1, 154, 396, 277);
  assert.equal(c.take(280).drop, true);
});

test("a flick works however long the finger rested first", () => {
  for (const rest of [0, 100, 300, 2000]) {
    const c = make();
    c.down(1, 200, 300, 0);
    for (let i = 1; i <= 4; i++) c.move(1, 200, 300 + 20 * i, rest + 15 * i);
    c.up(1, 200, 380, rest + 61);
    assert.equal(c.take(rest + 62).drop, true, `${rest} ms`);
  }
  // Resting again before lifting is no flick.
  const c = make();
  swipe(c, [200, 300], [200, 330], 200, { lift: false });
  c.up(1, 200, 330, 700);
  assert.ok(!c.take(701).drop);
});

test("a countdown forgets what was done, but not what is held", () => {
  const c = make();
  swipe(c, [200, 300], [200, 420], 100);
  c.keyDown("Space");
  c.keyDown("ArrowLeft");
  c.down(2, 100, 300, 300);
  c.begin(1000);
  assert.deepEqual(c.take(1000), { soft: false });
  for (let i = 0; i < 12; i++) c.take(1001 + i);
  assert.equal(c.take(1014).shift ?? c.take(1015).shift, -1);
  c.keyUp("ArrowLeft");
  c.move(2, 100 + 2.2 * CELL, 300, 1100);
  assert.equal(c.take(1100).shift, 2);
});

test("a second finger may tap, but does not drag as well", () => {
  const c = make();
  swipe(c, [100, 300], [100 + CELL, 300], 100, { lift: false });
  const second = swipe(c, [250, 500], [250 + 4 * CELL, 500], 100, { id: 2, from: 100 });
  assert.deepEqual([second.shift, second.tap], [0, null]);
  c.down(3, 300, 500, 300);
  assert.deepEqual(c.up(3, 300, 500, 350), { x: 300, y: 500 });
  // Once the first is lifted, the other takes over.
  c.down(4, 200, 500, 400);
  c.up(1, 126, 300, 420);
  c.move(4, 200 + 2.1 * CELL, 500, 500);
  assert.equal(c.take(500).shift, 2);
});

test("a pull can turn into a drag, and a slanting sideways flick is not a drop", () => {
  const c = make();
  swipe(c, [200, 300], [200, 340], 400, { lift: false });
  assert.equal(c.take(401).soft, true);
  c.move(1, 200 + 2.1 * CELL, 345, 500);
  const input = c.take(500);
  assert.deepEqual([input.shift, input.soft], [2, false]);
  assert.ok(!swipe(make(), [100, 300], [170, 370], 100).inputs.at(-1).drop);
  // And a drag into a pull.
  swipe(c, [100, 300], [100 + 2 * CELL, 300], 200, { lift: false, id: 5, from: 1000 });
  c.cancel(1);
  const d = make();
  swipe(d, [100, 300], [100 + 2 * CELL, 300], 200, { lift: false });
  d.move(1, 152, 300 + 2 * CELL, 400);
  d.move(1, 152, 300 + 2.5 * CELL, 600);
  assert.equal(d.take(600).soft, true);
  d.release();
  assert.equal(d.take(601).soft, false);
  d.move(1, 300, 300, 700);
  assert.equal(d.take(700).shift, undefined);
});

test("keys: one step at once, then repeats; the newer direction wins", () => {
  const c = make();
  c.keyDown("ArrowLeft");
  const shifts = Array.from({ length: 20 }, (_, i) => c.take(i).shift ?? 0);
  assert.deepEqual(shifts, [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, 0, -1, 0, -1, 0, -1, 0, -1]);
  c.keyDown("ArrowRight");
  assert.equal(c.take(21).shift, 1);
  c.keyUp("ArrowRight");
  c.keyDown("ArrowUp");
  c.keyDown("ArrowDown");
  assert.deepEqual(c.take(22), { shift: 0, rotate: 1, soft: true });
  c.keyDown("KeyX");
  assert.equal(c.take(23).rotate, 1, "another key for the same move also counts");
  c.release();
  assert.deepEqual(c.take(24), { soft: false });
});

/** Records every drawing call and refuses NaN. */
function fakeCanvas() {
  const calls = [];
  const target = {};
  const ctx = new Proxy(target, {
    get: (_, name) => target[name] ?? ((...args) => {
      for (const a of args.flat()) if (typeof a === "number") assert.ok(Number.isFinite(a), `${String(name)}(${args})`);
      calls.push([name, ...args]);
      return { width: 50 };
    }),
    set: (_, name, value) => {
      target[name] = value;
      return true;
    },
  });
  return { ctx, calls };
}
const colors = { bg: "#fff", ink: "#000", muted: "#555", line: "#ccc", accents: ["#1", "#2", "#3", "#4"], pieces: ["#a", "#b", "#c", "#d", "#e", "#f", "#g"] };

test("everything fits on every screen, on whole device pixels, with controls of 48 px", () => {
  for (const [width, height] of [[320, 480], [360, 560], [360, 740], [390, 660], [740, 330], [820, 1100], [1920, 950]]) {
    for (const dpr of [1, 2, 2.625, 3]) {
      for (const bots of [0, 1, 3, 5]) {
        const { state } = makePractice({ game: quads, seed: 1, bots });
        const at = quads.layout(state, { width, height, dpr });
        const name = `${width}x${height}@${dpr} ${bots}`;
        const whole = (v) => assert.ok(Math.abs(v * dpr - Math.round(v * dpr)) < 1e-6, `${name}: ${v}`);
        [at.cell, at.board.x - at.meter.x - at.meter.w].forEach(whole);
        assert.ok(at.cell >= 8, `${name}: cell ${at.cell}`);
        assert.ok(at.meter.x >= 0 && at.side.x + at.side.w <= width + 0.01, name);
        assert.ok(at.board.y - at.cell >= 52 && at.board.y + at.board.h <= height, name);
        for (const card of at.cards) {
          assert.ok(card.x >= 56 && card.x + card.w <= width && card.h >= 48, name);
          if (width >= 360) assert.ok(card.w >= 48, `${name}: card ${card.w}`);
        }
        if (at.aim) assert.ok(at.aim.w >= 48 && at.aim.h >= 48, name);
      }
    }
  }
});

test("drawing never changes the game and copes with every state of a match", () => {
  const match = makePractice({ game: quads, seed: 6, bots: 3, skill: 1 });
  const me = quads.makeBot({ seed: 7, self: 0, skill: 0 });
  const view = { ctx: null, width: 360, height: 640, colors, layout: quads.layout(match.state, { width: 360, height: 640, dpr: 2 }) };
  for (let i = 0; i < 16000; i++) {
    match.tick(me.play(match.state));
    if (i % 37) continue;
    const before = structuredClone(match.state);
    const { ctx, calls } = fakeCanvas();
    quads.render(match.state, { ...view, ctx, still: i % 2 === 0 });
    assert.ok(calls.length > 100);
    assert.deepEqual(match.state, before);
  }
  assert.equal(match.state.phase, 1, "it was drawn lost as well");
});

test("tapping a player or the aim button chooses an aim; elsewhere it is a turn", () => {
  const { state } = makePractice({ game: quads, seed: 1, bots: 3 });
  const at = quads.layout(state, { width: 360, height: 640, dpr: 2 });
  const middle = (b) => [b.x + b.w / 2, b.y + b.h / 2];
  assert.deepEqual(quads.tapAt(state, at, ...middle(at.cards[1])), { aim: 2 });
  assert.deepEqual(quads.tapAt(state, at, ...middle(at.aim)), { aim: AIM.attackers });
  assert.equal(quads.tapAt(state, at, ...middle(at.board)), null);
  state.peers[2].phase = 1;
  assert.deepEqual(quads.tapAt(state, at, ...middle(at.cards[1])), {}, "a player who is out is no target, nor a turn");
  const two = makePractice({ game: quads, seed: 1, bots: 1 }).state;
  assert.equal(quads.layout(two, { width: 360, height: 640 }).aim, null);
  assert.equal(aimKey(4), AIM.finish);
  assert.equal(aimKey(5), undefined);
});

test("clears are put into words and sounds", () => {
  const clear = { type: "clear", rows: 4, spin: "none", combo: 2, backToBack: true, perfect: false, sent: 3, cancelled: 2 };
  assert.deepEqual(describeClear(clear), ["Quad", "Back to back", "Combo 2", "Blocked 2", "Sent 3"]);
  assert.deepEqual(describeClear({ ...clear, rows: 0, spin: "full", combo: 0, backToBack: false, sent: 0, cancelled: 0 }), ["Spin"]);
  assert.equal(soundFor(clear), "big");
  assert.equal(soundFor({ ...clear, rows: 1 }), "clear");
  assert.equal(soundFor({ type: "unknown" }), null);
});
