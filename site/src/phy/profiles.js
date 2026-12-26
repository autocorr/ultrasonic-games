// SPDX-License-Identifier: GPL-3.0-or-later
// The waveform's fixed numbers (architecture section 5.1). All lengths are samples at 48 kHz.

export const SAMPLE_RATE = 48000;
export const PEAK = 0.7;
export const CHIRP_LENGTH = 1024;
export const GUARD_LENGTH = 1024;
export const RAMP_LENGTH = 32;
/** 7 frame bytes and 6 tail bits, each bit sent as two. */
export const FRAME_BYTES = 7;
export const CODED_BITS = 2 * (8 * FRAME_BYTES + 6);

const TEST_BAND_LOW = 6000;

/**
 * @typedef {object} Profile
 * @property {number} id as in report codes
 * @property {string} name
 * @property {boolean} testBand
 * @property {number} low band edge, Hz
 * @property {number} high band edge, Hz
 * @property {number} tones in all sets together
 * @property {number} sets symbols take turns with this many sets of tones, so that echo of one is not taken for the next
 * @property {number} spacing Hz between tones
 * @property {number} bitsPerSymbol
 * @property {number} symbolLength
 * @property {number} symbols
 * @property {number} bits coded bits with padding
 * @property {number} frameLength preamble and data, without the guard
 * @property {number} slotLength
 */

/** @returns {Readonly<Profile>} */
function profile(id, name, low, high, tones, symbolLength, { sets = 1, testBand = false } = {}) {
  const bitsPerSymbol = Math.log2(tones / sets);
  const symbols = Math.ceil(CODED_BITS / bitsPerSymbol);
  const frameLength = CHIRP_LENGTH + symbols * symbolLength;
  return Object.freeze({
    id, name, testBand, low, high, tones, sets, bitsPerSymbol, symbolLength, symbols, frameLength,
    spacing: (high - low) / tones,
    bits: symbols * bitsPerSymbol,
    slotLength: frameLength + GUARD_LENGTH,
  });
}

/** In order of report number. */
export const PROFILES = Object.freeze([
  profile(0, 'N', 17500, 19500, 8, 192),
  profile(1, 'R', 17500, 19500, 16, 384),
  profile(2, 'W', 16500, 19500, 16, 256),
  profile(3, 'E', 16500, 19500, 32, 512, { sets: 2 }),
]);

/** The same profiles moved down to 6 kHz: audible, for diagnostics only. */
export const TEST_BAND_PROFILES = Object.freeze(PROFILES.map((p) =>
  profile(p.id, p.name, TEST_BAND_LOW, TEST_BAND_LOW + p.high - p.low, p.tones, p.symbolLength, { sets: p.sets, testBand: true })));

/** Centre frequency of tone `k`, Hz. */
export const toneHz = (p, k) => p.low + (k + 0.5) * p.spacing;
