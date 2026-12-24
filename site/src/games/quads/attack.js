// SPDX-License-Identifier: GPL-3.0-or-later
// What a clear is worth in Quads, and where its junk is open (architecture section 8.2).

import { random, randomInt } from "../../shared/random.js";
import { strengthen } from "../shared/versus.js";

const NEW_GAP_CHANCE = 0.3;
const PLAIN = [0, 0, 1, 2, 4];
const SPIN = [0, 2, 4, 6];
const MINI = [0, 0, 1, 2];
const COMBO = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5];

/**
 * Junk rows one clear is worth, before it cancels anything.
 * @param {{rows: number, spin?: "none"|"mini"|"full", combo?: number, backToBack?: boolean, perfect?: boolean,
 *   attackers?: number, badges?: number}} clear `combo` is 0 for the first clear in a row
 */
export function attackOf({ rows, spin = "none", combo = 0, backToBack = false, perfect = false, attackers = 0, badges = 0 }) {
  if (!rows) return 0;
  const base = (spin === "full" ? SPIN : spin === "mini" ? MINI : PLAIN)[rows];
  const sum = base + COMBO[Math.min(combo, COMBO.length - 1)] + (backToBack ? 1 : 0) + (perfect ? 4 : 0);
  return strengthen(sum, { attackers, badges });
}

/** The open column for the next attack. It usually stays where it was. */
export function nextGap(state, columns) {
  if (state.gap < 0) state.gap = randomInt(state.junkRandom, columns);
  else if (random(state.junkRandom) < NEW_GAP_CHANCE) {
    state.gap = (state.gap + 1 + randomInt(state.junkRandom, columns - 1)) % columns;
  }
  return state.gap;
}
