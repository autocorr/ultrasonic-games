// SPDX-License-Identifier: GPL-3.0-or-later
// Trios: the game interface (architecture section 8).

import { applyNet, leftBits, livingOpponents, readNet } from "../shared/versus.js";
import { tapAt } from "../shared/view.js";
import { makeBot } from "./bot.js";
import { Controls } from "./controls.js";
import { layout, render } from "./render.js";
import { create, speedOf, step } from "./rules.js";

export default {
  id: 2,
  name: "Trios",
  hint: { touch: "Swipe a block sideways. Swipe up for more blocks.", keys: "Arrows move the frame. Space swaps. Shift raises." },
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
  summary: ({ cleared, longest }) => `${cleared} blocks cleared${longest > 1 ? `, longest chain ${longest}` : ""}`,
  level: (state) => speedOf(state).level,
  makeBot,
};
