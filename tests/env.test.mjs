// SPDX-License-Identifier: GPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { collectEnv } from "../site/src/diag/env.js";
import { decodeReport, encodeReport } from "../site/src/diag/report.js";

const WEBKIT = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
const UA = [
  ["Firefox Android", "Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0", 5,
    "android", "gecko", 146],
  ["Chrome Android", "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/141.0.0.0 Mobile Safari/537.36", 5, "android", "chromium", 141],
  ["old iPhone Safari", `Mozilla/5.0 (iPhone; CPU iPhone OS 12_5_7 like Mac OS X) ${WEBKIT} ` +
    "Version/12.1.2 Mobile/15E148 Safari/604.1", 5, "ios", "webkit", 12],
  ["new iPhone Safari", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) ${WEBKIT} ` +
    "Version/26.0 Mobile/15E148 Safari/604.1", 5, "ios", "webkit", 26],
  ["iPad desktop mode", `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT} ` +
    "Version/17.4 Safari/605.1.15", 5, "ios", "webkit", 17],
  ["a real Mac", `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT} Version/17.4 Safari/605.1.15`, 0,
    "desktop", "webkit", 17],
  ["iOS Firefox", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) ${WEBKIT} ` +
    "FxiOS/145.0 Mobile/15E148 Safari/605.1.15", 5, "ios", "webkit", 145],
  ["iOS Chrome", `Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) ${WEBKIT} ` +
    "CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1", 5, "ios", "webkit", 126],
  ["old home-screen app", `Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) ${WEBKIT} Mobile/15E148`, 5,
    "ios", "webkit", 16],
  ["new home-screen app", `Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) ${WEBKIT} Mobile/15E148`, 5,
    "ios", "webkit", null],
  ["Linux Firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", 0,
    "desktop", "gecko", 140],
  ["empty", "", 0, "other", "other", null],
];

test("OS, engine and version from real user-agent strings", () => {
  for (const [name, userAgent, maxTouchPoints, os, engine, version] of UA) {
    const got = collectEnv({ nav: { userAgent, maxTouchPoints }, win: {} });
    assert.deepEqual([got.os, got.engine, got.version], [os, engine, version], name);
  }
});

const nav = {
  userAgent: UA[0][1], maxTouchPoints: 5, mediaDevices: { getUserMedia() {} }, wakeLock: {},
};
const win = {
  isSecureContext: true, AudioWorkletNode: function () {}, HTMLMediaElement: function () {},
  matchMedia: () => ({ matches: false }),
};

test("features, session settings and offline state, encodable as they are", () => {
  const session = {
    sampleRate: 48000, baseLatencyMs: 10, outputLatencyMs: null,
    trackSettings: { sampleRate: 48000, echoCancellation: false, noiseSuppression: true },
  };
  const got = collectEnv({ nav, win, session, offline: "ready" });
  assert.deepEqual(got, {
    os: "android", engine: "gecko", version: 146, https: true, mic: true, worklet: true, offline: true,
    audioSession: false, setSinkId: false, wakeLock: true, installed: false, ecOff: true, nsOff: false,
    contextRate: 48000, micRate: 48000, baseLatencyMs: 10, outputLatencyMs: null,
  });
  assert.deepEqual(decodeReport(encodeReport("ENV", got)).values, got);
});

test("without a session, session values are not measured", () => {
  const got = collectEnv({ nav, win, session: null, offline: "incomplete" });
  for (const key of ["ecOff", "nsOff", "contextRate", "micRate", "baseLatencyMs", "outputLatencyMs"]) {
    assert.equal(got[key], null, key);
  }
  assert.equal(got.offline, false);
});

test("installed, optional APIs and insecure pages", () => {
  const Media = function () {};
  Media.prototype.setSinkId = () => {};
  const got = collectEnv({
    nav: { userAgent: UA[3][1], standalone: true, audioSession: { type: "auto" } },
    win: { location: { protocol: "http:" }, HTMLMediaElement: Media },
  });
  assert.equal(got.installed, true);
  assert.equal(got.audioSession, true);
  assert.equal(got.setSinkId, true);
  assert.equal(got.https, false);
  assert.equal(got.mic, false);
  assert.equal(got.worklet, false);
  const standalone = { matchMedia: (q) => ({ matches: q === "(display-mode: standalone)" }) };
  assert.equal(collectEnv({ nav, win: standalone }).installed, true);
});
