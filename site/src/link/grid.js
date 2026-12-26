// SPDX-License-Identifier: GPL-3.0-or-later
// When slots begin, in heard time (architecture section 6.1). Pure JavaScript.

const MEMORY = 6; // arrivals
const GAIN = 0.25;

export class Grid {
  #offsets = []; // of the latest arrivals, from the grid as it is now

  constructor(origin, slotLength) {
    this.origin = origin;
    this.slotLength = slotLength;
  }

  timeOf(slot) {
    return this.origin + slot * this.slotLength;
  }

  /** Which slot a sample is in, with a fraction. */
  slotAt(sample) {
    return (sample - this.origin) / this.slotLength;
  }

  /**
   * Follows a phone whose frame arrived `offset` samples after its slot began. Clocks drift apart by a few samples
   * a second, but in a room with echo a reflection may be taken for the direct sound, up to 10 ms too late. So
   * this follows the early ones of the latest arrivals, though not the very earliest, and only by part of the way.
   */
  correct(offset) {
    this.#offsets.push(offset);
    if (this.#offsets.length > MEMORY) this.#offsets.shift();
    const early = [...this.#offsets].sort((a, b) => a - b)[this.#offsets.length >> 2];
    this.origin += GAIN * early;
    this.#offsets = this.#offsets.map((o) => o - GAIN * early);
  }
}
