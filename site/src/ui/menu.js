// SPDX-License-Identifier: GPL-3.0-or-later
// The game picker: starts solo and practice games, and remembers settings and the best scores.

import quads from "../games/quads/index.js";
import { badgesOf } from "../games/shared/versus.js";
import { aimKey } from "../games/shared/view.js";
import trios from "../games/trios/index.js";
import updraft from "../games/updraft/index.js";
import { makePractice } from "../session/practice.js";
import { matchSeed } from "../shared/random.js";
import { play } from "./play.js";

/** Every game on the menu. Its buttons are found by its name: `quads-solo`, `quads-practice`. */
export const GAMES = [quads, trios, updraft];
export const SETTINGS = "settings";
const storeOf = (name) => `ultrasonic-games:${name.toLowerCase()}`;

export function load(name) {
  try {
    return JSON.parse(localStorage.getItem(storeOf(name))) ?? {};
  } catch {
    return {}; // storage may be blocked
  }
}
export function save(name, values) {
  try {
    localStorage.setItem(storeOf(name), JSON.stringify({ ...load(name), ...values }));
  } catch { /* settings are then not kept */ }
}

const newSeed = () => matchSeed(crypto.getRandomValues(new Uint16Array(1))[0], crypto.getRandomValues(new Uint8Array(1))[0]);
const time = (ticks) => `${Math.floor(ticks / 3600)}:${String(Math.floor(ticks / 60) % 60).padStart(2, "0")}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const soloMatch = (game) => {
  const state = game.create({ seed: newSeed() });
  return { state, tick: (input) => game.step(state, input) };
};

function describeSolo(game, { state }) {
  const best = Number(load(game.name).best) || 0;
  if (state.score > best) save(game.name, { best: state.score });
  return {
    title: state.score > best && best ? "New best score" : "Game over",
    lines: [`Score ${state.score}`, game.summary(state), `Level ${game.level(state)}, ${time(state.tick)}`,
      ...(best ? [`Best before this game: ${best}`] : [])],
  };
}

export const rankOf = (place) => ["", "1st", "2nd", "3rd", "4th", "5th", "6th"][place];

/** What a versus match's result says about the person's own play. */
export function statsOf(game, state) {
  const badges = badgesOf(state, state.self);
  return [game.summary(state), `Sent ${plural(state.sent / state.perRow, "junk row")}`,
    `${time(state.tick)}${badges ? `, ${plural(badges, "badge")}` : ""}`];
}

function describePractice(game, match) {
  const { state } = match;
  const { place, draw } = match.result();
  const rank = rankOf(place);
  return {
    title: draw ? (place === 1 ? "A draw" : `You tied for ${rank}`) : place === 1 ? "You won" : `You came ${rank} of ${state.players}`,
    lines: statsOf(game, state),
  };
}

/** Connects the menu's buttons to the games. */
export function startMenu() {
  const $ = (id) => document.getElementById(id);
  const stage = $("stage");
  const menu = $("menu");
  // Settings were kept with the first game while it was the only one.
  const { bots = 3, skill = 0, sound = true } = { ...load(quads.name), ...load(SETTINGS) };
  $("bots").value = bots;
  $("skill").value = skill;
  $("sound").checked = sound;
  // An unknown stored value would leave a menu blank.
  for (const id of ["bots", "skill"]) if ($(id).selectedIndex < 0) $(id).selectedIndex = 0;
  const settings = () => ({ bots: Number($("bots").value), skill: Number($("skill").value), sound: $("sound").checked });

  const start = async (from, game, makeMatch, describe) => {
    save(SETTINGS, settings());
    menu.hidden = true;
    const scroll = window.scrollY;
    await play({ game, match: makeMatch(), again: makeMatch, stage, describe: (match) => describe(game, match), aimKey, sound: () => $("sound").checked });
    menu.hidden = false;
    window.scrollTo(0, scroll);
    from.focus({ preventScroll: true });
  };
  for (const game of GAMES) {
    const solo = $(`${game.name.toLowerCase()}-solo`);
    const practice = $(`${game.name.toLowerCase()}-practice`);
    solo.addEventListener("click", () => start(solo, game, () => soloMatch(game), describeSolo));
    practice.addEventListener("click", () => start(practice, game, () => {
      const { bots: count, skill: level } = settings();
      return makePractice({ game, seed: newSeed(), bots: count, skill: level });
    }, describePractice));
    solo.disabled = practice.disabled = false;
  }
}
