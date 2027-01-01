// SPDX-License-Identifier: GPL-3.0-or-later
// Draws Updraft on a canvas in the shared style (architecture section 8.6). Never changes the game state.

import { isSolo } from "../shared/versus.js";
import { PAD, PAUSE, STRIP, cardBoxes, drawAim, drawCard, drawMeter, text } from "../shared/view.js";
import { COLUMNS, JUNK, LABEL_TICKS, SWAP_TICKS, VISIBLE_ROWS, speedOf } from "./rules.js";

const COLORS = [5, 3, 2, 1, 4, 7]; // piece colours of the six kinds
const BLINK_TICKS = 32; // a burner blinks before it is a block again

/**
 * Where everything goes, in CSS pixels, on whole device pixels. The controls are above the board, or beside it on wide screens.
 * @param {object} state
 * @param {{width: number, height: number, dpr?: number}} size
 */
export function layout(state, { width, height, dpr = 1 }) {
  const snap = (v) => Math.floor(v * dpr) / dpr;
  const meter = isSolo(state) ? 0 : 12;
  const wide = width > height;
  const side = wide ? 120 : 0;
  const row = wide ? 0 : PAUSE + PAD;
  const room = height - STRIP - 2 * PAD - row;
  const across = width - 2 * PAD - meter - (wide ? side + PAD : 0);
  const cell = Math.max(1 / dpr, snap(Math.min(60, room / VISIBLE_ROWS, across / COLUMNS)));
  const board = { w: cell * COLUMNS, h: cell * VISIBLE_ROWS };
  const left = snap((width - meter - board.w - (wide ? side + PAD : 0)) / 2);
  board.x = left + meter;
  // Low on the screen, where thumbs are.
  board.y = snap(STRIP + PAD + row + Math.max(0, (room - board.h) * 0.7));

  const aiming = state.opponents.length > 1;
  let stats;
  let aim = null;
  let hurry;
  if (wide) {
    const x = board.x + board.w + PAD;
    if (aiming) aim = { x, y: board.y, w: side, h: PAUSE };
    hurry = { x, w: side, h: Math.min(96, Math.max(PAUSE, snap(board.h * 0.3))) };
    hurry.y = board.y + board.h - hurry.h;
    const y = board.y + (aiming ? PAUSE + PAD : 0);
    stats = { x, y, w: side, h: Math.max(1, hurry.y - PAD - y), upright: true };
  } else {
    // At least as wide as a phone allows, though the board may be narrower.
    const w = Math.max(board.w + meter, Math.min(width - 2 * PAD, 340));
    const x = snap((width - w) / 2);
    const y = board.y - PAD - PAUSE;
    hurry = { x: x + w - 80, y, w: 80, h: PAUSE };
    if (aiming) aim = { x: hurry.x - PAD - 80, y, w: 80, h: PAUSE };
    stats = { x, y, w: (aim ?? hurry).x - PAD - x, h: PAUSE, upright: false };
  }
  return { cell, dpr, rows: VISIBLE_ROWS, board, meter: { x: left, w: meter }, stats, hurry, cards: cardBoxes(state, { width, dpr }), aim };
}

/** See the same function of Quads. */
export function render(state, view) {
  const { ctx, layout: at, colors } = view;
  ctx.setTransform(at.dpr, 0, 0, at.dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, view.width, view.height);
  drawBoard(state, view);
  if (!isSolo(state)) drawMeter(state, view);
  drawStats(state, view);
  drawHurry(state, view);
  if (at.aim) drawAim(state, view);
  for (const card of at.cards) drawCard(state, view, card);
}

/** One block: its kind is told by shape as well as by colour. */
function shape(ctx, kind, x, y, size) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const r = size * 0.42;
  const path = (...points) => {
    points.forEach(([dx, dy], i) => ctx[i ? "lineTo" : "moveTo"](cx + dx * r, cy + dy * r));
    ctx.closePath();
  };
  ctx.beginPath();
  if (kind === 1) path([-1.05, 0], [-0.55, -0.88], [0.55, -0.88], [1.05, 0], [0.55, 0.88], [-0.55, 0.88]); // hexagon
  else if (kind === 2) { // half disc
    ctx.arc(cx, cy + r * 0.5, r * 1.05, Math.PI, 2 * Math.PI);
    ctx.closePath();
  } else if (kind === 3) { // star of four points
    path([0, -1.1], [0.32, -0.32], [1.1, 0], [0.32, 0.32], [0, 1.1], [-0.32, 0.32], [-1.1, 0], [-0.32, -0.32]);
  } else if (kind === 4) { // ring
    ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.moveTo(cx + r * 0.45, cy);
    ctx.arc(cx, cy, r * 0.45, 0, 2 * Math.PI, true);
  } else if (kind === 5) path([-0.9, -0.95], [0.9, -0.95], [0.22, 0], [0.9, 0.95], [-0.9, 0.95], [-0.22, 0]); // hourglass
  else path([-0.45, -0.85], [1.05, -0.85], [0.45, 0.85], [-1.05, 0.85]); // slanted bar
}

function drawBlock(view, block, x, y) {
  const { ctx, layout: { cell }, colors } = view;
  if (block.kind === JUNK) {
    // A weight: an outline, wider at the foot, with a handle.
    ctx.beginPath();
    ctx.moveTo(x + cell * 0.27, y + cell * 0.32);
    ctx.lineTo(x + cell * 0.73, y + cell * 0.32);
    ctx.lineTo(x + cell * 0.88, y + cell * 0.88);
    ctx.lineTo(x + cell * 0.12, y + cell * 0.88);
    ctx.closePath();
    ctx.moveTo(x + cell * 0.4, y + cell * 0.32);
    ctx.lineTo(x + cell * 0.4, y + cell * 0.14);
    ctx.lineTo(x + cell * 0.6, y + cell * 0.14);
    ctx.lineTo(x + cell * 0.6, y + cell * 0.32);
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = Math.max(1.5, cell * 0.07);
    ctx.stroke();
    return;
  }
  if (block.hot) {
    // A burner: a solid block of ink with an arrow cut out of it.
    ctx.fillStyle = colors.ink;
    ctx.fillRect(x + cell * 0.08, y + cell * 0.08, cell * 0.84, cell * 0.84);
    ctx.fillStyle = colors.bg;
    ctx.beginPath();
    ctx.moveTo(x + cell * 0.5, y + cell * 0.24);
    ctx.lineTo(x + cell * 0.76, y + cell * 0.6);
    ctx.lineTo(x + cell * 0.24, y + cell * 0.6);
    ctx.closePath();
    ctx.fill();
    return;
  }
  shape(ctx, block.kind, x, y, cell);
  ctx.fillStyle = colors.pieces[COLORS[block.kind - 1] - 1];
  ctx.fill();
}

function drawBoard(state, view) {
  const { ctx, layout: at, colors, still } = view;
  const { cell, board } = at;
  const snap = (v) => Math.round(v * at.dpr) / at.dpr;
  const left = (x) => board.x + x * cell;
  const top = (y) => snap(board.y + board.h - (y + 1) * cell);
  const held = new Set(state.fingers.filter((finger) => finger && !finger.lifted).map((finger) => finger.id));

  ctx.save();
  ctx.beginPath();
  ctx.rect(board.x, board.y, board.w, board.h);
  ctx.clip();

  // Blocks on the ground, about to be blocks again, blink; held still, they are drawn hollow instead.
  const stack = (x, y, blocks, flying) => blocks.forEach((block, n) => {
    if (y + n >= VISIBLE_ROWS) return;
    const slid = block.slide && !still ? (block.from * block.slide) / SWAP_TICKS : 0;
    const place = [left(x), top(y + n + slid)];
    const cooling = block.hot && !flying && block.hot <= BLINK_TICKS;
    if (cooling && (still || Math.floor(block.hot / 8) % 2)) {
      ctx.strokeStyle = colors.ink;
      ctx.lineWidth = Math.max(1.5, cell * 0.06);
      ctx.strokeRect(place[0] + cell * 0.12, place[1] + cell * 0.12, cell * 0.76, cell * 0.76);
    } else drawBlock(view, block, ...place);
    if (held.has(block.id)) {
      ctx.strokeStyle = colors.ink;
      ctx.lineWidth = 2;
      ctx.strokeRect(place[0] + 1, place[1] + 1, cell - 2, cell - 2);
    }
  });
  state.ground.forEach((blocks, x) => stack(x, 0, blocks, false));
  for (const raft of state.rafts) for (const part of raft.parts) drawPart(view, raft, part, left(part.x), top, stack, state.tick);
  for (const { x, y, block } of state.shots) {
    drawBlock(view, block, left(x), top(y));
    ctx.fillStyle = colors.accents[1];
    ctx.fillRect(left(x) + cell * 0.44, top(y) + cell, cell * 0.12, cell * 0.7);
  }
  for (const { x, y, block } of state.drops) if (y < VISIBLE_ROWS) drawBlock(view, block, left(x), top(y));

  if (state.cursor) {
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 3;
    ctx.strokeRect(left(state.cursor.x) + 1.5, top(state.cursor.y + 1) + 1.5, cell - 3, 2 * cell - 3);
  }
  drawLabel(state, view, left, top);
  if (state.topped) {
    // Time left with a column at the top.
    ctx.fillStyle = colors.accents[2];
    ctx.fillRect(board.x, board.y, (board.w * state.grace) / speedOf(state).grace, 6);
  }
  ctx.restore();

  ctx.strokeStyle = state.topped ? colors.accents[2] : colors.line;
  ctx.lineWidth = state.topped ? 4 : 2;
  ctx.strokeRect(board.x - 1, board.y - 1, board.w + 2, board.h + 2);
}

/** Part of a raft stands on a line, with warm air below it while it rises. */
function drawPart(view, raft, part, x, top, stack, tick) {
  const { ctx, layout: { cell }, colors, still } = view;
  const y = raft.y + part.low;
  stack(part.x, y, part.blocks, true);
  const foot = top(y) + cell;
  ctx.fillStyle = colors.ink;
  ctx.fillRect(x + 1, foot - 1, cell - 2, 2);
  if (raft.v <= 0) return;
  const long = cell * (0.25 + Math.min(0.5, raft.v * 4)) * (still || Math.floor(tick / 4) % 2 ? 1 : 0.75);
  ctx.fillStyle = colors.accents[1];
  ctx.beginPath();
  ctx.moveTo(x + cell * 0.25, foot + 2);
  ctx.lineTo(x + cell * 0.75, foot + 2);
  ctx.lineTo(x + cell * 0.5, foot + 2 + long);
  ctx.closePath();
  ctx.fill();
}

/** What the last big flight or lift was. */
export const describeLabel = ({ lift, size }) => (lift ? `Lift ${lift}` : `${size} away`);

function drawLabel(state, view, left, top) {
  const { label } = state;
  if (!label || state.tick - label.tick > LABEL_TICKS || (!label.lift && label.size < 4)) return;
  const { ctx, layout: { cell, board }, colors } = view;
  const size = Math.max(13, cell * 0.42);
  const words = describeLabel(label);
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  const w = Math.min(board.w, ctx.measureText(words).width + size);
  const h = size * 1.7;
  const x = Math.min(board.x + board.w - w - 2, Math.max(board.x + 2, left(label.x)));
  const y = Math.min(board.y + board.h - h - 2, Math.max(board.y + 8, top(label.y) - h));
  ctx.fillStyle = colors.ink;
  ctx.fillRect(x, y, w, h);
  text(ctx, words, x + w / 2, y + h / 2, size, colors.bg, { weight: 700, align: "center", width: w - 4 });
}

function drawStats(state, { ctx, layout: { stats }, colors }) {
  const values = [["Level", speedOf(state).level], ["Blocks", state.cleared]];
  values.push(isSolo(state) ? ["Score", state.score] : ["Sent", state.sent / state.perRow]);
  const { x, y, w, h, upright } = stats;
  const each = upright ? Math.min(44, h / values.length) : w / values.length;
  values.forEach(([name, value], i) => {
    const [left, over, tall, room] = upright ? [x, y + i * each, each, w] : [x + i * each, y, h, each - 6];
    text(ctx, name, left, over + tall * 0.28, Math.min(12, tall * 0.4), colors.muted, { width: room });
    text(ctx, String(value), left, over + tall * 0.68, Math.min(18, tall * 0.5), colors.ink, { weight: 700, width: room });
  });
}

function drawHurry(state, { ctx, layout: { hurry }, colors }) {
  const { x, y, w, h } = hurry;
  ctx.strokeStyle = colors.ink;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
  if (state.hurrying) {
    ctx.fillStyle = colors.line;
    ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
  }
  const middle = x + w / 2;
  ctx.fillStyle = colors.ink;
  for (const down of [-16, -8]) {
    ctx.beginPath();
    ctx.moveTo(middle - 8, y + h / 2 + down);
    ctx.lineTo(middle + 8, y + h / 2 + down);
    ctx.lineTo(middle, y + h / 2 + down + 7);
    ctx.fill();
  }
  text(ctx, "Hurry", middle, y + h / 2 + 11, 13, colors.ink, { align: "center", width: w - 6 });
}
