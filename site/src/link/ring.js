// SPDX-License-Identifier: GPL-3.0-or-later
// The newest few seconds of captured audio, by sample counter. Pure JavaScript.

export class AudioRing {
  #buffer;
  /** Sample counter of the oldest sample held, and just past the newest. Null before any audio came. */
  begin = null;
  end = null;

  /** @param {number} length samples */
  constructor(length) {
    this.#buffer = new Float32Array(length);
  }

  /** @param {number} start later than all audio so far. What is missing in between counts as silence. */
  write(start, samples) {
    const { length } = this.#buffer;
    this.begin ??= start;
    for (let at = Math.max(this.end ?? start, start - length); at < start; at++) this.#buffer[at % length] = 0;
    for (let i = 0; i < samples.length; i++) this.#buffer[(start + i) % length] = samples[i];
    this.end = start + samples.length;
    this.begin = Math.max(this.begin, this.end - length);
  }

  /** A copy; what is not held reads as silence. */
  read(from, length) {
    const out = new Float32Array(length);
    const last = Math.min(from + length, this.end);
    for (let at = Math.max(from, this.begin); at < last; at++) out[at - from] = this.#buffer[at % this.#buffer.length];
    return out;
  }
}
