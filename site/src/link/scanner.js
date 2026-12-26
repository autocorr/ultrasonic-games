// SPDX-License-Identifier: GPL-3.0-or-later
// Finds preambles anywhere in the audio, for a receiver without a slot grid. Pure JavaScript.

import { ChirpFinder } from '../phy/modem.js';
import { CHIRP_LENGTH } from '../phy/profiles.js';

/** @typedef {import('../phy/profiles.js').Profile} Profile */

const POSITIONS = 6145; // starting positions per scan; fills an 8192-point FFT
// Scans overlap by this much on each side, so that each preamble is seen in one of them with all its echoes.
const MARGIN = 512;
// Echo lowers a real preamble to about 0.47. White noise reaches this about once a minute, and then has a chance of
// about 1 in 16,000 of passing the CRC.
const MIN_RHO = 0.45;

const finders = new Map();

/** Profiles that share a preamble share a finder. */
export function finderFor(profile, positions) {
  const key = `${profile.low}/${profile.high}/${positions}`;
  if (!finders.has(key)) finders.set(key, new ChirpFinder(profile, positions));
  return finders.get(key);
}

/** How far one scan moves on, and how much audio it needs. */
export const SCAN_STEP = POSITIONS - 2 * MARGIN;
export const SCAN_SPAN = POSITIONS + CHIRP_LENGTH - 1;

/**
 * @param {import('./ring.js').AudioRing} ring
 * @param {number} from sample counter; the scan covers SCAN_STEP starting positions, from MARGIN after it
 * @param {readonly Profile[]} profiles
 * @returns {{first: number, strongest: number, profile: Profile}[]} for each preamble and each profile it may
 *   belong to, the sample counters of its first clear arrival and of the strongest
 */
export function scan(ring, from, profiles) {
  const signal = ring.read(from, SCAN_SPAN);
  return [...new Set(profiles.map((profile) => finderFor(profile, POSITIONS)))].flatMap((finder) => {
    const sharing = profiles.filter((profile) => finderFor(profile, POSITIONS) === finder);
    return finder.findAll(signal, MIN_RHO)
      .filter(({ strongest }) => strongest >= MARGIN && strongest < MARGIN + SCAN_STEP)
      .flatMap(({ at, strongest }) => sharing.map((profile) => ({ first: from + at, strongest: from + strongest, profile })));
  });
}
