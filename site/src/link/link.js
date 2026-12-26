// SPDX-License-Identifier: GPL-3.0-or-later
// The link layer (architecture section 6.1): keeps the slot grid, sends and receives frames in their slots, and
// keeps the loopback delay. Pure JavaScript. All times are samples on this device's counter, and "heard" ones:
// when the microphone captures the sound. What is played at y is heard here at y + delay.

import { inspect, modulate, rate, receive } from '../phy/modem.js';
import { PROFILES, SAMPLE_RATE } from '../phy/profiles.js';
import { CHIRPS_REACH, MAX_DELAY, findDelay, makeChirps } from './calibrate.js';
import { OPEN_SESSION, packFrame, unpackFrame } from './frame.js';
import { Grid } from './grid.js';
import { AudioRing } from './ring.js';
import { SCAN_SPAN, SCAN_STEP, finderFor, scan } from './scanner.js';

/** @typedef {import('../phy/profiles.js').Profile} Profile */

const ms = (value) => (value * SAMPLE_RATE) / 1000;

const BUFFER = 4 * SAMPLE_RATE;
/** A frame may arrive this much before or after its slot begins: the guard. It costs no more than 10 ms would. */
const REACH = 1024;
const TRY_RHO = 0.3; // a preamble worth decoding, at a place where one is expected: the echo of a louder frame hides much of it
const CLEAR_RHO = 0.6; // surely a preamble

const LEAD = { first: ms(60), step: ms(30), most: ms(150) }; // from reading a payload to playing it
const APPROACH = ms(40);
const HALF_BLOCK = 512; // audio comes in blocks of twice this, so on average things happen on time

const MISSES = 3; // overdue frames in a row, before searching between the slots too
const LOST_SLOTS = 24; // 4 lobby cycles
const QUIET_AFTER = { follower: 2, leader: 5 }; // overdue frames in a row, before leaving out payloads to listen
const QUIET_AGAIN = 4; // payloads after that
const LATEST = 4; // so many of the latest frames show what is usual
const DEAF = 4; // own transmissions in a row not heard, before the delay is measured again
const DEAF_AGAIN = 60; // and once more after so many, if even the loudest chirps were not heard
const DELAY_CHANGED = ms(4);
const DELAY_GAIN = 0.25; // smaller changes are followed smoothly
const QUIETEST_CHIRPS = -18; // dB
const LOUDER = 6; // dB

/**
 * @typedef {object} Client what the link asks and tells its user. See docs/architecture.md section 6.
 * @property {(end: number) => void} onAudio after every feed
 * @property {(slot: number) => void} onApproach some 40 ms before `frameFor`
 * @property {(slot: number) => ({type: number, sender: number, cycle: number, body: number, sessionId: number,
 *   levelDb: number}|null)} frameFor what to send in this slot; null to listen
 * @property {(heard: {slot: number|null, arrival: number, profile: Profile, type: number, sender: number, cycle: number,
 *   body: number, open: boolean, snrDb: number}) => boolean} onHeard returns whether this frame may correct the grid.
 *   slot is null if it was found by searching. open: anyone may read it
 * @property {(slot: number, report: {sent: boolean, late: boolean, heard: boolean, preamble: boolean, snrDb: number|null,
 *   offset: number|null}) => void} onSlotEnd in a slot that was sent in, heard, preamble and offset are about the own frame
 */

/** @typedef {{slot: number|null, playAt: number, profile: Profile, bytes: Uint8Array|null, late: boolean, arrival: number|null, missed: boolean}} Sent */

export class Link {
  #play;
  #random;
  #client;
  #onEvent;
  #startProfile;
  #ring = new AudioRing(BUFFER);

  #grid = null;
  #unsureSlots = 0;
  #slot = 0; // the next to end
  #since = 0; // the first slot of this grid that is received in its place
  #ask = 0; // the next to ask a frame for
  #approach = 0;
  #lead = LEAD.first;

  /** @type {Sent[]} */
  #sent = []; // lately
  #heard = []; // lately: {from, to, snrDb, followed}
  #misses = 0; // slots in a row without a frame
  #latest = []; // frames: {misses: the same number when it came, followed: whether this grid follows its sender}
  #sinceQuiet = Infinity; // payloads since one was left out to listen

  #scanAt = null; // where the search continues; null while none is needed
  #candidates = []; // preambles found by searching whose frames are not complete yet
  #huntTo = -Infinity; // the own frame that was not heard in its place is searched for up to here

  #calibration = null; // under way by request: { levelDb, lead, promise, resolve, reject }
  #trial = null; // chirps that were played: { chirps, playAt, own }
  #deaf = 0; // own transmissions in a row that were not heard
  #slotChirpsDb = QUIETEST_CHIRPS;

  /**
   * @param {object} options
   * @param {Profile|null} options.profile null: search for all profiles until `lockTo`
   * @param {(samples: Float32Array, at: number) => Promise<{late: boolean}>} options.play
   * @param {() => number} options.random numbers in [0, 1)
   * @param {Client} options.client
   * @param {(event: {code: string, detail: string}) => void} options.onEvent
   */
  constructor({ profile, play, random, client, onEvent }) {
    this.#play = play;
    this.#random = random;
    this.#client = client;
    this.#onEvent = onEvent;
    this.#startProfile = profile;
    /** @type {Profile|null} */
    this.profile = profile;
    /** @type {number|null} frames of this session are delivered, besides those that anyone may read */
    this.sessionId = null;
    /** @type {number|null} the loopback delay */
    this.delay = null;
    /** Whether the grid may be wrong. Nothing is sent then. */
    this.unsure = false;
  }

  /** The sample after the newest audio. */
  get end() {
    return this.#ring.end ?? 0;
  }

  /** When a slot begins; null without a grid. */
  timeOf(slot) {
    return this.#grid && this.#grid.timeOf(slot);
  }

  /** Which slot a sample is in, with a fraction; null without a grid. */
  slotAt(sample) {
    return this.#grid && this.#grid.slotAt(sample);
  }

  /** Whether what arrives between these samples may be this phone's own sound. */
  hearsItself(from, to) {
    const during = (playAt, length) => to > playAt + (this.delay ?? 0) - REACH && from < playAt + (this.delay ?? MAX_DELAY) + length + REACH;
    return Boolean(this.#trial && during(this.#trial.playAt, CHIRPS_REACH))
      || this.#sent.some((own) => own.bytes && !own.late && during(own.playAt, own.profile.frameLength));
  }

  // ---- The grid

  /** Gives up the grid and searches continuously, for every profile if none was given at first. */
  search() {
    this.profile = this.#startProfile;
    this.#latest = [];
    this.#setGrid(null);
  }

  /** Begins a grid of one's own. Slot 0 is the first that can still be asked for in time. */
  startGrid() {
    const start = this.end + (this.delay ?? 0) + this.#lead + APPROACH + 2 * HALF_BLOCK;
    this.#setGrid(new Grid(start, this.profile.slotLength));
    this.#latest = [];
    this.#slot = this.#since = 0;
    this.#ask = this.#approach = 0;
  }

  /**
   * Takes over the grid on which the frame that arrived at `arrival` was in `slot`. That slot is the next to end,
   * unless it is the same slot as before and has ended. Frames are asked for from the first slot still in time.
   * @param {{arrival: number, slot: number, profile: Profile}} frame
   */
  lockTo({ arrival, slot, profile }) {
    const before = this.#grid;
    const same = before?.slotLength === profile.slotLength && Math.abs(before.slotAt(arrival) - slot) < 0.5;
    this.profile = profile;
    this.#setGrid(new Grid(arrival - slot * profile.slotLength, profile.slotLength), same);
    this.#slot = same ? Math.max(this.#slot, slot) : slot;
    this.#since = this.#slot;
    this.#ask = same ? this.#ask : -Infinity;
    this.#resume();
  }

  /** Audio stood still for about this many samples: the other phones went on. */
  skew(samples) {
    this.#trial = null; // calibration starts afresh; what was playing broke off
    this.#stopSearch();
    if (!this.#grid) return;
    this.#setGrid(new Grid(this.#grid.origin - samples, this.#grid.slotLength));
    this.unsure = true;
    this.#slot = Math.max(this.#slot, Math.floor(this.#grid.slotAt(this.end)));
  }

  #setGrid(grid, sameSlots = false) {
    this.#grid = grid;
    this.unsure = false;
    this.#unsureSlots = 0;
    this.#misses = 0;
    this.#sinceQuiet = Infinity;
    if (!sameSlots) for (const own of this.#sent) own.slot = null;
  }

  /** Asks for frames again, from the first slot that is still in time. */
  #resume() {
    if (!this.#grid) return;
    const first = Math.ceil(this.#grid.slotAt(this.end + (this.delay ?? 0) + this.#lead));
    this.#ask = this.#approach = Math.max(this.#ask, first);
  }

  // ---- What happens when

  /** @param {{start: number, samples: Float32Array}} audio in order; what is missing in between counts as silence */
  feed({ start, samples }) {
    this.#ring.write(start, samples);
    for (;;) {
      this.#steerSearch();
      const next = this.#tasks().reduce((a, b) => (b.due < a.due ? b : a), { due: Infinity });
      if (next.due > this.end) break;
      next.run();
    }
    const old = this.end - BUFFER;
    this.#sent = this.#sent.filter(({ playAt }) => playAt > old);
    this.#heard = this.#heard.filter(({ from }) => from > old);
    this.#client.onAudio(this.end);
  }

  /** What to do next, and how far the audio must reach for it. */
  #tasks() {
    const tasks = this.#candidates.map((candidate) => (
      { due: candidate.strongest + candidate.profile.frameLength, run: () => this.#tryCandidate(candidate) }));
    if (this.#scanAt !== null) tasks.push({ due: this.#scanAt + SCAN_SPAN, run: () => this.#scan() });
    if (this.#trial) tasks.push({ due: this.#trial.playAt + CHIRPS_REACH, run: () => this.#endTrial() });
    else if (this.#calibration) tasks.push({ due: this.end, run: () => this.#calibrateOnce() });
    if (this.#grid) {
      tasks.push({ due: this.#slotDue(), run: () => this.#endSlot() });
      if (!this.unsure && this.delay !== null && !this.#calibration) {
        const askBefore = this.delay + this.#lead + HALF_BLOCK;
        tasks.push({ due: this.#grid.timeOf(this.#approach) - askBefore - APPROACH, run: () => this.#client.onApproach(this.#approach++) });
        tasks.push({ due: this.#grid.timeOf(this.#ask) - askBefore, run: () => this.#send() });
      }
    }
    return tasks;
  }

  // ---- Sending

  #send() {
    const slot = this.#ask++;
    const grid = this.#grid;
    const frame = this.#client.frameFor(slot);
    if (!frame || this.#grid !== grid || this.#staysQuiet()) return;
    /** @type {Sent} */
    const own = {
      slot, playAt: Math.round(grid.timeOf(slot) - this.delay), profile: this.profile,
      bytes: null, late: false, arrival: null, missed: false,
    };
    this.#sent.push(own);
    if (own.playAt < this.end) {
      this.#tooLate(own);
    } else if (this.#deaf >= DEAF && !this.#trial) {
      // Better one payload less than all of them off the grid.
      this.#slotChirpsDb = Math.max(this.#slotChirpsDb, Math.min(0, frame.levelDb));
      this.#playChirps(own.playAt, this.#slotChirpsDb, own);
    } else {
      own.bytes = packFrame(frame, frame.sessionId);
      this.#play(modulate(own.bytes, own.profile, frame.levelDb), own.playAt).then(({ late }) => { if (late) this.#tooLate(own); });
    }
  }

  /**
   * Two phones on different grids may talk at the same time for ever, neither hearing the other. So when the others have
   * fallen silent, one payload is left out to listen instead: first by a phone that follows another, later by that one.
   */
  #staysQuiet() {
    if (!this.#latest.length || ++this.#sinceQuiet < QUIET_AGAIN) return false;
    const follows = this.#latest.some(({ followed }) => followed);
    if (this.#overdue() < QUIET_AFTER[follows ? 'follower' : 'leader']) return false;
    this.#sinceQuiet = 0;
    return true;
  }

  #tooLate(own) {
    own.late = true;
    // After a long gap in the audio, asking earlier would not have helped.
    if (own.playAt > this.end - LEAD.most) this.#lead = Math.min(LEAD.most, this.#lead + LEAD.step);
    this.#onEvent({ code: 'L06', detail: own.slot === null ? 'on a former grid' : `slot ${own.slot}` });
  }

  // ---- Receiving in slots

  #slotDue() {
    const own = this.#sent.find(({ slot }) => slot === this.#slot);
    const due = this.#grid.timeOf(this.#slot + 1);
    return own?.bytes && !own.late ? Math.max(due, own.playAt + this.delay + REACH + own.profile.frameLength) : due;
  }

  #endSlot() {
    const slot = this.#slot++;
    const own = this.#sent.find((sent) => sent.slot === slot);
    const report = {
      sent: Boolean(own?.bytes) && !own.late, late: own?.late ?? false,
      heard: false, preamble: false, snrDb: null, offset: null,
    };
    if (this.unsure) {
      if (++this.#unsureSlots === LOST_SLOTS) this.#onEvent({ code: 'L05', detail: `${LOST_SLOTS} slots without a frame` });
    } else if (this.#grid.timeOf(slot) - REACH >= this.#ring.begin) {
      if (report.sent) this.#hearOwn(own, report);
      else if (!own) this.#listen(slot, report);
    }
    this.#client.onSlotEnd(slot, report);
  }

  #hearOwn(own, report) {
    if (own.arrival === null) {
      const { clear, accepted, arrival } = this.#receiveNear(own.playAt + this.delay, own.profile, (bytes) => equal(bytes, own.bytes) && { own });
      report.preamble = clear;
      if (accepted) {
        this.#ownArrived(own, arrival);
      } else if (clear) {
        this.#deaf = 0; // spoilt by another sound, but where it should be
      } else {
        own.missed = true;
        this.#deaf++;
        this.#huntTo = own.playAt + MAX_DELAY;
        this.#searchFrom(own.playAt);
      }
    }
    if (own.arrival === null) return;
    Object.assign(report, { heard: true, preamble: true, offset: own.arrival - this.#grid.timeOf(own.slot) });
  }

  #listen(slot, report) {
    const grid = this.#grid;
    const expected = grid.timeOf(slot);
    const read = this.#heard.find(({ from }) => Math.abs(from - expected) <= REACH); // already, by searching
    let followed = read?.followed;
    if (read) {
      Object.assign(report, { heard: true, preamble: true, snrDb: read.snrDb, offset: read.from - expected });
    } else {
      const { clear, accepted, arrival, snrDb } = this.#receiveNear(expected, this.profile, (bytes) => this.#identify(bytes, this.profile, expected));
      report.preamble = clear;
      if (accepted?.own) {
        this.#ownArrived(accepted.own, arrival);
      } else if (accepted) {
        Object.assign(report, { heard: true, snrDb, offset: arrival - expected });
        followed = this.#deliver(accepted, slot, arrival, this.profile, snrDb);
        if (this.#grid !== grid) return;
        if (followed) grid.correct(report.offset);
      }
    }
    if (report.heard) {
      this.#latest = [...this.#latest.slice(1 - LATEST), { misses: this.#misses, followed }];
      this.#misses = 0;
      this.#sinceQuiet = Infinity;
    } else {
      this.#misses++;
      if (this.#overdue() === MISSES) this.#searchFrom(expected - (MISSES - 1) * grid.slotLength);
    }
  }

  /** For how many slots a frame has been overdue. Some slots are always empty: the link does not know which. */
  #overdue() {
    return this.#misses - Math.max(0, ...this.#latest.map(({ misses }) => misses));
  }

  /** Receives the frame that should begin at about `expected`. */
  #receiveNear(expected, profile, accept) {
    const base = Math.round(expected) - REACH;
    const signal = this.#ring.read(base, 2 * REACH + profile.frameLength);
    const finder = finderFor(profile, 2 * REACH + 1);
    const found = finder.find(signal.subarray(0, finder.span));
    if (found.rho < TRY_RHO) return { clear: false, accepted: null };
    const result = this.#read(signal, base, found, profile, accept);
    return { ...result, clear: result.accepted !== null || found.rho >= CLEAR_RHO };
  }

  /** @returns {{accepted: any, arrival?: number, snrDb?: number|null}} */
  #read(signal, base, found, profile, accept) {
    const { at, received, accepted } = receive(signal, found, profile, accept);
    if (!accepted) return { accepted: null };
    // Measuring costs more than receiving, and nobody needs the SNR of one's own frames.
    const snrDb = accepted.own ? null : rate(inspect(signal, at, profile, received, received.frame).parts).snrDb;
    // Timing goes by the first arrival, also where a stronger reflection was easier to read.
    return { accepted, arrival: base + found.at, snrDb };
  }

  /** Whose frame this is: one of our own, or one that may be delivered. Null if it is neither. */
  #identify(bytes, profile, at) {
    const own = this.#sent.find((sent) => sent.bytes && !sent.late && sent.arrival === null && sent.profile === profile &&
      Math.abs(at - sent.playAt - MAX_DELAY / 2) <= MAX_DELAY / 2 + REACH && equal(bytes, sent.bytes));
    if (own) return { own };
    const fields = this.sessionId === null ? null : unpackFrame(bytes, this.sessionId);
    if (fields) return { fields, open: false };
    const open = unpackFrame(bytes, OPEN_SESSION);
    return open && { fields: open, open: true };
  }

  #deliver({ fields, open }, slot, arrival, profile, snrDb) {
    const heard = { from: arrival, to: arrival + profile.frameLength, snrDb, followed: false };
    this.#heard.push(heard);
    heard.followed = this.#client.onHeard({ slot, arrival, profile, ...fields, open, snrDb });
    return heard.followed;
  }

  // ---- Searching

  /** Searches while there is a reason to. */
  #steerSearch() {
    const hunting = this.#scanAt !== null && (this.#scanAt < this.#huntTo || this.#candidates.length > 0);
    if (!this.#grid || this.unsure || this.#overdue() >= MISSES || hunting) this.#scanAt = Math.max(this.#scanAt ?? this.end, this.#ring.begin);
    else this.#stopSearch();
  }

  #stopSearch() {
    this.#scanAt = null;
    this.#candidates = [];
  }

  /** Searches from this sample on, though it has passed. */
  #searchFrom(sample) {
    this.#scanAt = Math.max(this.#ring.begin, Math.min(this.#scanAt ?? Infinity, Math.round(sample) - REACH));
  }

  #scan() {
    const from = this.#scanAt;
    this.#scanAt += SCAN_STEP;
    this.#candidates.push(...scan(this.#ring, from, this.profile ? [this.profile] : PROFILES));
  }

  #tryCandidate(candidate) {
    this.#candidates.splice(this.#candidates.indexOf(candidate), 1);
    const { first, strongest, profile } = candidate;
    if (this.#isKnown(strongest)) return;
    const signal = this.#ring.read(first, strongest - first + profile.frameLength);
    const { accepted, arrival, snrDb } = this.#read(signal, first, { at: 0, strongest: strongest - first }, profile, (bytes) => this.#identify(bytes, profile, strongest));
    if (accepted?.own) this.#ownArrived(accepted.own, arrival);
    else if (accepted) this.#deliver(accepted, null, arrival, profile, snrDb);
  }

  /** Whether a preamble here is part of something that was read already, or that is received in its slot. */
  #isKnown(sample) {
    const within = (from, { frameLength }) => sample > from - REACH && sample < from + frameLength;
    if (this.#heard.some(({ from, to }) => sample > from - REACH / 2 && sample < to)) return true;
    if (this.#sent.some((own) => own.bytes && !own.late && !own.missed && within(own.arrival ?? own.playAt + this.delay, own.profile))) return true;
    if (!this.#grid || this.unsure) return false;
    const slot = Math.round(this.#grid.slotAt(sample));
    // In a slot of one's own nobody listened there, if the frame was expected elsewhere.
    if (this.#sent.some((own) => own.slot === slot && own.missed)) return false;
    return slot >= this.#since && Math.abs(sample - this.#grid.timeOf(slot)) <= REACH;
  }

  // ---- The loopback delay

  /**
   * Plays three chirps, louder each time until they are heard, and measures the loopback delay.
   * @returns {Promise<{delay: number}>} rejects with an Error that has code 'A07' if even the loudest are not heard
   */
  calibrate() {
    if (!this.#calibration) {
      const calibration = { levelDb: QUIETEST_CHIRPS, lead: ms(100) };
      calibration.promise = new Promise((resolve, reject) => Object.assign(calibration, { resolve, reject }));
      this.#calibration = calibration;
    }
    return this.#calibration.promise;
  }

  #calibrateOnce() {
    this.#playChirps(this.end + this.#calibration.lead, this.#calibration.levelDb, null);
  }

  /** @param {Sent|null} own the transmission that these chirps replace, if any */
  #playChirps(playAt, levelDb, own) {
    const trial = { chirps: makeChirps(this.profile ?? PROFILES[3], levelDb, this.#random), playAt, own };
    this.#trial = trial;
    this.#play(trial.chirps.samples, playAt).then(({ late }) => {
      if (!late || this.#trial !== trial) return;
      this.#trial = null;
      if (own) this.#tooLate(own);
      else this.#calibration.lead *= 2;
    });
  }

  #endTrial() {
    const { chirps, playAt, own } = this.#trial;
    this.#trial = null;
    const delay = findDelay(this.#ring.read(playAt, CHIRPS_REACH), chirps);
    if (delay !== null) {
      this.#deaf = 0;
      this.#setDelay(delay);
    }
    if (own) this.#endSlotChirps(delay !== null);
    else this.#endCalibration(delay);
  }

  #endSlotChirps(heard) {
    if (heard || this.#slotChirpsDb === 0) {
      if (!heard) {
        this.#onEvent({ code: 'A07', detail: 'own transmissions no longer heard' });
        this.#deaf = DEAF - DEAF_AGAIN; // go on with the delay as it was
      }
      this.#slotChirpsDb = QUIETEST_CHIRPS;
    } else {
      this.#slotChirpsDb = Math.min(0, this.#slotChirpsDb + LOUDER);
    }
  }

  #endCalibration(delay) {
    const calibration = this.#calibration;
    if (delay === null && calibration.levelDb < 0) {
      calibration.levelDb += LOUDER;
      return;
    }
    this.#calibration = null;
    this.#resume();
    if (delay !== null) {
      calibration.resolve({ delay });
    } else {
      this.#onEvent({ code: 'A07', detail: 'own chirps not heard' });
      calibration.reject(Object.assign(new Error('own chirps not heard'), { code: 'A07' }));
    }
  }

  #ownArrived(own, arrival) {
    own.arrival = arrival;
    this.#deaf = 0;
    this.#huntTo = -Infinity;
    const change = arrival - own.playAt - this.delay;
    if (Math.abs(change) > DELAY_CHANGED) this.#setDelay(arrival - own.playAt);
    else this.delay += DELAY_GAIN * change;
  }

  #setDelay(delay) {
    const before = this.delay;
    this.delay = delay;
    if (before === null || Math.abs(delay - before) <= DELAY_CHANGED) return;
    this.#onEvent({ code: 'A08', detail: `from ${Math.round(before / ms(1))} to ${Math.round(delay / ms(1))} ms` });
  }
}

const equal = (a, b) => a.every((byte, i) => byte === b[i]);
