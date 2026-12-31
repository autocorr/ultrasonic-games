// SPDX-License-Identifier: GPL-3.0-or-later
// Timeline of the last slots: one column each, in the row of the device whose slot it was.

const COLUMNS = 30;
const LABEL_WIDTH = 18;
const ROW = 16;

/**
 * What happened in a slot, as far as this device knows.
 * @returns {'late'|'sent'|'heard'|'preamble'|'missed'|null} null: nothing to show
 */
export function slotMark({ player, sent, late, heard, preamble }, self) {
  if (late) return 'late';
  if (sent) return 'sent';
  if (player === null || player === self) return null;
  return heard ? 'heard' : preamble ? 'preamble' : 'missed';
}

/** Each mark has its own shape; colour only helps. Drawn around the origin, about 8 px across. */
const MARKS = {
  sent: ['--ink', (g) => { g.moveTo(0, -4); g.lineTo(4, 4); g.lineTo(-4, 4); g.fill(); }],
  heard: ['--accent-4', (g) => { g.rect(-3.5, -3.5, 7, 7); g.fill(); }],
  missed: ['--accent-3', (g) => { g.moveTo(-3.5, -3.5); g.lineTo(3.5, 3.5); g.moveTo(3.5, -3.5); g.lineTo(-3.5, 3.5); g.stroke(); }],
  preamble: ['--accent-2', (g) => { g.arc(0, 0, 3.5, 0, 2 * Math.PI); g.stroke(); }],
  unheard: ['--accent-3', (g) => { g.moveTo(0, -4); g.lineTo(4, 4); g.lineTo(-4, 4); g.closePath(); g.stroke(); }],
  late: ['--accent-3', (g) => { g.rect(-1.5, -6, 3, 7); g.rect(-1.5, 3, 3, 3); g.fill(); }],
};

/**
 * The own frame that a player speaks of who has just said that it did not hear this device. Its payload was made up a slot
 * before it was sent, so a frame in the slot just before cannot be meant.
 */
export function unheardEntry(entries) {
  const latest = entries.at(-1)?.slot ?? 0;
  return entries.findLast(({ mark, slot }) => (mark === 'sent' || mark === 'unheard') && slot < latest) ?? null;
}

/** Draws one mark in the middle of a small canvas, to explain it. */
export function drawMark(canvas, mark) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.height = Math.round(12 * dpr);
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  g.translate(6, 6);
  drawShape(g, mark, getComputedStyle(canvas));
}

function drawShape(g, mark, style) {
  const [name, shape] = MARKS[mark];
  g.fillStyle = g.strokeStyle = style.getPropertyValue(name).trim();
  g.lineWidth = 2;
  g.beginPath();
  shape(g);
}

/**
 * @param {HTMLCanvasElement} canvas nothing is drawn while it is hidden
 * @param {{thin?: boolean}} [options] thin: all devices in one row, without labels
 * @returns {{push(message: object, self: number|null): void, unheard(): void, clear(): void, draw(): void}}
 */
export function createSlotView(canvas, { thin = false } = {}) {
  let entries = [];

  function draw() {
    const width = canvas.clientWidth;
    if (!width) return;
    const rows = thin ? [] : [...new Set(entries.map((e) => e.player).filter((p) => p !== null))].sort();
    const left = thin ? 0 : LABEL_WIDTH;
    const height = Math.max(1, rows.length) * ROW;
    const dpr = window.devicePixelRatio || 1;
    canvas.style.height = `${height}px`;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    const style = getComputedStyle(canvas);
    const colour = (name) => style.getPropertyValue(name).trim();
    g.font = `12px ${style.fontFamily}`;
    g.textBaseline = 'middle';
    rows.forEach((player, row) => {
      g.fillStyle = colour('--muted');
      g.fillText(String(player + 1), 2, (row + 0.5) * ROW);
      g.fillStyle = colour('--line');
      g.fillRect(left, (row + 1) * ROW - 1, width - left, 1);
    });
    const step = (width - left) / COLUMNS;
    entries.forEach(({ player, mark }, column) => {
      if (mark === null || player === null) return;
      g.save();
      g.translate(left + (column + 0.5) * step, (Math.max(0, rows.indexOf(player)) + 0.5) * ROW);
      drawShape(g, mark, style);
      g.restore();
    });
  }

  return {
    draw,
    push(message, self) {
      entries.push({ slot: message.slot, player: message.player, mark: slotMark(message, self) });
      if (entries.length > COLUMNS) entries.shift();
      draw();
    },
    /** Someone has said that it missed the latest frame from here that it can know of. Shown with the next slot. */
    unheard() {
      const entry = unheardEntry(entries);
      if (entry) entry.mark = 'unheard';
    },
    clear() {
      entries = [];
      draw();
    },
  };
}
