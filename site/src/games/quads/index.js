// SPDX-License-Identifier: GPL-3.0-or-later
// Quads: the game interface (architecture section 8).

import { makeBot } from "./bot.js";
import { layout, render, tapAt } from "./render.js";
import { create, step } from "./rules.js";
import { applyNet, livingOpponents, readNet } from "./versus.js";

export default {
  id: 1,
  name: "Quads",
  minPlayers: 1,
  maxPlayers: 6,
  create,
  step,
  readNet,
  applyNet,
  status: (state) => ({ phase: state.phase, lostAtTick: state.lostAtTick, opponentsLeft: livingOpponents(state).length }),
  layout,
  render,
  tapAt,
  makeBot,
};
