// SPDX-License-Identifier: GPL-3.0-or-later
// The transmit level (architecture section 4.1): as quiet as the weakest listener allows. Pure; time is counted in slots.

/** Lowest SNR that should be enough at the weakest listener, by profile (provisional). */
export const TARGET_SNR_DB = Object.freeze({ N: 14, R: 8, W: 6, E: 6 });

const STEP_DB = 3;
const LOWEST_DB = -30;
const PROBES_DB = [-18, -12, -6, 0];
/** Go down only when the weakest listener is more than this above the target. */
const SPARE_DB = 6;
/** A payload can be fixed this many slots before it is sent, so it cannot know of later frames. */
const REPORT_LAG = 4;
/** So many cycles in a row without this phone in a player's mask raise the level. */
const MISSED_CYCLES = 2;
/** At 0 dB, how many bad reports in a row from one listener mean too weak, and how many good ones end that. A mask says less than an SNR. */
const WEAK = { reports: 2, masks: 4 };
const GOOD_REPORTS = 3;

export class Level {
  #target;
  #probe = -1;
  #probed = []; // the latest two, dB
  /** First slot sent at the present level; null until then. */
  #since = null;
  /** Per listener since the last change: latest report, and how many good or bad ones in a row. */
  #listeners = new Map();
  #weak = new Set();

  /** @param {'N'|'R'|'W'|'E'} profileName */
  constructor(profileName) {
    this.#target = TARGET_SNR_DB[profileName];
    /** The level for all frames but probes, dB. Null until someone has answered. */
    this.db = null;
  }

  /** At 0 dB and still below target (P03). */
  get tooWeak() {
    return this.#weak.size > 0;
  }

  /** The next probe: levels take turns, so that distant phones are reached. Only those above the present level. */
  probe() {
    const levels = PROBES_DB.filter((db) => this.db === null || db > this.db);
    if (!levels.length) return this.db;
    this.#probe = (this.#probe + 1) % levels.length;
    this.#probed = [this.#probed.at(-1) ?? LOWEST_DB, levels[this.#probe]];
    return levels[this.#probe];
  }

  /** Someone answered one of the latest probes: stay a step above them. */
  answered() {
    if (this.db === null) this.db = Math.min(0, Math.max(PROBES_DB[0], ...this.#probed) + STEP_DB);
  }

  /** A frame goes out at the present level in this slot. */
  sent(slot) {
    this.#since ??= slot;
  }

  /** What was reported until now no longer counts, for example because a match begins. */
  restart() {
    this.#since = null;
    this.#listeners.clear();
    this.#weak.clear();
  }

  forget(player) {
    this.#listeners.delete(player);
    this.#weak.delete(player);
  }

  /**
   * In the lobby: how well a player hears this phone.
   * @param {number} player
   * @param {number|null} snrDb null: not heard
   * @param {{slot: number, age: number, listeners: number[]}} context the report's slot; the age in slots that its
   *   measurement can have; everyone who should hear this phone
   */
  report(player, snrDb, { slot, age, listeners }) {
    if (!this.#counts(slot, age)) return;
    const good = snrDb !== null && snrDb >= this.#target;
    this.#note(player, good, snrDb, WEAK.reports);
    if (!good) return this.#up();
    const spare = listeners.every((id) => this.#listeners.get(id)?.snrDb > this.#target + SPARE_DB);
    if (spare && this.db > LOWEST_DB) this.#change(-STEP_DB);
  }

  /** In a match: whether a player's heard mask names this phone. The level never goes down. */
  mask(player, heard, slot) {
    if (!this.#counts(slot, 0)) return;
    if (this.#note(player, heard, null, WEAK.masks) <= -MISSED_CYCLES) this.#up();
  }

  /** Whether a report from this slot can only be about frames sent at the present level. */
  #counts(slot, age) {
    return this.#since !== null && slot >= this.#since + age + REPORT_LAG;
  }

  /** @returns {number} good reports in a row, or minus the bad ones */
  #note(player, good, snrDb, weakAfter) {
    const before = this.#listeners.get(player)?.run ?? 0;
    const run = good ? Math.max(0, before) + 1 : Math.min(0, before) - 1;
    this.#listeners.set(player, { snrDb, run });
    if (run >= GOOD_REPORTS) this.#weak.delete(player);
    if (this.db === 0 && run <= -weakAfter) this.#weak.add(player);
    return run;
  }

  #up() {
    if (this.db < 0) this.#change(STEP_DB);
  }

  #change(byDb) {
    this.db = Math.min(0, Math.max(LOWEST_DB, this.db + byDb));
    this.restart();
  }
}
