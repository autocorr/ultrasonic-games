// SPDX-License-Identifier: GPL-3.0-or-later
// Two or three Links in one simulated room, for the tests of the link layer. Every phone has its own counter, clock
// rate, delay and noise. A sound keeps its length for all of them: only its arrival follows the clocks.
import assert from 'node:assert/strict';
import { FRAME_TYPE } from '../site/src/link/frame.js';
import { Link } from '../site/src/link/link.js';
import { PROFILES } from '../site/src/phy/profiles.js';
import { ROOMS, makeRandom, noiseTable, throughRoom } from '../tools/channel.mjs';

export const [N, R, W, E] = PROFILES;
export const MS = 48;
const BLOCK = 1024;

export class World {
  time = 0; // samples
  phones = [];

  constructor({ seed = 1, room = 'none', noise = 0.0003 } = {}) {
    this.seed = seed;
    this.random = makeRandom(seed);
    this.room = room;
    this.noise = noise;
  }

  /** @param {object} options see Phone */
  add(options = {}) {
    const phone = new Phone(this, options);
    this.phones.push(phone);
    return phone;
  }

  async run(seconds) {
    for (const end = this.time + seconds * 1000 * MS; this.time < end;) {
      this.time += BLOCK / 2;
      for (const phone of this.phones) phone.step();
      await null; // lets the promises of `play` settle
    }
  }
}

export class Phone {
  events = [];
  heard = [];
  ends = [];
  asked = [];
  approached = [];
  sounds = []; // { at, samples } on the own counter
  work = 0; // ms spent in the link

  /**
   * @param {World} world
   * @param {{offset?: number, ppm?: number, delay?: number, loud?: number, burst?: number, profile?: object|null}} options
   *   delay in samples; loud: own speaker at own microphone, others being 0.1; burst: capture blocks that come together
   */
  constructor(world, { offset = 0, ppm = 0, delay = 100 * MS, loud = 0.5, burst = 1, profile = null } = {}) {
    Object.assign(this, { world, offset, rate: 1 + ppm / 1e6, delay, loud, burst, fed: offset, lag: 0 });
    this.hiss = noiseTable(world.phones.length + 7);
    this.playing = true; // turned off, nothing it plays can be heard
    this.link = new Link({
      profile, random: makeRandom(world.seed + 1000 * (world.phones.length + 1)), client: this, onEvent: (event) => this.events.push(event),
      play: async (samples, at) => {
        if (at < this.now + this.lag) return { late: true };
        this.sound(samples, at);
        return { late: false };
      },
    });
  }

  get now() {
    return Math.floor(this.counter(this.world.time));
  }
  counter(time) {
    return this.offset + time * this.rate;
  }

  sound(samples, at) {
    (this.played ??= []).push({ at, length: samples.length });
    if (!this.playing) return;
    const time = (at + this.delay - this.offset) / this.rate;
    for (const phone of this.world.phones) {
      const own = phone === this;
      const gain = own ? this.loud : 0.1;
      const { room } = this.world;
      const heard = room === 'none' ? samples : throughRoom(samples, ROOMS[own ? 'near' : room], this.world.random, { extra: 1500 });
      phone.sounds.push({ at: Math.round(phone.counter(time)), samples: heard.map((v) => v * gain) });
    }
  }

  step() {
    if (this.now < this.fed + this.burst * BLOCK) return;
    for (let i = 0; i < this.burst; i++) this.feedBlock();
  }

  feedBlock() {
    const start = this.fed;
    this.fed += BLOCK;
    if (this.deafTo > start) return; // blocks that never come
    const samples = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) samples[i] = this.world.noise * this.hiss(start + i);
    for (const { at, samples: sound } of this.sounds) {
      for (let i = Math.max(start, at); i < Math.min(start + BLOCK, at + sound.length); i++) samples[i - start] += sound[i - at];
    }
    this.sounds = this.sounds.filter((s) => s.at + s.samples.length > start);
    const began = performance.now();
    this.link.feed({ start, samples });
    this.work += performance.now() - began;
  }

  /** Audio stands still: this phone's counter falls behind, and the sound of that time is never captured. */
  skip(samples) {
    this.offset -= samples;
    for (const sound of this.sounds) sound.at -= samples;
  }

  // ---- A client with fixed turns: phone `self` of `turns` sends in each of its slots. Phone 0 leads.

  turns = 2;
  self = null;
  onAudio() {}
  onApproach(slot) { this.approached.push(slot); }
  frameFor(slot) {
    this.asked.push(slot);
    if (this.self === null || slot % this.turns !== this.self) return null;
    const cycle = Math.floor(slot / this.turns);
    return { type: FRAME_TYPE.GAME, sender: this.self, cycle: cycle & 3, body: slot, sessionId: 0x1234, levelDb: 0 };
  }
  onHeard(frame) {
    this.heard.push(frame);
    if (frame.type === FRAME_TYPE.GAME && frame.slot === null) this.found(frame);
    return frame.sender === 0;
  }
  /**
   * Two phones that lost each other must not both move to where the other was. So the one with the higher number
   * moves at once, the other only when a second frame agrees.
   */
  found({ arrival, body, profile, sender }) {
    const origin = arrival - body * profile.slotLength;
    if (this.link.timeOf(0) === null || this.link.unsure || sender < this.self || Math.abs(origin - this.sighting) < 10 * MS) {
      this.link.lockTo({ arrival, slot: body, profile });
      this.sighting = null;
    } else {
      this.sighting = origin;
    }
  }
  onSlotEnd(slot, report) { this.ends.push({ slot, ...report }); }
}

/** Phones that are calibrated and take turns, phone 0 having begun the grid. */
export async function session(world, profile, options) {
  const phones = options.map((o, i) => world.add({ profile: i ? null : profile, ...o }));
  phones.forEach((phone, i) => { Object.assign(phone, { turns: phones.length, self: i }); phone.link.sessionId = 0x1234; });
  const done = Promise.all(phones.map(async (phone) => { phone.calibrated = await phone.link.calibrate(); }));
  await world.run(3);
  await done;
  phones[0].link.startGrid();
  await world.run(0.1);
  return phones;
}

/** How far each phone's slots are from those of phone 0, in ms, in true time. */
export function gridErrors([lead, ...others]) {
  const slot = Math.round(lead.link.slotAt(lead.link.end));
  const trueTime = (phone) => (phone.link.timeOf(slot) - phone.offset) / phone.rate;
  return others.map((phone) => (trueTime(phone) - trueTime(lead)) / MS);
}

/** How far what a phone played last was from phone 0's grid when it sounded, in ms. */
export function sendError(lead, phone) {
  const time = (phone.played.at(-1).at + phone.delay - phone.offset) / phone.rate;
  const slot = lead.link.slotAt(lead.counter(time));
  return ((slot - Math.round(slot)) * lead.link.profile.slotLength) / MS;
}

export const codes = (phone) => phone.events.map(({ code }) => code);
/** Share of the slots of others, among the last `count`, in which nothing was heard. */
export const lossOf = (phone, count) => {
  const ends = phone.ends.slice(-count).filter(({ slot }) => slot % phone.turns !== phone.self);
  return ends.filter(({ heard }) => !heard).length / ends.length;
};

// ---- For the tests of what can go wrong

export const near = (value, limit, what) => assert.ok(Math.abs(value) <= limit, `${what}: ${value}`);

export async function pair(profile, { seed = 1, ...options } = {}) {
  const world = new World({ seed });
  const phones = await session(world, profile, [{ delay: 60 * MS, offset: 5000, ppm: 50, ...options }, { delay: 210 * MS, ppm: -50, ...options }]);
  await world.run(4);
  return [world, phones];
}
/** Both on one grid, and nothing lost in the latest slots. */
export function healthy(phones, slots, what) {
  near(gridErrors(phones)[0], 1.5, `${what}, grid`);
  for (const phone of phones) {
    near(sendError(phones[0], phone), 1.5, `${what}, sent by ${phone.self}`);
    assert.equal(lossOf(phone, slots), 0, `${what}, heard by ${phone.self}`);
  }
}
