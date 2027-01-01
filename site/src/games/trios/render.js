// SPDX-License-Identifier: GPL-3.0-or-later
// Draws Trios on a canvas in the shared style (architecture section 8.6). Never changes the game state.

import { isSolo } from "../shared/versus.js";
import { PAD, PAUSE, STRIP, cardBoxes, drawAim, drawCard, drawMeter, text } from "../shared/view.js";
import { COLUMNS, JUNK, LABEL_TICKS, MODE, REVEAL_TICKS, SWAP_TICKS, VISIBLE_ROWS, speedOf } from "./rules.js";

const COLORS = [5, 3, 1, 2, 4]; // piece colours of the five kinds

/**
 * Where everything goes, in CSS pixels, on whole device pixels.
 * @param {object} state
 * @param {{width: number, height: number, dpr?: number}} size
 */
export function layout(state, { width, height, dpr = 1 }) {
  const snap = (v) => Math.floor(v * dpr) / dpr;
  const meter = isSolo(state) ? 0 : 12;
  const room = height - STRIP - 2 * PAD;
  const cell = Math.max(1 / dpr, snap(Math.min(60, room / VISIBLE_ROWS, (width - 3 * PAD - meter - 56) / COLUMNS)));
  const board = { w: cell * COLUMNS, h: cell * VISIBLE_ROWS };
  const side = { w: snap(Math.min(120, Math.max(56, width - 3 * PAD - meter - board.w))), h: board.h };
  const left = snap((width - meter - board.w - PAD - side.w) / 2);
  board.x = left + meter;
  // Low on the screen, where thumbs are.
  board.y = snap(STRIP + PAD + Math.max(0, (room - board.h) * 0.7));
  side.x = board.x + board.w + PAD;
  side.y = board.y;

  const raise = { x: side.x, w: side.w, h: snap(Math.min(120, side.h * 0.3)) };
  raise.y = side.y + side.h - raise.h;
  const aim = state.opponents.length > 1 ? { x: side.x, y: side.y, w: side.w, h: PAUSE } : null;
  return { cell, dpr, rows: VISIBLE_ROWS, board, meter: { x: left, w: meter }, side, raise, cards: cardBoxes(state, { width, dpr }), aim };
}

/** See the same function of Quads. */
export function render(state, view) {
  const { ctx, layout: at, colors } = view;
  ctx.setTransform(at.dpr, 0, 0, at.dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, view.width, view.height);
  drawBoard(state, view);
  if (!isSolo(state)) drawMeter(state, view);
  drawSide(state, view);
  for (const card of at.cards) drawCard(state, view, card);
}

/** One block: its kind is told by shape as well as by colour. */
function shape(ctx, kind, x, y, size) {
  const c = size / 2;
  const r = size * 0.42;
  const path = (...points) => {
    points.forEach(([dx, dy], i) => ctx[i ? "lineTo" : "moveTo"](x + c + dx * r, y + c + dy * r));
    ctx.closePath();
  };
  ctx.beginPath();
  if (kind === 1) ctx.arc(x + c, y + c, r, 0, 2 * Math.PI);
  else if (kind === 2) path([-0.88, -0.88], [0.88, -0.88], [0.88, 0.88], [-0.88, 0.88]);
  else if (kind === 3) path([0, -0.95], [1.02, 0.85], [-1.02, 0.85]);
  else if (kind === 4) path([0, -1.1], [0.95, 0], [0, 1.1], [-0.95, 0]);
  else path([-0.36, -1], [0.36, -1], [0.36, -0.36], [1, -0.36], [1, 0.36], [0.36, 0.36], [0.36, 1], [-0.36, 1], [-0.36, 0.36], [-1, 0.36], [-1, -0.36], [-0.36, -0.36]);
}

const colorOf = (view, kind) => view.colors.pieces[COLORS[kind - 1] - 1];

function block(view, kind, x, y, { hollow = false, color = colorOf(view, kind) } = {}) {
  const { ctx, layout: { cell } } = view;
  shape(ctx, kind, x, y, cell);
  if (hollow) {
    ctx.strokeStyle = view.colors.ink;
    ctx.lineWidth = Math.max(1.5, cell * 0.06);
    ctx.stroke();
  } else {
    ctx.fillStyle = color;
    ctx.fill();
  }
}

function drawBoard(state, view) {
  const { ctx, layout: at, colors, still } = view;
  const { cell, board } = at;
  const snap = (v) => Math.round(v * at.dpr) / at.dpr;
  const left = (x) => board.x + x * cell;
  const top = (y) => snap(board.y + board.h - (y + 1 + state.rise) * cell);

  ctx.save();
  ctx.beginPath();
  ctx.rect(board.x, board.y, board.w, board.h);
  ctx.clip();

  ctx.globalAlpha = 0.4; // the row on its way cannot be moved yet
  state.coming.forEach((kind, x) => block(view, kind, left(x), top(-1)));
  ctx.globalAlpha = 1;

  for (let y = 0; y < VISIBLE_ROWS; y++) {
    for (let x = 0; x < COLUMNS; x++) {
      const i = y * COLUMNS + x;
      const kind = state.kind[i];
      if (!kind || kind === JUNK) continue;
      const mode = state.mode[i];
      if (mode === MODE.clear) {
        if (state.timer[i] <= state.popAt[i]) continue;
        const whole = state.timer[i] > state.showUntil[i];
        block(view, kind, left(x), top(y), whole ? { color: colors.ink } : { hollow: true });
        continue;
      }
      const slid = mode === MODE.swap && !still ? (state.slide[i] * state.timer[i]) / SWAP_TICKS : 0;
      block(view, kind, snap(left(x) + slid * cell), top(y));
    }
  }
  for (const slab of state.slabs) drawSlab(view, slab, left(slab.x), top(slab.y + slab.h - 1), top);

  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = 2;
  for (const held of state.fingers) {
    if (held && !held.lifted && state.kind[held.y * COLUMNS + held.x]) ctx.strokeRect(left(held.x) + 1, top(held.y) + 1, cell - 2, cell - 2);
  }
  if (state.cursor) {
    ctx.lineWidth = 3;
    ctx.strokeRect(left(state.cursor.x) + 1.5, top(state.cursor.y) + 1.5, 2 * cell - 3, cell - 3);
  }
  drawLabel(state, view, left, top);
  if (state.topped) {
    // Time left with the stack at the top.
    ctx.fillStyle = colors.accents[2];
    ctx.fillRect(board.x, board.y, (board.w * state.grace) / speedOf(state).grace, 6);
  }
  ctx.restore();

  ctx.strokeStyle = state.topped ? colors.accents[2] : colors.line;
  ctx.lineWidth = state.topped ? 4 : 2;
  ctx.strokeRect(board.x - 1, board.y - 1, board.w + 2, board.h + 2);
}

/** Junk is one hollow outline. While it opens, the blocks in its bottom row appear one by one. */
function drawSlab(view, slab, x, y, top) {
  const { ctx, layout: { cell }, colors } = view;
  const line = Math.max(2, cell * 0.08);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(x, y, slab.w * cell, slab.h * cell);
  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = line;
  ctx.strokeRect(x + 1 + line / 2, y + 1 + line / 2, slab.w * cell - 2 - line, slab.h * cell - 2 - line);
  if (!slab.opening) return;
  const row = top(slab.y);
  slab.reveal.forEach((kind, n) => {
    if (slab.opening > slab.revealAt - n * REVEAL_TICKS) return;
    ctx.fillStyle = colors.bg;
    ctx.fillRect(x + n * cell, row, cell, cell);
    block(view, kind, x + n * cell, row);
  });
}

/** What the last big clear was, where it happened. */
export const describeClear = ({ size, chain }) => [...(chain > 1 ? [`Chain ${chain}`] : []), ...(size > 3 ? [`${size} at once`] : [])];

function drawLabel(state, view, left, top) {
  const { label } = state;
  if (!label || state.tick - label.tick > LABEL_TICKS) return;
  const { ctx, layout: { cell, board }, colors } = view;
  const size = Math.max(13, cell * 0.42);
  const lines = describeClear(label);
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  const w = Math.min(board.w, Math.max(...lines.map((line) => ctx.measureText(line).width)) + size);
  const h = lines.length * size * 1.3 + size * 0.4;
  const x = Math.min(board.x + board.w - w - 2, Math.max(board.x + 2, left(label.x)));
  const y = Math.min(board.y + board.h - h - 2, Math.max(board.y + 8, top(label.y) - h));
  ctx.fillStyle = colors.ink;
  ctx.fillRect(x, y, w, h);
  lines.forEach((line, i) => text(ctx, line, x + w / 2, y + size * (0.85 + 1.3 * i), size, colors.bg, { weight: 700, align: "center", width: w - 4 }));
}

function drawSide(state, view) {
  const { ctx, layout: at, colors } = view;
  const { side, raise } = at;
  const stats = [["Level", speedOf(state).level], ["Blocks", state.cleared]];
  stats.push(isSolo(state) ? ["Score", state.score] : ["Sent", state.sent / state.perRow]);
  const from = side.y + (at.aim ? at.aim.h + PAD : 0);
  const height = Math.min(44, (raise.y - PAD - from) / stats.length);
  stats.forEach(([name, value], i) => {
    const top = from + i * height;
    text(ctx, name, side.x, top + height * 0.28, Math.min(12, height * 0.4), colors.muted);
    text(ctx, String(value), side.x, top + height * 0.68, Math.min(18, height * 0.5), colors.ink, { weight: 700, width: side.w });
  });

  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = 2;
  ctx.strokeRect(raise.x + 1, raise.y + 1, raise.w - 2, raise.h - 2);
  if (state.raising) {
    ctx.fillStyle = colors.line;
    ctx.fillRect(raise.x + 2, raise.y + 2, raise.w - 4, raise.h - 4);
  }
  const middle = raise.x + raise.w / 2;
  const y = raise.y + raise.h / 2;
  ctx.fillStyle = colors.ink;
  ctx.beginPath();
  ctx.moveTo(middle, y - 20);
  ctx.lineTo(middle + 12, y - 6);
  ctx.lineTo(middle - 12, y - 6);
  ctx.fill();
  text(ctx, "Raise", middle, y + 10, 13, colors.ink, { align: "center", width: raise.w - 6 });
  if (at.aim) drawAim(state, view);
}
