// SPDX-License-Identifier: GPL-3.0-or-later
// A simulated room with 2 to 6 phones in it, sample by sample, in which complete stations run unchanged. Seeded.
//
// The air has its own time, in samples at 48 kHz. Every phone has its own counter and clock rate, renders and
// captures in 128-sample quanta as site/src/audio/worklet.js does, and hears every phone, itself included,
// through an impulse response of the path between them, over continuous noise.

import { fft } from "../site/src/phy/fft.js";
import { ROOMS, gaussian, makeRandom, noiseTable } from "./channel.mjs";

const RATE = 48000;
const QUANTUM = 128;
const CAPTURE_BLOCK = 1024;

/** The direct path between two phones about 1 m apart, before either phone's own gain. */
const PATH_DB = -20;
const PATH_DELAY = 140; // samples, 1 m
const SELF_DELAY = 14; // samples, 10 cm
const SELF_ROOM = { directDb: 10, t60: 0.1 };
const ECHO_START = 96; // 2 ms after the direct sound
/** What a phone hears is kept in a ring this long: half for the past, half for sounds still to arrive. */
const RING = 1 << 18;
const MASK = RING - 1;

// ---- Resampling: a windowed sinc, flat to beyond 20 kHz (linear interpolation loses 4 dB at 19 kHz) --------------

const HALF = 16;
const TAPS = 2 * HALF;
const PHASES = 256;

/** Row `p` weighs the samples floor(pos) - 15 … floor(pos) + 16 for a fraction of p / PHASES. */
const KERNEL = (() => {
  const bessel = (x) => {
    let sum = 1;
    for (let k = 1, term = 1; k < 30; k++) sum += term *= (x / (2 * k)) ** 2;
    return sum;
  };
  const BETA = 6;
  const table = new Float64Array((PHASES + 1) * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    for (let k = 0; k < TAPS; k++) {
      const x = k - (HALF - 1) - p / PHASES;
      const window = bessel(BETA * Math.sqrt(Math.max(0, 1 - (x / HALF) ** 2))) / bessel(BETA);
      table[p * TAPS + k] = (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * window;
    }
  }
  return table;
})();

/**
 * The value of `data` at the fractional position `pos`. `mask` makes `data` a ring; without one, what lies
 * outside is zero.
 */
function interpolate(data, pos, mask) {
  const base = Math.floor(pos);
  const phase = (pos - base) * PHASES;
  const row = Math.floor(phase);
  const mix = phase - row;
  let a = 0;
  let b = 0;
  for (let k = 0; k < TAPS; k++) {
    const i = base - (HALF - 1) + k;
    const v = mask ? data[i & mask] : i >= 0 && i < data.length ? data[i] : 0;
    a += v * KERNEL[row * TAPS + k];
    b += v * KERNEL[(row + 1) * TAPS + k];
  }
  return a + mix * (b - a);
}

// ---- Paths ----------------------------------------------------------------------------------------------------------

/**
 * The impulse response from one phone to another: a steady direct sound (and reflection, in a `bounce` room) and
 * echoes that change slowly, as when hands move, without changing their strength.
 */
function makePath(room, delay, random) {
  const { directDb = 99, t60 = 0, bounceDb = 0, bounceMs = 0 } = room ?? {};
  const tail = directDb < 90 ? Math.floor(0.6 * t60 * RATE) : 0;
  const bounce = Math.round((bounceMs * RATE) / 1000);
  const loud = bounce ? 10 ** (bounceDb / 20) : 0;
  const norm = Math.hypot(1, loud);
  const decay = Math.log(1000) / (t60 * RATE);
  let energy = 0;
  for (let i = ECHO_START; i < tail; i++) energy += Math.exp(-2 * decay * i);
  const scale = Math.sqrt(10 ** (-directDb / 10) / energy);
  const length = tail ? tail + bounce : bounce + 1;
  const echoes = () => {
    const h = new Float64Array(length);
    for (const [shift, gain] of bounce ? [[0, 1], [bounce, loud]] : [[0, 1]]) {
      for (let i = ECHO_START; i < tail; i++) h[i + shift] += (gain / norm) * scale * Math.exp(-decay * i) * gaussian(random);
    }
    return h;
  };
  const direct = new Float64Array(length);
  direct[0] = 1 / norm;
  if (bounce) direct[bounce] = loud / norm;
  return {
    delay,
    parts: tail ? [direct, echoes(), echoes()] : [direct],
    swing: { rate: (2 * Math.PI * (0.1 + 0.4 * random())) / RATE, phase: 2 * Math.PI * random() },
    spectra: new Map(),
  };
}

function spectrum(signal, size) {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(signal);
  fft(re, im);
  return [re, im];
}

/** Adds `sound`, as it comes out of `path` at the time `at`, times `gain`, into `ring` from sample `at` on. */
function carry(ring, at, sound, path, gain) {
  const length = sound.signal.length + path.parts[0].length - 1;
  let size = 1024;
  while (size < length) size *= 2;
  let parts = path.spectra.get(size);
  if (!parts) path.spectra.set(size, (parts = path.parts.map((h) => spectrum(h, size))));
  let x = sound.spectra.get(size);
  if (!x) sound.spectra.set(size, (x = spectrum(sound.signal, size)));

  const angle = 0.6 * Math.sin(path.swing.rate * at + path.swing.phase);
  const weights = [1, Math.cos(angle), Math.sin(angle)];
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  parts.forEach(([hr, hi], p) => {
    const w = gain * weights[p];
    for (let k = 0; k < size; k++) {
      re[k] += w * (hr[k] * x[0][k] - hi[k] * x[1][k]);
      im[k] += w * (hr[k] * x[1][k] + hi[k] * x[0][k]);
    }
  });
  fft(re, im, true);
  for (let i = 0; i < length; i++) ring[(at + path.delay + i) & MASK] += re[i];
}

// ---- A phone --------------------------------------------------------------------------------------------------------

class Phone {
  constructor(air, { delayMs = 150, ppm = 0, gainDb = 0, blockMs = 0, selfDb = -10 }, random) {
    this.air = air;
    this.ratio = 1 + ppm * 1e-6;
    this.selfDb = selfDb;
    this.gainDb = gainDb;
    this.gains = new Map(); // towards particular phones
    this.setDelay(delayMs);
    this.burst = Math.round((blockMs * RATE) / 1000);
    this.held = [];
    this.muted = false;
    this.station = null;
    this.queue = [];
    this.stopped = false;

    this.start = 100000 + Math.floor(random() * 1e8);
    /** The counter of the next quantum. */
    this.now = this.start;
    /** Air time for which this phone's counter stood still. */
    this.lost = air.samples;
    this.suspended = null;
    this.skipUntil = null;

    this.ring = new Float64Array(RING);
    this.noise = noiseTable(1 + Math.floor(random() * 1e9));
    this.block = new Float32Array(CAPTURE_BLOCK);
    this.fill = 0;
    this.blockStart = 0;
  }

  /** @param {{receive: (message: object) => void}} station */
  connect(station) {
    this.station = station;
  }

  /** Takes what a station sends towards the worklet; ignores the rest. */
  send(message) {
    if (message.type === "play") {
      this.queue.push({ id: message.id, at: message.at, samples: Float32Array.from(message.samples) });
    } else if (message.type === "stop") {
      this.queue = [];
      this.stopped = true;
    }
  }

  /** Round trip from playing to hearing oneself, half of it on each side. */
  setDelay(ms) {
    this.outDelay = (ms * RATE) / 2000;
    this.inDelay = (ms * RATE) / 2000;
  }

  /** The speaker: nobody hears it, this phone included. */
  mute(muted) {
    this.muted = muted;
  }

  /** How loud this phone arrives at `toPhone`, or at every other phone. */
  setGain(db, toPhone) {
    if (toPhone) this.gains.set(toPhone, db);
    else {
      this.gainDb = db;
      this.gains.clear();
    }
  }

  /** Audio stands still: the counter stops, and the page reports the time afterwards, unless it notices nothing. */
  suspend(ms, noticed = true) {
    this.suspended = { since: this.air.samples, until: this.air.samples + Math.round((ms * RATE) / 1000), noticed };
  }

  /** Rendering is skipped: the counter jumps, and the worklet reports a gap. */
  skip(ms) {
    this.skipUntil = this.air.samples + Math.round((ms * RATE) / 1000);
  }

  /** Air time at which this phone's counter is `counter`. */
  timeOf(counter) {
    return (counter - this.start) / this.ratio + this.lost;
  }

  deliver(message) {
    this.station?.receive(message);
  }

  advance(time) {
    // What fell out of the past makes room for the future.
    for (let i = time - RING / 2 - QUANTUM; i < time - RING / 2; i++) this.ring[i & MASK] = 0;
    if (this.suspended) {
      if (time <= this.suspended.until) return;
      const still = this.suspended.until - this.suspended.since;
      this.lost += still;
      const { noticed } = this.suspended;
      this.suspended = null;
      if (noticed) this.deliver({ type: "skew", samples: Math.round(still * this.ratio) });
    }
    const due = this.start + Math.floor((time - this.lost) * this.ratio);
    if (this.skipUntil !== null) {
      if (time < this.skipUntil) return;
      this.skipUntil = null;
      const length = Math.floor((due - this.now) / QUANTUM) * QUANTUM;
      const out = [];
      this.flush(out);
      out.push({ type: "gap", at: this.now, length });
      this.now += length;
      this.post(out);
    }
    while (!this.stopped && this.now + QUANTUM <= due) this.quantum();
    if (this.burst && Math.floor(time / this.burst) !== Math.floor((time - QUANTUM) / this.burst)) {
      for (const message of this.held.splice(0)) this.deliver(message);
    }
  }

  post(messages) {
    for (const message of messages) {
      if (this.burst && message.type !== "played") this.held.push(message);
      else this.deliver(message);
    }
  }

  flush(out) {
    if (this.fill === 0) return;
    out.push({ type: "capture", start: this.blockStart, samples: this.block.slice(0, this.fill) });
    this.fill = 0;
  }

  quantum() {
    const out = [];
    const first = this.timeOf(this.now) - this.inDelay;
    const sigma = this.air.sigma;
    for (let i = 0; i < QUANTUM; i++) {
      if (this.fill === 0) this.blockStart = this.now + i;
      const n = this.now + i - this.start;
      this.block[this.fill++] = interpolate(this.ring, first + i / this.ratio, MASK) + sigma * this.noise(n);
      if (this.fill === CAPTURE_BLOCK) this.flush(out);
    }
    const end = this.now + QUANTUM;
    this.queue = this.queue.filter((item) => {
      if (item.at >= end) return true;
      const late = item.at < this.now;
      out.push({ type: "played", id: item.id, late });
      if (!late && !this.muted) this.air.sound(this, item);
      return false;
    });
    this.now = end;
    this.post(out);
  }
}

// ---- The air --------------------------------------------------------------------------------------------------------

/**
 * @param {object} [options]
 * @param {number} [options.seed]
 * @param {keyof typeof ROOMS | null} [options.room] null: a clean path
 * @param {number} [options.noiseDb] noise power in any 2 kHz, dB re full scale: a full-level frame arrives at -26
 * @param {number} [options.loss] chance that a sound does not reach one of the other phones at all
 */
export function makeAir({ seed = 1, room = "near", noiseDb = -55, loss = 0 } = {}) {
  if (room !== null && !ROOMS[room]) throw new RangeError(`no such room: ${room}`);
  const random = makeRandom(seed);
  const losses = makeRandom(seed + 1);
  const paths = new Map();
  const phones = [];
  let target = 0;

  const path = (from, to) => {
    const key = `${phones.indexOf(from)}>${phones.indexOf(to)}`;
    let p = paths.get(key);
    if (!p) {
      const own = from === to;
      const pathRandom = makeRandom(seed * 1009 + 37 * phones.indexOf(from) + phones.indexOf(to) + 2);
      p = makePath(room === null ? null : own ? SELF_ROOM : ROOMS[room], own ? SELF_DELAY : PATH_DELAY, pathRandom);
      paths.set(key, p);
    }
    return p;
  };

  const air = {
    phones,
    /** Air time so far, in samples. */
    samples: 0,
    sigma: Math.sqrt((10 ** (noiseDb / 10) * (RATE / 2)) / 2000),
    get time() {
      return air.samples / RATE;
    },

    addPhone(options = {}) {
      const phone = new Phone(air, options, random);
      phones.push(phone);
      return phone;
    },

    /** The counter on `to` at which it hears what `from` plays at its counter `at`, by the direct way. */
    heardAt(from, at, to) {
      const time = from.timeOf(at) + from.outDelay + path(from, to).delay;
      return to.start + (time + to.inDelay - to.lost) * to.ratio;
    },

    /** A phone begins to play: what comes out of its speaker reaches everyone. */
    sound(from, { at, samples }) {
      const start = from.timeOf(at) + from.outDelay;
      const begin = Math.ceil(start - HALF);
      const signal = new Float64Array(Math.ceil(samples.length / from.ratio) + TAPS + 1);
      if (signal.length > RING / 4) throw new RangeError("a sound this long does not fit the air");
      for (let i = 0; i < signal.length; i++) signal[i] = interpolate(samples, (begin + i - start) * from.ratio);
      const sound = { signal, spectra: new Map() };
      for (const to of phones) {
        if (to !== from && loss && losses() < loss) continue;
        const db = to === from ? from.selfDb : PATH_DB + (from.gains.get(to) ?? from.gainDb);
        carry(to.ring, begin, sound, path(from, to), 10 ** (db / 20));
      }
    },

    /** Steps all phones together, one quantum at a time, letting promises settle after each. */
    async run(seconds) {
      target += Math.round(seconds * RATE);
      while (air.samples < target) {
        air.samples += QUANTUM;
        for (const phone of phones) phone.advance(air.samples);
        await new Promise(setImmediate);
      }
    },
  };
  return air;
}
