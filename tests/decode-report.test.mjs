// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "../tools/decode-report.mjs";

const LOOP = "2A06-FEDC-B975-Z92N-0GP";
const ENV = "1A23-4CFT-1114-21";

async function run(args, input) {
  const out = [];
  const err = [];
  const stdin = {
    isTTY: input === undefined,
    async *[Symbol.asyncIterator]() { if (input !== undefined) yield input; },
  };
  const status = await main(args, { stdin, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { status, out: out.join("\n"), err: err.join("\n") };
}

test("readable output with units and unmeasured values", async () => {
  const { status, out } = await run([LOOP]);
  assert.equal(status, 0);
  assert.match(out, /^LOOP report, format A: 2A06-FEDC-B975-Z92N-0GP/);
  assert.match(out, /Transmit level +-18 dB/);
  assert.match(out, /SNR at 17\.5 kHz +36 dB/);
  assert.match(out, /SNR at 20 kHz +not measured/);
  assert.match(out, /Noise floor +-84 dBFS/);
  assert.match(out, /Clipped samples +no/);
});

test("several codes; any failure gives a non-zero status but the rest still decode", async () => {
  const { status, out, err } = await run([ENV, "2A06-FEDC-B975-Z92N-0GQ", LOOP]);
  assert.equal(status, 1);
  assert.match(out, /ENV report/);
  assert.match(out, /LOOP report/);
  assert.match(err, /Cannot decode "2A06.*GQ": check failed/);
  assert.match(err, /1 of 3 codes failed/);
});

test("stdin, one code per line, with comments and blanks", async () => {
  const { status, out } = await run([], `# phone 1\n\n${ENV}  # indoors\r\n2a06 fedc b975 z92n 0gp\n`);
  assert.equal(status, 0);
  assert.match(out, /ENV report/);
  assert.match(out, /LOOP report/);
});

test("a code typed with unquoted spaces is put back together", async () => {
  const { status, out } = await run(LOOP.split("-"));
  assert.equal(status, 0);
  assert.match(out, /LOOP report/);
});

test("no input is an error", async () => {
  assert.equal((await run([])).status, 2);
  assert.equal((await run([], "\n")).status, 2);
});

test("works as a command", () => {
  const cli = fileURLToPath(new URL("../tools/decode-report.mjs", import.meta.url));
  const good = spawnSync(process.execPath, [cli], { input: `${ENV}\n`, encoding: "utf8" });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Operating system +Android/);
  assert.equal(spawnSync(process.execPath, [cli, "nonsense"], { encoding: "utf8" }).status, 1);
});
