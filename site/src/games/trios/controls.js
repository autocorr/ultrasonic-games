// SPDX-License-Identifier: GPL-3.0-or-later
// Turns touches and keys into one input per tick for Trios (architecture section 8.4). No DOM: events and their times are passed in.

const TAP_MS = 450;
const SWIPE_PX = 10; // a shorter movement to the side is a tap
const FIRST_CELLS = 0.35; // share of a cell to move for the first swap, so it answers quickly
const NEXT_CELLS = 0.6; // and for the next ones; over a half, so a shaky finger does not swap back and forth
const SLANT = 0.7; // a slanting swipe is sideways when it goes this much as far across as up or down
const RAISE_CELLS = 0.6; // an upward swipe this long raises the stack
const RAISE_AGAIN_MS = 400; // one swipe raises one row, unless the finger stays
const FINGERS = 4;
const REPEAT_AFTER_TICKS = 12;
const REPEAT_TICKS = 4;

const KEYS = {
  ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down",
  Space: "swap", KeyX: "swap", KeyZ: "swap", ShiftLeft: "raise", ShiftRight: "raise", KeyC: "raise",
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
    const { board, cell, raise } = this.#layout;
    const on = (box, slack = 0) => box && x >= box.x - slack && x < box.x + box.w + slack && y >= box.y && y < box.y + box.h + slack;
    const touch = { x0: x, y0: y, time, on: on(raise) ? "raise" : on(board, 6) ? "board" : null, axis: null, since: 0, lead: 0, column: 0, far: false };
    if (touch.on === "raise") this.#once.raise = true;
    if (touch.on === "board") {
      // Each touch takes the next free number, so one that follows quickly does not end the last swap.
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
    const { cell } = this.#layout;
    const dx = x - touch.x0;
    const dy = y - touch.y0;
    touch.far ||= Math.hypot(dx, dy) >= SWIPE_PX;
    if (touch.on !== "board") return;
    if (!touch.axis) {
      if (Math.abs(dx) >= FIRST_CELLS * cell && Math.abs(dx) >= SLANT * Math.abs(dy)) {
        touch.axis = "x";
        touch.lead = Math.sign(dx) * (NEXT_CELLS - FIRST_CELLS);
      } else if (-dy >= RAISE_CELLS * cell && Math.abs(dx) < SLANT * -dy) {
        touch.axis = "y";
        touch.since = time;
        this.#moves.push({ finger: touch.finger, lift: true });
        this.#once.raise = true; // even a quick flick raises one row
      }
    }
    if (touch.axis !== "x") return;
    const columns = dx / cell + touch.lead;
    if (Math.abs(columns - touch.column) < NEXT_CELLS - 1e-9) return;
    touch.column = Math.round(columns);
    this.#moves.push({ finger: touch.finger, to: Math.floor(touch.place.x) + touch.column });
  }

  /** @returns {{x: number, y: number}|null} the place, if it was a tap outside the board; the caller decides what it means */
  up(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return null;
    this.move(id, x, y, time);
    this.#touches.delete(id);
    const { finger } = touch;
    if (touch.on === "board" && touch.axis !== "y") {
      const { x: column } = touch.place;
      const dx = x - touch.x0;
      // Too short to have swapped yet, a swipe still means that way. A tap means the nearer side, even if the finger rolled a little.
      if (!touch.axis && Math.abs(dx) >= SWIPE_PX && Math.abs(dx) >= SLANT * Math.abs(y - touch.y0)) {
        this.#moves.push({ finger, to: Math.floor(column) + Math.sign(dx) }, { finger, lift: true });
      } else if (!touch.axis && Math.abs(y - touch.y0) < RAISE_CELLS * this.#layout.cell && time - touch.time <= TAP_MS) {
        this.#moves.push({ finger, by: column - Math.floor(column) < 0.5 ? -1 : 1 });
      } else this.#moves.push({ finger, lift: true });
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

  /** Play starts after a countdown: fingers already down take their blocks now. */
  begin() {
    const touches = [...this.#touches.values()].filter((touch) => touch.on === "board" && touch.axis !== "y");
    const held = [...this.#held];
    const all = [...this.#touches];
    this.release();
    this.#held = new Map(held);
    this.#touches = new Map(all);
    for (const { finger, place, column } of touches) this.#moves.push({ finger, grab: { x: place.x + column, y: place.y } });
  }

  follow() {}

  /** The input for this tick. */
  take(time) {
    const input = this.#once;
    for (const [code, before] of this.#held) {
      const ticks = before + 1;
      this.#held.set(code, ticks);
      const repeats = ticks > REPEAT_AFTER_TICKS && (ticks - REPEAT_AFTER_TICKS) % REPEAT_TICKS === 0;
      if (STEPS[KEYS[code]] && repeats) this.#point(STEPS[KEYS[code]]);
      if (KEYS[code] === "raise") input.raise = true;
    }
    if ([...this.#touches.values()].some((touch) => touch.on === "raise" || (touch.axis === "y" && time - touch.since >= RAISE_AGAIN_MS))) input.raise = true;
    if (this.#moves.length) input.moves = this.#moves;
    this.#moves = [];
    this.#once = {};
    return input;
  }
}
