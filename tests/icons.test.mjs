// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { ICONS, encodePng } from "../tools/build-icons.mjs";

// Compared after decompression: another zlib may compress the same pixels differently.
const content = (png) => [png.subarray(0, 33).toString("hex"),
  inflateSync(png.subarray(41, 41 + png.readUInt32BE(33))).toString("base64")];

test("the PNG icons are what the tool draws", async () => {
  for (const [name, size] of ICONS) {
    const file = await readFile(new URL(`../site/${name}`, import.meta.url));
    assert.ok(content(file).every((part, i) => part === content(encodePng(size))[i]), `${name}: run node tools/build-icons.mjs`);
  }
});

test("the PNG icons use the colours and coordinates of icon.svg", async () => {
  const svg = await readFile(new URL("../site/icon.svg", import.meta.url), "utf8");
  const tool = await readFile(new URL("../tools/build-icons.mjs", import.meta.url), "utf8");
  for (const colour of svg.match(/#[0-9a-f]{6}/g)) assert.ok(tool.includes(colour), colour);
  assert.match(svg, /M136 256H216V336H296V416H136Z/);
  assert.match(svg, /M256 190A66 66 0 0 1 322 256/);
  assert.match(svg, /M256 132A124 124 0 0 1 380 256/);
  assert.match(svg, /circle cx="256" cy="256" r="22"/);
});
