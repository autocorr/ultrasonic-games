// SPDX-License-Identifier: GPL-3.0-or-later
// Remembers how the links of each match did, as codes to copy (architecture section 9). They stay in this browser.

import { SAMPLE_RATE } from '../phy/profiles.js';
import { EVENT_CODES, EventLog } from './events.js';
import { LinkMeter } from './link-meter.js';
import { encodeReport } from './report.js';

const KEY = 'ultrasonic-games:matches';
const KEPT = 10;
/** A page that is killed during a match leaves figures no older than this. */
const SAVE_EVERY_S = 10;
const FOLLOWED = ['state', 'match', 'slot', 'heard', 'lost', 'audio-lost'];
const ENDINGS = { left: 'left', 'host-left': 'host left', 'host-lost': 'host left', 'lost-touch': 'lost touch', crashed: 'crashed' };

/** The matches kept in `storage`, newest first. */
export function storedMatches(storage) {
  try {
    const found = JSON.parse((storage ?? globalThis.localStorage).getItem(KEY));
    return Array.isArray(found) ? found.filter((m) => typeof m?.name === 'string' && typeof m.code === 'string').slice(0, KEPT) : [];
  } catch {
    return []; // blocked, empty or damaged
  }
}

const two = (n) => String(n).padStart(2, '0');

/** Two lines for each match: its name, time and events, then its code. */
export function matchLines(matches) {
  return matches.flatMap(({ name, time, events, code }) => {
    const at = new Date(time);
    const when = Number.isNaN(at.getTime()) ? '' : `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
    return [[name, when, events].filter(Boolean).join('  '), code];
  });
}

const greatest = (values) => values.reduce((most, v) => (v !== null && v > (most ?? -Infinity) ? v : most), null);
const least = (values) => values.reduce((low, v) => (v !== null && v < (low ?? Infinity) ? v : low), null);

export class MatchLog {
  /** Everything that happened since the page was opened. */
  events = new EventLog();
  #storage;
  #clock;
  #nameOf;
  #matches;
  #current = null; // { entry, meter, events, number, gameId, startAt, now, saved, ending }
  #last = null; // figures of the match before
  #levelDb = null;
  #profile = null;

  /**
   * @param {{nameOf: (gameId: number) => string, storage?: Storage, clock?: () => number}} options `clock` gives the
   *   time of day in ms
   */
  constructor({ nameOf, storage, clock = Date.now }) {
    this.#nameOf = nameOf;
    this.#clock = clock;
    try {
      this.#storage = storage ?? globalThis.localStorage;
    } catch { /* blocked: codes last as long as the page */ }
    this.#matches = storedMatches(this.#storage);
  }

  /** The latest matches, newest first, the running one included. */
  get matches() {
    this.#write();
    return this.#matches;
  }

  /** The figures of the running match, or of the last one of this page. Null before any. */
  figures() {
    return this.#current ? this.#figures() : this.#last;
  }

  /** @param {{code: string, detail?: any}} event from the audio or the modem */
  event({ code, detail }) {
    if (!Object.hasOwn(EVENT_CODES, code)) return;
    this.events.add(code, detail);
    this.#current?.events.add(code, detail);
    this.#current?.meter.receive({ type: 'event', code, detail }, 0);
  }

  /**
   * Follows a station until the function returned is called, which also ends the running match.
   * @param {object} station as made by openStation
   * @returns {() => void}
   */
  follow(station) {
    this.#profile = this.#levelDb = this.#last = null;
    const stops = FOLLOWED.map((type) => station.on(type, (message) => this.#receive(message, station.now())));
    return () => {
      for (const stop of stops) stop();
      this.#finish('left');
    };
  }

  #receive(message, now) {
    if (this.#current) this.#current.now = now;
    if (message.type === 'match') this.#begin(message, now);
    else if (message.type === 'state') this.#state(message.state);
    else if (message.type === 'audio-lost') return this.#finish('sound lost');
    if (!this.#current) return;
    this.#current.meter.receive(message, now);
    if (message.type === 'slot' && now - this.#current.saved > SAVE_EVERY_S * SAMPLE_RATE) this.#save();
  }

  #begin(message, now) {
    this.#finish('unknown');
    const { matchNumber: number, gameId, startAt } = message;
    const entry = { name: `${this.#nameOf(gameId)} ${number}`, time: this.#clock(), events: '', code: '' };
    this.#current = { entry, meter: new LinkMeter(this.#profile), events: new EventLog(), number, gameId, startAt, now, saved: now, ending: 'playing' };
    this.#current.meter.receive(message, now);
    this.#matches = [entry, ...this.#matches].slice(0, KEPT);
    this.#save();
  }

  #state(state) {
    this.#profile = state.profile ?? this.#profile;
    this.#levelDb = state.levelDb ?? this.#levelDb;
    const match = this.#current;
    if (!match) return;
    const { result, matchNumber, phase, ended, self } = state;
    if (result?.final && matchNumber === match.number) {
      this.#finish(result.winner === 'none' ? 'no winner' : result.winner === 'draw' ? 'draw' : result.winner === self ? 'won' : 'lost');
    } else if (phase === 'ended') this.#finish(ENDINGS[ended] ?? 'unknown');
    else if (['lobby', 'searching', 'joining'].includes(phase)) this.#finish('unknown');
  }

  #figures() {
    const { meter, startAt, now } = this.#current;
    return { ...meter.result(now), seconds: Math.max(0, (now - startAt) / SAMPLE_RATE), levelDb: this.#levelDb };
  }

  #finish(ending) {
    if (!this.#current) return;
    this.#current.ending = ending;
    this.#save();
    this.#last = this.#figures();
    this.#current = null;
  }

  /** Brings the entry of the running match up to date. */
  #write() {
    const match = this.#current;
    if (!match) return;
    const { profile, slot, players, lossPct, missedPct, snrDb, silenceS, silenceOfUsS, recalibrations, underruns, seconds, levelDb } = this.#figures();
    match.entry.events = match.events.summary();
    match.entry.code = encodeReport('GAME', {
      gameId: match.gameId, matchNumber: match.number, seconds: Math.min(1022, Math.round(seconds)), ending: match.ending, profile, slot, players,
      lossPct, missedPct, levelDb, snrDb: least(snrDb), silenceS: greatest(silenceS), silenceOfUsS: greatest(silenceOfUsS), recalibrations, underruns,
    });
  }

  #save() {
    this.#write();
    this.#current.saved = this.#current.now;
    try {
      this.#storage?.setItem(KEY, JSON.stringify(this.#matches));
    } catch { /* blocked or full */ }
  }
}
