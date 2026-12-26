// SPDX-License-Identifier: GPL-3.0-or-later
// The person's own game in a match over sound: stepped by the match clock, fed by the station (architecture 7 and 8).

import { PHASE } from "../games/shared/versus.js";

const SAMPLES_PER_SECOND = 48000;
const SAMPLES_PER_TICK = SAMPLES_PER_SECOND / 60;
const SAMPLES_PER_TENTH = SAMPLES_PER_SECOND / 10;
const RUNNING = ["countdown", "match"];
const GONE = ["idle", "searching", "joining", "ended"];

/**
 * @param {{game: object, station: object, match: {matchNumber: number, seed: number, self: number, roster: number[],
 *   startAt: number}}} options `station` as made by openStation; `match` is its `match` message
 */
export function makeLiveMatch({ game, station, match }) {
  const { matchNumber, seed, self, roster } = match;
  const state = game.create({ seed, self, roster });
  let startAt = match.startAt;
  let ticks = 0;
  let ran = false; // the session has been seen in this match: the message that starts it may come before its state
  const sinceStart = () => station.now() - startAt;

  const listening = [
    station.on("clock", (message) => (startAt = message.startAt)),
    station.on("heard", ({ sender, phase, bits }) => game.applyNet(state, sender, phase, bits)),
    station.on("lost", ({ player }) => {
      const tenths = Math.max(0, Math.floor(sinceStart() / SAMPLES_PER_TENTH));
      game.applyNet(state, player, PHASE.left, game.leftBits(tenths));
    }),
  ];
  const readNetBefore = station.readNet;
  station.readNet = () => ({ phase: game.status(state).phase, bits: game.readNet(state) });

  /** The session's result of this match, or null while there is none. Until final it may change or be taken back. */
  function result() {
    const session = station.state;
    if (session.matchNumber !== matchNumber || !session.result) return null;
    const { winner, order, final } = session.result;
    const place = (winner !== "none" && order.indexOf(self) + 1) || roster.length;
    return { winner, place, of: roster.length, draw: winner === "draw" && place <= 2, final: final || session.phase === "ended" };
  }

  return {
    state,
    self,
    get context() {
      return station.context;
    },
    /** Seconds until tick 0; zero or less once the match runs. */
    startsIn: () => -sinceStart() / SAMPLES_PER_SECOND,
    /** How many ticks the match clock is ahead of the game. */
    due: () => Math.max(0, Math.floor(sinceStart() / SAMPLES_PER_TICK) + 1 - ticks),
    tick(input) {
      ticks++;
      game.step(state, input);
    },
    result,
    /** Whether the session has given up this match without a result. */
    gone() {
      const { phase, matchNumber: number } = station.state;
      ran ||= number === matchNumber && RUNNING.includes(phase);
      return !result() && (GONE.includes(phase) || (ran && phase === "lobby"));
    },
    /** Something wrong with the link just now, in words, or "". */
    notice() {
      if (station.context.state !== "running") return "Sound stopped. Tap the screen.";
      const { unsure, players } = station.state;
      return unsure || players.every((p) => p.self || p.lost) ? "Lost touch with the others. Searching…" : "";
    },
    close() {
      for (const stop of listening) stop();
      station.readNet = readNetBefore;
    },
  };
}
