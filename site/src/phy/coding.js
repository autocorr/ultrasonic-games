// SPDX-License-Identifier: GPL-3.0-or-later
// From frame bytes to tone numbers and back (architecture section 5.2). Pure JavaScript.

import { CODED_BITS, FRAME_BYTES } from './profiles.js';

const STATES = 64;
const STEPS = CODED_BITS / 2;
const DATA_BITS = 8 * FRAME_BYTES;
const INTERLEAVE = 37;

function parity(x) {
  let ones = 0;
  for (; x; x &= x - 1) ones ^= 1;
  return ones;
}

/** Both output bits for each 7-bit register (newest bit on top), 171 output in the higher bit. */
const OUTPUTS = Uint8Array.from({ length: 2 * STATES }, (_, r) => (parity(r & 0o171) << 1) | parity(r & 0o133));

/**
 * CRC-16, polynomial 0x1021, no reflection, no final XOR.
 * @param {ArrayLike<number>} bytes
 * @param {number} initial
 */
export function crc16(bytes, initial) {
  let crc = initial & 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/**
 * Coded bits in transmission order: convolutional code, zero padding, interleaving.
 * @param {Uint8Array} frame 7 bytes
 * @param {import('./profiles.js').Profile} profile
 * @returns {Uint8Array} profile.bits entries of 0 or 1
 */
export function encodeBits(frame, profile) {
  if (frame.length !== FRAME_BYTES) throw new RangeError(`a frame is ${FRAME_BYTES} bytes`);
  const out = new Uint8Array(profile.bits);
  let state = 0;
  for (let t = 0; t < STEPS; t++) {
    const bit = t < DATA_BITS ? (frame[t >> 3] >> (7 - (t & 7))) & 1 : 0;
    const register = (bit << 6) | state;
    out[(INTERLEAVE * 2 * t) % profile.bits] = OUTPUTS[register] >> 1;
    out[(INTERLEAVE * (2 * t + 1)) % profile.bits] = OUTPUTS[register] & 1;
    state = register >> 1;
  }
  return out;
}

/** Tone number of each symbol: its bits, most significant first, choose a tone of the set whose turn it is. */
export function encodeTones(frame, profile) {
  const bits = encodeBits(frame, profile);
  const tones = new Uint8Array(profile.symbols);
  for (let i = 0; i < bits.length; i++) {
    const symbol = Math.floor(i / profile.bitsPerSymbol);
    tones[symbol] = (tones[symbol] << 1) | bits[i];
  }
  return tones.map((choice, symbol) => choice * profile.sets + (symbol % profile.sets));
}

/**
 * Soft-decision Viterbi decoder.
 * @param {ArrayLike<number>} soft one value per transmitted bit, in transmission order: positive means 0,
 *   negative means 1, and the size is the confidence
 * @param {import('./profiles.js').Profile} profile
 * @returns {Uint8Array} the 7 most likely frame bytes. Always gives an answer: the CRC says if it is right.
 */
export function decodeBits(soft, profile) {
  let metric = new Float64Array(STATES).fill(-Infinity);
  let next = new Float64Array(STATES);
  metric[0] = 0;
  const from = new Uint8Array(STEPS * STATES);
  for (let t = 0; t < STEPS; t++) {
    const a = soft[(INTERLEAVE * 2 * t) % profile.bits];
    const b = soft[(INTERLEAVE * (2 * t + 1)) % profile.bits];
    const gain = [a + b, a - b, b - a, -a - b];
    next.fill(-Infinity);
    for (let register = 0; register < (t < DATA_BITS ? 2 : 1) * STATES; register++) {
      const m = metric[register & (STATES - 1)] + gain[OUTPUTS[register]];
      const to = register >> 1;
      if (m > next[to]) {
        next[to] = m;
        from[t * STATES + to] = register & 1;
      }
    }
    [metric, next] = [next, metric];
  }
  const frame = new Uint8Array(FRAME_BYTES);
  let state = 0; // the tail bits end every frame here
  for (let t = STEPS - 1; t >= 0; t--) {
    if (t < DATA_BITS) frame[t >> 3] |= (state >> 5) << (7 - (t & 7));
    state = ((state << 1) & (STATES - 1)) | from[t * STATES + state];
  }
  return frame;
}
