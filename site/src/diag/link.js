// SPDX-License-Identifier: GPL-3.0-or-later
// LINK test (architecture section 9.3): what the sending phone plays, and how the listening phone, which is
// told nothing in advance, follows it and measures each block. Pure JavaScript: no DOM, no audio API.

import { FRAME_TYPE, OPEN_SESSION, packFrame, unpackFrame } from '../link/frame.js';
import { ChirpFinder, demodulate, measure, modulate } from '../phy/modem.js';
import { CHIRP_LENGTH, PROFILES, SAMPLE_RATE, TEST_BAND_PROFILES } from '../phy/profiles.js';
import { SEARCH_LEVELS, formatLevel } from './levels.js';

/** @typedef {import('../phy/profiles.js').Profile} Profile */

export const FRAMES_PER_BLOCK = 64;
/** Silence after each block. */
export const BLOCK_GAP = SAMPLE_RATE / 2;
/** Fewer than 5% of frames may be lost. */
export const linkPasses = ({ lost }) => lost < 0.05 * FRAMES_PER_BLOCK;

// ---- What is sent ----------------------------------------------------------------

/**
 * @typedef {object} Block
 * @property {number} index
 * @property {Profile} profile
 * @property {number} levelDb
 * @property {number} offset samples from the start of the run
 * @property {number} length samples, including the silence after it
 */

/**
 * One run: at each level in turn, one block of 64 frames for every chosen profile.
 * @param {{profileIds: number[], testBand?: boolean, senderPath?: number}} options
 * @returns {{mask: number, senderPath: number, testBand: boolean, blocks: Block[], length: number}}
 */
export function makePlan({ profileIds, testBand = false, senderPath = 0 }) {
  const chosen = (testBand ? TEST_BAND_PROFILES : PROFILES).filter((p) => profileIds.includes(p.id));
  if (!chosen.length) throw new RangeError('no profile to test');
  const blocks = [];
  let offset = 0;
  for (const levelDb of SEARCH_LEVELS) {
    for (const profile of chosen) {
      const length = FRAMES_PER_BLOCK * profile.slotLength + BLOCK_GAP;
      blocks.push({ index: blocks.length, profile, levelDb, offset, length });
      offset += length;
    }
  }
  const mask = chosen.reduce((m, p) => m | (1 << p.id), 0) | (testBand ? 8 : 0) | (senderPath << 4);
  return { mask, senderPath, testBand, blocks, length: offset };
}

const patternOf = (sequence, mask) => Math.imul((sequence << 6) | mask, 0x9e3779b1) >>> 18;

/** The 7 bytes of frame `n` of a block. */
export function linkFrame({ mask }, { levelDb }, n) {
  const sequence = (-levelDb / 3) * FRAMES_PER_BLOCK + n;
  const body = ((sequence << 20) | (mask << 14) | patternOf(sequence, mask)) >>> 0;
  return packFrame({ type: FRAME_TYPE.DIAG, sender: 0, cycle: n & 3, body }, OPEN_SESSION);
}

/** Reads a received frame. Null unless every part of it is what a LINK sender using `profile` could send. */
export function readLinkFrame(bytes, profile) {
  const fields = unpackFrame(bytes, OPEN_SESSION);
  if (!fields || fields.type !== FRAME_TYPE.DIAG || fields.sender !== 0) return null;
  const sequence = fields.body >>> 20;
  const mask = (fields.body >>> 14) & 63;
  const n = sequence % FRAMES_PER_BLOCK;
  const levelDb = -3 * Math.floor(sequence / FRAMES_PER_BLOCK) || 0;
  if ((fields.body & 0x3fff) !== patternOf(sequence, mask) || fields.cycle !== (n & 3)) return null;
  if (!SEARCH_LEVELS.includes(levelDb) || !(mask & (1 << profile.id)) || Boolean(mask & 8) !== profile.testBand) return null;
  return { n, levelDb, mask };
}

/** The sound of one block, without the silence after it. */
export function renderBlock(plan, block) {
  const { slotLength } = block.profile;
  const out = new Float32Array(FRAMES_PER_BLOCK * slotLength);
  for (let n = 0; n < FRAMES_PER_BLOCK; n++) out.set(modulate(linkFrame(plan, block, n), block.profile, block.levelDb), n * slotLength);
  return out;
}

// ---- Listening ---------------------------------------------------------------------

const LONGEST_SLOT = Math.max(...PROFILES.map((p) => p.slotLength));
/** Enough to go back to the start of a block once its first readable frame shows where it began. */
const BUFFER = 30 * SAMPLE_RATE;
const SCAN = 6145; // starting positions per search; fills an 8192-point FFT
const SCAN_RHO = 0.4; // worth trying to decode
const CLEAR_RHO = 0.6; // surely a preamble: noise alone reaches this less than once in hours
const NARROW = 480; // 10 ms either side of the expected arrival, as in a game (section 6.1)
const WIDE = 2400; // used after several failures, in case a device skipped some audio
const FRAMES_PER_FEED = 2; // spreads the work of catching up
const EMPTY_BLOCKS = 3; // this many in a row without one good frame: the sender has stopped

const median = (values) => sorted(values)[values.length >> 1] ?? null;
const tenth = (values) => sorted(values)[Math.floor(0.1 * (values.length - 1))] ?? null;
const sorted = (values) => [...values].sort((a, b) => a - b);

/**
 * Follows a LINK sender from captured audio alone. It searches for any profile until one frame decodes, which
 * gives the whole schedule, then measures every block it has heard in full from its start.
 *
 * @typedef {object} BlockResult
 * @property {Profile} profile
 * @property {number} levelDb
 * @property {number} senderPath
 * @property {number} lost of 64
 * @property {number} preambles clearly heard, of 64
 * @property {number} rawBer over all 64 frames, 0 to 1
 * @property {number} snrMedianDb
 * @property {number} snrP10Db
 * @property {number|null} delaySpreadMs median over good frames, like freqOffsetHz; null if there were none
 * @property {number|null} freqOffsetHz
 * @property {boolean} passed
 * @property {boolean} missedStart a quieter block of this profile was not heard in full, so a lower level
 *   might pass too
 */
export class LinkListener {
  #ring = new Float32Array(BUFFER);
  #end = null; // sample counter just past the newest sample
  #begin = 0; // sample counter of the first sample heard
  #scanAt = 0;
  #scanners;
  #finders = new Map();
  #plan = null;
  #origin = 0; // sample counter where the run began, corrected by every good frame
  #block = 0;
  #firstBlock = 0; // the first one measured
  #frame = 0;
  #failures = 0;
  #empty = 0;
  #tally = null;
  #passed = new Set();
  #latest = new Map(); // profile id -> its newest result, for profiles that have not passed

  /**
   * @param {object} callbacks
   * @param {(result: BlockResult) => void} callbacks.onResult the final result of one profile
   */
  constructor({ onResult }) {
    this.onResult = onResult;
    this.done = false;
    /** How many clear preambles were heard before anything decoded. */
    this.strayPreambles = 0;
    this.#scanners = [PROFILES, TEST_BAND_PROFILES].flatMap((set) => [[set[0], set[1]], [set[2]]])
      .map((profiles) => ({ profiles, finder: new ChirpFinder(profiles[0], SCAN) }));
  }

  get locked() {
    return this.#plan !== null;
  }

  /** What is being measured now, or null before the sender has been found. */
  get progress() {
    const block = this.#plan?.blocks[this.#block];
    if (!block) return null;
    return { profile: block.profile, levelDb: block.levelDb, frames: this.#frame, good: this.#tally?.good ?? 0 };
  }

  /** @param {{start: number, samples: Float32Array}} captured blocks in order; gaps count as silence */
  feed({ start, samples }) {
    if (this.done) return;
    if (this.#end === null) {
      this.#begin = this.#scanAt = this.#end = start;
    }
    for (let at = Math.max(this.#end, start - BUFFER); at < start; at++) this.#ring[at % BUFFER] = 0;
    for (let i = 0; i < samples.length; i++) this.#ring[(start + i) % BUFFER] = samples[i];
    this.#end = start + samples.length;
    if (!this.#plan) this.#search();
    for (let i = 0; i < FRAMES_PER_FEED && this.#plan && !this.done; i++) if (!this.#measureNext()) break;
  }

  /** Samples from the buffer; what it does not hold reads as silence. */
  #read(from, length) {
    const out = new Float32Array(length);
    const first = Math.max(from, this.#begin, this.#end - BUFFER);
    for (let at = first; at < Math.min(from + length, this.#end); at++) out[at - from] = this.#ring[at % BUFFER];
    return out;
  }

  #search() {
    // Wait until any frame that starts in the searched stretch is complete.
    while (!this.#plan && this.#end >= this.#scanAt + SCAN + LONGEST_SLOT + CHIRP_LENGTH) {
      const signal = this.#read(this.#scanAt, SCAN + LONGEST_SLOT + CHIRP_LENGTH);
      for (const { profiles, finder } of this.#scanners) {
        for (const { at, rho } of finder.findAll(signal.subarray(0, finder.span), SCAN_RHO)) {
          for (const profile of profiles) {
            const read = readLinkFrame(demodulate(signal, at, profile).frame, profile);
            if (read) {
              this.#lock(read, profile, this.#scanAt + at);
              return;
            }
          }
          if (rho >= CLEAR_RHO) this.strayPreambles++;
        }
      }
      this.#scanAt += SCAN;
    }
  }

  #lock({ n, levelDb, mask }, profile, arrival) {
    this.#plan = makePlan({ profileIds: [0, 1, 2].filter((id) => mask & (1 << id)), testBand: profile.testBand, senderPath: mask >> 4 });
    const block = this.#plan.blocks.find((b) => b.profile === profile && b.levelDb === levelDb);
    this.#origin = arrival - block.offset - n * profile.slotLength;
    this.#block = block.index;
    // The start of this block may be out of reach.
    if (this.#origin + block.offset - WIDE < Math.max(this.#begin, this.#end - BUFFER)) this.#block++;
    this.#firstBlock = this.#block;
    this.#skipPassed();
  }

  /** Moves on to the next block worth measuring, and ends the test if there is none. */
  #skipPassed() {
    const { blocks } = this.#plan;
    while (this.#block < blocks.length && this.#passed.has(blocks[this.#block].profile.id)) this.#block++;
    if (this.#block >= blocks.length) this.#finish();
  }

  #finish() {
    this.done = true;
    for (const result of this.#latest.values()) this.onResult(result);
  }

  #finder(profile, reach) {
    const key = `${profile.low}/${profile.high}/${reach}`;
    if (!this.#finders.has(key)) this.#finders.set(key, new ChirpFinder(profile, 2 * reach + 1));
    return this.#finders.get(key);
  }

  /** Measures one frame if all of it has been heard. Returns whether it did. */
  #measureNext() {
    const block = this.#plan.blocks[this.#block];
    const { profile } = block;
    const expected = this.#origin + block.offset + this.#frame * profile.slotLength;
    if (this.#end < expected + WIDE + profile.slotLength + CHIRP_LENGTH) return false;

    const reach = this.#failures >= 3 ? WIDE : NARROW;
    const finder = this.#finder(profile, reach);
    const found = finder.find(this.#read(expected - reach, finder.span));
    const arrival = found.rho >= SCAN_RHO ? expected - reach + found.at : expected;
    const signal = this.#read(arrival, profile.slotLength);
    const sent = linkFrame(this.#plan, block, this.#frame);
    const received = demodulate(signal, 0, profile);
    const values = measure(signal, 0, profile, received, sent);
    const good = received.frame.every((byte, i) => byte === sent[i]);

    this.#tally ??= { good: 0, preambles: 0, ber: 0, snr: [], spread: [], offset: [] };
    const tally = this.#tally;
    tally.ber += values.bitErrorRatio;
    tally.snr.push(values.snrDb);
    if (found.rho >= CLEAR_RHO) tally.preambles++;
    if (good) {
      tally.good++;
      tally.spread.push(values.delaySpreadMs);
      tally.offset.push(values.freqOffsetHz);
      this.#origin += arrival - expected; // the two clocks drift apart by a few samples a second
      this.#failures = 0;
    } else {
      this.#failures++;
    }
    if (++this.#frame === FRAMES_PER_BLOCK) this.#endBlock(block);
    return true;
  }

  #endBlock({ profile, levelDb }) {
    const { good, preambles, ber, snr, spread, offset } = this.#tally;
    this.#tally = null;
    this.#frame = 0;
    this.#block++;
    const result = {
      profile, levelDb, senderPath: this.#plan.senderPath, lost: FRAMES_PER_BLOCK - good, preambles,
      rawBer: ber / FRAMES_PER_BLOCK, snrMedianDb: median(snr), snrP10Db: tenth(snr),
      delaySpreadMs: median(spread), freqOffsetHz: median(offset),
    };
    result.passed = linkPasses(result);
    result.missedStart = this.#plan.blocks.some((b) => b.index < this.#firstBlock && b.profile === profile &&
      this.#origin + b.offset < this.#begin);
    this.#empty = good ? 0 : this.#empty + 1;
    if (result.passed) {
      this.#passed.add(profile.id);
      this.#latest.delete(profile.id);
      this.onResult(result);
    } else if (good || !this.#latest.has(profile.id) || (levelDb === 0 && preambles)) {
      // Total silence after something was heard is not a measurement: the sender was stopped.
      this.#latest.set(profile.id, result);
    }
    if (this.#empty >= EMPTY_BLOCKS) this.#finish();
    else this.#skipPassed();
  }
}

// ---- In words --------------------------------------------------------------------------

/** Lowest SNR that should be enough, by profile (section 4.1, provisional). */
export const TARGET_SNR_DB = Object.freeze({ N: 14, R: 8, W: 8 });

/** Events that a profile's final result justifies. Failing at a low level is not a fault. */
export function linkEvents({ profile, levelDb, passed, snrMedianDb, preambles, lost }) {
  if (passed || levelDb < 0) return [];
  const detail = `profile ${profile.name}, ${lost} of ${FRAMES_PER_BLOCK} lost at 0 dB`;
  if (snrMedianDb < TARGET_SNR_DB[profile.name]) return [{ code: 'P03', detail }];
  return preambles > lost / 2 ? [{ code: 'P02', detail }] : [];
}

/** @param {BlockResult} result */
export function describeLink(result) {
  const { profile, levelDb, lost, passed, snrMedianDb, snrP10Db, delaySpreadMs, rawBer, missedStart } = result;
  const level = formatLevel(levelDb);
  const snr = (db) => (db <= 0 ? '0 dB or below' : `${Math.floor(db)} dB`);
  const enough = snrMedianDb >= TARGET_SNR_DB[profile.name];
  const reading = `${lost} of ${FRAMES_PER_BLOCK} frames lost. Signal over noise ${snr(snrMedianDb)}, ` +
    `in the worst tenth of frames ${snr(snrP10Db)}. Raw bit errors ${Math.round(100 * rawBer)}%.` +
    (delaySpreadMs === null ? '' : ` Echo ${Math.round(delaySpreadMs)} ms.`);
  const advice = passed
    ? missedStart ? 'The quietest levels were missed: a lower level may pass too. Start listening before sending.' : ''
    : levelDb < 0 ? 'The sender stopped before the loudest level. Let it run until this device says it has finished.'
      : enough ? 'The signal is strong enough, so echo is the likely cause: move closer or turn the devices toward each other.'
        : 'Move the devices closer first, then raise the media volume one step.';
  return { verdict: passed ? 'ok' : 'warn', headline: passed ? `Pass at ${level}` : `Below target at ${level}`, reading, advice };
}
