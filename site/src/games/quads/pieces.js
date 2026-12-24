// SPDX-License-Identifier: GPL-3.0-or-later
// Piece shapes, turning and board size, as data. x runs right and y runs up; row 0 is the floor.

export const COLUMNS = 10;
export const VISIBLE_ROWS = 20;
/** Rows above the visible ones hold pieces that junk has pushed up. */
export const ROWS = 40;

/** Kinds are 1 to 7, in this order. */
const SHAPES = [
  { name: "I", size: 4, cells: [[0, 2], [1, 2], [2, 2], [3, 2]] },
  { name: "O", size: 2, cells: [[0, 0], [1, 0], [0, 1], [1, 1]] },
  { name: "T", size: 3, cells: [[1, 1], [0, 1], [2, 1], [1, 2]] },
  { name: "S", size: 3, cells: [[1, 1], [0, 1], [1, 2], [2, 2]] },
  { name: "Z", size: 3, cells: [[1, 1], [2, 1], [0, 2], [1, 2]] },
  { name: "J", size: 3, cells: [[1, 1], [0, 1], [2, 1], [0, 2]] },
  { name: "L", size: 3, cells: [[1, 1], [0, 1], [2, 1], [2, 2]] },
];

/** Which neighbours belong to the same piece. */
export const LINK = { up: 1, right: 2, down: 4, left: 8 };

const clockwise = (cells, size) => cells.map(([x, y]) => [y, size - 1 - x]);

function withLinks(cells) {
  const has = (x, y) => cells.some((c) => c[0] === x && c[1] === y);
  return cells.map(([x, y]) => ({
    x, y,
    links: (has(x, y + 1) ? LINK.up : 0) | (has(x + 1, y) ? LINK.right : 0)
      | (has(x, y - 1) ? LINK.down : 0) | (has(x - 1, y) ? LINK.left : 0),
  }));
}

/** @type {({name: string, size: number, turns: {x: number, y: number, links: number}[][]}|null)[]} */
export const PIECES = [null, ...SHAPES.map(({ name, size, cells }) => {
  const turns = [];
  for (let turn = 0, at = cells; turn < 4; turn++, at = clockwise(at, size)) turns.push(withLinks(at));
  return { name, size, turns };
})];

export const KIND = Object.fromEntries(SHAPES.map(({ name }, i) => [name, i + 1]));
export const JUNK = 8;

// Offsets to try, in order, when turning clockwise from each of the four directions. Turning back tries the opposites.
const KICKS = [
  [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
  [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
];
const KICKS_I = [
  [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
  [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
  [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
  [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
];

/** @returns {number[][]} offsets to try when turning `kind` from direction `turn` by +1 (clockwise) or -1 */
export function kicks(kind, turn, by) {
  if (kind === KIND.O) return [[0, 0]];
  const table = kind === KIND.I ? KICKS_I : KICKS;
  return by > 0 ? table[turn] : table[(turn + 3) % 4].map(([x, y]) => [-x, -y]);
}
