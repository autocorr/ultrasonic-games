// SPDX-License-Identifier: GPL-3.0-or-later
// Turns touches and keys into one input per tick for Quads (architecture section 8.5). No DOM: events and their times are passed in.

const TAP_MS = 300;
const START_PX = 10; // less movement than this is a tap
const FLICK_SPEED = 0.5; // px per ms
const FLICK_PX = 30;
const FLICK_WINDOW_MS = 80;
const REST_MS = 50; // no movement for this long means the finger was still
const SOFT_AFTER_MS = 160; // a flick is over by then
const REPEAT_AFTER_TICKS = 10;
const REPEAT_TICKS = 2;

const KEYS = {
  ArrowLeft: "left", ArrowRight: "right", ArrowDown: "soft",
  ArrowUp: "clockwise", KeyX: "clockwise", KeyZ: "back", Space: "drop",
  ShiftLeft: "hold", ShiftRight: "hold", KeyC: "hold",
};

export class Controls {
  #touches = new Map();
  #held = new Map(); // key code -> ticks held
  #once = {};
  #cell;
  #width;
  #pieces = 0;

  /** Sizes in CSS pixels: dragging by one cell moves one column, and the middle divides the two ways to turn. */
  resize({ cell }, width) {
    this.#cell = Math.max(16, cell);
    this.#width = width;
  }

  constructor({ cell = 26, width = 360 } = {}) {
    this.resize({ cell }, width);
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
    this.#touches.set(id, { x0: x, y0: y, x, y, time, axis: null, anchorX: x, anchorY: y, since: time, far: false, spent: false, trail: [{ x, y, time }] });
  }

  move(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return;
    Object.assign(touch, { x, y });
    touch.trail.push({ x, y, time });
    while (touch.trail.length > 1 && time - touch.trail[1].time >= FLICK_WINDOW_MS) touch.trail.shift();

    if (!touch.axis && [...this.#touches.values()].some((other) => other !== touch && other.axis)) {
      // One finger at a time drags; another may still tap.
      touch.far ||= Math.hypot(x - touch.x0, y - touch.y0) >= START_PX;
      Object.assign(touch, { anchorX: x, anchorY: y });
      return;
    }
    const dx = x - touch.anchorX;
    const dy = y - touch.anchorY;
    if (!touch.axis) {
      if (Math.hypot(dx, dy) < START_PX) return;
      touch.far = true;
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
    touch.spent = false; // moving the new piece makes it this gesture's own
    this.add({ shift: steps });
  }

  /** @returns {{x: number, y: number}|null} the place, if it was a tap; the caller decides what it means */
  up(id, x, y, time) {
    const touch = this.#touches.get(id);
    if (!touch) return null;
    this.move(id, x, y, time);
    this.#touches.delete(id);
    if (!touch.far) return time - touch.time <= TAP_MS ? { x: touch.x0, y: touch.y0 } : null;
    if (!touch.axis || touch.spent) return null;
    const [from, next] = touch.trail;
    // A finger that rested before the flick counts from the start of the window, not of the rest.
    const start = next && next.time - from.time > REST_MS ? Math.max(from.time, time - FLICK_WINDOW_MS) : from.time;
    const dx = x - from.x;
    const dy = y - from.y;
    const speed = Math.abs(dy) / Math.max(1, time - start);
    if (speed >= FLICK_SPEED && Math.abs(dy) >= FLICK_PX && Math.abs(dy) > 1.5 * Math.abs(dx)) this.add(dy > 0 ? { drop: true } : { hold: true });
    return null;
  }

  cancel(id) {
    this.#touches.delete(id);
  }

  /** A tap on no control turns the piece: left half back, right half clockwise. */
  tapped(x) {
    this.add({ rotate: x < this.#width / 2 ? -1 : 1 });
  }

  // ---- Keys ----

  uses(code) {
    return code in KEYS;
  }

  keyDown(code) {
    const action = KEYS[code];
    if (!action || this.#held.has(code)) return;
    if (action === "left" || action === "right") {
      for (const other of this.#held.keys()) if (KEYS[other] === "left" || KEYS[other] === "right") this.#held.delete(other); // the newer key wins
      this.add({ shift: action === "left" ? -1 : 1 });
    } else if (action === "clockwise") this.add({ rotate: 1 });
    else if (action === "back") this.add({ rotate: -1 });
    else if (action !== "soft") this.add({ [action]: true });
    this.#held.set(code, 0);
  }

  keyUp(code) {
    this.#held.delete(code);
  }

  // ---- Each tick ----

  /** Forgets everything held, as when the page loses focus. */
  release() {
    this.#touches.clear();
    this.#held.clear();
    this.#once = {};
  }

  /** Called after every tick. */
  follow(state, time) {
    if (state.pieces === this.#pieces) return;
    this.#pieces = state.pieces;
    this.newPiece(time);
  }

  /** A gesture that began on the last piece must not pull, drop or hold this one. */
  newPiece(time) {
    for (const touch of this.#touches.values()) {
      Object.assign(touch, { spent: true, trail: [{ x: touch.x, y: touch.y, time }] });
      if (touch.axis === "y") Object.assign(touch, { anchorY: touch.y, since: time });
    }
  }

  /** Play starts after a countdown: fingers and keys already down count, but nothing they did before. */
  begin(time) {
    this.#once = {};
    this.newPiece(time);
    for (const touch of this.#touches.values()) Object.assign(touch, { anchorX: touch.x, anchorY: touch.y });
  }

  /** The input for this tick. */
  take(time) {
    const input = this.#once;
    this.#once = {};
    let soft = false;
    for (const [code, before] of this.#held) {
      const ticks = before + 1;
      this.#held.set(code, ticks);
      const by = { left: -1, right: 1 }[KEYS[code]];
      if (by && ticks > REPEAT_AFTER_TICKS && (ticks - REPEAT_AFTER_TICKS) % REPEAT_TICKS === 0) input.shift = (input.shift ?? 0) + by;
      soft ||= KEYS[code] === "soft";
    }
    input.soft = soft || [...this.#touches.values()].some((touch) =>
      touch.axis === "y" && time - touch.since >= SOFT_AFTER_MS && touch.y - touch.anchorY > this.#cell * 0.8);
    return input;
  }
}
