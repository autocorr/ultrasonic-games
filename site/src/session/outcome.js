// SPDX-License-Identifier: GPL-3.0-or-later
// Who won (architecture section 7).

/**
 * @typedef {{phase: 'playing'|'lost'|'out', lostAt: number}} Standing `lostAt` is in 0.1 s on the match clock;
 *   'out' means gone without having lost
 */

const worth = ({ phase, lostAt }) => (phase === 'playing' ? Infinity : phase === 'lost' ? lostAt : -1);

/**
 * @param {number[]} players
 * @param {Standing[]} standings by player ID
 * @returns {{winner: number|'draw'|'none', order: number[]}|null} null while two or more are playing
 */
export function outcome(players, standings) {
  const value = (id) => worth(standings[id]);
  if (players.filter((id) => value(id) === Infinity).length > 1) return null;
  const order = [...players].sort((a, b) => (value(a) === value(b) ? a - b : value(b) - value(a)));
  const best = value(order[0]);
  const winner = best < 0 ? 'none' : value(order[1]) === best ? 'draw' : order[0];
  return { winner, order };
}
