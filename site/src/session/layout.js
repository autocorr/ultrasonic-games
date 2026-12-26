// SPDX-License-Identifier: GPL-3.0-or-later
// Who sends in which slot (architecture section 6.1). A layout says it for every slot from `base` on.

export const LOBBY_SLOTS = 6;

/**
 * @typedef {{kind: 'lobby'|'match', base: number, firstCycle: number, players: number[]}} Layout
 *   `base` is the first slot of cycle `firstCycle`; `players` send in this order in every cycle
 */

/** @returns {Layout} */
export const lobbyLayout = (base, firstCycle = 0) => ({ kind: 'lobby', base, firstCycle, players: [0, 1, 2, 3, 4, 5] });
/** @returns {Layout} */
export const matchLayout = (base, players) => ({ kind: 'match', base, firstCycle: 0, players });

const mod = (a, n) => ((a % n) + n) % n;

/** Cycle number modulo 4, as frames carry it. */
export const cycleAt = ({ base, firstCycle, players }, slot) => mod(firstCycle + Math.floor((slot - base) / players.length), 4);
export const playerAt = ({ base, players }, slot) => players[mod(slot - base, players.length)];

/** The slot nearest to `expected` in which `sender` sends with this cycle number, or null if it never does. */
export function nearestSlot({ base, firstCycle, players }, sender, cycle, expected) {
  const position = players.indexOf(sender);
  if (position < 0) return null;
  const first = base + mod(cycle - firstCycle, 4) * players.length + position;
  const period = 4 * players.length;
  return first + period * Math.round((expected - first) / period);
}

/**
 * When a match began, told from one frame of it. Matches begin with a lobby cycle, and several starts may fit. This phone was
 * listening and would have heard an early one, so it takes the last that fits.
 * @param {object} options
 * @param {Layout} options.lobby
 * @param {number[]} options.players of the match
 * @param {number} options.sender
 * @param {number} options.cycle
 * @param {number} options.expected the frame's slot, or an estimate of it
 * @param {boolean} options.exact whether `expected` is certain
 * @param {number} options.earliest first slot at which the match can have begun
 * @param {number} options.latest the last such slot
 * @returns {{start: number, slot: number}|null} `slot` is the frame's
 */
export function findStart({ lobby, players, sender, cycle, expected, exact, earliest, latest }) {
  let best = null;
  let least = Infinity;
  const first = lobby.base + LOBBY_SLOTS * Math.ceil((earliest - lobby.base) / LOBBY_SLOTS);
  for (let start = first, cycles = 0; start <= latest; start += LOBBY_SLOTS, cycles++) {
    const slot = nearestSlot(matchLayout(start, players), sender, cycle, expected);
    if (slot === null || slot < start || (exact && slot !== expected)) continue;
    // An estimate is seldom wrong by more than a slot or two, and each lobby cycle more or less makes a start less likely.
    const doubt = (slot - expected) ** 2 / 2 - cycles;
    if (doubt < least) [best, least] = [{ start, slot }, doubt];
  }
  return best;
}
