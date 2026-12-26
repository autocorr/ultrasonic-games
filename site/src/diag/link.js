// SPDX-License-Identifier: GPL-3.0-or-later
// LINK test (architecture section 9.3): what the sending phone plays, and how the listening phone, which is
// told nothing in advance, follows it and measures each block. Pure JavaScript: no DOM, no audio API.

import { FRAME_TYPE, OPEN_SESSION, packFrame, unpackFrame } from '../link/frame.js';
import { ChirpFinder, bandNoise, demodulate, inspect, modulate, rate, receive } from '../phy/modem.js';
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
  const mask = chosen.reduce((m, p) => m | (1 << p.id), 0) | (testBand ? 16 : 0) | (senderPath << 5);
  return { mask, senderPath, testBand, blocks, length: offset };
}

const patternOf = (sequence, mask) => Math.imul((sequence << 7) | mask, 0x9e3779b1) >>> 19;

/** The 7 bytes of frame `n` of a block. */
export function linkFrame({ mask }, { levelDb }, n) {
  const sequence = (-levelDb / 3) * FRAMES_PER_BLOCK + n;
  const body = ((sequence << 20) | (mask << 13) | patternOf(sequence, mask)) >>> 0;
  return packFrame({ type: FRAME_TYPE.DIAG, sender: 0, cycle: n & 3, body }, OPEN_SESSION);
}

/** Reads a received frame. Null unless every part of it is what a LINK sender using `profile` could send. */
export function readLinkFrame(bytes, profile) {
  const fields = unpackFrame(bytes, OPEN_SESSION);
  if (!fields || fields.type !== FRAME_TYPE.DIAG || fields.sender !== 0) return null;
  const sequence = fields.body >>> 20;
  const mask = (fields.body >>> 13) & 127;
  const n = sequence % FRAMES_PER_BLOCK;
  const levelDb = -3 * Math.floor(sequence / FRAMES_PER_BLOCK) || 0;
  if ((fields.body & 0x1fff) !== patternOf(sequence, mask) || fields.cycle !== (n & 3)) return null;
  if (!SEARCH_LEVELS.includes(levelDb) || !(mask & (1 << profile.id)) || Boolean(mask & 16) !== profile.testBand) return null;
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
/** Enough to go back over the block before the one in which a frame was first read. */
const BUFFER = 60 * SAMPLE_RATE;
const REACH = BUFFER - 2 * SAMPLE_RATE; // leaves time to read it before it is overwritten
const SCAN = 6145; // starting positions per search; fills an 8192-point FFT
const SCAN_SPAN = SCAN + LONGEST_SLOT + CHIRP_LENGTH; // any frame starting in the searched stretch is complete
const SCAN_RHO = 0.4; // worth trying to decode
const CLEAR_RHO = 0.6; // surely a preamble: noise alone reaches this less than once in hours
const NARROW = 480; // 10 ms either side of the expected arrival, as in a game (section 6.1)
const WIDE = 2400; // tried when that fails, in case a device skipped some audio
const FRAMES_PER_FEED = 2; // spreads the work of catching up
const LOST_AFTER = 3; // failures in a row before searching for the sender afresh
const SAME_RUN = SAMPLE_RATE; // a smaller jump than this is skipped audio, a larger one a new run
const EMPTY_BLOCKS = 3; // this many in a row without any trace of the sender: it has stopped
const TAIL = 16; // frames at the end of a block that show whether the sender was still there
/** Energy at the tones that were sent over that at the others: this much shows a signal far too weak to read. */
const TRACE = 1.25;
/** Where in the silence after a block noise is measured, from the end of its last slot. Echoes have died away. */
const QUIET = { from: 0.28 * SAMPLE_RATE, length: 0.15 * SAMPLE_RATE };

const sorted = (values) => [...values].sort((a, b) => a - b);
const median = (values) => sorted(values)[values.length >> 1] ?? null;
const tenth = (values) => sorted(values)[Math.floor(0.1 * (values.length - 1))] ?? null;
const present = (frames) => median(frames.map((f) => f.contrast)) >= TRACE;

/**
 * Follows a LINK sender from captured audio alone. It searches for any profile until one frame decodes, which
 * gives the whole schedule, then measures every block it has heard in full. If it loses the sender it searches
 * again, so skipped audio or a restarted sender does not spoil the run.
 *
 * @typedef {object} BlockResult measurements are null if the block was heard but not a single frame was found
 * @property {Profile} profile
 * @property {number} levelDb
 * @property {number} senderPath
 * @property {number} lost of 64
 * @property {number|null} preambles clearly heard, of 64
 * @property {number|null} rawBer over all 64 frames, 0 to 1
 * @property {number|null} snrMedianDb
 * @property {number|null} snrP10Db
 * @property {number|null} delaySpreadMs median over good frames, like freqOffsetHz; null if there were none
 * @property {number|null} freqOffsetHz
 * @property {boolean} passed
 * @property {boolean} missedStart a quieter block of this profile was not measured, so a lower level might
 *   pass too
 */
export class LinkListener {
  #ring = new Float32Array(BUFFER);
  #end = null; // sample counter just past the newest sample
  #begin = 0; // sample counter from which audio belongs to the present run
  #scanAt = null; // where the search for a sender continues; null while none is needed
  #scanners;
  #finders = new Map();
  #plan = null;
  #origin = 0; // sample counter where the run began, corrected by every good frame
  #sighting = null; // the origin that a frame out of place points to, until a second one agrees
  #block = 0;
  #frames = []; // measured so far in this block
  #failures = 0; // in a row
  #lostAt = 0; // sample counter where the first of them was expected
  #empty = 0;
  #heardAt = 0; // sample counter of the frame that gave the schedule: the sender was there then
  #unmeasured = new Set(); // indices of blocks that were not heard in full
  #passed = new Set(); // profile ids
  #failed = new Map(); // profile id -> { result, index } of its 0 dB block
  #seen = -1; // index of the last block known to have been played to its end

  /**
   * @param {object} callbacks
   * @param {(result: BlockResult) => void} callbacks.onResult the final result of one profile
   * @param {(profiles: Profile[]) => void} [callbacks.onUnfinished] at the end, the profiles without a result
   *   because the sender was not heard to the end
   */
  constructor({ onResult, onUnfinished = () => {} }) {
    this.onResult = onResult;
    this.onUnfinished = onUnfinished;
    this.done = false;
    /** How many clear preambles were heard before anything decoded. */
    this.strayPreambles = 0;
    this.#scanners = [PROFILES, TEST_BAND_PROFILES].flatMap((set) => [[set[0], set[1]], [set[2], set[3]]])
      .map((profiles) => ({ profiles, finder: new ChirpFinder(profiles[0], SCAN) }));
  }

  get locked() {
    return this.#plan !== null;
  }

  /** What is being measured now, or null before the sender has been found. */
  get progress() {
    const block = this.#plan?.blocks[this.#block];
    if (!block) return null;
    return {
      profile: block.profile, levelDb: block.levelDb, frames: this.#frames.length,
      good: this.#frames.filter((f) => f.good).length,
    };
  }

  /** @param {{start: number, samples: Float32Array}} captured blocks in order; gaps count as silence */
  feed({ start, samples }) {
    if (this.done) return;
    if (this.#end === null) this.#begin = this.#scanAt = this.#end = start;
    for (let at = Math.max(this.#end, start - BUFFER); at < start; at++) this.#ring[at % BUFFER] = 0;
    for (let i = 0; i < samples.length; i++) this.#ring[(start + i) % BUFFER] = samples[i];
    this.#end = start + samples.length;
    if (this.#scanAt !== null) this.#search();
    for (let i = 0; i < FRAMES_PER_FEED && this.#plan && !this.done; i++) if (!this.#step()) break;
  }

  /** Samples from the buffer; what it does not hold reads as silence. */
  #read(from, length) {
    const out = new Float32Array(length);
    const first = Math.max(from, this.#begin, this.#end - BUFFER);
    for (let at = first; at < Math.min(from + length, this.#end); at++) out[at - from] = this.#ring[at % BUFFER];
    return out;
  }

  // ---- Finding the sender

  #search() {
    if (this.#end < this.#scanAt + SCAN_SPAN) return;
    const base = this.#scanAt;
    this.#scanAt += SCAN;
    const signal = this.#read(base, SCAN_SPAN);
    for (const { profiles, finder } of this.#scanners) {
      for (const found of finder.findAll(signal.subarray(0, finder.span), SCAN_RHO)) {
        for (const profile of profiles) {
          const { at, accepted } = receive(signal, found, profile, (frame) => readLinkFrame(frame, profile));
          if (accepted && this.#sighted(accepted, profile, base + at)) return;
        }
        if (!this.#plan && found.rho >= CLEAR_RHO) this.strayPreambles++;
      }
    }
  }

  /** Takes in a frame found by searching. Returns whether it changed the schedule. */
  #sighted({ n, levelDb, mask }, profile, arrival) {
    const plan = this.#plan?.mask === mask ? this.#plan
      : makePlan({ profileIds: PROFILES.map((p) => p.id).filter((id) => mask & (1 << id)), testBand: profile.testBand, senderPath: mask >> 5 });
    const block = plan.blocks.find((b) => b.profile === profile && b.levelDb === levelDb);
    const origin = arrival - block.offset - n * profile.slotLength;
    if (!this.#plan) {
      this.#heardAt = arrival;
      this.#follow(plan, origin);
      return true;
    }
    if (plan === this.#plan && Math.abs(origin - this.#origin) <= WIDE) return false; // where it should be
    if (this.#sighting?.mask !== mask || Math.abs(this.#sighting.origin - origin) > WIDE) {
      this.#sighting = { mask, origin };
      return false;
    }
    if (plan === this.#plan && Math.abs(origin - this.#origin) < SAME_RUN) {
      // Some audio was skipped. Measure again from where it went wrong.
      this.#frames.length -= Math.min(this.#failures, this.#frames.length);
      this.#origin = origin;
      this.#settle();
    } else {
      // Older audio does not fit the new schedule.
      this.#begin = this.#lostAt;
      this.#heardAt = arrival;
      this.#follow(plan, origin);
    }
    return true;
  }

  /** The timing is known again. */
  #settle() {
    this.#failures = 0;
    this.#sighting = null;
    this.#scanAt = null;
  }

  /** Starts on a schedule at its first block that was heard in full. */
  #follow(plan, origin) {
    if (plan !== this.#plan && this.#plan) this.#passed.clear();
    this.#plan = plan;
    this.#origin = origin;
    this.#frames = [];
    this.#empty = 0;
    this.#seen = -1;
    this.#failed.clear();
    this.#unmeasured.clear();
    this.#settle();
    this.#block = 0;
    for (const { index, offset, length, profile, levelDb } of plan.blocks) {
      const start = origin + offset - WIDE;
      if (start >= Math.max(this.#begin, this.#end - REACH)) break;
      this.#block = index + 1;
      if (start < this.#begin) this.#unmeasured.add(index);
      else if (levelDb === 0 && origin + offset + length <= this.#end) {
        // Heard, but too long ago to measure, and the search found nothing in it.
        this.#failed.set(profile.id, { index, result: {
          profile, levelDb, senderPath: plan.senderPath, lost: FRAMES_PER_BLOCK, preambles: null, rawBer: null,
          snrMedianDb: null, snrP10Db: null, delaySpreadMs: null, freqOffsetHz: null, passed: false,
        } });
      }
    }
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
    const profiles = [...new Set(this.#plan.blocks.map((b) => b.profile))];
    for (const [id, { index, result }] of this.#failed) {
      // Without a trace of the sender from the end of the block onwards, it may have been stopped: not a bad link.
      if (index <= this.#seen) this.#report(result);
      else this.#failed.delete(id);
    }
    const unfinished = profiles.filter(({ id }) => !this.#passed.has(id) && !this.#failed.has(id));
    if (unfinished.length) this.onUnfinished(unfinished);
  }

  #report(result) {
    this.onResult({
      ...result,
      missedStart: this.#plan.blocks.some((b) => b.profile === result.profile && b.levelDb < result.levelDb && this.#unmeasured.has(b.index)),
    });
  }

  // ---- Measuring

  #finder(profile, reach) {
    const key = `${profile.low}/${profile.high}/${reach}`;
    if (!this.#finders.has(key)) this.#finders.set(key, new ChirpFinder(profile, 2 * reach + 1));
    return this.#finders.get(key);
  }

  /** Measures one frame, or closes a block, if the audio for it has arrived. Returns whether it did. */
  #step() {
    const block = this.#plan.blocks[this.#block];
    const { slotLength } = block.profile;
    const n = this.#frames.length;
    const expected = this.#origin + block.offset + n * slotLength;
    if (n === FRAMES_PER_BLOCK) {
      if (this.#end < expected + QUIET.from + QUIET.length) return false;
      this.#endBlock(block, bandNoise(this.#read(expected + QUIET.from, QUIET.length), block.profile));
      return true;
    }
    if (this.#end < expected + 2 * WIDE + slotLength + CHIRP_LENGTH) return false;

    const sent = linkFrame(this.#plan, block, n);
    const near = this.#receive(block.profile, expected, NARROW, sent);
    const far = near.good ? null : this.#receive(block.profile, expected, WIDE, sent);
    const { good, rho, at, signal, received } = far?.good ? far : near;
    this.#frames.push({ good, clear: rho >= CLEAR_RHO, ...inspect(signal, 0, block.profile, received, sent) });
    if (good) {
      this.#origin += at - expected; // the two clocks drift apart by a few samples a second
      this.#settle();
    } else {
      if (++this.#failures === 1) this.#lostAt = expected;
      if (this.#failures === LOST_AFTER) this.#scanAt = Math.max(this.#begin, this.#lostAt - WIDE);
    }
    return true;
  }

  /** Looks for the frame `sent` within `reach` samples of where it should be. */
  #receive(profile, expected, reach, sent) {
    const base = expected - reach;
    const signal = this.#read(base, 2 * reach + profile.slotLength);
    const finder = this.#finder(profile, reach);
    const found = finder.find(signal.subarray(0, finder.span));
    if (found.rho < SCAN_RHO) found.at = found.strongest = reach;
    const { at, received, accepted } = receive(signal, found, profile, (frame) => frame.every((byte, i) => byte === sent[i]));
    return { good: accepted, rho: found.rho, at: base + at, signal: signal.subarray(at), received };
  }

  #endBlock({ profile, levelDb, index, offset, length }, silentNoise) {
    const frames = this.#frames;
    this.#frames = [];
    this.#block++;
    const good = frames.filter((f) => f.good);
    const rated = frames.map((f) => rate(f.parts, silentNoise));
    const result = {
      profile, levelDb, senderPath: this.#plan.senderPath, lost: FRAMES_PER_BLOCK - good.length,
      preambles: frames.filter((f) => f.clear).length,
      rawBer: frames.reduce((sum, f) => sum + f.bitErrorRatio, 0) / FRAMES_PER_BLOCK,
      snrMedianDb: median(rated.map((r) => r.snrDb)), snrP10Db: tenth(rated.map((r) => r.snrDb)),
      delaySpreadMs: median(rated.filter((_, i) => frames[i].good).map((r) => r.delaySpreadMs)),
      freqOffsetHz: median(good.map((f) => f.freqOffsetHz)),
    };
    result.passed = linkPasses(result);
    if (result.passed) {
      this.#passed.add(profile.id);
      this.#report(result);
    } else if (levelDb === 0) {
      this.#failed.set(profile.id, { index, result });
    }
    if (present(frames.slice(-TAIL))) this.#seen = index;
    else if (good.length) this.#seen = index - 1;
    const before = this.#origin + offset + length <= this.#heardAt; // going back over it: the sender came later
    this.#empty = good.length || present(frames) || before ? 0 : this.#empty + 1;
    if (this.#empty >= EMPTY_BLOCKS) this.#finish();
    else this.#skipPassed();
  }
}

// ---- In words --------------------------------------------------------------------------

/** Lowest SNR that should be enough, by profile (section 4.1, provisional). */
export const TARGET_SNR_DB = Object.freeze({ N: 14, R: 8, W: 6, E: 6 });

/** Events that a profile's final result justifies. */
export function linkEvents({ profile, passed, snrMedianDb, lost }) {
  if (passed) return [];
  const detail = `profile ${profile.name}, ${lost} of ${FRAMES_PER_BLOCK} lost at 0 dB`;
  return [{ code: snrMedianDb !== null && snrMedianDb >= TARGET_SNR_DB[profile.name] ? 'P02' : 'P03', detail }];
}

/** @param {BlockResult} result */
export function describeLink({ profile, levelDb, lost, passed, snrMedianDb, snrP10Db, delaySpreadMs, rawBer, missedStart }) {
  const level = formatLevel(levelDb);
  const snr = (db) => (db <= 0 ? '0 dB or below' : `${Math.floor(db)} dB`);
  const reading = `${lost} of ${FRAMES_PER_BLOCK} frames lost.` + (snrMedianDb === null ? ' No frame was found.'
    : ` Signal over noise ${snr(snrMedianDb)}, in the worst tenth of frames ${snr(snrP10Db)}. ` +
      `Raw bit errors ${Math.round(100 * rawBer)}%.`) +
    (delaySpreadMs === null ? '' : ` Echo ${Math.round(delaySpreadMs)} ms.`);
  const advice = passed
    ? missedStart ? 'Quieter levels were not measured, so one may pass too. Start listening before sending.' : ''
    : snrMedianDb !== null && snrMedianDb >= TARGET_SNR_DB[profile.name]
      ? 'The signal is strong enough, so echo is the likely cause: move closer or turn the devices toward each other.'
      : 'Move the devices closer first, then raise the media volume one step.';
  return { verdict: passed ? 'ok' : 'warn', headline: passed ? `Pass at ${level}` : `Below target at ${level}`, reading, advice };
}

/** What to show for profiles that got no result. */
export function describeUnfinished(profiles) {
  const names = profiles.map((p) => p.name).join(' and ');
  return {
    verdict: 'warn', headline: 'Sender lost',
    reading: `No result for ${names}: the sender was stopped, or could no longer be heard, before the loudest level was over.`,
    advice: 'This is not a failed link. Listen again, then start the sender and let it play until this device has finished.',
  };
}
