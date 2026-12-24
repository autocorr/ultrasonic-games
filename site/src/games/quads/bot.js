// SPDX-License-Identifier: GPL-3.0-or-later
// A computer player. It sees only its own game and answers with the same inputs a person makes.

import { makeStream, random, randomInt } from "../../shared/random.js";
import { COLUMNS, KIND, PIECES, ROWS } from "./pieces.js";
import { dropDistance, fits, speedOf } from "./rules.js";
import { AIM } from "../shared/versus.js";

/** `think` is ticks before the first move, `pace` ticks between moves, `slip` the chance of a poor choice. */
export const SKILLS = [
  { name: "Easy", think: 75, pace: 9, slip: 0.25, saves: false },
  { name: "Medium", think: 34, pace: 6, slip: 0.06, saves: false },
  { name: "Hard", think: 12, pace: 3, slip: 0, saves: true },
];
const FULL = (1 << COLUMNS) - 1;
const STREAM = 64;

/** @returns {{play: (state: object) => object}} call `play` once per tick for that tick's input */
export function makeBot({ seed, self, skill = 1 }) {
  const level = SKILLS[skill];
  const chance = makeStream(seed, STREAM + self);
  let plan = null;
  let piece = -1;
  let wait = 0;

  return {
    play(state) {
      if (!state.active || state.clearing) return {};
      if (state.tick === 0 || !plan || piece !== state.pieces) {
        piece = state.pieces;
        plan = choose(state, level, chance);
        wait = Math.round(level.think * (0.7 + 0.6 * random(chance)));
        return { aim: level.saves ? AIM.attackers : AIM.random };
      }
      if (wait-- > 0) return {};
      wait = level.pace;
      if (plan.hold) {
        plan.hold = false;
        return { hold: true };
      }
      const { turn, x } = state.active;
      if (turn !== plan.turn && plan.turnsLeft-- > 0) return { rotate: (plan.turn - turn + 4) % 4 === 3 ? -1 : 1 };
      if (x !== plan.x && fits(state, state.active, Math.sign(plan.x - x), 0)) return { shift: Math.sign(plan.x - x) };
      return { drop: true };
    },
  };
}

function choose(state, level, chance) {
  const rows = [];
  for (let y = 0; y < ROWS; y++) {
    let mask = 0;
    for (let x = 0; x < COLUMNS; x++) if (state.board[y * COLUMNS + x]) mask |= 1 << x;
    rows.push(mask);
  }
  const saving = level.saves && state.height < 11 && speedOf(state).level < 7;
  const options = [
    ...placements(state, state.active, rows, saving, false),
    ...(state.holdUsed ? [] : placements(state, startOf(state, state.held || state.next[0]), rows, saving, true)),
  ].sort((a, b) => b.value - a.value);
  if (!options.length) return { hold: false, turn: state.active.turn, turnsLeft: 0, x: state.active.x };
  const at = random(chance) < level.slip ? randomInt(chance, Math.min(8, options.length)) : 0;
  return { ...options[at], turnsLeft: 4 };
}

const startOf = (state, kind) => ({ kind, turn: 0, x: (COLUMNS - PIECES[kind].size) >> 1, y: state.active.y });

/** Every place the piece reaches by turning, sliding and dropping. */
function placements(state, start, rows, saving, hold) {
  const found = [];
  const turns = start.kind === KIND.O ? 1 : 4;
  for (let turn = 0; turn < turns; turn++) {
    for (const by of [-1, 1]) {
      const at = { ...start, turn };
      if (!fits(state, at)) break;
      if (by > 0) at.x++;
      for (; fits(state, at); at.x += by) {
        const y = at.y - dropDistance({ ...state, active: at });
        found.push({ hold, turn, x: at.x, value: judge(rows, at, y, saving) });
      }
    }
  }
  return found;
}

/** Scores the board a placement leaves: low, flat and without holes is good. */
function judge(before, { kind, turn, x }, y, saving) {
  const rows = before.slice();
  for (const cell of PIECES[kind].turns[turn]) if (y + cell.y < ROWS) rows[y + cell.y] |= 1 << (x + cell.x);
  const left = rows.filter((mask) => mask !== FULL);
  const cleared = ROWS - left.length;

  const heights = new Array(COLUMNS).fill(0);
  let holes = 0;
  let covered = 0;
  for (let row = left.length - 1; row >= 0; row--) {
    const mask = left[row];
    for (let bits = covered & ~mask; bits; bits &= bits - 1) holes++;
    for (let column = 0; column < COLUMNS; column++) {
      if (mask & (1 << column) && !heights[column]) heights[column] = row + 1;
    }
    covered |= mask;
  }
  // Someone saving up for four rows keeps the last column open and ignores its depth.
  const columns = saving ? COLUMNS - 1 : COLUMNS;
  let bumps = 0;
  let sum = 0;
  for (let column = 0; column < columns; column++) {
    sum += heights[column];
    if (column) bumps += Math.abs(heights[column] - heights[column - 1]);
  }
  const reward = saving ? [0, -3, -2, -1, 12][cleared] - (heights[COLUMNS - 1] ? 4 : 0) : [0, 0.8, 1.8, 3, 5][cleared];
  const top = Math.max(...heights);
  return reward - 0.51 * sum - 0.18 * bumps - 2.5 * holes - (top > 14 ? (top - 14) * 2 : 0);
}
