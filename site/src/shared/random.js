// SPDX-License-Identifier: GPL-3.0-or-later
// Seeded randomness shared by every phone in a match (architecture section 7).

/** MurmurHash3's 32-bit finalizer. */
export function mix32(value) {
  let h = value >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** @returns {number} the seed of one match */
export const matchSeed = (sessionId, matchNumber) => mix32(sessionId * 65536 + matchNumber);

/**
 * One independent stream of random numbers. It is plain data, so a game state holding it can be copied.
 * @returns {{a: number}}
 */
export const makeStream = (seed, streamId) => ({ a: mix32((seed ^ streamId) >>> 0) });

/** The next number of a stream, 0 to just under 1 (mulberry32). */
export function random(stream) {
  stream.a = (stream.a + 0x6d2b79f5) >>> 0;
  let t = stream.a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** A whole number from 0 to n - 1. */
export const randomInt = (stream, n) => Math.floor(random(stream) * n);
