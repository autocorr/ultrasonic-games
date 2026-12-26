// SPDX-License-Identifier: GPL-3.0-or-later
// The host's side of joining: who gets which place, and the answers still to be sent (architecture section 7).

import { LOBBY_SLOTS } from './layout.js';

/** GRANT results. */
export const GRANT = Object.freeze({ accepted: 0, full: 1, version: 2, inMatch: 3 });

const REFUSAL_SENDS = 2;

export class Grants {
  #nonces = []; // by place, also of players who are gone
  #waiting = [];

  /** How many answers are still to be sent. */
  get waiting() {
    return this.#waiting.length;
  }

  /**
   * Finds a place for whoever sent this nonce, and has it granted.
   * @param {number} nonce
   * @param {number[]} free places
   * @returns {number|null} null: all are taken, and the answer will say so
   */
  admit(nonce, free) {
    // The same phone gets the same place; others preferably one that nobody had, as games know players by number.
    let id = this.#nonces.indexOf(nonce);
    if (id < 0) id = free.find((place) => this.#nonces[place] === undefined) ?? free[0];
    if (id === undefined) {
      this.refuse(nonce, GRANT.full);
      return null;
    }
    this.#nonces[id] = nonce;
    this.#add({ nonce, slot: id, result: GRANT.accepted, sends: 0 });
    return id;
  }

  refuse(nonce, result) {
    this.#add({ nonce, slot: 0, result, sends: 0 });
  }

  #add(grant) {
    if (this.#waiting.length < LOBBY_SLOTS && !this.#waiting.some(({ nonce }) => nonce === grant.nonce)) this.#waiting.push(grant);
  }

  /** The next answer to send; they take turns. An accepted one is repeated until its player is heard. */
  next() {
    const grant = this.#waiting.shift();
    grant.sends++;
    if (grant.result === GRANT.accepted || grant.sends < REFUSAL_SENDS) this.#waiting.push(grant);
    return grant;
  }

  /** This player was heard, or is gone: no answer is needed. */
  settle(id) {
    this.#waiting = this.#waiting.filter(({ slot, result }) => result !== GRANT.accepted || slot !== id);
  }

  clear() {
    this.#waiting = [];
  }
}
