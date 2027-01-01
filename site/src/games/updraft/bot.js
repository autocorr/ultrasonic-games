// SPDX-License-Identifier: GPL-3.0-or-later
// A computer player. It sees only its own game and answers with the same inputs a person makes.

import { makeStream, random, randomInt } from "../../shared/random.js";
import { AIM } from "../shared/versus.js";
import { COLUMNS, JUNK, KINDS, VISIBLE_ROWS, canShoot, findLines, gridOf, heightOf, speedOf, weightOf } from "./rules.js";

/** `think` is ticks before each line, `slip` the chance of a poor choice, `rides` how much it looks for lines in flight, `fill` the height it keeps. */
export const SKILLS = [
  { name: "Easy", think: 90, slip: 0.3, rides: 0.2, fill: 3, aim: AIM.random },
  { name: "Medium", think: 55, slip: 0.12, rides: 0.7, fill: 5, aim: AIM.random },
  { name: "Hard", think: 22, slip: 0, rides: 1, fill: 6, aim: AIM.attackers },
];
const STREAM = 64;
const FINGER = 0;

/** @returns {{play: (state: object) => object}} call `play` once per tick for that tick's input */
export function makeBot({ seed, self, skill = 1 }) {
  const level = SKILLS[skill];
  const chance = makeStream(seed, STREAM + self);
  let drags = []; // still to do: {id, to, flick}, with `to` in rows from where the block is
  let wait = level.think;

  return {
    play(state) {
      if (state.tick === 0) return { aim: level.aim };
      const calm = state.height < level.fill && !state.junk.length && !state.drops.some(({ block }) => block.kind === JUNK);
      const input = calm ? { hurry: true } : {};
      if (wait-- > 0 || state.fingers[FINGER]) return input;
      if (!drags.length) {
        drags = plan(state, level, chance);
        wait = Math.round(level.think * (0.7 + 0.6 * random(chance)));
        return input;
      }
      const { id, to, flick = false } = drags.shift();
      wait = 2 + Math.round(level.think / 8);
      const place = placeOf(state, id);
      if (!place) {
        drags = []; // it has gone meanwhile
        return input;
      }
      return { ...input, moves: [{ finger: FINGER, grab: place }, { finger: FINGER, to }, { finger: FINGER, flick, lift: true }] };
    },
  };
}

function placeOf(state, id) {
  for (let x = 0; x < COLUMNS; x++) {
    const y = state.ground[x].findIndex((block) => block.id === id);
    if (y >= 0) return { x: x + 0.5, y: y + 0.5 };
  }
  for (const raft of state.rafts) {
    for (const { x, low, blocks } of raft.parts) {
      const n = blocks.findIndex((block) => block.id === id);
      if (n >= 0) return { x: x + 0.5, y: raft.y + low + n + 0.5 };
    }
  }
  return null;
}

/** The drags for the best line there is, or none. */
function plan(state, level, chance) {
  const options = [];
  const { lift } = speedOf(state);
  for (const raft of state.rafts) {
    if (random(chance) >= level.rides) continue;
    const { low, columns } = gridOf(raft);
    const weight = weightOf(raft);
    // A shot moves a column of the raft up a row, which may make a line at once.
    for (const part of raft.parts) {
      if (!canShoot(state, part.x)) continue;
      const block = state.ground[part.x].at(-1);
      const after = columns.map((column, x) => (x === part.x ? [...column.slice(0, part.low - low), block, ...column.slice(part.low - low)] : column));
      const size = findLines(after).length;
      if (size) options.push({ drags: [{ id: block.id, to: 0, flick: true }], value: 10 + Math.min(VISIBLE_ROWS, heightOf(weight + 1, { size, links: raft.links + 1, lift })) });
    }
    for (const { drags, steps, size } of linesIn(columns)) {
      options.push({ drags, value: 10 + Math.min(VISIBLE_ROWS, heightOf(weight, { size, links: raft.links + 1, lift })) - 0.6 * steps });
    }
  }
  for (const { drags, steps, size, from } of linesIn(state.ground)) {
    let weight = 0;
    let top = 0;
    let junk = 0;
    for (const [x, low] of from) {
      const above = state.ground[x].slice(low);
      weight += above.length;
      junk += above.filter(({ kind }) => kind === JUNK).length;
      top = Math.max(top, state.ground[x].length);
    }
    // Lifting much is good if it gets far; high columns come first.
    const rise = heightOf(weight + junk, { size, lift });
    const leaves = Math.min(weight, Math.max(0, top + rise - VISIBLE_ROWS) * from.size);
    options.push({ drags, value: 0.5 * leaves + 0.3 * Math.min(rise, 8) + 0.5 * top + 0.8 * Math.min(junk, 6) - 0.5 * steps });
  }
  if (!options.length) return [];
  options.sort((a, b) => b.value - a.value);
  return options[random(chance) < level.slip ? randomInt(chance, options.length) : 0].drags;
}

/** Every line that moves within columns can make: across three columns, or up one. */
function linesIn(columns) {
  const found = [];
  const lengths = columns.map((column) => column.length);
  for (let y = 0; y < Math.max(...lengths); y++) {
    for (let kind = 1; kind <= KINDS; kind++) {
      const near = columns.map((column) => nearest(column, kind, y));
      for (let x = 0; x + 2 < COLUMNS; x++) {
        const rows = [near[x], near[x + 1], near[x + 2]];
        if (rows.includes(-1)) continue;
        const drags = rows.flatMap((row, n) => (row === y ? [] : [{ id: columns[x + n][row].id, to: y - row }]));
        const steps = rows.reduce((sum, row) => sum + Math.abs(row - y), 0);
        found.push({ drags, steps, size: 3, from: new Map([[x, y], [x + 1, y], [x + 2, y]]) });
      }
    }
  }
  columns.forEach((column, x) => {
    for (let y = 1; y + 1 < column.length; y++) {
      const kind = column[y]?.kind;
      if (!movable(column[y])) continue;
      const below = reach(column, kind, y - 1, -1);
      const above = reach(column, kind, y + 1, 1);
      if (below < 0 || above < 0) continue;
      const drags = [[below, y - 1], [above, y + 1]].flatMap(([row, to]) => (row === to ? [] : [{ id: column[row].id, to: to - row }]));
      found.push({ drags, steps: above - below - 2, size: 3, from: new Map([[x, y - 1]]) });
    }
  });
  return found.filter(({ drags }) => drags.length);
}

const movable = (block) => Boolean(block) && block.kind !== JUNK;

/** The nearest block of a kind that can move to row `y`, or -1. */
function nearest(column, kind, y) {
  if (!movable(column[y])) return -1;
  const [below, above] = [reach(column, kind, y, -1), reach(column, kind, y, 1)];
  if (below < 0 || above < 0) return Math.max(below, above);
  return y - below <= above - y ? below : above;
}

/** The first block of a kind from row `y` on, up or down, with no weight or gap before it, or -1. */
function reach(column, kind, y, by) {
  for (let row = y; movable(column[row]); row += by) if (column[row].kind === kind && !column[row].hot) return row;
  return -1;
}
