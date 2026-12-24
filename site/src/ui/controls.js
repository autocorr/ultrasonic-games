// SPDX-License-Identifier: GPL-3.0-or-later
// Turns touches and keys into one input per tick. No DOM: events and their times are passed in.

const TAP_MS = 300;
const START_PX = 10; // less movement than this is a tap
const FLICK_SPEED = 0.5; // px per ms
const FLICK_PX = 30;
const FLICK_WINDOW_MS = 80;
const SOFT_AFTER_MS = 160; // a flick is over by then
const REPEAT_AFTER_TICKS = 10;
const REPEAT_TICKS = 2;

const KEYS = {
  ArrowLeft: "left", ArrowRight: "right", ArrowDown: "soft",
  ArrowUp: "clockwise", KeyX: "clockwise", KeyZ: "back", Space: "drop",
  ShiftLeft: "hold", ShiftRight: "hold", KeyC: "hold",
};
export const isGameKey = (code) => code in KEYS;

export class Controls {
  #touches = new Map();
  #held = new Map(); // key action -> ticks held
  #once = {};
  #cell;
  #width;

  /** Sizes in CSS pixels: dragging by one cell moves one column, and the middle divides the two ways to turn. */
  resize({ cell, width }) {
    this.#cell = Math.max(16, cell);
    this.#width = width;
  }

  constructor(size = { cell: 26, width: 360 }) {
    this.resize(size);
  }

  /** Adds an input made elsewhere, such as a tap on a control. */
  add(input) {
    this.#once.shift = (this.#once.shift ?? 0) + (input.shift ?? 0);
    this.#once.rotate = (this.#once.rotate ?? 0) + (input.rotate ?? 0);
    if (input.drop) this.#once.drop = true;
    if (input.hold) this.#once.hold = true;
    if (input.aim !== undefined) this.#once.aim = input.aim;
  }

  // ---- Touch ----

  down(id, x, y, time) {
    this.#touches.set(id, { x0: x, y0: y, x, y, time, axis: null, anchorX: x, anchorY: y, since: time, trail: [{ x, y, time }] });
  }

  move(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return;
    Object.assign(touch, { x, y });
    touch.trail.push({ x, y, time });
    while (touch.trail.length > 2 && time - touch.trail[1].time >= FLICK_WINDOW_MS) touch.trail.shift();

    const dx = x - touch.anchorX;
    const dy = y - touch.anchorY;
    if (!touch.axis) {
      if (Math.hypot(dx, dy) < START_PX) return;
      touch.axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
      touch.since = time;
    } else if (touch.axis === "x" && Math.abs(dy) > 1.5 * this.#cell && Math.abs(dy) > 2 * Math.abs(dx)) {
      Object.assign(touch, { axis: "y", since: time });
    } else if (touch.axis === "y" && Math.abs(dx) > 1.2 * this.#cell && Math.abs(dx) > Math.abs(dy) * 0.5) {
      touch.axis = "x";
    }
    if (touch.axis !== "x") return;
    const steps = Math.trunc(dx / this.#cell);
    if (!steps) return;
    touch.anchorX += steps * this.#cell;
    touch.anchorY = y;
    this.add({ shift: steps });
  }

  /** @returns {{x: number, y: number}|null} the place, if it was a tap; the caller decides what it means */
  up(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return null;
    this.move(id, x, y, time);
    this.#touches.delete(id);
    if (!touch.axis) return time - touch.time <= TAP_MS ? { x: touch.x0, y: touch.y0 } : null;
    const from = touch.trail[0];
    const dx = x - from.x;
    const dy = y - from.y;
    const speed = Math.abs(dy) / Math.max(1, time - from.time);
    if (speed >= FLICK_SPEED && Math.abs(dy) >= FLICK_PX && Math.abs(dy) > 1.5 * Math.abs(dx)) this.add(dy > 0 ? { drop: true } : { hold: true });
    return null;
  }

  cancel(id) {
    this.#touches.delete(id);
  }

  /** The turn a tap makes: left half back, right half clockwise. */
  turnAt(x) {
    this.add({ rotate: x < this.#width / 2 ? -1 : 1 });
  }

  // ---- Keys ----

  keyDown(code) {
    const action = KEYS[code];
    if (!action || this.#held.has(action)) return;
    this.#held.set(action, 0);
    if (action === "left" || action === "right") {
      this.#held.delete(action === "left" ? "right" : "left"); // the newer key wins
      this.add({ shift: action === "left" ? -1 : 1 });
    } else if (action === "clockwise") this.add({ rotate: 1 });
    else if (action === "back") this.add({ rotate: -1 });
    else if (action !== "soft") this.add({ [action]: true });
  }

  keyUp(code) {
    this.#held.delete(KEYS[code]);
  }

  // ---- Each tick ----

  /** Forgets everything held, as when the page loses focus. */
  release() {
    this.#touches.clear();
    this.#held.clear();
    this.#once = {};
  }

  /** A finger still pulling down must not rush the next piece. */
  newPiece(time) {
    for (const touch of this.#touches.values()) if (touch.axis === "y") Object.assign(touch, { anchorY: touch.y, since: time });
  }

  /** The input for this tick. */
  take(time) {
    const input = this.#once;
    this.#once = {};
    for (const [action, by] of [["left", -1], ["right", 1]]) {
      if (!this.#held.has(action)) continue;
      const ticks = this.#held.get(action) + 1;
      this.#held.set(action, ticks);
      if (ticks > REPEAT_AFTER_TICKS && (ticks - REPEAT_AFTER_TICKS) % REPEAT_TICKS === 0) input.shift = (input.shift ?? 0) + by;
    }
    input.soft = this.#held.has("soft") || [...this.#touches.values()].some((touch) =>
      touch.axis === "y" && time - touch.since >= SOFT_AFTER_MS && touch.y - touch.anchorY > this.#cell * 0.8);
    return input;
  }
}
