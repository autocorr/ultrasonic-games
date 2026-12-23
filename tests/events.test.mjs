// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EVENT_CODES, EventLog } from "../site/src/diag/events.js";

test("the code list matches architecture section 9.2", () => {
  const doc = readFileSync(new URL("../docs/architecture.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("### 9.2"));
  const documented = [...section.matchAll(/`([SAPLG]\d\d)` \|/g)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(EVENT_CODES).sort(), documented);
  for (const { title, hint } of Object.values(EVENT_CODES)) assert.ok(title && /^[^.]+\.$/.test(hint), hint);
});

test("summary counts repeats in order of first appearance", () => {
  const log = new EventLog({ now: () => 5 });
  assert.equal(log.summary(), "");
  for (const c of ["A07", "P01", "A07", "A07"]) log.add(c);
  assert.equal(log.summary(), "A07x3 P01");
  assert.deepEqual(log.entries[1], { code: "P01", detail: undefined, time: 5 });
});

test("unknown codes throw and are not recorded", () => {
  const log = new EventLog();
  for (const c of ["Z99", "toString", "a07", undefined]) assert.throws(() => log.add(c), /unknown event code/);
  assert.equal(log.entries.length, 0);
});

test("onChange fires per event, and counts stay exact when old entries are dropped", () => {
  let calls = 0;
  const log = new EventLog({ onChange: () => calls++ });
  for (let i = 0; i < 1200; i++) log.add("A10", i);
  assert.equal(calls, 1200);
  assert.equal(log.entries.length, 500);
  assert.equal(log.entries.at(-1).detail, 1199);
  assert.equal(log.summary(), "A10x1200");
});
