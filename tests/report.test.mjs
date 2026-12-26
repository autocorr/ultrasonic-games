// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALPHABET, ReportError, crc10, decodeReport, encodeReport } from "../site/src/diag/report.js";

const SAMPLES = {
  ENV: {
    os: "android", engine: "gecko", version: 140, https: true, mic: true, worklet: true, offline: true,
    audioSession: false, setSinkId: false, wakeLock: true, installed: false, ecOff: true, nsOff: true,
    contextRate: 48000, micRate: 48000, baseLatencyMs: 10, outputLatencyMs: 40,
  },
  LOOP: {
    path: 0, levelDb: -18, snrDb: [45, 42, 39, 36, 33, 27, 21, 15, null], delayMs: 180, delayVarMs: 2,
    noiseFloorDbfs: -84, clipped: false,
  },
  LINK: {
    profile: "R", testBand: true, startMissed: true, path: 1, senderPath: 0, levelDb: -12, lost: 40, rawBerPct: 3, snrMedianDb: 24, snrP10Db: 18,
    delaySpreadMs: 6, freqOffsetHz: 15,
  },
  NET: {
    profile: "N", testBand: false, slot: 0, players: 3, lossPct: [null, 0, 8, null, null, null],
    txErrorMs: 2, latencyMedianMs: 800, latencyP95Ms: 1400, recalibrations: 1, underruns: 0,
  },
};

// Produced by a separate long-division implementation, not by the encoder under test.
const GOLDEN = {
  ENV: "1A23-4CFT-1114-21",
  LOOP: "2A06-FEDC-B975-Z92N-0GP",
  LINK: "3CS1-4183-HE33-84",
  NET: "4A00-3Z02-ZZZ2-8E10-FF",
};

const fails = (code, pattern) =>
  assert.throws(() => decodeReport(code), (e) => e instanceof ReportError && (!pattern || pattern.test(e.message)));

test("golden codes encode and decode", () => {
  for (const [name, values] of Object.entries(SAMPLES)) {
    assert.equal(encodeReport(name, values), GOLDEN[name]);
    const report = decodeReport(GOLDEN[name]);
    assert.equal(report.test, name);
    assert.equal(report.version, name === "LINK" ? "C" : "A");
    assert.deepEqual(report.values, values);
  }
});

test("test numbers work in place of names", () => {
  assert.equal(encodeReport(2, SAMPLES.LOOP), GOLDEN.LOOP);
});

test("CRC agrees with bitwise long division by x^10 + 0x233", () => {
  const division = (symbols) => {
    const bits = [...symbols.map((s) => s.toString(2).padStart(5, "0")).join("") + "0".repeat(10)].map(Number);
    const poly = [..."11000110011"].map(Number);
    for (let i = 0; i + poly.length <= bits.length; i++) {
      if (bits[i]) poly.forEach((p, j) => (bits[i + j] ^= p));
    }
    return parseInt(bits.slice(-10).join(""), 2);
  };
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) % 32;
  for (let i = 0; i < 500; i++) {
    const symbols = Array.from({ length: 1 + (i % 30) }, random);
    assert.equal(crc10(symbols), division(symbols));
  }
});

test("every single-character substitution is rejected", () => {
  for (const code of Object.values(GOLDEN)) {
    const clean = code.replaceAll("-", "");
    for (let i = 0; i < clean.length; i++) {
      for (const c of ALPHABET) {
        if (c !== clean[i]) fails(clean.slice(0, i) + c + clean.slice(i + 1));
      }
    }
  }
});

test("every adjacent swap is rejected", () => {
  for (const code of Object.values(GOLDEN)) {
    const c = code.replaceAll("-", "");
    for (let i = 0; i + 1 < c.length; i++) {
      if (c[i] !== c[i + 1]) fails(c.slice(0, i) + c[i + 1] + c[i] + c.slice(i + 2));
    }
  }
});

test("a missing or extra character is rejected with the expected length", () => {
  for (const code of Object.values(GOLDEN)) {
    const c = code.replaceAll("-", "");
    fails(c.slice(0, -1), /wrong length/);
    fails(`${c}0`, /wrong length/);
    for (let i = 0; i < c.length; i++) fails(c.slice(0, i) + c.slice(i + 1));
  }
});

test("messy transcription is accepted", () => {
  const messy = ["2a06 fedc b975 z92n 0gp", "  2AO6FEDCB975Z92NOGP\n", "2A06–FEDC—B975_Z92N - 0GP"];
  for (const code of messy) assert.equal(decodeReport(code).code, GOLDEN.LOOP);
  assert.equal(decodeReport("iaz3-4cft-lIl4-21".replace("z", "2")).code, GOLDEN.ENV);
});

test("useful reasons for bad input", () => {
  fails("", /empty/);
  fails("2AU0", /bad character "U" at position 3/);
  fails("2A06-FEDC-B975-Z92N-0G?", /bad character "\?"/);
  fails("2A", /wrong length/);
  fails("9A00-0000", /check failed/);
  // Valid check characters on an unknown test, version and enumeration value.
  const sealed = (body) => {
    const s = [...body].map((c) => ALPHABET.indexOf(c));
    const crc = crc10(s);
    return body + ALPHABET[crc >> 5] + ALPHABET[crc & 31];
  };
  fails(sealed("9A000"), /unknown test/);
  fails(sealed("2B000000000000"), /unknown report version "B"/);
  fails(sealed("1A7300000000"), /impossible value .* Operating system/);
  fails(sealed("2A900000000000000"), /impossible value .* Audio path/);
  fails(sealed("2A0B0000000000000"), /impossible value .* Transmit level/);
});

test("nothing measured is all Z and decodes to null", () => {
  for (const name of Object.keys(SAMPLES)) {
    const code = encodeReport(name, {});
    for (const { key, value } of decodeReport(code).fields) {
      // Feature flags have no "not measured" form; see encodeReport.
      if (typeof value === "boolean") assert.equal(value, false, key);
      else assert.equal(value, null, key);
    }
  }
  assert.match(encodeReport("LOOP", { snrDb: null, delayMs: NaN, path: 0 }), /^2A0Z-ZZZZ-ZZZZ-ZZZZ-Z/);
});

test("all five features present reads as Z and decodes as true", () => {
  const all = { https: true, mic: true, worklet: true, offline: true, audioSession: true };
  const code = encodeReport("ENV", all);
  assert.equal(code.replaceAll("-", "")[6], "Z");
  for (const key of Object.keys(all)) assert.equal(decodeReport(code).values[key], true);
});

test("numbers survive the round trip within half a step", () => {
  const cases = [
    ["ENV", "baseLatencyMs", 10, 300], ["ENV", "outputLatencyMs", 10, 300],
    ["LOOP", "delayMs", 20, 600], ["LOOP", "delayVarMs", 1, 30], ["LOOP", "noiseFloorDbfs", 4, -120],
    ["LINK", "rawBerPct", 1, 30],
    ["LINK", "delaySpreadMs", 2, 60], ["LINK", "freqOffsetHz", 5, 150],
    ["NET", "txErrorMs", 1, 30], ["NET", "latencyMedianMs", 100, 3000], ["NET", "latencyP95Ms", 100, 3000],
  ];
  for (const [name, key, step, end] of cases) {
    for (let i = 0; i <= 200; i++) {
      const x = (end * i) / 200;
      const got = decodeReport(encodeReport(name, { [key]: x })).values[key];
      assert.ok(Math.abs(got - x) <= step / 2 + 1e-9, `${key}: ${x} -> ${got}`);
    }
  }
  for (let x = 0; x <= 90; x += 0.7) {
    const got = decodeReport(encodeReport("NET", { lossPct: Array(6).fill(x) })).values.lossPct;
    for (const g of got) assert.ok(Math.abs(g - x) <= 2 + 1e-9);
  }
});

test("a decoded SNR never overstates the signal", () => {
  const loop = (x) => decodeReport(encodeReport("LOOP", { snrDb: Array(9).fill(x) })).values.snrDb;
  const link = (key, x) => decodeReport(encodeReport("LINK", { [key]: x })).values[key];
  for (let x = 0; x <= 60; x += 0.7) {
    for (const g of loop(x)) assert.ok(g <= x && x - g < 3, `${x} -> ${g}`);
    for (const key of ["snrMedianDb", "snrP10Db"]) {
      const g = link(key, x);
      assert.ok(g <= x && (x - g < 2 || g === 50), `${key}: ${x} -> ${g}`);
    }
  }
  assert.equal(loop(11.99)[0], 9); // just misses the 12 dB pass mark, and must read that way
  assert.equal(loop(12)[0], 12);
});

test("values beyond the range are limited and marked", () => {
  const field = (name, values, key) =>
    decodeReport(encodeReport(name, values)).fields.find((f) => f.key === key);
  assert.deepEqual(pick(field("LOOP", { delayMs: 900 }, "delayMs")), [600, "atLeast"]);
  assert.deepEqual(pick(field("LOOP", { delayMs: Infinity }, "delayMs")), [600, "atLeast"]);
  assert.deepEqual(pick(field("LOOP", { snrDb: Array(9).fill(-7) }, "snrDb[0]")), [0, "atMost"]);
  assert.deepEqual(pick(field("LOOP", { noiseFloorDbfs: -Infinity }, "noiseFloorDbfs")), [-120, "atMost"]);
  assert.deepEqual(pick(field("LOOP", { noiseFloorDbfs: 3 }, "noiseFloorDbfs")), [0, "atLeast"]);
  assert.deepEqual(pick(field("NET", { underruns: 500 }, "underruns")), [30, "atLeast"]);
  assert.equal(field("LINK", { freqOffsetHz: -40 }, "freqOffsetHz").value, 40);
});
const pick = (f) => [f.value, f.bound];

test("LINK codes of the first format still decode, with SNRs that start at 0 dB", () => {
  const { version, values, fields } = decodeReport("3A91-4183-C933-A0");
  const { startMissed, ...rest } = SAMPLES.LINK;
  assert.equal(version, "A");
  assert.deepEqual(values, rest);
  assert.ok(!fields.some((f) => f.key === "startMissed"));
  assert.equal(encodeReport("LINK", { profile: "N", snrMedianDb: -3 }).slice(0, 2), "3C");
  assert.equal(decodeReport(encodeReport("LINK", { snrMedianDb: -3 })).values.snrMedianDb, -4);
  assert.equal(decodeReport(encodeReport("LINK", { snrMedianDb: -20 })).fields.find((f) => f.key === "snrMedianDb").bound, "atMost");
});

test("LINK codes of the second format still decode", () => {
  const { version, values } = decodeReport("3B10-6005-8720-AW");
  assert.equal(version, "B");
  assert.deepEqual([values.profile, values.levelDb, values.lost, values.snrMedianDb], ["R", -18, 0, 6]);
});

test("LINK carries the audio paths of both devices", () => {
  for (let path = 0; path < 4; path++) {
    for (let senderPath = 0; senderPath < 4; senderPath++) {
      const code = encodeReport("LINK", { path, senderPath });
      assert.equal(code[3], ALPHABET[path + 4 * senderPath]);
      const { values } = decodeReport(code);
      assert.deepEqual([values.path, values.senderPath], [path, senderPath]);
    }
  }
  assert.equal(decodeReport(encodeReport("LINK", {})).values.senderPath, null);
});

test("two-character and enumerated fields at their limits", () => {
  const read = (name, values) => decodeReport(encodeReport(name, values)).values;
  for (const version of [0, 31, 32, 1022]) assert.equal(read("ENV", { version }).version, version);
  for (const lost of [0, 63, 64]) assert.equal(read("LINK", { lost }).lost, lost);
  for (const contextRate of [48000, 44100, 16000, 24000, 96000]) {
    assert.equal(read("ENV", { contextRate }).contextRate, contextRate);
  }
  assert.equal(read("ENV", { contextRate: 22050 }).contextRate, "other");
  for (const profile of ["N", "R", "W", "E"]) {
    for (const testBand of [false, true]) {
      const got = read("NET", { profile, testBand });
      assert.deepEqual([got.profile, got.testBand], [profile, testBand]);
    }
  }
  assert.equal(read("LOOP", { clipped: 12 }).clipped, true);
  for (let levelDb = 0; levelDb >= -30; levelDb -= 3) {
    for (const name of ["LOOP", "LINK"]) assert.equal(read(name, { levelDb }).levelDb, levelDb);
  }
});

test("the encoder refuses values that would decode to something else", () => {
  const bad = [
    ["NOPE", {}], ["ENV", { version: 1023 }], ["ENV", { version: 17.5 }], ["ENV", { os: "beos" }],
    ["LINK", { lost: 65 }], ["LINK", { path: 4, senderPath: 0 }], ["LINK", { path: 1 }], ["LINK", { path: 1, senderPath: 4 }], ["LINK", { profile: "Q" }],
    ["LOOP", { snrDb: [1, 2, 3] }], ["LOOP", { delayMs: "180" }], ["LOOP", { levelDb: 3 }], ["LINK", { levelDb: -33 }],
    ["LOOP", { level: -18 }], ["ENV", { snrDb: null }], ["NET", { testband: true }], ["NET", { slot: 6 }],
  ];
  for (const [name, values] of bad) assert.throws(() => encodeReport(name, values), ReportError);
});
