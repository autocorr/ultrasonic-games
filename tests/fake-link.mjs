// SPDX-License-Identifier: GPL-3.0-or-later
// Several sessions in made-up air, frame by frame: no PCM, so a whole match takes milliseconds. FakeLink does what
// site/src/link/link.js does as far as a session can tell; the air loses frames, and two at once destroy each other.

import { Session } from '../site/src/session/session.js';
import { PROFILES, SAMPLE_RATE } from '../site/src/phy/profiles.js';
import { OPEN_SESSION } from '../site/src/link/frame.js';
import { makeRandom } from '../tools/channel.mjs';

const STEP = 1024;
const LEAD = 60 * 48 + 512;
const APPROACH = 40 * 48;
const REACH = 1024;
const DECODE = 1024; // from a frame's end until it is delivered
const MISSES = 3;
const NOISY_DB = 3; // a frame below this SNR is lost

/** Time in the air is in samples; each phone counts from its own start and at its own speed. */
export class Air {
  /**
   * @param {{seed: number, loss?: number, gain?: (from: number, to: number) => number}} options `loss` is the chance that a phone misses
   *   a frame, and may be changed any time; `gain` in dB: the SNR of a frame sent at 0 dB
   */
  constructor({ seed, loss = 0, gain = () => 30 }) {
    this.random = makeRandom(seed);
    this.loss = loss;
    this.gain = gain;
    this.now = 0;
    this.sounds = [];
    this.phones = [];
    this.collisions = 0;
    /** (sound, phone) => true: this phone does not get that frame. */
    this.drop = () => false;
  }

  add(options = {}) {
    const phone = new Phone(this, this.phones.length, options);
    this.phones.push(phone);
    return phone;
  }

  /** Lets time pass, in seconds, or until a condition holds. @returns {Promise<boolean>} whether it did */
  async run(seconds, until = () => false) {
    const end = this.now + seconds * SAMPLE_RATE;
    while (this.now < end) {
      this.now += STEP;
      for (const phone of this.phones) phone.step();
      if (this.phones.some((phone) => phone.settling)) await new Promise(setImmediate);
      if (until()) return true;
    }
    this.sounds = this.sounds.filter(({ to }) => to > this.now - 10 * SAMPLE_RATE);
    return false;
  }

  play(sound) {
    for (const other of this.sounds) {
      if (other.from < sound.to && sound.from < other.to) {
        other.clash.add(sound.phone);
        sound.clash.add(other.phone);
        this.collisions++;
      }
    }
    this.sounds.push(sound);
  }
}

export class Phone {
  constructor(air, index, { delay = 3000 + 3000 * index, ppm = 0, brain = {} } = {}) {
    Object.assign(this, { air, index, delay, ppm, brain });
    this.offset = 100000 * index;
    this.hidden = false;
    this.off = false;
    this.settling = false;
    this.link = null;
    this.messages = [];
    this.state = null;
    this.match = null;
    this.matches = [];
    this.session = new Session({
      random: makeRandom(1000 * index + Math.floor(air.random() * 1e6)),
      makeLink: (client, profile) => (this.link = new FakeLink(this, client, profile)),
      emit: (message) => this.#receive(structuredClone(message)),
    });
  }

  /** This phone's counter, and back. */
  local(t) {
    return (t - this.offset) * (1 + this.ppm / 1e6);
  }

  global(c) {
    return c / (1 + this.ppm / 1e6) + this.offset;
  }

  step() {
    if (this.off || this.hidden) return;
    this.link?.step(Math.floor(this.local(this.air.now)));
    const { todo } = this;
    this.todo = null; // what the page does about a message comes after it
    todo?.();
  }

  /** The audio stands still while the page is hidden. */
  hide() {
    this.hidden = true;
    this.hiddenAt = this.air.now;
  }

  /** @param {number|null} error of the phone's estimate of how long it was away, in samples; null: it noticed nothing */
  show(error = 0) {
    this.hidden = false;
    const away = this.air.now - this.hiddenAt;
    this.offset += away;
    if (error !== null) this.session.skew({ samples: away + error });
  }

  events(code) {
    return this.messages.filter((m) => m.type === 'event' && m.code === code);
  }

  /** When the latest match began, going by how long ago that is on this phone's own clock. */
  startsAt() {
    return this.air.now - (this.local(this.air.now) - this.matches.at(-1).startAt);
  }

  #receive(message) {
    this.messages.push(message);
    if (message.type === 'state') this.state = message.state;
    if (message.type === 'match') {
      this.match = message;
      this.matches.push({ ...message, heard: [], lost: [] });
      this.matches.at(-1).startsAt = this.startsAt();
      this.lostAt = this.brain.lostAt?.(message) ?? Infinity;
    }
    if (message.type === 'clock') {
      this.matches.at(-1).startAt = message.startAt;
      this.matches.at(-1).startsAt = this.startsAt();
    }
    if (message.type === 'heard') this.matches.at(-1).heard.push(message);
    if (message.type === 'lost') this.matches.at(-1).lost.push(message.player);
    if (message.type === 'want') {
      const tenths = Math.floor((this.air.now - this.startsAt()) / 4800);
      const lost = tenths >= this.lostAt;
      this.session.net({ id: message.id, phase: lost ? 1 : 0, bits: lost ? this.lostAt : 0x10000 });
    }
    this.brain.receive?.(message, this);
  }
}

class FakeLink {
  constructor(phone, client, profile) {
    Object.assign(this, { phone, client, profile, startProfile: profile, sessionId: null, unsure: false, delay: null, end: 0 });
    this.origin = null;
    this.heardTo = -Infinity;
    this.begins = null;
    this.calibration = null;
    this.reports = new Map();
    this.own = new Map(); // slots sent in
    this.sinceQuiet = Infinity;
  }

  timeOf(slot) {
    return this.origin === null ? null : this.origin + slot * this.profile.slotLength;
  }

  slotAt(sample) {
    return this.origin === null ? null : (sample - this.origin) / this.profile.slotLength;
  }

  calibrate() {
    return new Promise((resolve, reject) => { this.calibration = { resolve, reject, at: null }; });
  }

  search() {
    this.origin = null;
    this.profile = this.startProfile;
    this.unsure = false;
  }

  startGrid() {
    this.#grid(this.end + this.delay + LEAD + APPROACH + STEP);
    this.slot = this.ask = this.approach = 0;
  }

  lockTo({ arrival, slot, profile }) {
    const same = this.origin !== null && Math.abs(this.slotAt(arrival) - slot) < 0.5;
    this.profile = profile;
    this.#grid(arrival - slot * profile.slotLength);
    this.slot = same ? Math.max(this.slot, slot) : slot;
    const first = Math.ceil(this.slotAt(this.end + this.delay + LEAD));
    this.ask = this.approach = same ? Math.max(this.ask, first) : first;
  }

  skew(samples) {
    if (this.origin === null) return;
    this.origin -= samples;
    this.unsure = true;
    this.reports.clear();
    this.slot = Math.max(this.slot, Math.floor(this.slotAt(this.end)));
  }

  #grid(origin) {
    this.origin = origin;
    this.unsure = false;
    this.misses = 0;
    this.sinceQuiet = Infinity;
    this.gaps = [];
    this.reports.clear();
    this.own.clear();
  }

  step(end) {
    if (this.begins === null) this.begins = this.heardTo = end;
    this.end = end;
    this.phone.settling = false;
    if (this.calibration) {
      this.calibration.at ??= end + SAMPLE_RATE;
      if (end >= this.calibration.at) {
        this.phone.settling = true;
        this.delay = this.phone.delay;
        if (this.phone.deaf) this.calibration.reject(Object.assign(new Error('not heard'), { code: 'A07' }));
        else this.calibration.resolve({ delay: this.delay });
        this.calibration = null;
      }
    }
    this.#listen();
    if (this.origin !== null) {
      while (this.timeOf(this.slot + 1) + DECODE <= end) this.#endSlot();
      if (!this.unsure) {
        const ahead = end + this.delay + LEAD;
        while (this.timeOf(this.approach) <= ahead + APPROACH) this.client.onApproach(this.approach++);
        while (this.origin !== null && !this.unsure && this.timeOf(this.ask) <= ahead) this.#send(this.ask++);
      }
    }
    this.client.onAudio(end);
  }

  #send(slot) {
    const frame = this.client.frameFor(slot);
    const { air } = this.phone;
    if (!frame || this.#staysQuiet()) return;
    const at = this.timeOf(slot);
    if (at - this.delay < this.end) return void this.own.set(slot, true);
    const from = this.phone.global(at);
    this.own.set(slot, false);
    air.play({ ...frame, body: frame.body >>> 0, profile: this.profile, phone: this.phone, from, to: from + this.profile.frameLength, clash: new Set() });
  }

  /** Like the real link: when the others have fallen silent, one payload is left out to listen. */
  #staysQuiet() {
    if (!this.gaps.length || ++this.sinceQuiet < 4 || this.#overdue() < (this.follows ? 2 : 5)) return false;
    this.sinceQuiet = 0;
    return true;
  }

  #overdue() {
    return this.misses - Math.max(0, ...this.gaps);
  }

  /** Frames that ended since the last step. */
  #listen() {
    const { air } = this.phone;
    const upTo = this.end - DECODE;
    const done = air.sounds.filter(({ to, phone }) => phone !== this.phone && this.phone.local(to) > this.heardTo && this.phone.local(to) <= upTo);
    this.heardTo = upTo;
    for (const sound of done.sort((a, b) => a.from - b.from)) {
      const arrival = Math.round(this.phone.local(sound.from));
      if (arrival < this.begins || (this.profile && this.profile !== sound.profile)) continue;
      const snrDb = air.gain(sound.phone.index, this.phone.index) + sound.levelDb + 2 * air.random() - 1;
      if (sound.clash.size || snrDb < NOISY_DB || air.random() < air.loss || air.drop(sound, this.phone)) continue;
      const open = sound.sessionId === OPEN_SESSION;
      if (!open && sound.sessionId !== this.sessionId) continue;
      this.#deliver({ arrival, profile: sound.profile, type: sound.type, sender: sound.sender, cycle: sound.cycle, body: sound.body, open, snrDb });
    }
  }

  #deliver(heard) {
    let slot = null;
    let offset = null;
    if (this.origin !== null && !this.unsure) {
      const nearest = Math.round(this.slotAt(heard.arrival));
      offset = heard.arrival - this.timeOf(nearest);
      if (Math.abs(offset) <= REACH) slot = nearest;
      else if (this.#overdue() < MISSES) return;
    }
    if (slot !== null) {
      this.gaps = [...this.gaps.slice(-3), this.misses];
      this.misses = 0;
      this.sinceQuiet = Infinity;
      this.reports.set(slot, { heard: true, preamble: true, snrDb: heard.snrDb, offset });
    }
    const { origin } = this;
    this.follows = this.client.onHeard({ slot, ...heard });
    if (this.follows && slot !== null && this.origin === origin) this.origin += offset / 4;
  }

  #endSlot() {
    const slot = this.slot++;
    const late = this.own.get(slot);
    const report = this.reports.get(slot) ?? { heard: late === false, preamble: late === false, snrDb: null, offset: late === false ? 0 : null };
    if (!report.heard) this.misses++;
    this.client.onSlotEnd(slot, { sent: late === false, late: late === true, ...report });
  }
}

/** A phone that readies up by itself in every lobby once `crowd` players are there, and loses at a random time. */
export const player = (random, { matches = Infinity, longest = 300, crowd = 2 } = {}) => ({
  lostAt: () => 50 + Math.floor(random() * longest),
  receive({ type, state }, phone) {
    if (type !== 'state' || state.phase !== 'lobby' || state.players.find(({ self }) => self)?.ready) return;
    if (!phone.matches.length && state.players.length < crowd) return;
    if (phone.matches.length < matches) phone.todo = () => phone.session.ready({ ready: true });
  },
});

export const E = PROFILES[3];
export const N = PROFILES[0];

/** Phone 0 hosts, the others join once it is on the air. @returns {Promise<Air>} */
export async function party({ seed, players, loss = 0, gain, profile = N, matches, longest, ppm = 30 }) {
  const air = new Air({ seed, loss, gain });
  for (let i = 0; i < players; i++) {
    air.add({ ppm: ppm * (2 * air.random() - 1), brain: player(air.random, { matches, longest, crowd: players }) });
  }
  air.phones[0].session.host({ gameId: 1, profileId: profile.id });
  await air.run(20, () => air.phones[0].state?.phase === 'lobby');
  for (const phone of air.phones.slice(1)) phone.session.join();
  return air;
}
