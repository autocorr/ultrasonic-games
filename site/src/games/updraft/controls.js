// SPDX-License-Identifier: GPL-3.0-or-later
// Turns touches and keys into one input per tick for Updraft (architecture section 8.5). No DOM: events and their times are passed in.

const TAP_MS = 450;
const SWIPE_PX = 10; // a shorter movement is a tap
const FIRST_CELLS = 0.35; // share of a cell to move for the first row, so it answers quickly
const NEXT_CELLS = 0.6; // and for the next ones; over a half, so a shaky finger does not move back and forth
const FLICK_MS = 120; // a flick is still fast this shortly before the finger lifts
const FLICK_CELLS = 0.5; // and goes this far up in that time, or in all if it is shorter
const FINGERS = 4;
const REPEAT_AFTER_TICKS = 12;
const REPEAT_TICKS = 4;

const KEYS = {
  ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down",
  Space: "swap", KeyX: "swap", KeyZ: "swap", ShiftLeft: "hurry", ShiftRight: "hurry", KeyC: "hurry", KeyF: "shoot",
};
const STEPS = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, up: { x: 0, y: 1 }, down: { x: 0, y: -1 } };

export class Controls {
  #touches = new Map();
  #held = new Map(); // key code -> ticks held
  #moves = [];
  #once = {};
  #layout = null;
  #next = 0;

  resize(layout) {
    this.#layout = layout;
  }

  /** Adds an input made elsewhere, such as a tap on a control. */
  add(input) {
    Object.assign(this.#once, input);
  }

  // ---- Touch ----

  down(id, x, y, time) {
    const { board, cell, hurry } = this.#layout;
    const on = (box, slack = 0) => x >= box.x - slack && x < box.x + box.w + slack && y >= box.y && y < box.y + box.h + slack;
    const touch = { x0: x, y0: y, time, on: on(hurry) ? "hurry" : on(board, 6) ? "board" : null, lead: 0, rows: 0, far: false, trail: [{ y, time }] };
    if (touch.on === "hurry") this.#once.hurry = true;
    if (touch.on === "board") {
      // Each touch takes the next free number, so one that follows quickly does not end the last move.
      const used = [...this.#touches.values()].map((other) => other.finger);
      do this.#next = (this.#next + 1) % FINGERS; while (used.includes(this.#next) && used.length < FINGERS);
      touch.finger = this.#next;
      touch.place = { x: (x - board.x) / cell, y: (board.y + board.h - y) / cell };
      this.#moves.push({ finger: touch.finger, grab: touch.place });
    }
    this.#touches.set(id, touch);
  }

  move(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return;
    touch.trail.push({ y, time });
    while (touch.trail[0].time < time - FLICK_MS) touch.trail.shift();
    const up = touch.y0 - y;
    touch.far ||= Math.hypot(x - touch.x0, up) >= SWIPE_PX;
    if (touch.on !== "board") return;
    const cells = up / this.#layout.cell;
    if (!touch.lead) {
      if (Math.abs(cells) < FIRST_CELLS) return;
      touch.lead = Math.sign(cells) * (NEXT_CELLS - FIRST_CELLS);
    }
    if (Math.abs(cells + touch.lead - touch.rows) < NEXT_CELLS - 1e-9) return;
    touch.rows = Math.round(cells + touch.lead);
    this.#moves.push({ finger: touch.finger, to: touch.rows });
  }

  /** @returns {{x: number, y: number}|null} the place, if it was a tap outside the board; the caller decides what it means */
  up(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return null;
    this.move(id, x, y, time);
    this.#touches.delete(id);
    if (touch.on === "board") {
      // Too short to have moved yet, a flick still means that way.
      const up = touch.y0 - y;
      if (!touch.lead && Math.abs(up) >= SWIPE_PX) this.#moves.push({ finger: touch.finger, to: Math.sign(up) });
      const quick = Math.max(...touch.trail.map((point) => point.y)) - y;
      const flick = up >= SWIPE_PX && quick >= Math.min(FLICK_CELLS * this.#layout.cell, up);
      this.#moves.push({ finger: touch.finger, ...(flick && { flick }), lift: true });
    }
    return !touch.on && !touch.far && time - touch.time <= TAP_MS ? { x: touch.x0, y: touch.y0 } : null;
  }

  cancel(id) {
    const touch = this.#touches.get(id);
    if (touch?.on === "board") this.#moves.push({ finger: touch.finger, lift: true });
    this.#touches.delete(id);
  }

  /** A tap on no control does nothing here. */
  tapped() {}

  // ---- Keys ----

  uses(code) {
    return code in KEYS;
  }

  keyDown(code) {
    const action = KEYS[code];
    if (!action || this.#held.has(code)) return;
    if (STEPS[action]) this.#point(STEPS[action]);
    else this.#once[action] = true;
    this.#held.set(code, 0);
  }

  keyUp(code) {
    this.#held.delete(code);
  }

  #point({ x, y }) {
    const { cursor = { x: 0, y: 0 } } = this.#once;
    this.#once.cursor = { x: cursor.x + x, y: cursor.y + y };
  }

  // ---- Each tick ----

  /** Forgets everything held, as when the page loses focus. */
  release() {
    this.#touches.clear();
    this.#held.clear();
    this.#once = {};
    this.#moves = Array.from({ length: FINGERS }, (_, finger) => ({ finger, lift: true }));
  }

  /** Play starts after a countdown: fingers already down take the blocks under them now. */
  begin() {
    const held = [...this.#held];
    const all = [...this.#touches];
    this.release();
    this.#held = new Map(held);
    this.#touches = new Map(all);
    for (const touch of this.#touches.values()) {
      if (touch.on !== "board") continue;
      this.#moves.push({ finger: touch.finger, grab: { x: touch.place.x, y: touch.place.y + touch.rows } });
      // From here on, rows are counted from this place.
      touch.y0 -= touch.rows * this.#layout.cell;
      touch.place.y += touch.rows;
      touch.rows = 0;
    }
  }

  follow() {}

  /** The input for this tick. */
  take() {
    const input = this.#once;
    for (const [code, before] of this.#held) {
      const ticks = before + 1;
      this.#held.set(code, ticks);
      const repeats = ticks > REPEAT_AFTER_TICKS && (ticks - REPEAT_AFTER_TICKS) % REPEAT_TICKS === 0;
      if (STEPS[KEYS[code]] && repeats) this.#point(STEPS[KEYS[code]]);
      if (KEYS[code] === "hurry") input.hurry = true;
    }
    if ([...this.#touches.values()].some((touch) => touch.on === "hurry")) input.hurry = true;
    if (this.#moves.length) input.moves = this.#moves;
    this.#moves = [];
    this.#once = {};
    return input;
  }
}
