// SPDX-License-Identifier: GPL-3.0-or-later
// Quads: the game interface (architecture section 8).

import { makeBot } from "./bot.js";
import { applyNet, leftBits, livingOpponents, readNet } from "../shared/versus.js";
import { tapAt } from "../shared/view.js";
import { Controls } from "./controls.js";
import { layout, render } from "./render.js";
import { create, speedOf, step } from "./rules.js";

export default {
  id: 1,
  name: "Quads",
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
  summary: ({ rows }) => `${rows} ${rows === 1 ? "row" : "rows"} cleared`,
  level: (state) => speedOf(state).level,
  makeBot,
};
