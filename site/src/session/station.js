// SPDX-License-Identifier: GPL-3.0-or-later
// A session and its link behind plain messages, so that both can run in a worker (architecture section 2). It runs unchanged in Node.

import { countClipped } from '../audio/clipping.js';
import { Link } from '../link/link.js';
import { Session } from './session.js';

/** Messages from the page that a session has a method for. */
const FOR_SESSION = ['host', 'join', 'leave', 'ready', 'game', 'net', 'skew'];

/** 10 ms: half of what the link's search in each slot allows for. */
const DOUBTFUL_GAP = 480;

/** Clipping is reported once a second at most. */
const CLIP_PAUSE = 48000;

export class Station {
  #session;
  #link = null;
  #emit;
  #plays = new Map(); // id → resolve
  #playId = 0;
  #clipFrom = -Infinity; // from here on it is reported again

  /** @param {{random: () => number, emit: (message: object) => void}} options */
  constructor({ random, emit }) {
    this.#emit = emit;
    this.#session = new Session({
      random, emit,
      makeLink: (client, profile) => {
        this.#link = new Link({
          client, profile, random,
          play: (samples, at) => this.#play(samples, at),
          onEvent: ({ code, detail }) => emit({ type: 'event', code, detail }),
        });
        return this.#link;
      },
    });
  }

  /** @param {{type: string}} message from the page, or from the audio worklet */
  receive(message) {
    if (message.type === 'capture') {
      this.#checkClipping(message);
      this.#link?.feed(message);
    } else if (message.type === 'gap') this.#skipped(message);
    else if (message.type === 'played') this.#played(message);
    else if (FOR_SESSION.includes(message.type)) this.#session[message.type](message);
  }

  /** A phone's own speaker may overload its microphone: nobody else hears that, and it spoils nothing. */
  #checkClipping({ start, samples }) {
    if (start < this.#clipFrom) return;
    const clipped = countClipped(samples);
    if (!clipped || this.#link?.hearsItself(start, start + samples.length)) return;
    this.#clipFrom = start + CLIP_PAUSE;
    this.#emit({ type: 'event', code: 'A09', detail: `${clipped} clipped samples` });
  }

  /**
   * Rendering was skipped. The counter has moved on by as much, so the grid may well be right, but the microphone or the
   * speaker may have fallen behind by up to that length. A little is made good like any drift; otherwise the next frame tells.
   */
  #skipped({ length }) {
    if (length >= DOUBTFUL_GAP) this.#link?.skew(0);
  }

  #play(samples, at) {
    return new Promise((resolve) => {
      const id = ++this.#playId;
      this.#plays.set(id, resolve);
      this.#emit({ type: 'play', id, at, samples });
    });
  }

  #played({ id, late }) {
    this.#plays.get(id)?.({ late });
    this.#plays.delete(id);
  }
}
