// SPDX-License-Identifier: GPL-3.0-or-later
// The block-lifting rules (architecture section 8.4). Pure and deterministic: no clock, no DOM, no Math.random.

import { makeStream, randomInt } from "../../shared/random.js";
import { ageJunk, attackersOf, badgesOf, beginTick, isSolo, launch, lose, matchLevel, newVersus, strengthen, warningTicks } from "../shared/versus.js";

export const COLUMNS = 8;
export const VISIBLE_ROWS = 12;
/** Blocks are kinds 1 to 6. */
export const KINDS = 6;
/** A weight: junk that cannot be moved by hand. */
export const JUNK = 7;
export const WEIGHTS_PER_UNIT = COLUMNS / 2;

export const SWAP_TICKS = 4;
export const GRACE_TICKS = 240; // at level 1: how long a column may touch the top
export const LABEL_TICKS = 70;
const COOL_TICKS = 100; // at level 1: how long a burner lies on the ground before it is a block again
const PATIENCE_TICKS = 20; // how long a move goes on trying after the finger has lifted

// Flight, in rows and ticks. A line gives a raft energy, and a heavy raft gets less height from it.
const GRAVITY = 0.0015;
const MAX_RISE = 0.25;
const MAX_SINK = 0.055;
const LINE_LIFT = 75; // rows of height times weight, for three in a line
const EXTRA_LIFT = 25; // for each further block
const LINK_LIFT = 0.4; // each further line on the same raft gives this much more
const MIN_WEIGHT = 5;
const JUNK_WEIGHT = 2;
const SHOT_SPEED = 0.35; // faster than any raft

const DROP_SPEED = 0.12;
const HURRY = 5; // times as many blocks, falling twice as fast

// Ticks from one new block to the next. A match starts faster than a solo game.
const DEAL_SOLO = [56, 49, 42, 35, 30, 24, 20, 15, 12, 8, 6];
const DEAL_MATCH = [48, 38, 31, 25, 20, 17, 13, 12, 11, 10, 8];
export const MAX_LEVEL = DEAL_SOLO.length;
const BLOCKS_PER_LEVEL = 50; // alone
const START_ROWS = 4;
// The first levels are easier in two more ways: fewer kinds of block, and stronger lines.
const FIRST_KINDS_SOLO = 4;
const FIRST_KINDS_MATCH = 5;
const LEVELS_PER_KIND = 2;
const FIRST_LIFT = 1.25; // times the lift of a line at level 1
const FULL_LEVEL = 7; // from here on, lines have their plain lift
const DEAL_STREAM = 1;

const NO_INPUT = Object.freeze({});
const EPSILON = 1e-9;

/**
 * Blocks are `{id, kind, hot, slide, from}`: `hot` is above zero on a burner; `slide` is the ticks left of a move that came
 * from the row above (`from` 1) or below (-1). A block is in one of four places:
 * - `ground[x]`: the column resting on the floor, from the bottom up, without gaps
 * - `rafts`: `{y, v, links, gone, parts: [{x, low, blocks}]}`. The lowest block of a part is at row `y + low`; `low` is whole
 * - `shots`: `{x, y, block}`, on the way up to a raft
 * - `drops`: `{x, y, block}`, falling, and above everything else in that column
 * @param {{seed: number, self?: number, roster?: number[]}} options
 */
export function create(options) {
  const state = {
    ...newVersus(options, { perRow: 2, joins: true }),
    ground: Array.from({ length: COLUMNS }, () => []), rafts: [], shots: [], drops: [],
    dealRandom: makeStream(options.seed, DEAL_STREAM), bag: [], untilDrop: 0, lastId: 0,
    fingers: [null, null, null, null], cursor: null, wantSwap: 0,
    hurrying: false, grace: GRACE_TICKS, topped: false, height: 0,
    cleared: 0, score: 0, longest: 0, label: null,
  };
  const { kinds } = speedOf(state);
  for (let y = 0; y < START_ROWS; y++) {
    for (let x = 0; x < COLUMNS; x++) {
      const without = [state.ground[x - 1]?.[y]?.kind, state.ground[x][y - 1]?.kind];
      state.ground[x].push(newBlock(state, pick(state.dealRandom, kinds, without)));
    }
  }
  state.untilDrop = speedOf(state).deal;
  measure(state);
  return state;
}

export const newBlock = (state, kind) => ({ id: ++state.lastId, kind, hot: 0, slide: 0, from: 0 });

/** One of the first `count` kinds, but none of `without` if that leaves any. */
function pick(stream, count, without = []) {
  const all = Array.from({ length: count }, (_, n) => n + 1);
  const kinds = all.filter((kind) => !without.includes(kind));
  const from = kinds.length ? kinds : all;
  return from[randomInt(stream, from.length)];
}

/** Current pace. Alone it follows blocks sent off; against others, time and how many are left. */
export function speedOf(state) {
  const level = Math.min(MAX_LEVEL, isSolo(state) ? 1 + Math.floor(state.cleared / BLOCKS_PER_LEVEL) : matchLevel(state));
  const firstKinds = isSolo(state) ? FIRST_KINDS_SOLO : FIRST_KINDS_MATCH;
  const calm = 1 - (0.6 * (level - 1)) / (MAX_LEVEL - 1); // 1 at the first level, 0.4 at the last
  return {
    level, deal: (isSolo(state) ? DEAL_SOLO : DEAL_MATCH)[level - 1], stage: warningTicks(state, level),
    kinds: Math.min(KINDS, firstKinds + Math.floor((level - 1) / LEVELS_PER_KIND)),
    lift: 1 + (FIRST_LIFT - 1) * Math.max(0, 1 - (level - 1) / (FULL_LEVEL - 1)),
    cool: Math.round(COOL_TICKS * calm), grace: Math.round(GRACE_TICKS * calm),
  };
}

/**
 * Units of junk one flight is worth, before it cancels anything. A unit is half a row of weights.
 * @param {{size: number, chain: number, attackers?: number, badges?: number}} flight `size` is blocks that left over the top,
 *   `chain` how many lines lifted them
 */
export function attackOf({ size, chain, attackers = 0, badges = 0 }) {
  const base = Math.floor(size / 12) + (size && chain > 1 ? chain - 1 : 0);
  return base ? strengthen(base, { attackers, badges }) : 0;
}

/**
 * Advances one tick.
 * @param {object} state
 * @param {{moves?: object[], hurry?: boolean, cursor?: {x: number, y: number}, swap?: boolean, shoot?: boolean, aim?: number}} [input]
 *   `moves` are what fingers did, in order; see `applyMove`. `hurry` is held, not pressed.
 *   `shoot` sends up the top block of the cursor's column.
 */
export function step(state, input = NO_INPUT) {
  if (!beginTick(state, input)) return;
  const speed = speedOf(state);
  ageJunk(state, speed.stage);
  for (const move of input.moves ?? []) applyMove(state, move);
  applyCursor(state, input);

  for (const blocks of stacks(state)) for (const block of blocks) if (block.slide) block.slide--;
  light(state, speed);
  moveFingers(state);
  fly(state, speed);
  riseShots(state);
  joinRafts(state);
  state.hurrying = Boolean(input.hurry);
  fall(state);
  cool(state, speed);
  if (state.junk[0]?.stage === 2) dropJunk(state);
  deal(state, speed);
  measure(state);
  watchTop(state, speed);
}

function* stacks(state) {
  yield* state.ground;
  for (const raft of state.rafts) for (const part of raft.parts) yield part.blocks;
}

// ---- Moving blocks ------------------------------------------------------------

const canMove = (block) => Boolean(block) && block.kind !== JUNK;

/** The stack of blocks at a place, in cells from the bottom left of the board, and which block it is; or null. */
export function blockAt(state, x, y) {
  const row = Math.floor(y);
  if (row >= 0 && row < state.ground[x].length) return { blocks: state.ground[x], index: row };
  for (const raft of state.rafts) {
    for (const part of raft.parts) {
      const index = Math.floor(y - raft.y - part.low);
      if (part.x === x && index >= 0 && index < part.blocks.length) return { blocks: part.blocks, index };
    }
  }
  return null;
}

function find(state, id) {
  for (const blocks of stacks(state)) {
    const index = blocks.findIndex((block) => block.id === id);
    if (index >= 0) return { blocks, index };
  }
  return null;
}

/**
 * One finger's doing. Every move names its `finger`:
 * - `grab: {x, y}`: takes the block at this place, in cells from the bottom left of the board
 * - `to`: how many rows above the place where it was taken the block should be. It goes along with its raft
 * - `flick`: shoots the block up, if it was on top of its column when taken and a raft is above it
 * - `lift`: lets go once the block has got there
 */
function applyMove(state, { finger, grab, to, flick, lift }) {
  if (grab) {
    const x = Math.min(COLUMNS - 1, Math.max(0, Math.floor(grab.x)));
    // A finger just above or below a block means that block.
    const place = [0, -0.4, 0.4].map((by) => blockAt(state, x, grab.y + by)).find(Boolean);
    const block = place?.blocks[place.index];
    state.fingers[finger] = canMove(block) ? { id: block.id, at: 0, to: 0, top: block === state.ground[x].at(-1), flicked: false, lifted: false, patience: PATIENCE_TICKS } : null;
  }
  const held = state.fingers[finger];
  if (!held) return;
  if (to !== undefined) held.to = to;
  if (flick && held.top) held.flicked = true;
  if (lift) held.lifted = true;
}

function applyCursor(state, { cursor, swap, shoot: up }) {
  if (!cursor && !swap && !up) return;
  const c = (state.cursor ??= { x: COLUMNS / 2 - 1, y: 1 });
  if (cursor) {
    c.x = Math.min(COLUMNS - 1, Math.max(0, c.x + cursor.x));
    c.y = Math.min(VISIBLE_ROWS - 2, Math.max(0, c.y + cursor.y));
  }
  if (swap) state.wantSwap = PATIENCE_TICKS;
  if (up) shoot(state, c.x);
}

/** Swaps the block at `index` with the one above it. @returns {boolean} whether it could */
function swap(state, blocks, index) {
  const [low, high] = [blocks[index], blocks[index + 1]];
  if (!canMove(low) || !canMove(high) || low.slide || high.slide) return false;
  [blocks[index], blocks[index + 1]] = [high, low];
  low.slide = high.slide = SWAP_TICKS;
  high.from = 1;
  low.from = -1;
  state.events.push({ type: "swap" });
  return true;
}

/** Each held block goes on towards its finger, one row at a time. */
function moveFingers(state) {
  state.fingers.forEach((held, finger) => {
    if (!held) return;
    const place = find(state, held.id);
    if (place && held.flicked) {
      const x = state.ground.indexOf(place.blocks);
      const gone = x >= 0 && place.index === place.blocks.length - 1 && shoot(state, x);
      if (gone || --held.patience <= 0) state.fingers[finger] = null;
      return;
    }
    if (!place || (held.lifted && held.at === held.to)) return void (state.fingers[finger] = null);
    if (held.at === held.to) return;
    const up = Math.sign(held.to - held.at);
    if (swap(state, place.blocks, up > 0 ? place.index : place.index - 1)) {
      held.at += up;
      held.patience = PATIENCE_TICKS;
    } else if (held.lifted && --held.patience <= 0) state.fingers[finger] = null;
  });
  if (!state.wantSwap) return;
  state.wantSwap--;
  const place = blockAt(state, state.cursor.x, state.cursor.y + 0.5);
  if (place && swap(state, place.blocks, place.index)) state.wantSwap = 0;
}

// ---- Shooting blocks up ------------------------------------------------------

/** The lowest part of a raft whose foot is above row `y` in a column, or null. */
function partAbove(state, x, y) {
  let found = null;
  for (const raft of state.rafts) {
    for (const part of raft.parts) {
      const foot = raft.y + part.low;
      if (part.x === x && foot > y && (!found || foot < found.foot)) found = { raft, part, foot };
    }
  }
  return found;
}

/** Whether the top block of a column on the ground can be shot up. Without a raft to catch it, it stays. */
export function canShoot(state, x) {
  const block = state.ground[x].at(-1);
  return canMove(block) && !block.hot && !block.slide && partAbove(state, x, state.ground[x].length - 1) !== null;
}

function shoot(state, x) {
  if (!canShoot(state, x)) return false;
  const block = state.ground[x].pop();
  state.shots.push({ x, y: state.ground[x].length, block });
  state.events.push({ type: "shoot" });
  return true;
}

/** A shot joins the raft from below. That moves the raft's blocks in this column up one row, and gives the raft a small push. */
function riseShots(state) {
  state.shots = state.shots.filter((shot) => {
    const above = partAbove(state, shot.x, shot.y);
    if (!above) { // the raft has gone
      state.drops.push(shot);
      return false;
    }
    shot.y += SHOT_SPEED;
    if (shot.y + 1 < above.foot) return true;
    const { raft, part } = above;
    const weight = weightOf(raft);
    raft.v = (raft.v * weight + SHOT_SPEED) / (weight + 1);
    part.blocks.unshift(shot.block);
    for (const block of part.blocks) Object.assign(block, { slide: SWAP_TICKS, from: -1 });
    closeUp(raft);
    state.events.push({ type: "swap" });
    return false;
  });
}

// ---- Lines --------------------------------------------------------------------

const canLight = (block) => Boolean(block) && block.kind !== JUNK && !block.hot && !block.slide;

/**
 * Three or more of a kind in a line, across or up.
 * @param {object[][]} columns blocks by column and row; places may be empty
 * @returns {{x: number, y: number}[]}
 */
export function findLines(columns) {
  const found = new Map();
  const alike = (block, x, y) => canLight(columns[x]?.[y]) && columns[x][y].kind === block.kind;
  columns.forEach((column, x) => {
    for (let y = 0; y < column.length; y++) {
      const block = column[y];
      if (!canLight(block)) continue;
      for (const [dx, dy] of [[1, 0], [0, 1]]) {
        if (!alike(block, x + dx, y + dy) || !alike(block, x + 2 * dx, y + 2 * dy)) continue;
        for (let n = 0; n < 3; n++) found.set((x + n * dx) * 1000 + y + n * dy, { x: x + n * dx, y: y + n * dy });
      }
    }
  });
  return [...found.values()];
}

/** The blocks of a raft by column, and by row from its lowest one. */
export function gridOf(raft) {
  const low = Math.min(...raft.parts.map((part) => part.low));
  const columns = Array.from({ length: COLUMNS }, () => []);
  for (const part of raft.parts) part.blocks.forEach((block, n) => (columns[part.x][part.low - low + n] = block));
  return { low, columns };
}

/** Lines become burners. One on the ground lifts off with all that lies on it; one on a raft pushes the raft. */
function light(state, speed) {
  for (const raft of state.rafts) {
    const { low, columns } = gridOf(raft);
    const cells = findLines(columns);
    if (!cells.length) continue;
    for (const { x, y } of cells) columns[x][y].hot = 1;
    push(state, raft, cells, raft.y + low, speed);
  }
  const cells = findLines(state.ground);
  if (!cells.length) return;
  const lowest = new Map();
  for (const { x, y } of cells) {
    state.ground[x][y].hot = 1;
    lowest.set(x, Math.min(y, lowest.get(x) ?? y));
  }
  const parts = [...lowest].map(([x, low]) => ({ x, low, blocks: state.ground[x].splice(low) }));
  const raft = { y: 0, v: 0, links: 0, gone: 0, parts };
  state.rafts.push(raft);
  push(state, raft, cells, 0, speed);
}

export const weightOf = (raft) => raft.parts.reduce((sum, { blocks }) =>
  blocks.reduce((all, { kind }) => all + (kind === JUNK ? JUNK_WEIGHT : 1), sum), 0);

/** How many rows a raft of this weight rises from a line, if nothing else happens. `lift` is that of the level. */
export const heightOf = (weight, { size = 3, links = 1, lift = 1 } = {}) =>
  (lift * (LINE_LIFT + EXTRA_LIFT * (size - 3)) * (1 + LINK_LIFT * (links - 1))) / Math.max(MIN_WEIGHT, weight);

function push(state, raft, cells, base, { lift }) {
  raft.links++;
  const size = cells.length;
  const rise = heightOf(weightOf(raft), { size, links: raft.links, lift });
  raft.v = Math.min(MAX_RISE, Math.sqrt(Math.max(0, raft.v) ** 2 + 2 * GRAVITY * rise));
  state.longest = Math.max(state.longest, raft.links);
  if (raft.links > 1) setLabel(state, raft, { x: cells[0].x, y: base + cells[0].y, lift: raft.links, size: 0 });
  state.events.push({ type: "lift", size, links: raft.links });
}

const setLabel = (state, raft, what) => (state.label = { tick: state.tick, ...what });

// ---- Flight -------------------------------------------------------------------

function fly(state, speed) {
  for (const raft of state.rafts) {
    raft.v = Math.max(-MAX_SINK, raft.v - GRAVITY);
    raft.y += raft.v;
    for (const part of raft.parts) {
      // A block has left once all of it is above the top.
      while (part.blocks.length && raft.y + part.low + part.blocks.length - 1 >= VISIBLE_ROWS) {
        part.blocks.pop();
        raft.gone++;
      }
    }
    raft.parts = raft.parts.filter((part) => part.blocks.length);
    if (raft.v < 0) land(state, raft, speed);
    if (raft.gone && (raft.v <= 0 || !raft.parts.length)) score(state, raft, speed);
  }
  state.rafts = state.rafts.filter((raft) => raft.parts.length);
}

/** Each part comes down by itself: those that touch the ground stay, the rest sinks on. */
function land(state, raft, speed) {
  const landed = raft.parts.filter((part) => raft.y + part.low <= state.ground[part.x].length + EPSILON);
  if (!landed.length) return;
  raft.parts = raft.parts.filter((part) => !landed.includes(part));
  for (const { x, blocks } of landed) {
    for (const block of blocks) {
      if (block.hot) block.hot = speed.cool;
      state.ground[x].push(block);
    }
  }
  // Weights that have flown break open.
  for (const { x, blocks } of landed) for (const block of blocks) if (block.kind === JUNK) renew(state, x, block, speed);
  state.events.push({ type: "lock" });
}

/** Makes this an ordinary block, unlike those next to it. */
function renew(state, x, block, { kinds }) {
  const { ground } = state;
  const y = ground[x].indexOf(block);
  block.kind = pick(state.junkRandom, kinds, [ground[x][y - 1], ground[x][y + 1], ground[x - 1]?.[y], ground[x + 1]?.[y]].map((next) => next?.kind));
  block.hot = 0;
}

/** Rafts that meet go on as one. */
function joinRafts(state) {
  const { rafts } = state;
  for (let again = true; again;) {
    again = false;
    for (const lower of rafts) {
      const upper = rafts.find((other) => other !== lower && meet(lower, other) !== null);
      if (!upper) continue;
      const by = meet(lower, upper);
      const [a, b] = [weightOf(lower), weightOf(upper)];
      lower.v = (lower.v * a + upper.v * b) / (a + b);
      lower.links += upper.links;
      lower.gone += upper.gone;
      state.longest = Math.max(state.longest, lower.links);
      for (const part of upper.parts) lower.parts.push({ ...part, low: part.low + by });
      closeUp(lower);
      rafts.splice(rafts.indexOf(upper), 1);
      again = true;
      break;
    }
  }
}

/** If `upper` rests on or overlaps `lower` anywhere: what to add to its parts' `low` to put them on `lower`. Otherwise null. */
function meet(lower, upper) {
  let by = null;
  for (const a of lower.parts) {
    for (const b of upper.parts) {
      const bottom = upper.y + b.low;
      if (a.x !== b.x || bottom < lower.y + a.low || bottom > lower.y + a.low + a.blocks.length) continue;
      by = Math.max(by ?? -Infinity, a.low + a.blocks.length - b.low);
    }
  }
  return by;
}

/** Parts of a raft that touch in a column become one. */
function closeUp(raft) {
  raft.parts.sort((a, b) => a.x - b.x || a.low - b.low);
  raft.parts = raft.parts.reduce((parts, part) => {
    const last = parts.at(-1);
    if (last?.x === part.x && last.low + last.blocks.length === part.low) last.blocks.push(...part.blocks);
    else parts.push(part);
    return parts;
  }, []);
}

function score(state, raft, speed) {
  const { gone: size, links: chain } = raft;
  raft.gone = 0;
  const attack = isSolo(state) ? 0 : attackOf({ size, chain, attackers: attackersOf(state).length, badges: badgesOf(state, state.self) });
  const result = attack ? launch(state, attack) : { cancelled: 0, sent: 0 };
  state.score += speed.level * size * (10 + size + 5 * (chain - 1));
  state.cleared += size;
  if (isSolo(state) && speedOf(state).level > speed.level) state.events.push({ type: "faster" });
  setLabel(state, raft, { x: raft.parts[0]?.x ?? COLUMNS / 2, y: VISIBLE_ROWS - 2, lift: 0, size });
  state.events.push({ type: "clear", size, chain, ...result });
}

// ---- Falling and cooling ------------------------------------------------------

/** The top of what a falling block would land on, and the blocks to join there. */
function topOf(state, x) {
  let top = state.ground[x].length;
  let blocks = state.ground[x];
  for (const raft of state.rafts) {
    for (const part of raft.parts) {
      const height = raft.y + part.low + part.blocks.length;
      if (part.x === x && height > top) [top, blocks] = [height, part.blocks];
    }
  }
  return { top, blocks };
}

function fall(state) {
  if (!state.drops.length) return;
  const speed = DROP_SPEED * (state.hurrying ? 2 : 1);
  // The lowest first: `drops` is in the order in which they came.
  state.drops = state.drops.filter((drop) => {
    drop.y -= speed;
    const { top, blocks } = topOf(state, drop.x);
    if (drop.y > top) return true;
    blocks.push(drop.block);
    return false;
  });
}

function cool(state, speed) {
  state.ground.forEach((column, x) => {
    for (const block of column) if (block.hot && !--block.hot) renew(state, x, block, speed);
  });
}

/** A new falling block, above everything in its column. */
export function addDrop(state, x, kind) {
  const above = state.drops.reduce((y, drop) => (drop.x === x ? Math.max(y, drop.y + 1) : y), topOf(state, x).top);
  state.drops.push({ x, y: Math.max(VISIBLE_ROWS, above), block: newBlock(state, kind) });
}

/** All columns once, in a random order. */
function shuffled(stream) {
  const columns = Array.from({ length: COLUMNS }, (_, x) => x);
  for (let i = COLUMNS - 1; i > 0; i--) {
    const j = randomInt(stream, i + 1);
    [columns[i], columns[j]] = [columns[j], columns[i]];
  }
  return columns;
}

/** Blocks come in the same order for everyone. A full column passes its block on to the next. */
function deal(state, speed) {
  state.untilDrop -= state.hurrying ? HURRY : 1;
  if (state.untilDrop > 0) return;
  state.untilDrop = speed.deal;
  if (!state.bag.length) state.bag = shuffled(state.dealRandom);
  const first = state.bag.pop();
  const kind = pick(state.dealRandom, speed.kinds);
  for (let n = 0; n < COLUMNS; n++) {
    const x = (first + n) % COLUMNS;
    if (state.ground[x].length + state.drops.filter((drop) => drop.x === x).length >= VISIBLE_ROWS) continue;
    return addDrop(state, x, kind);
  }
}

/** Lets the first attack in line fall in, spread over the columns. */
function dropJunk(state) {
  const { rows: units, from } = state.junk.shift();
  state.lastJunkFrom = from;
  let columns = [];
  for (let n = 0; n < units * WEIGHTS_PER_UNIT; n++) {
    if (!columns.length) columns = shuffled(state.junkRandom);
    addDrop(state, columns.pop(), JUNK);
  }
  state.events.push({ type: "junk", rows: units, from });
}

/** How high the ground is. What flies does not count. */
function measure(state) {
  state.height = Math.max(...state.ground.map((column) => column.length));
}

function watchTop(state, speed) {
  if (state.height < VISIBLE_ROWS) {
    state.grace = speed.grace;
    state.topped = false;
    return;
  }
  if (!state.topped) state.events.push({ type: "danger" });
  state.topped = true;
  if (--state.grace <= 0) lose(state);
}
