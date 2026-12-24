// SPDX-License-Identifier: GPL-3.0-or-later
// The game picker: starts solo and practice games, and remembers settings and the best score.

import quads from "../games/quads/index.js";
import { aimKey } from "../games/quads/render.js";
import { speedOf } from "../games/quads/rules.js";
import { badgesOf } from "../games/quads/versus.js";
import { makePractice } from "../session/practice.js";
import { matchSeed } from "../shared/random.js";
import { play } from "./play.js";

const STORE = "ultrasonic-games:quads";

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE)) ?? {};
  } catch {
    return {}; // storage may be blocked
  }
}
function save(values) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...load(), ...values }));
  } catch { /* settings are then not kept */ }
}

const newSeed = () => matchSeed(crypto.getRandomValues(new Uint16Array(1))[0], crypto.getRandomValues(new Uint8Array(1))[0]);
const time = (ticks) => `${Math.floor(ticks / 3600)}:${String(Math.floor(ticks / 60) % 60).padStart(2, "0")}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const soloMatch = () => {
  const state = quads.create({ seed: newSeed() });
  return { state, tick: (input) => quads.step(state, input) };
};

function describeSolo({ state }) {
  const best = Number(load().best) || 0;
  if (state.score > best) save({ best: state.score });
  return {
    title: state.score > best && best ? "New best score" : "Game over",
    lines: [`Score ${state.score}`, `${plural(state.rows, "row")}, level ${speedOf(state).level}, ${time(state.tick)}`,
      ...(best ? [`Best before this game: ${best}`] : [])],
  };
}

function describePractice(match) {
  const { state } = match;
  const { place, draw } = match.result();
  const rank = ["", "1st", "2nd", "3rd", "4th", "5th", "6th"][place];
  const badges = badgesOf(state, state.self);
  return {
    title: draw ? (place === 1 ? "A draw" : `You tied for ${rank}`) : place === 1 ? "You won" : `You came ${rank} of ${state.players}`,
    lines: [`Sent ${plural(state.sent, "junk row")}, cleared ${state.rows}`, `${time(state.tick)}${badges ? `, ${plural(badges, "badge")}` : ""}`],
  };
}

/** Connects the menu's buttons to the game. */
export function startMenu() {
  const $ = (id) => document.getElementById(id);
  const stage = $("stage");
  const menu = $("menu");
  const { bots = 3, skill = 0, sound = true } = load();
  $("bots").value = bots;
  $("skill").value = skill;
  $("sound").checked = sound;
  // An unknown stored value would leave a menu blank.
  for (const id of ["bots", "skill"]) if ($(id).selectedIndex < 0) $(id).selectedIndex = 0;

  const start = async (from, makeMatch, describe) => {
    save({ bots: Number($("bots").value), skill: Number($("skill").value), sound: $("sound").checked });
    menu.hidden = true;
    const scroll = window.scrollY;
    await play({ game: quads, match: makeMatch(), again: makeMatch, stage, describe, aimKey, sound: () => $("sound").checked });
    menu.hidden = false;
    window.scrollTo(0, scroll);
    from.focus({ preventScroll: true });
  };
  $("solo").addEventListener("click", (e) => start(e.currentTarget, soloMatch, describeSolo));
  $("practice").addEventListener("click", (e) => start(e.currentTarget, () =>
    makePractice({ game: quads, seed: newSeed(), bots: Number($("bots").value), skill: Number($("skill").value) }), describePractice));
  for (const id of ["solo", "practice"]) $(id).disabled = false;
}
