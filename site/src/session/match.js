// SPDX-License-Identifier: GPL-3.0-or-later
// What one phone knows of a match: who still plays, who won, and when that is certain (architecture section 7).

import { outcome } from './outcome.js';

/** Of GAME frames. */
export const GAME_PHASE = Object.freeze({ playing: 0, lost: 1, left: 2 });

/** All in cycles. */
const UNHEARD_CYCLES = 8;
const SETTLE_CYCLES = 3;
/** A phone that hears nobody at all may itself be the deaf one, so it does not win: it waits this long for the others. */
const CUT_OFF_CYCLES = 16;
/** So long without a player, once there is a result: they have stopped sending. */
const QUIET_CYCLES = 5;
/** A payload can be fixed this many slots before it is sent, so its heard mask cannot know of later frames. */
const MASK_LAG = 4;

export class Match {
  #changed; // slot in which the result last changed
  #sentPhase = null; // this phone's own phase, and the first slot it was sent in
  #sentSlot = Infinity;
  #knownBy = new Set(); // players who heard this phone's present phase

  /** @param {{number: number, gameId: number, options: number, players: number[], start: number, self: number}} plan `start` is a slot */
  constructor({ number, gameId, options, players, start, self }) {
    Object.assign(this, { number, gameId, options, players, start });
    this.others = players.filter((id) => id !== self);
    /** By player ID; see outcome.js. `met`: heard in this match. `left`: said goodbye. `silent`: not heard any more. */
    this.standings = [];
    for (const id of players) this.standings[id] = { phase: 'playing', lostAt: 0, met: false, left: false, silent: false };
    this.result = null;
    this.final = false;
    this.finalSlot = null;
    this.#changed = start;
  }

  /** Takes in the state a player sent, or this phone's own. */
  setStanding(id, phase, bits) {
    const standing = this.standings[id];
    if (phase === GAME_PHASE.playing) standing.phase = 'playing';
    else if (phase === GAME_PHASE.lost) Object.assign(standing, { phase: 'lost', lostAt: bits & 0xffff });
    else if (phase === GAME_PHASE.left) standing.phase = 'out';
  }

  /** Someone left or fell silent. Once there is a result they keep their place in it: a winner may go. */
  drop(id) {
    const standing = this.standings[id];
    if (!this.result && standing.phase === 'playing') standing.phase = 'out';
  }

  /** @returns {number[]} players who have just been silent for too long. With a result it no longer matters. */
  fallenSilent(slot, peers) {
    if (this.result) return [];
    const limit = slot - UNHEARD_CYCLES * this.players.length;
    const silent = this.others.filter((id) => !this.standings[id].left && !this.standings[id].silent && peers[id].heardSlot <= limit);
    for (const id of silent) {
      this.standings[id].silent = true;
      this.drop(id);
    }
    return silent;
  }

  /** Nobody is heard any more, and not because all of them said goodbye. */
  get #cutOff() {
    const gone = this.others.map((id) => this.standings[id]);
    return gone.every(({ left, silent }) => left || silent) && gone.some(({ left }) => !left);
  }

  /** Gives up without a winner when nobody has been heard for too long. @returns {boolean} */
  loseTouch(slot, peers) {
    if (this.final || !this.#cutOff) return false;
    const latest = Math.max(...this.others.map((id) => peers[id].heardSlot));
    if (slot - latest < CUT_OFF_CYCLES * this.players.length) return false;
    this.close(slot);
    return true;
  }

  sending(phase, slot) {
    if (this.#sentPhase === phase) return;
    this.#sentPhase = phase;
    this.#sentSlot = slot;
    this.#knownBy.clear();
  }

  /** A player's mask, in this slot, names this phone. */
  heardBy(id, slot) {
    if (slot >= this.#sentSlot + MASK_LAG) this.#knownBy.add(id);
  }

  /** Works out the result anew. */
  judge(slot) {
    const result = this.#cutOff ? null : outcome(this.players, this.standings);
    if (this.final || JSON.stringify(result) === JSON.stringify(this.result)) return;
    this.result = result;
    this.#changed = slot;
  }

  /** Makes the result final once the others surely have the same facts. It waits for lost frames, but not for ever. */
  settle(slot, peers) {
    const cyclesSince = (then) => (slot - then) / this.players.length;
    const unchanged = cyclesSince(this.#changed);
    if (!this.result || unchanged < SETTLE_CYCLES) return;
    const known = this.others.every((id) => {
      const { heardSlot, inMask } = peers[id];
      if (cyclesSince(heardSlot) >= QUIET_CYCLES) return true; // gone, or done and waiting for the host
      const upToDate = this.standings[id].phase !== 'playing' || (inMask && heardSlot > this.#changed);
      return upToDate && this.#knownBy.has(id);
    });
    if (known || unchanged >= UNHEARD_CYCLES) this.#finish(slot);
  }

  /** Nothing more will come, as when the host is back in the lobby: what is known now has to do. */
  close(slot) {
    if (this.final) return;
    this.result ??= { winner: 'none', order: this.players };
    this.#finish(slot);
  }

  #finish(slot) {
    this.final = true;
    this.finalSlot = slot;
  }

  /** This phone was deaf for so many slots. */
  shift(slots) {
    if (this.final) this.finalSlot += slots;
    else this.#changed += slots;
  }
}
