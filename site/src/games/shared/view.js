// SPDX-License-Identifier: GPL-3.0-or-later
// Draws what versus games have in common: opponents, the aim button and junk on its way. Never changes the game state.

import { AIM, MAX_PENDING, PHASE, alive, attackersOf, badgesOf } from "./versus.js";

export const PAD = 8;
export const STRIP = 52; // opponents, beside the pause button
export const PAUSE = 48;
const AIMS = [[AIM.random, "Random"], [AIM.attackers, "Attackers"], [AIM.badges, "Badges"], [AIM.finish, "Weakest"]];

/** Places for the opponents along the top. */
export function cardBoxes(state, { width, dpr }) {
  const snap = (v) => Math.floor(v * dpr) / dpr;
  const from = PAD + PAUSE + PAD;
  const cardWidth = Math.min(120, (width - from - PAD + 4) / Math.max(1, state.opponents.length) - 4);
  return state.opponents.map((player, i) => ({ player, x: snap(from + i * (cardWidth + 4)), y: PAD / 2, w: snap(cardWidth), h: PAUSE }));
}

export const inside = (box, x, y) => x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;

/** The input a tap at this place makes, or null if the tap is not on a control. */
export function tapAt(state, at, x, y) {
  if (at.aim && inside(at.aim, x, y)) {
    const now = AIMS.findIndex(([id]) => id === shownAim(state));
    return { aim: AIMS[(now + 1) % AIMS.length][0] };
  }
  const card = at.aim && at.cards.find((c) => inside(c, x, y));
  if (!card) return null;
  return state.peers[card.player].phase === PHASE.playing ? { aim: card.player } : {};
}

/** Aiming at a player who is out works as random until they are back. */
const shownAim = (state) => (state.aim < AIM.random && !alive(state, state.aim) ? AIM.random : state.aim);

/** Input for keys 1 to 4. */
export const aimKey = (n) => AIMS[n - 1]?.[0];

export function text(ctx, value, x, y, size, color, { weight = 600, align = "left", width } = {}) {
  ctx.font = `${weight} ${size}px system-ui, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(value, x, y, width);
}

/** Junk on its way, from the bottom up. It fills in and widens as its time comes. */
export function drawMeter(state, view) {
  const { ctx, layout: at, colors, still } = view;
  const unit = at.board.h / (at.rows * state.perRow);
  let row = 0;
  for (const [i, attack] of state.junk.entries()) {
    const stage = i ? -1 : attack.stage;
    const blink = stage === 2 && !still && Math.floor(state.tick / 8) % 2 === 1;
    const w = stage < 0 ? 4 : stage < 2 ? 7 : 10;
    const x = at.meter.x + (10 - w) / 2;
    for (let n = 0; n < attack.rows; n++, row++) {
      const y = at.board.y + at.board.h - (row + 1) * unit;
      const color = stage < 0 ? colors.muted : stage < 2 ? colors.accents[1] : colors.accents[2];
      ctx.fillStyle = ctx.strokeStyle = blink ? colors.ink : color;
      ctx.lineWidth = 1.5;
      if (stage <= 0) ctx.strokeRect(x + 0.75, y + 2, w - 1.5, Math.max(1, unit - 4));
      else ctx.fillRect(x, y + 1, w, Math.max(1, unit - 2));
    }
  }
}

/** One opponent: how full their board is, what is coming to them, their badges and whether they aim at you. */
export function drawCard(state, view, { player, x, y, w, h }) {
  const { ctx, colors, layout: at } = view;
  const peer = state.peers[player];
  const playing = peer.phase === PHASE.playing;
  const aimed = playing && state.opponents.length > 1 && state.aims.includes(player);
  const wide = aimed ? 3 : 1.5;
  ctx.lineWidth = wide;
  ctx.strokeStyle = aimed ? colors.ink : colors.line;
  ctx.strokeRect(x + wide / 2, y + wide / 2, w - wide, h - wide);
  text(ctx, `P${player + 1}`, x + 7, y + 14, 14, playing ? colors.ink : colors.muted, { weight: 700 });
  if (!playing) {
    text(ctx, peer.phase === PHASE.left ? "Left" : "Out", x + 7, y + 33, 12, colors.muted);
    if (peer.phase === PHASE.lost && peer.lostTo === state.self) {
      ctx.fillStyle = colors.accents[3]; // the badge this earned
      ctx.fillRect(x + w - 16, y + 28, 9, 9);
    }
    return;
  }

  // The stack, with junk still to come drawn hollow on top of it.
  const bar = { x: x + w - 17, w: 10, y: y + 6, h: h - 12 };
  const stack = bar.h * Math.min(1, peer.height / at.rows);
  const coming = Math.min(bar.h - stack, (bar.h * Math.min(MAX_PENDING, peer.pending)) / at.rows);
  ctx.fillStyle = colors.line;
  ctx.fillRect(bar.x, bar.y + bar.h, bar.w, 1.5);
  ctx.fillStyle = peer.height > at.rows * 0.7 ? colors.accents[2] : colors.ink;
  ctx.fillRect(bar.x, bar.y + bar.h - stack, bar.w, stack);
  if (coming > 2) {
    ctx.strokeStyle = colors.accents[1];
    ctx.lineWidth = 1.5;
    ctx.strokeRect(bar.x + 0.75, bar.y + bar.h - stack - coming + 0.75, bar.w - 1.5, coming - 1.5);
  }

  // One small square for each badge, and an arrow while this player aims at you.
  const badges = badgesOf(state, player);
  ctx.fillStyle = colors.accents[3];
  for (let i = 0; i < badges; i++) ctx.fillRect(x + 7 + i * 7, y + 24, 5, 5);
  if (state.opponents.length > 1 && attackersOf(state).includes(player)) {
    ctx.fillStyle = colors.accents[2];
    ctx.beginPath();
    ctx.moveTo(x + 7, y + 34);
    ctx.lineTo(x + 19, y + 34);
    ctx.lineTo(x + 13, y + 42);
    ctx.fill();
  }
}

/** The button that changes the aim. */
export function drawAim(state, { ctx, layout: at, colors }) {
  const { x, y: top, w, h } = at.aim;
  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, top + 1, w - 2, h - 2);
  text(ctx, "Aim", x + w / 2, top + 14, 11, colors.muted, { align: "center" });
  const name = AIMS.find(([id]) => id === shownAim(state))?.[1] ?? `Player ${state.aim + 1}`;
  text(ctx, name, x + w / 2, top + 32, 13, colors.ink, { align: "center", width: w - 6 });
}
