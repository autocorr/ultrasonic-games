// SPDX-License-Identifier: GPL-3.0-or-later
// A computer player. It sees only its own game and answers with the same inputs a person makes.

import { makeStream, random, randomInt } from "../../shared/random.js";
import { AIM, pendingRows } from "../shared/versus.js";
import { COLUMNS, JUNK, KINDS, MODE, VISIBLE_ROWS } from "./rules.js";

/** `think` is ticks before each move, `slip` the chance of a poor choice, `chains` how much it looks for them, `fill` the height it keeps. */
export const SKILLS = [
  { name: "Easy", think: 80, slip: 0.3, chains: 0, fill: 4, aim: AIM.random },
  { name: "Medium", think: 40, slip: 0.1, chains: 0.5, fill: 6, aim: AIM.random },
  { name: "Hard", think: 16, slip: 0, chains: 1, fill: 7, aim: AIM.attackers },
];
const STREAM = 64;
const CELLS = VISIBLE_ROWS * COLUMNS;
const FINGER = 0;

/** @returns {{play: (state: object) => object}} call `play` once per tick for that tick's input */
export function makeBot({ seed, self, skill = 1 }) {
  const level = SKILLS[skill];
  const chance = makeStream(seed, STREAM + self);
  let drags = []; // still to do: {x, y, to}, with y counted from the bottom of all rows ever dealt
  let wait = level.think;

  return {
    play(state) {
      if (state.tick === 0) return { aim: level.aim };
      if (wait-- > 0 || state.fingers[FINGER]) return {};
      if (!drags.length) {
        drags = plan(state, level, chance).map(({ x, y, to }) => ({ x, y: y - state.raised, to }));
        wait = Math.round(level.think * (0.7 + 0.6 * random(chance)));
        if (!drags.length) return state.height < level.fill && !state.junk.length ? { raise: true } : {};
        return {};
      }
      const { x, y, to } = drags.shift();
      wait = 2 + Math.round(level.think / 8);
      const row = y + state.raised;
      if (row >= VISIBLE_ROWS) return {};
      return { moves: [{ finger: FINGER, grab: { x: x + 0.5, y: row + state.rise + 0.5 } }, { finger: FINGER, to }, { finger: FINGER, lift: true }] };
    },
  };
}

/** The best few drags to make next, or none. */
function plan(state, level, chance) {
  const board = Int8Array.from(state.kind.subarray(0, CELLS));
  const free = Uint8Array.from({ length: CELLS }, (_, i) => Number(state.mode[i] === MODE.rest && board[i] > 0 && board[i] < JUNK));
  // What is still moving or clearing can neither match nor be dragged past.
  for (let i = 0; i < CELLS; i++) if (board[i] && !free[i]) board[i] = JUNK;
  const options = [];
  const consider = (drags, steps) => {
    const { size, chain, opened } = settle(board, drags);
    if (size) options.push({ drags, value: 3 + 2.5 * (size - 3) + 6 * level.chains * (chain - 1) + 3 * opened - 0.4 * steps });
  };

  for (let y = 0; y < VISIBLE_ROWS; y++) {
    for (let x = 0; x < COLUMNS; x++) {
      if (!free[y * COLUMNS + x]) continue;
      for (const by of [-1, 1]) {
        for (let to = x + by; to >= 0 && to < COLUMNS && passable(board, free, to, y); to += by) consider([{ x, y, to }], Math.abs(to - x));
      }
    }
  }
  // Three of a kind from three rows, brought into one column.
  for (let y = 0; y + 2 < VISIBLE_ROWS; y++) {
    for (let kind = 1; kind <= KINDS; kind++) {
      for (let to = 0; to < COLUMNS; to++) {
        const drags = [];
        let steps = 0;
        let ok = true;
        for (let row = y; row < y + 3 && ok; row++) {
          const x = nearest(board, free, kind, row, to);
          ok = x >= 0;
          if (ok && x !== to) drags.push({ x, y: row, to });
          steps += Math.abs(x - to);
        }
        if (ok && drags.length > 1) consider(drags, steps + drags.length);
      }
    }
  }
  if (options.length && (state.height + pendingRows(state) >= level.fill || state.junk.length || options.length > 3)) {
    options.sort((a, b) => b.value - a.value);
    return options[random(chance) < level.slip ? randomInt(chance, options.length) : 0].drags;
  }
  return flatten(board, free);
}

const passable = (board, free, x, y) => free[y * COLUMNS + x] === 1 || (board[y * COLUMNS + x] === 0 && (y === 0 || board[(y - 1) * COLUMNS + x] !== JUNK));

/** The nearest block of a kind in a row that can slide to column `to` without falling, or -1. */
function nearest(board, free, kind, y, to) {
  for (let far = 0; far < COLUMNS; far++) {
    for (const x of [to - far, to + far]) {
      if (x < 0 || x >= COLUMNS || board[y * COLUMNS + x] !== kind || !free[y * COLUMNS + x]) continue;
      let clear = true;
      for (let n = Math.min(x, to); n <= Math.max(x, to); n++) clear &&= free[y * COLUMNS + n] === 1;
      if (clear) return x;
    }
  }
  return -1;
}

/** Takes the top block of the highest column to the lowest one. */
function flatten(board, free) {
  const heights = Array.from({ length: COLUMNS }, (_, x) => {
    let y = VISIBLE_ROWS;
    while (y > 0 && !board[(y - 1) * COLUMNS + x]) y--;
    return y;
  });
  const y = Math.max(...heights) - 1;
  const low = Math.min(...heights);
  if (y - low < 2) return [];
  const to = heights.indexOf(low);
  let best = -1;
  for (let x = 0; x < COLUMNS; x++) if (free[y * COLUMNS + x] && (best < 0 || Math.abs(x - to) < Math.abs(best - to))) best = x;
  if (best < 0) return [];
  for (let x = best; x !== to; x += Math.sign(to - best)) if (!passable(board, free, x, y)) return [];
  return [{ x: best, y, to }];
}

/** What the drags would clear, if nothing else moved. */
function settle(from, drags) {
  const board = from.slice();
  for (const { x, y, to } of drags) {
    const step = Math.sign(to - x);
    for (let n = x; n !== to; n += step) {
      const i = y * COLUMNS + n;
      [board[i], board[i + step]] = [board[i + step], board[i]];
    }
  }
  let size = 0;
  let opened = 0;
  let chain = 0;
  for (;;) {
    sink(board);
    const cells = lines(board);
    if (!cells.length) return { size, chain, opened };
    if (!chain++) size = cells.length;
    for (const i of cells) {
      const x = i % COLUMNS;
      if (board[i + COLUMNS] === JUNK || board[i - COLUMNS] === JUNK || (x > 0 && board[i - 1] === JUNK) || (x < COLUMNS - 1 && board[i + 1] === JUNK)) opened = 1;
    }
    for (const i of cells) board[i] = 0;
  }
}

function sink(board) {
  for (let x = 0; x < COLUMNS; x++) {
    let to = x;
    for (let i = x; i < CELLS; i += COLUMNS) {
      if (board[i] === JUNK) to = i + COLUMNS; // junk is taken to stay where it is
      else if (board[i]) {
        const kind = board[i];
        board[i] = 0;
        board[to] = kind;
        to += COLUMNS;
      }
    }
  }
}

function lines(board) {
  const found = new Set();
  for (let i = 0; i < CELLS; i++) {
    const kind = board[i];
    if (!kind || kind === JUNK) continue;
    if (i % COLUMNS < COLUMNS - 2 && board[i + 1] === kind && board[i + 2] === kind) found.add(i).add(i + 1).add(i + 2);
    if (i + 2 * COLUMNS < CELLS && board[i + COLUMNS] === kind && board[i + 2 * COLUMNS] === kind) found.add(i).add(i + COLUMNS).add(i + 2 * COLUMNS);
  }
  return [...found];
}
