// SPDX-License-Identifier: GPL-3.0-or-later
// The falling-block rules (architecture section 8.1). Pure and deterministic: no clock, no DOM, no Math.random.

import { makeStream, randomInt } from "../../shared/random.js";
import { COLUMNS, JUNK, KIND, LINK, PIECES, ROWS, VISIBLE_ROWS, kicks } from "./pieces.js";
import { AIM, NOBODY, PHASE, ageJunk, attackOf, attackersOf, badgesOf, launch, livingOpponents, newLine, newPeer, nextGap, takeAim } from "./versus.js";

export const TICKS_PER_SECOND = 60;
export const PREVIEW = 6;
export const LOCK_TICKS = 30;
export const LOCK_MOVES = 15;
export const CLEAR_TICKS = 20;

const FALL_TICKS = [60, 50, 40, 30, 20, 10, 8, 6, 4, 2, 1]; // per row, at levels 1 to 11
const SOFT_TICKS = [3, 3, 2, 2, 1, 1, 1, 1, 1, 1, 1];
export const MAX_LEVEL = FALL_TICKS.length;
const ROWS_PER_LEVEL = 10; // alone
const SPEED_UP_TICKS = 90 * TICKS_PER_SECOND; // against others

const STREAM = { pieces: 1, gap: 16, aim: 32 }; // the last two add the player's ID

/** A board cell is 0, or kind + links * 16 + mark * 256. */
export const kindOf = (cell) => cell & 15;
export const linksOf = (cell) => (cell >> 4) & 15;
export const isMarked = (cell) => cell > 255;

const NO_INPUT = Object.freeze({});

/** @param {{seed: number, self?: number, roster?: number[]}} options */
export function create({ seed, self = 0, roster = [self] }) {
  const opponents = roster.filter((p) => p !== self).sort((a, b) => a - b);
  const state = {
    self, opponents, players: opponents.length + 1,
    tick: 0, phase: PHASE.playing, lostAtTick: null, lostTo: NOBODY, lostBadges: 0,
    board: new Uint16Array(ROWS * COLUMNS), height: 0,
    pieceRandom: makeStream(seed, STREAM.pieces), next: [],
    active: null, held: 0, holdUsed: false,
    fallTicks: 0, lockTicks: 0, lockMoves: 0, lowest: 0, spin: "none",
    clearing: null, buffered: null,
    rows: 0, pieces: 0, score: 0, combo: -1, backToBack: false, sent: 0,
    speedFrom: null,
    // Against others
    junk: [], gap: -1, gapRandom: makeStream(seed, STREAM.gap + self), lastJunkFrom: NOBODY,
    aim: AIM.random, aims: [], aimRandom: makeStream(seed, STREAM.aim + self), oddShare: 0,
    peers: [], lines: [], sendTurn: 0,
    // What happened: `news` arrives between ticks and joins the next tick's `events`.
    news: [], events: [], notice: null,
  };
  for (const p of opponents) {
    state.peers[p] = newPeer();
    state.lines[p] = newLine();
  }
  takeAim(state);
  spawn(state, deal(state));
  return state;
}

export const isSolo = (state) => state.opponents.length === 0;

/** Current pace. Alone it follows rows cleared; against others, time and how many are left. */
export function speedOf(state) {
  let level;
  if (isSolo(state)) level = 1 + Math.floor(state.rows / ROWS_PER_LEVEL);
  else if (state.speedFrom === null) level = 1;
  else level = 1 + Math.floor(((state.tick - state.speedFrom) / TICKS_PER_SECOND + 10) / 20);
  level = Math.min(MAX_LEVEL, level);
  return {
    level, fall: FALL_TICKS[level - 1], soft: SOFT_TICKS[level - 1],
    stage: state.speedFrom === null ? 150 : level < 7 ? 90 : 30,
  };
}

/**
 * Advances one tick.
 * @param {object} state
 * @param {{shift?: number, rotate?: number, soft?: boolean, drop?: boolean, hold?: boolean, aim?: number}} [input]
 *   `shift` is columns to move (right is positive), `rotate` quarter turns (clockwise is positive)
 */
export function step(state, input = NO_INPUT) {
  state.events = state.news;
  state.news = [];
  state.tick++;
  if (state.phase !== PHASE.playing) return;

  if (input.aim !== undefined && input.aim !== state.aim) {
    state.aim = input.aim;
    takeAim(state, true);
  }
  if (state.speedFrom === null && !isSolo(state)
    && (state.tick >= SPEED_UP_TICKS || (livingOpponents(state).length + 1) * 2 <= state.players)) {
    state.speedFrom = state.tick;
    state.events.push({ type: "faster" });
  }
  ageJunk(state, speedOf(state).stage);

  if (state.clearing) {
    // Moves made while rows vanish apply to the next piece.
    const kept = (state.buffered ??= { shift: 0, rotate: 0, hold: false });
    kept.shift += input.shift ?? 0;
    kept.rotate += input.rotate ?? 0;
    kept.hold ||= Boolean(input.hold);
    if (--state.clearing.ticks > 0) return;
    removeRows(state, state.clearing.rows);
    state.clearing = null;
    spawn(state, deal(state));
    return;
  }
  if (state.buffered) {
    const kept = state.buffered;
    state.buffered = null;
    input = {
      ...input, shift: kept.shift + (input.shift ?? 0), rotate: kept.rotate + (input.rotate ?? 0),
      hold: kept.hold || input.hold,
    };
  }

  if (input.hold) hold(state);
  if (state.phase !== PHASE.playing) return;
  for (let i = Math.abs(input.rotate ?? 0) % 4; i > 0; i--) rotate(state, Math.sign(input.rotate));
  for (let i = Math.min(COLUMNS, Math.abs(input.shift ?? 0)); i > 0; i--) if (!shift(state, Math.sign(input.shift))) break;
  if (input.drop) {
    while (moveBy(state, 0, -1)) state.spin = "none";
    state.events.push({ type: "drop" });
    return lock(state);
  }

  const speed = speedOf(state);
  if (++state.fallTicks >= (input.soft ? Math.min(speed.soft, speed.fall) : speed.fall)) {
    state.fallTicks = 0;
    if (moveBy(state, 0, -1)) landed(state);
  }
  if (!fits(state, state.active, 0, -1)) {
    if (++state.lockTicks >= LOCK_TICKS || state.lockMoves >= LOCK_MOVES) lock(state);
  }
}

// ---- Moving -------------------------------------------------------------------

/** Whether a piece, moved by (dx, dy), touches nothing. */
export function fits(state, { kind, turn, x, y }, dx = 0, dy = 0) {
  for (const cell of PIECES[kind].turns[turn]) {
    const column = x + dx + cell.x;
    const row = y + dy + cell.y;
    if (column < 0 || column >= COLUMNS || row < 0 || (row < ROWS && state.board[row * COLUMNS + column])) return false;
  }
  return true;
}

function moveBy(state, dx, dy) {
  if (!fits(state, state.active, dx, dy)) return false;
  state.active.x += dx;
  state.active.y += dy;
  return true;
}

/** Reaching a new lowest row gives the full time and moves again before the piece locks. */
function landed(state) {
  state.spin = "none";
  if (state.active.y < state.lowest) {
    state.lowest = state.active.y;
    state.lockTicks = 0;
    state.lockMoves = 0;
  }
}

function touched(state, wasDown) {
  if (state.active.y < state.lowest) {
    state.lowest = state.active.y;
    state.lockMoves = 0;
  }
  if (wasDown || !fits(state, state.active, 0, -1)) state.lockMoves++;
  state.lockTicks = 0;
}

function shift(state, by) {
  const wasDown = !fits(state, state.active, 0, -1);
  if (!moveBy(state, by, 0)) return false;
  state.spin = "none";
  touched(state, wasDown);
  state.events.push({ type: "shift" });
  return true;
}

function rotate(state, by) {
  const piece = state.active;
  const turn = (piece.turn + by + 4) % 4;
  const wasDown = !fits(state, piece, 0, -1);
  const tries = kicks(piece.kind, piece.turn, by);
  const at = tries.findIndex(([dx, dy]) => fits(state, { ...piece, turn }, dx, dy));
  if (at < 0) return false;
  piece.turn = turn;
  piece.x += tries[at][0];
  piece.y += tries[at][1];
  state.spin = spinKind(state, at);
  touched(state, wasDown);
  state.events.push({ type: "rotate" });
  return true;
}

/** A T turned into a tight place: three of the four corners around its centre are filled. */
function spinKind(state, kick) {
  const { kind, turn, x, y } = state.active;
  if (kind !== KIND.T) return "none";
  const filled = (dx, dy) => {
    const column = x + dx;
    const row = y + dy;
    return column < 0 || column >= COLUMNS || row < 0 || (row < ROWS && state.board[row * COLUMNS + column] !== 0);
  };
  // Corners in clockwise order from the top left; the two on the side the T points to come first.
  const corners = [filled(0, 2), filled(2, 2), filled(2, 0), filled(0, 0)];
  if (corners.filter(Boolean).length < 3) return "none";
  return (corners[turn] && corners[(turn + 1) % 4]) || kick === 4 ? "full" : "mini";
}

/** How far the active piece would drop. */
export function dropDistance(state) {
  let rows = 0;
  while (fits(state, state.active, 0, -rows - 1)) rows++;
  return rows;
}

// ---- Pieces in and out --------------------------------------------------------

function deal(state) {
  while (state.next.length <= PREVIEW) {
    const bag = [1, 2, 3, 4, 5, 6, 7];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = randomInt(state.pieceRandom, i + 1);
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    state.next.push(...bag);
  }
  return state.next.shift();
}

function spawn(state, kind) {
  const { size, turns } = PIECES[kind];
  const bottom = Math.min(...turns[0].map((c) => c.y));
  state.active = { kind, turn: 0, x: (COLUMNS - size) >> 1, y: VISIBLE_ROWS - bottom };
  state.fallTicks = state.lockTicks = state.lockMoves = 0;
  state.spin = "none";
  state.holdUsed = false;
  if (!fits(state, state.active)) return lose(state);
  moveBy(state, 0, -1); // into view at once
  state.lowest = state.active.y;
}

function hold(state) {
  if (state.holdUsed) return;
  const kind = state.held;
  state.held = state.active.kind;
  spawn(state, kind || deal(state));
  state.holdUsed = true;
  state.events.push({ type: "hold" });
}

function lock(state) {
  const { kind, turn, x, y } = state.active;
  const spin = state.spin;
  let highest = 0;
  let lowest = ROWS;
  for (const cell of PIECES[kind].turns[turn]) {
    const row = y + cell.y;
    if (row < ROWS) state.board[row * COLUMNS + x + cell.x] = kind + cell.links * 16 + (cell.marked ? 256 : 0);
    highest = Math.max(highest, row + 1);
    lowest = Math.min(lowest, row);
  }
  state.active = null;
  state.pieces++;
  state.height = Math.max(state.height, Math.min(ROWS, highest));
  state.events.push({ type: "lock" });

  if (lowest >= VISIBLE_ROWS) return lose(state);
  const full = [];
  for (let row = lowest; row < Math.min(ROWS, highest); row++) if (isFull(state, row)) full.push(row);
  if (full.length) return clear(state, full, spin);

  state.combo = -1;
  if (spin !== "none") state.notice = { tick: state.tick, rows: 0, spin, sent: 0, cancelled: 0, combo: 0 };
  if (state.junk[0]?.stage === 2) {
    if (!raise(state, state.junk.shift())) return lose(state);
  }
  spawn(state, deal(state));
}

const isFull = (state, row) => state.board.subarray(row * COLUMNS, (row + 1) * COLUMNS).every(Boolean);

function clear(state, rows, spin) {
  const level = speedOf(state).level;
  const hard = rows.length === 4 || spin !== "none";
  const backToBack = hard && state.backToBack;
  const perfect = state.board.every((cell, i) => !cell || rows.includes(Math.floor(i / COLUMNS)));
  state.combo++;
  state.backToBack = hard;
  state.rows += rows.length;
  state.score += level * (10 * rows.length ** 2 * (spin === "full" ? 3 : backToBack ? 2 : 1) + 10 * state.combo + (perfect ? 200 : 0));
  let result = { cancelled: 0, sent: 0 };
  if (!isSolo(state)) {
    result = launch(state, attackOf({
      rows: rows.length, spin, combo: state.combo, backToBack, perfect,
      attackers: attackersOf(state).length, badges: badgesOf(state, state.self),
    }));
    state.sent += result.sent;
  }
  const what = { rows: rows.length, spin, combo: state.combo, backToBack, perfect, ...result };
  state.notice = { tick: state.tick, ...what };
  state.events.push({ type: "clear", ...what });
  if (isSolo(state) && speedOf(state).level > level) state.events.push({ type: "faster" });
  state.clearing = { rows, ticks: CLEAR_TICKS };
}

function removeRows(state, rows) {
  const { board } = state;
  // A piece cut by a cleared row stays as the shape that remains.
  for (const row of rows) {
    for (let x = 0; x < COLUMNS; x++) {
      if (row > 0) board[(row - 1) * COLUMNS + x] &= ~(LINK.up * 16);
      if (row + 1 < ROWS) board[(row + 1) * COLUMNS + x] &= ~(LINK.down * 16);
    }
  }
  let to = 0;
  for (let from = 0; from < ROWS; from++) {
    if (rows.includes(from)) continue;
    if (to !== from) board.copyWithin(to * COLUMNS, from * COLUMNS, (from + 1) * COLUMNS);
    to++;
  }
  board.fill(0, to * COLUMNS);
  measure(state);
}

/** Pushes one attack in from below. @returns {boolean} false if it pushed blocks out of the top */
function raise(state, { rows, from }) {
  const { board } = state;
  const gap = nextGap(state, COLUMNS);
  const over = board.subarray((ROWS - rows) * COLUMNS).some(Boolean);
  board.copyWithin(rows * COLUMNS, 0, (ROWS - rows) * COLUMNS);
  for (let row = 0; row < rows; row++) {
    for (let x = 0; x < COLUMNS; x++) {
      const links = (x > 0 && x - 1 !== gap ? LINK.left : 0) | (x + 1 < COLUMNS && x + 1 !== gap ? LINK.right : 0);
      board[row * COLUMNS + x] = x === gap ? 0 : JUNK + links * 16;
    }
  }
  state.lastJunkFrom = from;
  measure(state);
  state.events.push({ type: "junk", rows, from });
  return !over;
}

function measure(state) {
  let top = state.board.length - 1;
  while (top >= 0 && !state.board[top]) top--;
  state.height = Math.floor(top / COLUMNS) + 1;
}

function lose(state) {
  state.phase = PHASE.lost;
  state.lostAtTick = state.tick;
  state.lostTo = state.lastJunkFrom;
  state.lostBadges = badgesOf(state, state.self); // later news must not change it
  state.active = null;
  state.events.push({ type: "lost" });
}
