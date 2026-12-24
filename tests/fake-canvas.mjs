// SPDX-License-Identifier: GPL-3.0-or-later
// A canvas for tests of drawing.
import assert from "node:assert/strict";

/** Records every drawing call and refuses NaN. */
export function fakeCanvas() {
  const calls = [];
  const target = {};
  const ctx = new Proxy(target, {
    get: (_, name) => target[name] ?? ((...args) => {
      for (const a of args.flat()) if (typeof a === "number") assert.ok(Number.isFinite(a), `${String(name)}(${args})`);
      calls.push([name, ...args]);
      return { width: 50 };
    }),
    set: (_, name, value) => {
      target[name] = value;
      return true;
    },
  });
  return { ctx, calls };
}
export const colors = { bg: "#fff", ink: "#000", muted: "#555", line: "#ccc", accents: ["#1", "#2", "#3", "#4"], pieces: ["#a", "#b", "#c", "#d", "#e", "#f", "#g"] };
