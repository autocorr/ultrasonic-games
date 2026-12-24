// SPDX-License-Identifier: GPL-3.0-or-later
// The block-swapping rules (architecture section 8.3). Pure and deterministic: no clock, no DOM, no Math.random.

import { makeStream, randomInt } from "../../shared/random.js";
import { ageJunk, attackersOf, badgesOf, beginTick, isSolo, launch, lose, matchLevel, newVersus, strengthen, warningTicks } from "../shared/versus.js";

export const COLUMNS = 6;
export const VISIBLE_ROWS = 12;
/** Rows above the visible ones hold junk that has not found room. */
export const ROWS = 40;
const SIZE = ROWS * COLUMNS;
/** Blocks are kinds 1 to 5. */
export const KINDS = 5;
export const JUNK = 6;

/** What a cell is doing. An empty cell can only rest or take part in a swap. */
export const MODE = { rest: 0, swap: 1, hover: 2, fall: 3, clear: 4 };
export const SWAP_TICKS = 4;
const HOVER_TICKS = 10; // blocks hang for a moment before they fall
const HELD_TICKS = 24; // a held block hangs longer, so a slow finger can still take it over a gap
const FALL_TICKS = 2; // per row
const FLASH_TICKS = 40; // at level 1; every pause below shrinks as the level rises
const POP_TICKS = 6; // blocks vanish one after another
const SOLID_TICKS = 8; // a match shows solid for a moment, then hollow
export const REVEAL_TICKS = 4;
export const GRACE_TICKS = 150; // how long the stack may touch the top
const GRACE_BACK = 60; // what a clear gives back
const MAX_STOP = 300;
const RAISE_TICKS = 12;
const PATIENCE_TICKS = 20; // how long a swap waits for a busy place
export const LABEL_TICKS = 60;

// Ticks to rise one row. A match starts faster than a solo game.
const RISE_SOLO = [660, 540, 440, 360, 290, 230, 180, 140, 110, 85, 65];
const RISE_MATCH = [420, 330, 260, 200, 155, 120, 90, 70, 55, 45, 36];
export const MAX_LEVEL = RISE_SOLO.length;
const BLOCKS_PER_LEVEL = 30; // alone
const START_ROWS = 5;
const ROW_STREAM = 1;

const NO_INPUT = Object.freeze({});
const at = (x, y) => y * COLUMNS + x;

/** @param {{seed: number, self?: number, roster?: number[]}} options */
export function create(options) {
  const state = {
    ...newVersus(options, { perRow: 2, joins: true }),
    kind: new Uint8Array(SIZE), mode: new Uint8Array(SIZE),
    timer: new Uint16Array(SIZE), // ticks left in this mode
    popAt: new Uint16Array(SIZE), // a clearing block is gone from view once its timer is this low
    showUntil: new Uint16Array(SIZE), // and is drawn hollow once it is this low
    slide: new Int8Array(SIZE), // where a swapping block came from: -1 left, 1 right
    chained: new Uint8Array(SIZE), // set on blocks that fall because something below them was cleared
    slabs: [], // junk: {x, y, w, h, from, opening, reveal, revealAt, falling}
    rowRandom: makeStream(options.seed, ROW_STREAM), coming: [],
    rise: 0, raised: 0, raising: false, // `rise` is the part of the next row that shows
    stop: 0, grace: GRACE_TICKS, topped: false, height: 0,
    fingers: [null, null, null, null], cursor: null, wantSwap: 0,
    cleared: 0, score: 0, chain: 1, longest: 1,
    label: null,
  };
  for (let y = 0; y < START_ROWS; y++) {
    dealRow(state);
    state.kind.set(state.coming, at(0, y));
  }
  // Uneven on top: the same for everyone, as all rows are.
  dealRow(state);
  for (let n = 0; n < 3; n++) {
    const x = randomInt(state.rowRandom, COLUMNS);
    state.kind[at(x, START_ROWS)] = state.coming[x];
  }
  dealRow(state);
  measure(state);
  return state;
}

/** Current pace. Alone it follows blocks cleared; against others, time and how many are left. */
export function speedOf(state) {
  const level = Math.min(MAX_LEVEL, isSolo(state) ? 1 + Math.floor(state.cleared / BLOCKS_PER_LEVEL) : matchLevel(state));
  const calm = 1 - (0.8 * (level - 1)) / (MAX_LEVEL - 1); // 1 at the first level, 0.2 at the last
  return {
    level, rise: (isSolo(state) ? RISE_SOLO : RISE_MATCH)[level - 1], stage: warningTicks(state, level),
    flash: Math.round(FLASH_TICKS * calm), pop: Math.ceil(POP_TICKS * calm), grace: Math.round(GRACE_TICKS * calm),
    stop: Math.round(MAX_STOP * calm),
  };
}

/**
 * Half rows of junk one clear is worth, before it cancels anything.
 * @param {{size: number, chain: number, attackers?: number, badges?: number}} clear `size` is blocks cleared at once
 */
export function attackOf({ size, chain, attackers = 0, badges = 0 }) {
  const base = size - 3 + (chain > 1 ? chain : 0);
  return base ? strengthen(base, { attackers, badges }) : 0;
}

/**
 * Advances one tick.
 * @param {object} state
 * @param {{moves?: object[], raise?: boolean, cursor?: {x: number, y: number}, swap?: boolean, aim?: number}} [input]
 *   `moves` are what fingers did, in order; see `applyMove`. `raise` is held, not pressed.
 */
export function step(state, input = NO_INPUT) {
  if (!beginTick(state, input)) return;
  const speed = speedOf(state);
  ageJunk(state, speed.stage);
  for (const move of input.moves ?? []) applyMove(state, move);
  applyCursor(state, input);

  runTimers(state);
  moveFingers(state);
  gravity(state);
  // A clear ends a raise begun before it, or its pause would be lost. A new press counts, and waits if it must.
  if (clearMatches(state, speed)) state.raising = false;
  if (input.raise) state.raising = true;

  const clearing = state.mode.includes(MODE.clear);
  const chaining = state.chained.includes(1);
  if (!clearing && !chaining) state.chain = 1;
  const busy = clearing || chaining || state.slabs.some((slab) => slab.falling);
  measure(state);
  if (busy) return;
  if (state.junk[0]?.stage === 2 && dropJunk(state)) return;
  climb(state, input, speed);
}

// ---- Swapping -----------------------------------------------------------------

/**
 * One finger's doing. Every move names its `finger`:
 * - `grab: {x, y}`: takes the block at this place, in cells from the bottom left of the board
 * - `to`: the column to take it to. Nothing happens in an empty cell
 * - `by`: swaps once to that side, or to the other at the edge, then lets go. In an empty cell it fetches the block from there
 * - `lift`: lets go once the block has got there
 */
function applyMove(state, { finger, grab, to, by, lift }) {
  if (grab) {
    const x = Math.min(COLUMNS - 1, Math.max(0, Math.floor(grab.x)));
    const up = grab.y - state.rise;
    let y = Math.min(VISIBLE_ROWS - 1, Math.max(0, Math.floor(up)));
    // A finger just above a block means that block.
    if (y > 0 && !state.kind[at(x, y)] && state.kind[at(x, y - 1)] && up - y < 0.4) y--;
    const usable = state.kind[at(x, y)] !== JUNK && state.mode[at(x, y)] !== MODE.clear;
    state.fingers[finger] = usable ? { x, y, to: x, lifted: false, patience: PATIENCE_TICKS } : null;
  }
  const held = state.fingers[finger];
  if (!held) return;
  if (to !== undefined && state.kind[at(held.x, held.y)]) held.to = Math.min(COLUMNS - 1, Math.max(0, to));
  if (by) {
    held.to = held.x + by >= 0 && held.x + by < COLUMNS ? held.x + by : held.x - by;
    held.lifted = true;
  }
  if (lift) {
    held.lifted = true;
    const i = at(held.x, held.y);
    if (state.mode[i] === MODE.hover) state.timer[i] = Math.min(state.timer[i], HOVER_TICKS);
  }
}

function applyCursor(state, { cursor, swap }) {
  if (!cursor && !swap) return;
  const c = (state.cursor ??= { x: 2, y: Math.max(0, Math.min(VISIBLE_ROWS, state.height) - 2) });
  if (cursor) {
    c.x = Math.min(COLUMNS - 2, Math.max(0, c.x + cursor.x));
    c.y = Math.min(VISIBLE_ROWS - 1, Math.max(0, c.y + cursor.y));
  }
  if (swap) state.wantSwap = PATIENCE_TICKS;
}

/** Whether the cells at x and x + 1 can change places. A block held by a finger can also move while it hangs over a gap. */
export function canSwap(state, x, y, held = null) {
  const a = at(x, y);
  if (y >= VISIBLE_ROWS || (!state.kind[a] && !state.kind[a + 1])) return false;
  return [a, a + 1].every((i) => state.kind[i] !== JUNK && (state.mode[i] === MODE.rest || state.mode[i] === MODE.fall
    || (held && i === at(held.x, held.y) && state.mode[i] === MODE.hover && !state.chained[i]))
    && !(state.mode[i + COLUMNS] === MODE.hover && !state.kind[i]));
}

function swap(state, x, y, mover = null) {
  const a = at(x, y);
  [state.kind[a], state.kind[a + 1]] = [state.kind[a + 1], state.kind[a]];
  // A block swapped in the air leaves the chain. Otherwise one kept in the air would hold up the game.
  state.chained[a] = state.chained[a + 1] = 0;
  for (const [i, from] of [[a, 1], [a + 1, -1]]) {
    state.mode[i] = MODE.swap;
    state.timer[i] = SWAP_TICKS;
    state.slide[i] = from;
  }
  for (const held of state.fingers) {
    if (held?.y !== y || (held.x !== x && held.x !== x + 1)) continue;
    held.x = 2 * x + 1 - held.x;
    if (held !== mover) held.to = held.x; // pushed aside by another finger, it stays there
  }
  state.events.push({ type: "swap" });
}

/** Each held block goes on towards its finger, one column at a time. It crosses gaps, and falls only where the finger stops. */
function moveFingers(state) {
  state.fingers.forEach((held, finger) => {
    if (!held) return;
    if (held.x === held.to) {
      if (held.lifted) state.fingers[finger] = null;
      return;
    }
    const x = Math.min(held.x, held.x + Math.sign(held.to - held.x));
    if (canSwap(state, x, held.y, held)) {
      swap(state, x, held.y, held);
      held.patience = PATIENCE_TICKS;
    } else if (held.lifted && state.mode[at(held.x, held.y)] !== MODE.swap && --held.patience <= 0) state.fingers[finger] = null;
  });
  if (state.wantSwap) {
    state.wantSwap--;
    if (canSwap(state, state.cursor.x, state.cursor.y)) {
      state.wantSwap = 0;
      swap(state, state.cursor.x, state.cursor.y);
    }
  }
}

/** Fingers follow the block they hold. */
function carry(state, x, y, dy) {
  for (const held of state.fingers) if (held?.x === x && held.y === y) held.y += dy;
}
const isHeld = (state, x, y) => state.fingers.some((held) => held && !held.lifted && held.x === x && held.y === y);
function letGo(state, i) {
  state.fingers.forEach((held, finger) => {
    if (held && at(held.x, held.y) === i) state.fingers[finger] = null;
  });
}

// ---- Falling ------------------------------------------------------------------

const isBlock = (kind) => kind > 0 && kind < JUNK;
/** Empty, and not in the middle of a swap. */
const isOpen = (state, i) => !state.kind[i] && state.mode[i] === MODE.rest;

function hang(state, i, ticks = HOVER_TICKS) {
  state.mode[i] = MODE.hover;
  state.timer[i] = ticks;
}

function runTimers(state) {
  const { kind, mode, timer } = state;
  const gone = [];
  for (let i = 0; i < SIZE; i++) {
    if (!timer[i] || --timer[i]) continue;
    if (mode[i] === MODE.hover) mode[i] = MODE.fall;
    else if (mode[i] === MODE.clear) {
      kind[i] = 0;
      mode[i] = MODE.rest;
      gone.push(i);
    } else mode[i] = MODE.rest;
  }
  for (const slab of [...state.slabs]) if (slab.opening && --slab.opening === 0) gone.push(...openSlab(state, slab));
  for (const i of gone) loosen(state, i);
}

/** Blocks above a cleared place will fall as part of the chain. */
function loosen(state, i) {
  for (let j = i + COLUMNS; j < SIZE && isBlock(state.kind[j]); j += COLUMNS) {
    if (state.mode[j] === MODE.clear) return;
    state.chained[j] = 1;
    if (state.mode[j] === MODE.rest || state.mode[j] === MODE.hover) hang(state, j);
  }
}

/** The bottom row of a slab becomes blocks. @returns {number[]} their places */
function openSlab(state, slab) {
  const places = slab.reveal.map((kind, n) => {
    const i = at(slab.x + n, slab.y);
    state.kind[i] = kind;
    state.chained[i] = 1;
    hang(state, i);
    return i;
  });
  slab.reveal = null;
  slab.y++;
  if (!--slab.h) state.slabs.splice(state.slabs.indexOf(slab), 1);
  return places;
}

function gravity(state) {
  const { kind, mode, timer, chained } = state;
  const moves = state.tick % FALL_TICKS === 0;
  for (let y = 0; y < ROWS; y++) {
    for (const slab of state.slabs) if (slab.y === y) dropSlab(state, slab, moves);
    for (let x = 0; x < COLUMNS; x++) {
      const i = at(x, y);
      if (!isBlock(kind[i]) || (mode[i] !== MODE.fall && mode[i] !== MODE.rest)) continue;
      const below = i - COLUMNS;
      if (y > 0 && isOpen(state, below)) {
        if (mode[i] === MODE.rest) hang(state, i, isHeld(state, x, y) && !chained[i] ? HELD_TICKS : HOVER_TICKS);
        else if (moves) {
          kind[below] = kind[i];
          mode[below] = MODE.fall;
          chained[below] = chained[i];
          kind[i] = mode[i] = chained[i] = 0;
          carry(state, x, y, -1);
        }
      } else if (y > 0 && isBlock(kind[below]) && mode[below] === MODE.hover) hang(state, i, timer[below]);
      else if (mode[i] === MODE.fall) {
        // Not down yet: below, something falls too, or an empty cell is changing places.
        const passing = y > 0 && (kind[below] ? isBlock(kind[below]) && mode[below] === MODE.fall : mode[below] === MODE.swap);
        if (!passing) mode[i] = MODE.rest;
      }
    }
  }
}

function dropSlab(state, slab, moves) {
  const { x, y, w, h } = slab;
  slab.falling = !slab.opening && y > 0;
  for (let n = 0; n < w && slab.falling; n++) slab.falling = isOpen(state, at(x + n, y - 1));
  if (!slab.falling) {
    if (!slab.landed) state.events.push({ type: "junk", rows: h, from: slab.from });
    slab.landed = true;
    return;
  }
  if (!moves) return;
  for (let n = 0; n < w; n++) {
    state.kind[at(x + n, y - 1)] = JUNK;
    state.kind[at(x + n, y + h - 1)] = 0;
  }
  slab.y--;
}

// ---- Clearing -----------------------------------------------------------------

/** Three or more of a kind in a line, among blocks at rest. @returns {number[]} places, from the top left */
export function findMatches({ kind, mode }) {
  const same = (a, b) => kind[a] === kind[b] && mode[b] === MODE.rest;
  const found = new Set();
  for (let y = 0; y < VISIBLE_ROWS; y++) {
    for (let x = 0; x < COLUMNS; x++) {
      const i = at(x, y);
      if (!isBlock(kind[i]) || mode[i] !== MODE.rest) continue;
      for (const by of [1, COLUMNS]) {
        if (by === 1 ? x > COLUMNS - 3 : y > VISIBLE_ROWS - 3) continue;
        if (same(i, i + by) && same(i, i + 2 * by)) found.add(i).add(i + by).add(i + 2 * by);
      }
    }
  }
  return [...found].sort((a, b) => Math.floor(b / COLUMNS) - Math.floor(a / COLUMNS) || a - b);
}

/** @returns {boolean} whether something began to clear */
function clearMatches(state, speed) {
  const cells = findMatches(state);
  if (cells.length) {
    const link = cells.some((i) => state.chained[i]) ? ++state.chain : 1; // a clear elsewhere meanwhile is no link
    state.longest = Math.max(state.longest, link);
    const slabs = touchedSlabs(state, cells);
    const junk = slabs.reduce((sum, { w }) => sum + w, 0);
    const reveal = junk * REVEAL_TICKS;
    const total = speed.flash + cells.length * speed.pop + reveal;
    cells.forEach((i, n) => {
      state.mode[i] = MODE.clear;
      state.timer[i] = total;
      state.showUntil[i] = total - SOLID_TICKS;
      state.popAt[i] = total - speed.flash - n * speed.pop;
      letGo(state, i);
    });
    let shown = 0;
    for (const slab of slabs) {
      slab.opening = total;
      slab.reveal = kindsFor(state, slab.w);
      slab.revealAt = reveal - shown * REVEAL_TICKS;
      shown += slab.w;
    }
    score(state, cells, link, speed);
  }
  // A block at rest that matched nothing has left the chain.
  for (let i = 0; i < SIZE; i++) if (state.mode[i] === MODE.rest || state.mode[i] === MODE.clear) state.chained[i] = 0;
  return cells.length > 0;
}

function score(state, cells, chain, speed) {
  const size = cells.length;
  const attack = isSolo(state) ? 0 : attackOf({ size, chain, attackers: attackersOf(state).length, badges: badgesOf(state, state.self) });
  const result = attack ? launch(state, attack) : { cancelled: 0, sent: 0 };
  state.score += speed.level * (10 * size + 20 * (size - 3) + 50 * (chain - 1) ** 2);
  state.cleared += size;
  if (isSolo(state) && speedOf(state).level > speed.level) state.events.push({ type: "faster" });
  state.stop = Math.max(state.stop, Math.min(speed.stop, 30 * (size - 3) + 60 * (chain - 1)));
  state.grace = Math.min(speed.grace, state.grace + GRACE_BACK);
  const what = { size, chain, ...result };
  if (size > 3 || chain > 1) state.label = { tick: state.tick, x: cells[0] % COLUMNS, y: Math.floor(cells[0] / COLUMNS), ...what };
  state.events.push({ type: "clear", ...what });
}

/** Junk next to the cleared blocks opens, and so does junk next to that. */
function touchedSlabs(state, cells) {
  const touched = [];
  const near = (a, b) => (a.x < b.x + b.w && b.x < a.x + a.w && (a.y + a.h === b.y || b.y + b.h === a.y))
    || (a.y < b.y + b.h && b.y < a.y + a.h && (a.x + a.w === b.x || b.x + b.w === a.x));
  const queue = cells.map((i) => ({ x: i % COLUMNS, y: Math.floor(i / COLUMNS), w: 1, h: 1 }));
  for (const from of queue) {
    for (const slab of state.slabs) {
      if (slab.opening || slab.falling || touched.includes(slab) || !near(from, slab)) continue;
      touched.push(slab);
      queue.push(slab);
    }
  }
  return touched;
}

/** Random kinds for opened junk, never two alike side by side. */
function kindsFor(state, count) {
  const kinds = [];
  for (let n = 0; n < count; n++) kinds.push(pick(state.junkRandom, [kinds[n - 1]]));
  return kinds;
}
function pick(stream, without) {
  const kinds = [];
  for (let kind = 1; kind <= KINDS; kind++) if (!without.includes(kind)) kinds.push(kind);
  return kinds[randomInt(stream, kinds.length)];
}

// ---- Junk and rising ----------------------------------------------------------

/** Lets the first attack in line fall in: whole rows, with half a row on top if one is left over. */
function dropJunk(state) {
  const { rows: units, from } = state.junk[0];
  const h = units >> 1;
  let y = Math.max(VISIBLE_ROWS, state.height);
  if (y + h + 1 >= ROWS) return false; // no room even above the board, for now
  state.junk.shift();
  state.lastJunkFrom = from;
  if (h) addSlab(state, { x: 0, y, w: COLUMNS, h, from });
  y += h;
  if (units % 2) addSlab(state, { x: randomInt(state.junkRandom, 2) * (COLUMNS / 2), y, w: COLUMNS / 2, h: 1, from });
  return true;
}

export function addSlab(state, { x, y, w, h, from }) {
  state.slabs.push({ x, y, w, h, from, opening: 0, reveal: null, revealAt: 0, falling: true, landed: false });
  for (let row = y; row < y + h; row++) state.kind.fill(JUNK, at(x, row), at(x + w, row));
}

function climb(state, input, speed) {
  if (state.height >= VISIBLE_ROWS) {
    // Nothing rises while the stack touches the top, but time runs out.
    state.raising = false;
    if (!state.topped) state.events.push({ type: "danger" });
    state.topped = true;
    if (state.stop > 0) state.stop--;
    else if (--state.grace <= 0) lose(state);
    return;
  }
  state.grace = speed.grace;
  state.topped = false;
  if (state.raising) state.stop = 0;
  else if (state.stop > 0) return void state.stop--;
  state.rise += 1 / (state.raising ? Math.min(RAISE_TICKS, speed.rise) : speed.rise);
  if (state.rise < 1) return;
  state.rise = 0;
  state.raising = Boolean(input.raise);
  pushRow(state);
}

function pushRow(state) {
  for (const cells of [state.kind, state.mode, state.timer, state.popAt, state.showUntil, state.slide, state.chained]) {
    cells.copyWithin(COLUMNS, 0, SIZE - COLUMNS);
    cells.fill(0, 0, COLUMNS);
  }
  state.kind.set(state.coming);
  dealRow(state);
  for (const slab of state.slabs) slab.y++;
  state.fingers = state.fingers.map((held) => (held && held.y + 1 < VISIBLE_ROWS ? { ...held, y: held.y + 1 } : null));
  if (state.label) state.label.y++;
  if (state.cursor) state.cursor.y = Math.min(VISIBLE_ROWS - 1, state.cursor.y + 1);
  state.raised++;
  measure(state);
}

/** The next row: no two alike side by side, nor above one another as dealt. */
function dealRow(state) {
  const last = state.coming;
  const row = [];
  for (let x = 0; x < COLUMNS; x++) row.push(pick(state.rowRandom, [row[x - 1], last[x]]));
  state.coming = row;
}

/** How high the stack is, without what is still falling. */
function measure(state) {
  let height = 0;
  for (let i = SIZE - 1; i >= 0 && !height; i--) {
    if (isBlock(state.kind[i]) && state.mode[i] !== MODE.fall) height = Math.floor(i / COLUMNS) + 1;
  }
  for (const slab of state.slabs) if (!slab.falling) height = Math.max(height, slab.y + slab.h);
  state.height = height;
}
