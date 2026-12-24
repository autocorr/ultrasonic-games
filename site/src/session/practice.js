// SPDX-License-Identifier: GPL-3.0-or-later
// A match against computer players on one device. It stands in for the session and the sound link: the players
// exchange only the 24-bit state, one slot at a time, with the link's delay and some lost frames.

import { makeStream, random } from "../shared/random.js";
import { PROFILES } from "../phy/profiles.js";

const SAMPLES_PER_TICK = 48000 / 60;
const PIPELINE_SAMPLES = 4800; // 100 ms, as assumed for the latency table
const LOSS_STREAM = 128;

/**
 * @param {{game: object, seed: number, bots: number, skill?: number, loss?: number, slot?: number}} options
 *   `loss` is the chance that one player misses one frame; `slot` is in samples
 */
export function makePractice({ game, seed, bots, skill = 1, loss = 0.05, slot = PROFILES[0].slotLength }) {
  const roster = Array.from({ length: bots + 1 }, (_, i) => i);
  const states = roster.map((self) => game.create({ seed, self, roster }));
  const brains = roster.map((self) => (self ? game.makeBot({ seed, self, skill }) : null));
  const luck = makeStream(seed, LOSS_STREAM);
  let tick = 0;
  let nextSlot = 0;
  const inFlight = [];

  return {
    states,
    /** The person's own game; the caller steps the rest with `tick`. */
    state: states[0],

    /**
     * How the person did. It looks at every game, because a loss takes time to be heard.
     * @returns {{place: number, draw: boolean}} place 1 is first; equal loss times draw
     */
    result() {
      const [mine, ...others] = states.map((s) => (s.lostAtTick === null ? Infinity : Math.floor(s.lostAtTick / 6)));
      return { place: 1 + others.filter((t) => t > mine).length, draw: others.includes(mine) };
    },

    /** One tick for everyone. @param {object} input the person's */
    tick(input) {
      const now = tick++ * SAMPLES_PER_TICK;
      for (; nextSlot * slot <= now; nextSlot++) {
        const sender = roster[nextSlot % roster.length];
        inFlight.push({
          at: nextSlot * slot + slot + PIPELINE_SAMPLES, sender,
          phase: game.status(states[sender]).phase, bits: game.readNet(states[sender]),
        });
      }
      while (inFlight.length && inFlight[0].at <= now) {
        const { sender, phase, bits } = inFlight.shift();
        for (const to of roster) if (to !== sender && random(luck) >= loss) game.applyNet(states[to], sender, phase, bits);
      }
      for (const player of roster) game.step(states[player], player ? brains[player].play(states[player]) : input);
    },
  };
}
