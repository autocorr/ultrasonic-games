// SPDX-License-Identifier: GPL-3.0-or-later
// Updraft: the game interface (architecture section 8).

import { applyNet, leftBits, livingOpponents, readNet } from "../shared/versus.js";
import { tapAt } from "../shared/view.js";
import { makeBot } from "./bot.js";
import { Controls } from "./controls.js";
import { layout, render } from "./render.js";
import { create, speedOf, step } from "./rules.js";

export default {
  id: 3,
  name: "Updraft",
  hint: { touch: "Slide blocks up or down. Flick a top one up at a raft.", keys: "Arrows move the frame. Space swaps. Shift hurries. F shoots." },
  minPlayers: 1,
  maxPlayers: 6,
  create,
  step,
  readNet,
  applyNet,
  leftBits,
  status: (state) => ({ phase: state.phase, lostAtTick: state.lostAtTick, opponentsLeft: livingOpponents(state).length }),
  layout,
  render,
  tapAt,
  makeControls: () => new Controls(),
  summary: ({ cleared, longest }) => `${cleared} blocks sent off${longest > 1 ? `, up to ${longest} lines on one raft` : ""}`,
  level: (state) => speedOf(state).level,
  makeBot,
};
