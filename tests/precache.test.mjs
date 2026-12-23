// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPrecache, isPrecacheCurrent } from "../tools/build-precache.mjs";

const TOOL = fileURLToPath(new URL("../tools/build-precache.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
const parse = (text) => {
  const self = {};
  new Function("self", text)(self);
  return self.PRECACHE;
};

async function makeSite(t) {
  const dir = await mkdtemp(join(tmpdir(), "precache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "index.html"), "<p>one</p>");
  await writeFile(join(dir, "src", "a.js"), "export {};");
  await writeFile(join(dir, "sw.js"), "// Version: none\n// worker");
  return dir;
}

test("the committed list matches the files in site/", async () => {
  assert.ok(await isPrecacheCurrent(), "run: node tools/build-precache.mjs");
});

test("lists every deployable file with its hash, except the worker and the list", async (t) => {
  const dir = await makeSite(t);
  for (const junk of [".DS_Store", "rec.wav", "debug.log", "index.html~"]) {
    await writeFile(join(dir, junk), "x");
  }
  await writeFile(join(dir, "precache.js"), "old");
  const { files } = parse((await buildPrecache(dir)).precache);
  assert.deepEqual(files.map((f) => f.url), ["index.html", "src/a.js"]);
  const hash = createHash("sha256").update("<p>one</p>").digest("base64");
  assert.equal(files[0].integrity, `sha256-${hash}`);
});

test("the version changes with any file or the worker, and only then", async (t) => {
  const dir = await makeSite(t);
  const version = async () => parse((await buildPrecache(dir)).precache).version;
  const first = await version();
  assert.equal(await version(), first);
  await writeFile(join(dir, "src", "a.js"), "export const x = 1;");
  const second = await version();
  assert.notEqual(second, first);
  await writeFile(join(dir, "sw.js"), "// Version: none\n// worker 2");
  assert.notEqual(await version(), second);
});

test("any change to the site changes sw.js itself, which is all old Safari looks at", async (t) => {
  const dir = await makeSite(t);
  const worker = () => readFile(join(dir, "sw.js"), "utf8");
  run("--root", dir);
  const first = await worker();
  assert.match(first, /^\/\/ Version: [0-9a-f]{16}\n\/\/ worker$/);
  run("--root", dir);
  assert.equal(await worker(), first, "stable when nothing changed");
  await writeFile(join(dir, "src", "a.js"), "export const x = 1;");
  run("--root", dir);
  assert.notEqual(await worker(), first);
  await writeFile(join(dir, "sw.js"), first); // a stale stamp alone must be noticed
  assert.equal(run("--check", "--root", dir).status, 1);
});

test("--check exits 1 when stale and 0 after writing", async (t) => {
  const dir = await makeSite(t);
  assert.equal(run("--check", "--root", dir).status, 1);
  assert.equal(run("--root", dir).status, 0);
  assert.equal(run("--check", "--root", dir).status, 0);
  await writeFile(join(dir, "new.css"), "body{}");
  const stale = run("--check", "--root", dir);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /stale/);
  assert.ok(!(await readFile(join(dir, "precache.js"), "utf8")).includes("new.css"), "check must not write");
});
