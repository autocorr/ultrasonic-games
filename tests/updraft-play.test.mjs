// SPDX-License-Identifier: GPL-3.0-or-later
// Updraft: touch and key input, layout and drawing.
import test from "node:test";
import assert from "node:assert/strict";
import updraft from "../site/src/games/updraft/index.js";
import { describeLabel } from "../site/src/games/updraft/render.js";
import { makePractice } from "../site/src/session/practice.js";
import { soundFor } from "../site/src/ui/sounds.js";
import { colors, fakeCanvas } from "./fake-canvas.mjs";

const SIZE = { width: 360, height: 640, dpr: 2 };
function setup(bots = 0) {
  const { state } = makePractice({ game: updraft, seed: 1, bots });
  const at = updraft.layout(state, SIZE);
  const controls = updraft.makeControls();
  controls.resize(at, SIZE.width);
  const place = (x, y) => [at.board.x + (x + 0.5) * at.cell, at.board.y + at.board.h - (y + 0.5) * at.cell];
  return { state, at, controls, place };
}
/** Swipes at 60 events a second and returns all moves. */
function swipe({ controls }, [x0, y0], [x1, y1], ms, { id = 1, lift = true } = {}) {
  controls.down(id, x0, y0, 0);
  const steps = Math.max(1, Math.round(ms / 16));
  for (let i = 1; i <= steps; i++) controls.move(id, x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, (ms * i) / steps);
  if (lift) controls.up(id, x1, y1, ms);
  return controls.take().moves;
}
const does = (moves) => moves.slice(1).map((m) => m.to ?? m.lift);

test("a swipe takes the block under the finger along, row by row", () => {
  const s = setup();
  const moves = swipe(s, s.place(2, 1), s.place(2, 4), 200);
  assert.deepEqual([Math.floor(moves[0].grab.x), Math.floor(moves[0].grab.y)], [2, 1]);
  assert.deepEqual(does(moves), [1, 2, 3, true]);
  assert.deepEqual(does(swipe(s, s.place(2, 3), s.place(3, 1), 200)), [-1, -2, true], "a slant is no matter");
});

test("a flick moves one row; a tap, a rolling thumb and a sideways swipe move none", () => {
  const s = setup();
  const [x, y] = s.place(2, 2);
  assert.deepEqual(does(swipe(s, [x, y], [x + 4, y - 12], 40)), [1, true]);
  assert.deepEqual(does(swipe(s, [x, y], [x, y + 11], 40)), [-1, true]);
  for (const [dx, dy] of [[0, 0], [5, 8], [80, 6]]) assert.deepEqual(does(swipe(s, [x, y], [x + dx, y + dy], 100)), [true], `${dx}, ${dy}`);
});

test("only a fast upward end of a swipe is a flick", () => {
  const flicked = (from, to, ms) => Boolean(swipe(...from, to, ms).at(-1).flick);
  const s = setup();
  assert.equal(flicked([s, s.place(2, 3)], s.place(2, 5), 80), true);
  assert.equal(flicked([s, s.place(2, 3)], s.place(2, 3.35), 40), true, "a short one too");
  assert.equal(flicked([s, s.place(2, 3)], s.place(2, 5), 1200), false, "a slow drag");
  assert.equal(flicked([s, s.place(2, 3)], s.place(2, 1), 80), false, "down");
  assert.equal(flicked([s, s.place(2, 3)], s.place(2, 3), 50), false, "a tap");
  // The finger may rest first.
  const [x, y] = s.place(2, 3);
  s.controls.down(1, x, y, 0);
  s.controls.move(1, x, y, 2000);
  s.controls.move(1, x, y - 30, 2040);
  s.controls.up(1, x, y - 60, 2070);
  assert.equal(s.controls.take().moves.at(-1).flick, true);
});

test("a swipe taken back undoes itself, and a shaky finger does nothing", () => {
  const s = setup();
  const [x, y] = s.place(2, 2);
  assert.deepEqual(does(swipe(s, [x, y], [x, y - 20], 60, { lift: false })), [1]);
  for (let i = 0; i < 20; i++) s.controls.move(1, x, y - 20 + (i % 2 ? 3 : -3), 100 + i);
  assert.equal(s.controls.take().moves, undefined);
  s.controls.up(1, x, y, 200);
  assert.deepEqual(s.controls.take().moves.map((m) => m.to ?? m.lift), [0, true]);
});

test("the hurry button works while held; two fingers play at once; a lost pointer lets go", () => {
  const s = setup();
  const { hurry } = s.at;
  s.controls.down(1, hurry.x + 5, hurry.y + 5, 0);
  assert.equal(s.controls.take().hurry, true);
  assert.equal(s.controls.take().hurry, true);
  s.controls.up(1, hurry.x + 5, hurry.y + 5, 500);
  assert.deepEqual(s.controls.take(), {});
  s.controls.down(3, ...s.place(0, 0), 0);
  s.controls.down(4, ...s.place(5, 0), 0);
  const [a, b] = s.controls.take().moves;
  assert.notEqual(a.finger, b.finger);
  s.controls.cancel(3);
  assert.deepEqual(s.controls.take().moves, [{ finger: a.finger, lift: true }]);
});

test("a countdown forgets swipes, but a finger resting on a block has it at the start", () => {
  const s = setup();
  swipe(s, s.place(1, 1), s.place(1, 3), 60, { lift: false });
  s.controls.keyDown("Space");
  s.controls.begin(1000);
  const input = s.controls.take();
  assert.equal(input.swap, undefined);
  assert.equal(Math.floor(input.moves.at(-1).grab.y), 3);
  s.controls.up(1, ...s.place(1, 4), 1100);
  assert.deepEqual(s.controls.take().moves.map((m) => m.to ?? m.lift), [1, true], "rows count from there");
  s.controls.release();
  assert.ok(s.controls.take().moves.every((m) => m.lift));
});

test("keys point, repeat, swap and hurry", () => {
  const { controls } = setup();
  controls.keyDown("ArrowLeft");
  const steps = Array.from({ length: 22 }, () => controls.take().cursor?.x ?? 0);
  assert.equal(steps[0], -1);
  assert.equal(steps.filter(Boolean).length, 3);
  controls.keyUp("ArrowLeft");
  for (const key of ["ArrowUp", "Space", "ShiftLeft", "KeyF"]) controls.keyDown(key);
  assert.deepEqual(controls.take(), { cursor: { x: 0, y: 1 }, swap: true, hurry: true, shoot: true });
  assert.deepEqual(controls.take(), { hurry: true });
  assert.ok(controls.uses("ArrowDown") && !controls.uses("KeyQ"));
});

test("everything fits on every screen, with blocks big enough to touch on phones", () => {
  for (const [width, height] of [[320, 480], [360, 560], [360, 740], [390, 660], [430, 850], [740, 330], [820, 1100], [1920, 950]]) {
    for (const dpr of [1, 2, 2.625, 3]) {
      for (const bots of [0, 1, 3, 5]) {
        const { state } = makePractice({ game: updraft, seed: 1, bots });
        const at = updraft.layout(state, { width, height, dpr });
        const name = `${width}x${height}@${dpr} ${bots}`;
        assert.ok(Math.abs(at.cell * dpr - Math.round(at.cell * dpr)) < 1e-6, name);
        assert.ok(at.meter.x >= 0 && at.board.x + at.board.w <= width, name);
        assert.ok(at.board.y >= 52 && at.board.y + at.board.h <= height, name);
        for (const box of [at.stats, at.hurry, at.aim].filter(Boolean)) {
          assert.ok(box.x >= 0 && box.x + box.w <= width + 0.01 && box.y >= 52 && box.y + box.h <= height, name);
          const apart = box.x >= at.board.x + at.board.w || box.y + box.h <= at.board.y || box.x + box.w <= at.meter.x;
          assert.ok(apart, `${name}: nothing covers the board`);
        }
        for (const box of [at.hurry, at.aim].filter(Boolean)) assert.ok(box.w >= 48 && box.h >= 48, name);
        if (at.aim) assert.ok(at.aim.x + at.aim.w <= at.hurry.x || at.aim.y + at.aim.h <= at.hurry.y, name);
        if (height > width && width >= 360 && height >= 600) assert.ok(at.cell >= 39, `${name}: cell ${at.cell}`);
      }
    }
  }
});

test("drawing never changes the game and copes with every state of a match", () => {
  const seen = new Set();
  for (const [seed, skill] of [[6, 1], [7, 0]]) { // one match to win, one to lose
    const match = makePractice({ game: updraft, seed, bots: 3, skill: skill ? 1 : 2 });
    const me = updraft.makeBot({ seed: 7, self: 0, skill });
    const view = { width: 360, height: 640, colors, layout: updraft.layout(match.state, SIZE) };
    for (let i = 0; i < 15000; i++) {
      match.tick(i === 5 ? { cursor: { x: 1, y: 0 } } : me.play(match.state));
      if (i % 37) continue;
      const { state } = match;
      if (state.rafts.some((raft) => raft.v > 0)) seen.add("rising");
      if (state.rafts.some((raft) => raft.v < 0)) seen.add("sinking");
      if (state.ground.flat().some((block) => block.hot)) seen.add("cooling");
      if (state.ground.flat().some((block) => block.kind === 7)) seen.add("weights");
      if (state.shots.length) seen.add("shot");
      if (state.topped) seen.add("topped");
      if (state.phase === 1) seen.add("lost");
      if (state.label) seen.add("label");
      const before = structuredClone(state);
      const { ctx, calls } = fakeCanvas();
      updraft.render(state, { ...view, ctx, still: i % 2 === 0 });
      assert.ok(calls.length > 40);
      assert.deepEqual(state, before);
    }
  }
  assert.deepEqual([...seen].sort(), ["cooling", "label", "lost", "rising", "sinking", "topped", "weights"]);
});

test("lifts and flights are put into words and sounds", () => {
  assert.deepEqual([describeLabel({ lift: 2, size: 0 }), describeLabel({ lift: 0, size: 9 })], ["Lift 2", "9 away"]);
  assert.deepEqual([{ type: "lift" }, { type: "clear", size: 3, chain: 1 }, { type: "clear", size: 5, chain: 1 }, { type: "clear", size: 5, chain: 2 }].map(soundFor),
    ["lift", "clear", "big", "chain"]);
});
