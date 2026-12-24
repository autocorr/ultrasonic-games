// SPDX-License-Identifier: GPL-3.0-or-later
// Trios: touch and key input, layout and drawing.
import test from "node:test";
import assert from "node:assert/strict";
import trios from "../site/src/games/trios/index.js";
import { describeClear } from "../site/src/games/trios/render.js";
import { makePractice } from "../site/src/session/practice.js";
import { step } from "../site/src/games/trios/rules.js";
import { soundFor } from "../site/src/ui/sounds.js";
import { colors, fakeCanvas } from "./fake-canvas.mjs";

const SIZE = { width: 360, height: 640, dpr: 2 };
function setup(bots = 0) {
  const { state } = makePractice({ game: trios, seed: 1, bots });
  const at = trios.layout(state, SIZE);
  const controls = trios.makeControls();
  controls.resize(at, SIZE.width);
  /** The middle of a cell, or another part of it. */
  const place = (x, y, fx = 0.5) => [at.board.x + (x + fx) * at.cell, at.board.y + at.board.h - (y + 0.5) * at.cell];
  return { state, at, controls, place };
}
/** Swipes at 60 events a second and returns all moves. */
function swipe({ controls }, [x0, y0], [x1, y1], ms, { id = 1, lift = true } = {}) {
  const moves = [];
  const inputs = [];
  const take = () => {
    const input = controls.take();
    inputs.push(input);
    moves.push(...(input.moves ?? []));
  };
  controls.down(id, x0, y0, 0);
  const steps = Math.max(1, Math.round(ms / 16));
  for (let i = 1; i <= steps; i++) {
    controls.move(id, x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, (ms * i) / steps);
    take();
  }
  if (lift) controls.up(id, x1, y1, ms);
  take();
  return { moves, inputs };
}

test("a swipe takes the block under the finger along, column by column", () => {
  const s = setup();
  const { moves } = swipe(s, s.place(1, 2), s.place(4, 2), 200);
  assert.deepEqual([Math.floor(moves[0].grab.x), Math.floor(moves[0].grab.y)], [1, 2]);
  assert.deepEqual(moves.slice(1, -1).map((m) => m.to), [2, 3, 4]);
  assert.equal(moves.at(-1).lift, true);
});

test("a short swipe swaps once that way, wherever in the block it began; a tap goes to the nearer side", () => {
  for (const fx of [0.1, 0.5, 0.9]) {
    const s = setup();
    const [x, y] = s.place(2, 2, fx);
    for (const [dx, dy, to] of [[14, 3, 3], [-14, -3, 1], [20, -23, 3], [-25, 35, 1], [30, 0, 3]]) {
      assert.deepEqual(swipe(s, [x, y], [x + dx, y + dy], 60).moves.slice(1).map((m) => m.to ?? m.lift), [to, true], `${dx}, ${dy}`);
    }
  }
  const s = setup();
  for (const [fx, by] of [[0.2, -1], [0.8, 1]]) assert.equal(swipe(s, s.place(2, 2, fx), s.place(2, 2, fx), 50).moves.at(-1).by, by);
  const [x, y] = s.place(2, 2, 0.8);
  for (const [dx, dy] of [[4, 9.5], [3, 12], [8, -9], [9, 20]]) assert.equal(swipe(s, [x, y], [x + dx, y + dy], 100).moves.at(-1).by, 1, "a thumb that rolls");
  assert.equal(swipe(s, s.place(2, 2), s.place(2, 2), 900).moves.at(-1).lift, true, "a long press does nothing");
});

test("a swipe answers before the finger lifts, and one taken back undoes itself", () => {
  const s = setup();
  const [x, y] = s.place(2, 2);
  assert.equal(swipe(s, [x, y], [x + 18, y], 60, { lift: false }).moves[1].to, 3);
  s.controls.move(1, x + 30, y, 100);
  s.controls.up(1, x + 5, y, 200);
  assert.deepEqual(s.controls.take(200).moves.map((m) => m.to ?? m.lift), [2, true]);
});

test("a lost pointer lets go of its block", () => {
  const s = setup();
  swipe(s, s.place(1, 2), s.place(2, 2), 60, { lift: false });
  s.controls.cancel(1);
  assert.deepEqual(s.controls.take(100).moves.map((m) => m.lift), [true]);
});

test("a shaky finger does not swap back and forth", () => {
  const s = setup();
  swipe(s, s.place(1, 2), s.place(1.6, 2), 100, { lift: false });
  const [x, y] = s.place(1.5, 2);
  for (let i = 0; i < 20; i++) s.controls.move(1, x + (i % 2 ? 3 : -3), y, 100 + i);
  assert.equal(s.controls.take().moves, undefined);
});

test("swiping up raises while the finger stays, and even a flick counts; sideways never raises", () => {
  const s = setup();
  const { inputs, moves } = swipe(s, s.place(2, 2), s.place(2, 4), 100, { lift: false });
  assert.equal(inputs.filter((i) => i.raise).length, 1);
  assert.ok(moves.some((m) => m.lift));
  assert.equal(s.controls.take(300).raise, undefined, "one swipe is one row");
  assert.equal(s.controls.take(600).raise, true, "staying there raises more");
  s.controls.up(1, ...s.place(2, 4), 200);
  assert.deepEqual(s.controls.take(), {});
  assert.ok(swipe(setup(), s.place(1, 2), s.place(4, 2.9), 100).inputs.every((i) => !i.raise));
  const flick = setup();
  flick.controls.down(1, ...flick.place(2, 2), 0);
  flick.controls.up(1, ...flick.place(2, 3.5), 40);
  assert.equal(flick.controls.take().raise, true);
});

test("the raise button works while held; two fingers play at once", () => {
  const s = setup();
  const { raise } = s.at;
  s.controls.down(1, raise.x + 5, raise.y + 5, 0);
  assert.equal(s.controls.take().raise, true);
  assert.equal(s.controls.take().raise, true);
  const { moves } = swipe(s, s.place(1, 2), s.place(2, 2), 60, { id: 2 });
  assert.equal(moves[1].to, 2);
  s.controls.up(1, raise.x + 5, raise.y + 5, 500);
  assert.equal(s.controls.take().raise, undefined);
  s.controls.down(3, ...s.place(0, 0), 0);
  s.controls.down(4, ...s.place(5, 0), 0);
  const [a, b] = s.controls.take().moves;
  assert.notEqual(a.finger, b.finger);
});

test("a countdown forgets swipes, but a finger resting on a block has it at the start", () => {
  const s = setup();
  swipe(s, s.place(1, 2), s.place(3, 2), 60, { lift: false });
  s.controls.keyDown("Space");
  s.controls.begin(1000);
  const input = s.controls.take();
  assert.equal(input.swap, undefined);
  assert.equal(Math.floor(input.moves.at(-1).grab.x), 3);
  s.controls.release();
  assert.ok(s.controls.take().moves.every((m) => m.lift));
  s.controls.move(1, 0, 0, 1100);
  assert.deepEqual(s.controls.take(), {});
});

test("keys point, repeat, swap and raise", () => {
  const { controls } = setup();
  controls.keyDown("ArrowLeft");
  const steps = Array.from({ length: 22 }, () => controls.take().cursor?.x ?? 0);
  assert.equal(steps[0], -1);
  assert.deepEqual(steps.slice(1, 15).filter(Boolean).length, 0);
  assert.equal(steps.filter(Boolean).length, 3);
  controls.keyUp("ArrowLeft");
  controls.keyDown("ArrowUp");
  controls.keyDown("Space");
  controls.keyDown("ShiftLeft");
  assert.deepEqual(controls.take(), { cursor: { x: 0, y: 1 }, swap: true, raise: true });
  assert.deepEqual(controls.take(), { raise: true });
  assert.ok(controls.uses("ArrowDown") && !controls.uses("KeyQ"));
});

test("everything fits on every screen, with blocks big enough to touch on phones", () => {
  for (const [width, height] of [[320, 480], [360, 560], [360, 740], [390, 660], [430, 850], [740, 330], [820, 1100], [1920, 950]]) {
    for (const dpr of [1, 2, 2.625, 3]) {
      for (const bots of [0, 1, 3, 5]) {
        const { state } = makePractice({ game: trios, seed: 1, bots });
        const at = trios.layout(state, { width, height, dpr });
        const name = `${width}x${height}@${dpr} ${bots}`;
        assert.ok(Math.abs(at.cell * dpr - Math.round(at.cell * dpr)) < 1e-6, name);
        assert.ok(at.meter.x >= 0 && at.side.x + at.side.w <= width + 0.01, name);
        assert.ok(at.board.y >= 52 && at.board.y + at.board.h <= height, name);
        assert.ok(at.raise.w >= 48 && at.raise.y + at.raise.h <= height, name);
        if (height > width && width >= 360 && height >= 600) assert.ok(at.cell >= 40 && at.raise.h >= 96, `${name}: cell ${at.cell}`);
        if (at.aim) assert.ok(at.aim.w >= 48 && at.aim.y + at.aim.h < at.raise.y, name);
      }
    }
  }
});

test("drawing never changes the game and copes with every state of a match", () => {
  const match = makePractice({ game: trios, seed: 6, bots: 3, skill: 1 });
  const me = trios.makeBot({ seed: 7, self: 0, skill: 0 });
  const view = { width: 360, height: 640, colors, layout: trios.layout(match.state, SIZE) };
  const seen = new Set();
  for (let i = 0; i < 20000; i++) {
    match.tick(i === 5 ? { cursor: { x: 1, y: 0 } } : me.play(match.state));
    if (i % 37) continue;
    if (match.state.slabs.some((s) => s.opening)) seen.add("opening");
    if (match.state.topped) seen.add("topped");
    if (match.state.label) seen.add("label");
    const before = structuredClone(match.state);
    const { ctx, calls } = fakeCanvas();
    trios.render(match.state, { ...view, ctx, still: i % 2 === 0 });
    assert.ok(calls.length > 60);
    assert.deepEqual(match.state, before);
  }
  assert.equal(match.state.phase, 1, "it was drawn lost as well");
  assert.deepEqual([...seen].sort(), ["label", "opening", "topped"]);
});

test("clears are put into words and sounds", () => {
  assert.deepEqual(describeClear({ size: 5, chain: 2 }), ["Chain 2", "5 at once"]);
  const clear = { type: "clear", size: 3, chain: 1 };
  assert.deepEqual([soundFor(clear), soundFor({ ...clear, size: 4 }), soundFor({ ...clear, chain: 2 }), soundFor({ type: "swap" })], ["clear", "big", "chain", "swap"]);
});
