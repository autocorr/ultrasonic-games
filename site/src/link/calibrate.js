// SPDX-License-Identifier: GPL-3.0-or-later
// Measuring the loopback delay with three chirps (architecture section 6.1). Pure JavaScript.

import { modulate } from '../phy/modem.js';
import { CHIRP_LENGTH, FRAME_BYTES } from '../phy/profiles.js';
import { finderFor } from './scanner.js';

/** @typedef {import('../phy/profiles.js').Profile} Profile */

/** The longest delay that is looked for: 0.5 s. */
export const MAX_DELAY = 24000;
/** From the first to the last chirp, at most. With their length, this is less than the shortest frame. */
const MAX_SPAN = 6720;
const EACH_RHO = 0.3; // every chirp must be there
const MEAN_RHO = 0.45; // and together they must be clear. Noise alone passes once in thousands of tries
// An earlier arrival counts if it is at least this strong: the direct sound may be weaker than an echo.
const EARLY = 0.5;
const LOOK_BACK = 480;
const MAIN_LOBE = 40;

/**
 * Three chirps at uneven intervals, so that frames in their slots cannot be taken for them. The intervals are
 * random, so that neither can another phone that calibrates at the same time.
 * @param {Profile} profile
 * @param {number} levelDb
 * @param {() => number} random
 * @returns {{samples: Float32Array, starts: number[], profile: Profile}}
 */
export function makeChirps(profile, levelDb, random) {
  const chirp = modulate(new Uint8Array(FRAME_BYTES), profile, levelDb).subarray(0, CHIRP_LENGTH);
  const second = 1400 + Math.floor(1400 * random());
  const starts = [0, second, second + 3000 + Math.floor(900 * random())];
  const samples = new Float32Array(starts[2] + CHIRP_LENGTH);
  for (const start of starts) samples.set(chirp, start);
  return { samples, starts, profile };
}

/** How much audio `findDelay` needs, from where the chirps were played. */
export const CHIRPS_REACH = MAX_DELAY + MAX_SPAN + CHIRP_LENGTH;

/**
 * @param {Float32Array} signal CHIRPS_REACH samples from the sample counter at which the chirps were played
 * @param {ReturnType<typeof makeChirps>} chirps
 * @returns {number|null} samples; null if the chirps are not there
 */
export function findDelay(signal, { starts, profile }) {
  const { rho, amplitude } = finderFor(profile, MAX_DELAY + MAX_SPAN + 1).filter(signal);
  // For each delay, how strong the weakest of the three is, or 0 if they are not all there.
  const strength = Float64Array.from({ length: MAX_DELAY }, (_, delay) => {
    const rhos = starts.map((start) => rho[start + delay]);
    if (Math.min(...rhos) < EACH_RHO || rhos[0] + rhos[1] + rhos[2] < 3 * MEAN_RHO) return 0;
    return Math.min(...starts.map((start) => amplitude[start + delay]));
  });
  const strongestIn = (from, to) => {
    let best = from;
    for (let i = from; i < to; i++) if (strength[i] > strength[best]) best = i;
    return best;
  };
  const strongest = strongestIn(0, MAX_DELAY);
  if (!strength[strongest]) return null;
  for (let i = Math.max(0, strongest - LOOK_BACK); i < strongest - MAIN_LOBE; i++) {
    if (strength[i] >= EARLY * strength[strongest]) return strongestIn(i, i + MAIN_LOBE);
  }
  return strongest;
}
