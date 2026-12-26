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
  late: ['--accent-3', (g) => { g.rect(-1.5, -6, 3, 7); g.rect(-1.5, 3, 3, 3); g.fill(); }],
};

/** @returns {{push(message: object, self: number|null): void, clear(): void}} */
export function createSlotView(canvas) {
  let entries = [];

  function draw() {
    const rows = [...new Set(entries.map((e) => e.player).filter((p) => p !== null))].sort();
    const width = canvas.clientWidth;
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
    g.lineWidth = 2;
    rows.forEach((player, row) => {
      g.fillStyle = colour('--muted');
      g.fillText(String(player + 1), 2, (row + 0.5) * ROW);
      g.fillStyle = colour('--line');
      g.fillRect(LABEL_WIDTH, (row + 1) * ROW - 1, width - LABEL_WIDTH, 1);
    });
    const step = (width - LABEL_WIDTH) / COLUMNS;
    entries.forEach(({ player, mark }, column) => {
      if (mark === null || player === null) return;
      const [name, shape] = MARKS[mark];
      g.save();
      g.translate(LABEL_WIDTH + (column + 0.5) * step, (rows.indexOf(player) + 0.5) * ROW);
      g.fillStyle = g.strokeStyle = colour(name);
      g.beginPath();
      shape(g);
      g.restore();
    });
  }

  return {
    push(message, self) {
      entries.push({ player: message.player, mark: slotMark(message, self) });
      if (entries.length > COLUMNS) entries.shift();
      draw();
    },
    clear() {
      entries = [];
    },
  };
}
