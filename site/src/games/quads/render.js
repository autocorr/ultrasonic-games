// SPDX-License-Identifier: GPL-3.0-or-later
// Draws Quads on a canvas in the shared style (architecture section 8.3). Never changes the game state.

import { COLUMNS, JUNK, KIND, LINK, PIECES, ROWS, VISIBLE_ROWS } from "./pieces.js";
import { CLEAR_TICKS, PREVIEW, TICKS_PER_SECOND, dropDistance, isMarked, isSolo, kindOf, linksOf, speedOf } from "./rules.js";
import { AIM, MAX_PENDING, PHASE, alive, attackersOf, badgesOf, danger } from "./versus.js";

const PAD = 8;
const STRIP = 52; // opponents, beside the pause button
const PAUSE = 48;
const LABEL = 16;
const NOTICE_TICKS = 1.2 * TICKS_PER_SECOND;
const AIMS = [[AIM.random, "Random"], [AIM.attackers, "Attackers"], [AIM.badges, "Badges"], [AIM.finish, "Weakest"]];

/**
 * Where everything goes, in CSS pixels, on whole device pixels.
 * @param {object} state
 * @param {{width: number, height: number, dpr?: number}} size
 */
export function layout(state, { width, height, dpr = 1 }) {
  const snap = (v) => Math.floor(v * dpr) / dpr;
  const versus = !isSolo(state);
  const meter = versus ? 12 : 0;
  const room = height - STRIP - 2 * PAD;
  // One spare row above the board shows pieces entering.
  const cell = Math.max(1 / dpr, snap(Math.min(room / (VISIBLE_ROWS + 1), (width - 3 * PAD - meter - 56) / COLUMNS)));
  const board = { w: cell * COLUMNS, h: cell * VISIBLE_ROWS };
  const side = { w: snap(Math.min(120, Math.max(56, width - 3 * PAD - meter - board.w))) };
  const total = meter + board.w + PAD + side.w;
  const left = snap((width - total) / 2);
  board.x = left + meter;
  board.y = snap(STRIP + PAD + cell + Math.max(0, (room - cell * (VISIBLE_ROWS + 1)) / 2));
  side.x = board.x + board.w + PAD;
  side.y = board.y;
  side.h = board.h;

  const from = PAD + PAUSE + PAD;
  const cardWidth = Math.min(120, (width - from - PAD + 4) / Math.max(1, state.opponents.length) - 4);
  const cards = state.opponents.map((player, i) => ({ player, x: snap(from + i * (cardWidth + 4)), y: PAD / 2, w: snap(cardWidth), h: PAUSE }));
  const aim = state.opponents.length > 1 ? { x: side.x, y: side.y + side.h - PAUSE, w: side.w, h: PAUSE } : null;
  return { cell, dpr, board, meter: { x: left, w: meter }, side, cards, aim };
}

const inside = (box, x, y) => x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;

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

/**
 * @param {object} state
 * @param {{ctx: CanvasRenderingContext2D, layout: ReturnType<typeof layout>, width: number, height: number,
 *   colors: {bg: string, ink: string, muted: string, line: string, accents: string[]}, still?: boolean}} view
 *   `still` is set when the person asked for reduced motion
 */
export function render(state, view) {
  const { ctx, layout: at, colors } = view;
  ctx.setTransform(at.dpr, 0, 0, at.dpr, 0, 0);
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, view.width, view.height);
  drawBoard(state, view);
  if (!isSolo(state)) drawMeter(state, view);
  drawSide(state, view);
  for (const card of at.cards) drawCard(state, view, card);
  drawNotice(state, view);
}

// ---- Blocks -------------------------------------------------------------------

function corner(ctx, x, y, w, h, radii) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, radii);
  else ctx.rect(x, y, w, h);
  ctx.fill();
}

/** One cell, joined to its linked neighbours. Cells drawn next to each other form one solid shape. */
function block(ctx, x, y, size, links, inset, radius, square) {
  const { up, right, down, left } = LINK;
  const r = (a, b) => (links & (a | b) ? 0 : radius);
  corner(ctx, x + inset, y + inset, size - 2 * inset, size - 2 * inset, [r(up, left), r(up, right), r(down, right), r(down, left)]);
  const half = size / 2;
  const wide = size - 2 * inset;
  if (links & up) ctx.fillRect(x + inset, y, wide, half);
  if (links & down) ctx.fillRect(x + inset, y + half, wide, half);
  if (links & left) ctx.fillRect(x, y + inset, half, wide);
  if (links & right) ctx.fillRect(x + half, y + inset, half, wide);
  if (!square) return;
  // The middle of a two-by-two square belongs to all four cells.
  for (const [v, h, dx, dy] of [[up, left, 0, 0], [up, right, half, 0], [down, left, 0, half], [down, right, half, half]]) {
    if (links & v && links & h) ctx.fillRect(x + dx, y + dy, half, half);
  }
}

function drawMark(ctx, mark, x, y, size, color) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  ctx.fillStyle = ctx.strokeStyle = color;
  if (mark === "bar") return ctx.fillRect(cx - size * 0.28, cy - size * 0.09, size * 0.56, size * 0.18);
  if (mark === "none") return;
  ctx.beginPath();
  ctx.arc(cx, cy, size * (mark === "dot" ? 0.18 : 0.22), 0, 2 * Math.PI);
  if (mark === "dot") return ctx.fill();
  ctx.lineWidth = Math.max(1, size * 0.1);
  ctx.stroke();
}

function edges({ cell, dpr }) {
  const px = (v) => Math.max(1, Math.round(v * dpr)) / dpr;
  return { inset: px(cell * 0.045), line: px(cell * 0.1), radius: cell * 0.16 };
}

/** A whole piece at (x, y), the top left of its box. */
function drawPiece(view, kind, turn, x, y, size, color, outline = 0) {
  const { ctx, layout: at, colors } = view;
  const { inset, radius } = edges({ cell: size, dpr: at.dpr });
  const piece = PIECES[kind];
  const place = (cell) => [x + cell.x * size, y + (piece.size - 1 - cell.y) * size];
  ctx.fillStyle = color;
  for (const cell of piece.turns[turn]) block(ctx, ...place(cell), size, cell.links, inset, radius, kind === KIND.O);
  if (outline) {
    ctx.fillStyle = colors.bg;
    for (const cell of piece.turns[turn]) block(ctx, ...place(cell), size, cell.links, inset + outline, radius / 2, kind === KIND.O);
    return;
  }
  const marked = piece.turns[turn].find((cell) => cell.marked);
  drawMark(ctx, piece.mark, ...place(marked), size, colors.bg);
}

const accent = (view, kind) => view.colors.accents[PIECES[kind].accent - 1];

// ---- Board --------------------------------------------------------------------

function drawBoard(state, view) {
  const { ctx, layout: at, colors, still } = view;
  const { cell, board } = at;
  const { inset, line, radius } = edges(at);
  const rowTop = (row) => board.y + (VISIBLE_ROWS - 1 - row) * cell;

  ctx.strokeStyle = colors.line;
  ctx.lineWidth = 2;
  ctx.strokeRect(board.x - 1, board.y - 1, board.w + 2, board.h + 2);
  ctx.fillStyle = colors.line;
  const dot = Math.max(1, Math.round(at.dpr)) / at.dpr;
  for (let row = 1; row < VISIBLE_ROWS; row++) {
    for (let x = 1; x < COLUMNS; x++) ctx.fillRect(board.x + x * cell - dot / 2, board.y + row * cell - dot / 2, dot, dot);
  }

  const vanishing = state.clearing?.rows ?? [];
  for (let row = 0; row <= Math.min(VISIBLE_ROWS, ROWS - 1); row++) {
    if (vanishing.includes(row)) continue;
    for (let x = 0; x < COLUMNS; x++) {
      const value = state.board[row * COLUMNS + x];
      if (!value) continue;
      const kind = kindOf(value);
      const left = board.x + x * cell;
      const top = rowTop(row);
      const links = row === VISIBLE_ROWS ? linksOf(value) & ~LINK.up : linksOf(value); // nothing is drawn above
      ctx.fillStyle = kind === JUNK ? colors.ink : accent(view, kind);
      block(ctx, left, top, cell, links, inset, radius, kind === KIND.O);
      if (kind === JUNK) {
        ctx.fillStyle = colors.bg;
        block(ctx, left, top, cell, links, inset + line, radius / 2, false);
      } else if (isMarked(value)) drawMark(ctx, PIECES[kind].mark, left, top, cell, colors.bg);
    }
  }

  if (state.clearing) {
    const shown = still ? 1 : state.clearing.ticks / CLEAR_TICKS;
    ctx.fillStyle = colors.ink;
    for (const row of vanishing) {
      ctx.fillRect(board.x + (board.w * (1 - shown)) / 2, rowTop(row) + cell * 0.3, board.w * shown, cell * 0.4);
    }
  }

  const piece = state.active;
  if (!piece) return;
  const boxTop = (y) => rowTop(y + PIECES[piece.kind].size - 1);
  const drop = dropDistance(state);
  if (drop) drawPiece(view, piece.kind, piece.turn, board.x + piece.x * cell, boxTop(piece.y - drop), cell, colors.muted, line);
  drawPiece(view, piece.kind, piece.turn, board.x + piece.x * cell, boxTop(piece.y), cell, accent(view, piece.kind));
}

/** Junk on its way, from the bottom up. It fills in and widens as its time comes. */
function drawMeter(state, view) {
  const { ctx, layout: at, colors, still } = view;
  const unit = at.board.h / VISIBLE_ROWS;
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
      if (stage <= 0) ctx.strokeRect(x + 0.75, y + 2, w - 1.5, unit - 4);
      else ctx.fillRect(x, y + 1, w, unit - 2);
    }
  }
}

// ---- Beside and above the board -----------------------------------------------

function text(ctx, value, x, y, size, color, { weight = 600, align = "left", width } = {}) {
  ctx.font = `${weight} ${size}px system-ui, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(value, x, y, width);
}

/** A piece centred in a box, without the empty part of its own box. */
function drawSmall(view, kind, box, size, color) {
  const cells = PIECES[kind].turns[0];
  const xs = cells.map((c) => c.x);
  const ys = cells.map((c) => c.y);
  const w = Math.max(...xs) - Math.min(...xs) + 1;
  const h = Math.max(...ys) - Math.min(...ys) + 1;
  const snap = (v) => Math.round(v * view.layout.dpr) / view.layout.dpr; // off the pixel grid, cells would show seams
  const x = snap(box.x + (box.w - w * size) / 2) - Math.min(...xs) * size;
  const y = snap(box.y + (box.h - h * size) / 2) - (PIECES[kind].size - 1 - Math.max(...ys)) * size;
  drawPiece(view, kind, 0, x, y, size, color);
}

function drawSide(state, view) {
  const { ctx, layout: at, colors } = view;
  const { side } = at;
  const size = Math.floor(Math.min(side.w / 4.4, at.cell * 0.72) * at.dpr) / at.dpr;
  const slot = size * 2.6;
  let y = side.y;
  const label = (value) => {
    text(ctx, value, side.x, y + LABEL / 2, 12, colors.muted);
    y += LABEL;
  };

  label("Hold");
  if (state.held) drawSmall(view, state.held, { x: side.x, y, w: side.w, h: slot }, size, state.holdUsed ? colors.muted : accent(view, state.held));
  y += slot;

  const stats = isSolo(state)
    ? [["Level", speedOf(state).level], ["Rows", state.rows], ["Score", state.score]]
    : [["Level", speedOf(state).level], ["Sent", state.sent]];
  const statHeight = Math.min(38, side.h * 0.1);
  const bottom = side.y + side.h - (at.aim ? at.aim.h + PAD : 0) - stats.length * statHeight;
  label("Next");
  const count = Math.max(1, Math.min(PREVIEW, Math.floor((bottom - y) / slot)));
  for (let i = 0; i < count; i++) {
    drawSmall(view, state.next[i], { x: side.x, y, w: side.w, h: slot }, size, accent(view, state.next[i]));
    y += slot;
  }

  stats.forEach(([name, value], i) => {
    const top = bottom + i * statHeight;
    text(ctx, name, side.x, top + statHeight * 0.28, Math.min(12, statHeight * 0.4), colors.muted);
    text(ctx, String(value), side.x, top + statHeight * 0.7, Math.min(18, statHeight * 0.5), colors.ink, { weight: 700, width: side.w });
  });

  if (at.aim) {
    const { x, y: top, w, h } = at.aim;
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, top + 1, w - 2, h - 2);
    text(ctx, "Aim", x + w / 2, top + 14, 11, colors.muted, { align: "center" });
    const name = AIMS.find(([id]) => id === shownAim(state))?.[1] ?? `Player ${state.aim + 1}`;
    text(ctx, name, x + w / 2, top + 32, 13, colors.ink, { align: "center", width: w - 6 });
  }
}

function drawCard(state, view, { player, x, y, w, h }) {
  const { ctx, colors } = view;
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
  const stack = bar.h * danger(peer.height);
  const coming = Math.min(bar.h - stack, (bar.h * Math.min(MAX_PENDING, peer.pending)) / VISIBLE_ROWS);
  ctx.fillStyle = colors.line;
  ctx.fillRect(bar.x, bar.y + bar.h, bar.w, 1.5);
  ctx.fillStyle = peer.height > 14 ? colors.accents[2] : colors.ink;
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

/** What the last clear did, in words. */
export function describeClear({ rows, spin, combo, backToBack, perfect, sent, cancelled }) {
  const lines = [];
  const size = ["", "Single", "Double", "Triple", "Quad"][rows];
  if (spin !== "none") lines.push([spin === "mini" ? "Small spin" : "Spin", size.toLowerCase()].filter(Boolean).join(" "));
  else if (rows === 4) lines.push(size);
  if (backToBack) lines.push("Back to back");
  if (combo > 0) lines.push(`Combo ${combo}`);
  if (perfect) lines.push("Clean board");
  if (cancelled) lines.push(`Blocked ${cancelled}`);
  if (sent) lines.push(`Sent ${sent}`);
  return lines;
}

function drawNotice(state, view) {
  const { ctx, layout: at, colors } = view;
  const { notice } = state;
  if (!notice || state.tick - notice.tick > NOTICE_TICKS) return;
  const size = Math.max(12, at.cell * 0.8);
  describeClear(notice).forEach((line, i) => {
    const x = at.board.x + at.board.w / 2;
    const y = at.board.y + at.cell * 4 + i * size * 1.5;
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    const w = Math.min(at.board.w, ctx.measureText(line).width + size);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(x - w / 2, y - size * 0.75, w, size * 1.5);
    text(ctx, line, x, y, size, colors.ink, { weight: 700, align: "center", width: w - size / 2 });
  });
}
