// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the real pages in headless Firefox:  node tools/smoke.mjs [--shots DIR] [--dark] [--firefox PATH]
//
// Needs Firefox, nothing else: it is driven by WebDriver BiDi over Node's WebSocket. Uses a throwaway
// profile, Firefox's fake microphone, and output volume 0, so it neither listens nor makes a sound.
// It proves nothing about real speakers and microphones; only phones can do that.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeReport } from "../site/src/diag/report.js";
import { startServer } from "./serve.mjs";

const SITE = fileURLToPath(new URL("../site/", import.meta.url));
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
};
const SHOTS = option("--shots");
const DARK = process.argv.includes("--dark");
const PHONE = { width: 360, height: 740 };
const TABLET = { width: 820, height: 1100 };

const PREFS = {
  "media.navigator.streams.fake": true, // a steady tone instead of a real microphone
  "media.navigator.permission.disabled": true,
  "media.volume_scale": "0.0",
  "layout.css.prefers-color-scheme.content-override": DARK ? 0 : 1,
  "ui.prefersReducedMotion": 1,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "app.update.enabled": false,
  "network.captive-portal-service.enabled": false,
  "network.connectivity-service.enabled": false,
};

/** What the simulated room does to the page's own output before its microphone hears it. */
const ROOM = { delayMs: 150, gain: 0.1, noise: 0.0075 };

/** Runs in the page before its scripts: the microphone becomes the page's own output, delayed and noisy. */
const LOOPBACK = `() => {
  if (!navigator.mediaDevices) return; // about:blank
  const { delayMs, gain, noise } = ${JSON.stringify(ROOM)};
  const air = new WeakMap();
  let context = null;
  window.AudioContext = class extends window.AudioContext {
    constructor(...args) { super(...args); context = this; }
  };
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const mic = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
    const hiss = new AudioBuffer({ length: 96000, sampleRate: context.sampleRate });
    const data = hiss.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = noise * (2 * Math.random() - 1);
    const source = new AudioBufferSourceNode(context, { buffer: hiss, loop: true });
    source.connect(mic);
    source.start();
    const delay = new DelayNode(context, { maxDelayTime: 1, delayTime: delayMs / 1000 });
    const loss = new GainNode(context, { gain });
    delay.connect(loss).connect(mic);
    air.set(context, delay);
    for (const track of mic.stream.getTracks()) {
      track.getSettings = () => ({ ...constraints.audio, sampleRate: 48000 });
    }
    return mic.stream;
  };
  const connect = AudioNode.prototype.connect;
  AudioWorkletNode.prototype.connect = function (...args) {
    if (air.has(this.context)) connect.call(this, air.get(this.context));
    return connect.apply(this, args);
  };
}`;

// ---- Firefox ------------------------------------------------------------------

async function launchFirefox(profile) {
  await writeFile(join(profile, "user.js"),
    Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(""));
  const child = spawn(option("--firefox") ?? "firefox",
    ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0", "about:blank"],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] }); // its own process group, so all of it can be ended
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const url = await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`Firefox did not start:\n${text}`)), 30000);
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`Firefox ended early:\n${text}`)));
    child.stderr.on("data", (data) => {
      text += data;
      const match = text.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    });
  }).catch((error) => {
    kill(child, "SIGKILL");
    throw error;
  });
  return {
    url,
    async close() {
      kill(child, "SIGTERM");
      const forced = setTimeout(() => kill(child, "SIGKILL"), 5000);
      await exited;
      clearTimeout(forced);
      kill(child, "SIGKILL"); // any helper process left in the group
    },
  };
}

function kill(child, signal) {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

/** One browser tab, driven over WebDriver BiDi. */
async function connect(url) {
  const socket = new WebSocket(`${url}/session`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("cannot reach Firefox"));
  });
  const waiting = new Map();
  const problems = [];
  let nextId = 1;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "event") {
      const { level, text, stackTrace } = message.params;
      if (message.method === "log.entryAdded" && (level === "error" || level === "warn")) {
        problems.push(`${level}: ${text} ${stackTrace?.callFrames?.[0]?.url ?? ""}`);
      }
      return;
    }
    const { resolve, reject } = waiting.get(message.id) ?? {};
    waiting.delete(message.id);
    if (message.type === "error") reject?.(new Error(`${message.error}: ${message.message}`));
    else resolve?.(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send("session.new", { capabilities: {} });
  await send("session.subscribe", { events: ["log.entryAdded"] });
  const context = (await send("browsingContext.getTree")).contexts[0].context;

  const page = {
    problems,
    send,
    goto: (address) => send("browsingContext.navigate", { context, url: address, wait: "complete" }),
    reload: () => send("browsingContext.reload", { context, wait: "complete" }),
    size: (viewport) => send("browsingContext.setViewport", { context, viewport, devicePixelRatio: 2 }),
    /** Evaluates an expression whose value is JSON. */
    async eval(expression) {
      const { type, result, exceptionDetails } = await send("script.evaluate", {
        expression: `(async () => JSON.stringify((await (${expression})) ?? null))()`,
        target: { context }, awaitPromise: true,
      });
      if (type === "exception") throw new Error(`in page: ${exceptionDetails.text}`);
      return JSON.parse(result.value);
    },
    async until(expression, what, ms = 15000) {
      const deadline = Date.now() + ms;
      while (!(await page.eval(expression))) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${await page.eval("document.body.innerText")}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    /** A real tap, so that the browser sees a user gesture. */
    async tap(selector) {
      await page.eval(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`);
      const { nodes } = await send("browsingContext.locateNodes", { context, locator: { type: "css", value: selector } });
      const origin = { type: "element", element: { sharedId: nodes[0].sharedId } };
      await send("input.performActions", {
        context,
        actions: [{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions: [
          { type: "pointerMove", x: 0, y: 0, origin }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 },
        ] }],
      });
    },
    choose: (id, value) => page.eval(`(() => { const s = document.getElementById("${id}"); s.value = "${value}";
      s.dispatchEvent(new Event("change")); return s.value; })()`),
    /** Report codes and event codes on the page, oldest first. */
    results: () => page.eval(`[...document.querySelectorAll(".result")].map((card) => ({
      title: card.querySelector("h3").textContent, badge: card.querySelector(".badge").textContent,
      codes: [...card.querySelectorAll(".code")].map((c) => c.textContent) }))`),
    idle: (ms) => page.until(`document.getElementById("dock").hidden`, "the run to finish", ms),
    async shot(name, viewport = PHONE, origin = "document") {
      if (!SHOTS) return;
      await page.size(viewport);
      const { data } = await send("browsingContext.captureScreenshot", { context, origin });
      await writeFile(join(SHOTS, `${name}-${viewport.width}${DARK ? "-dark" : ""}.png`), Buffer.from(data, "base64"));
      await page.size(PHONE);
    },
    close: () => socket.close(),
  };
  return page;
}

// ---- Checks -------------------------------------------------------------------

const loopValues = ({ codes }) => decodeReport(codes[0]).values;

const step = (text) => console.log(`ok  ${text}`);
const noProblems = (page) => assert.deepEqual(page.problems, [], "console errors or warnings");

/** Loading, ENV, the offline copy, interruptions and refusals. */
async function checkPages(page, base, stopServer) {

  await page.goto(base);
  await page.until(`document.getElementById("offline").textContent === "Ready offline"`, "the offline copy");
  await page.shot("index");
  step("index.html loads and becomes ready offline");

  await page.goto(`${base}diag.html`);
  await page.until(`/^[0-9a-f]{8}$/.test(document.getElementById("version").textContent)`, "the version");
  const version = await page.eval(`document.getElementById("version").textContent`);
  await page.shot("diag-before");
  await page.shot("diag-before", TABLET);

  // Firefox's own fake microphone: a tone that is not ours.
  await page.tap("#run-env");
  await page.until(`!document.getElementById("dock").hidden`, "the run to start");
  await page.idle(20000);
  const [env] = await page.results();
  const seen = decodeReport(env.codes[0]).values;
  assert.deepEqual([seen.os, seen.engine, seen.contextRate], ["desktop", "gecko", 48000]);
  for (const key of ["https", "mic", "worklet", "offline", "ecOff", "nsOff"]) assert.equal(seen[key], true, key);
  step(`ENV reads real settings from an open session: ${env.codes[0]}`);

  await page.choose("level", "0");
  await page.tap("#run-loop");
  await page.idle(20000);
  const deaf = (await page.results())[1];
  const none = loopValues(deaf);
  assert.deepEqual([none.levelDb, none.delayMs, none.snrDb], [0, null, Array(9).fill(null)]);
  assert.match(await page.eval(`document.getElementById("events").textContent`), /A07/);
  step(`LOOP does not mistake another tone for its own, and reports A07: ${deaf.codes[0]}`);
  await page.shot("diag-failed");

  await page.send("script.addPreloadScript", { functionDeclaration: LOOPBACK });
  await stopServer();
  await assert.rejects(fetch(base), "the server is really gone");
  await page.goto(base);
  await page.until(`document.getElementById("offline").textContent === "Ready offline"`, "index offline");
  await page.goto(`${base}diag.html`);
  await page.until(`document.getElementById("offline").textContent === "Ready offline"`, "diag offline");
  assert.equal(await page.eval(`document.getElementById("version").textContent`), version);
  await page.choose("level", "-12");
  await page.tap("#run-loop");
  await page.idle(20000);
  const [away] = await page.results();
  assert.equal(loopValues(away).levelDb, -12);
  assert.match(away.badge, /^Pass at/);
  step(`both pages and LOOP work with the server gone: ${away.codes[0]}`);

  // As when a call comes in or the screen locks.
  const hide = (state) => page.eval(`(() => { Object.defineProperty(document, "visibilityState",
    { configurable: true, value: "${state}" }); document.dispatchEvent(new Event("visibilitychange")); })()`);
  await page.tap("#run-loop");
  await page.until(`/LOOP/.test(document.getElementById("message").textContent)`, "LOOP to start");
  await hide("hidden");
  await page.until(`!document.getElementById("tap").hidden`, "the request for a tap");
  await hide("visible");
  await page.shot("diag-tap", PHONE, "viewport");
  await page.tap("#tap");
  await page.idle(20000);
  assert.match((await page.results())[1].badge, /^Pass at/);
  assert.match(await page.eval(`document.getElementById("events").textContent`), /A05/);
  step("a hidden page interrupts LOOP (A05), and a tap resumes it");

  await page.eval(`(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("no", "NotAllowedError"); }; })()`);
  await page.tap("#run-env");
  await page.idle(20000);
  const denied = (await page.results()).at(-1);
  assert.equal(denied.codes[1], "A01");
  assert.equal(decodeReport(denied.codes[0]).values.contextRate, null);
  step("a denied microphone shows A01");

  noProblems(page);
}

/** LOOP, LINK and recording. */
async function checkSound(page, base) {
  // The page's own output, delayed by 150 ms and with noise, as its microphone.
  await page.send("script.addPreloadScript", { functionDeclaration: LOOPBACK });
  await page.goto(`${base}diag.html`);
  const paths = await page.eval(`[...document.getElementById("path").options].map((o) => Number(o.value))`);
  await page.tap("#run-all");
  await page.until(`/LOOP/.test(document.getElementById("message").textContent)`, "LOOP to start");
  await page.shot("diag-running", PHONE, "viewport");
  await page.idle(100000);
  const all = await page.results();
  assert.deepEqual(all.map((r) => r.title.split(":")[0]), ["ENV", ...paths.map((p) => `LOOP path ${p}`)]);
  for (const [i, path] of paths.entries()) {
    const got = loopValues(all[i + 1]);
    assert.equal(got.path, path);
    assert.equal(got.levelDb, -18, "found the lowest level that passes in this room");
    assert.match(all[i + 1].badge, /^Pass at/);
    assert.ok(got.snrDb.every((snr) => snr >= 12 && snr <= 18), `${got.snrDb}`);
    // The simulated room adds 150 ms; the browser's own buffers add a little more.
    assert.ok(got.delayMs >= 140 && got.delayMs <= 220, `${got.delayMs} ms`);
  }
  step(`Run everything hears itself on paths ${paths.join(", ")}: ${all.slice(1).map((r) => r.codes[0]).join("  ")}`);
  await page.shot("diag-after");
  await page.shot("diag-after", TABLET);

  await page.choose("link-profiles", "2");
  await page.tap("#link-send");
  await page.until(`/Sending W at \u221224 dB/.test(document.getElementById("message").textContent)`, "LINK to send");
  await page.tap("#stop");
  await page.idle(5000);
  assert.equal((await page.results()).length, all.length);
  step("LINK sends until stopped");

  // Another device's LINK run, a little weak and noisy, as this page's microphone.
  await page.eval(`(async () => {
    const { makePlan, renderBlock } = await import("./src/diag/link.js");
    const plan = makePlan({ profileIds: [0], senderPath: 1 });
    const sound = renderBlock(plan, plan.blocks[0]);
    const lead = 72000;
    const heard = new AudioBuffer({ length: lead + sound.length + 96000, sampleRate: 48000 });
    const data = heard.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = 0.1 * (sound[i - lead] ?? 0) + 0.004 * (Math.random() - 0.5);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const context = new AudioContext({ sampleRate: 48000 });
      const mic = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
      const source = new AudioBufferSourceNode(context, { buffer: heard });
      source.connect(mic);
      source.start();
      for (const track of mic.stream.getTracks()) track.getSettings = () => ({ ...constraints.audio, sampleRate: 48000 });
      return mic.stream;
    };
  })()`);
  await page.tap("#link-listen");
  await page.until(`/Receiving N at \u221224 dB: [1-9]/.test(document.getElementById("message").textContent)`, "LINK to receive", 20000);
  await page.shot("diag-link", PHONE, "viewport");
  await page.idle(40000);
  const link = (await page.results()).at(-1);
  const linked = decodeReport(link.codes[0]).values;
  assert.match(link.title, /^LINK N path 0/);
  assert.match(link.badge, /^Pass at/);
  assert.deepEqual([linked.profile, linked.senderPath, linked.levelDb, linked.lost], ["N", 1, -24, 0]);
  step(`LINK receives a run played to the microphone: ${link.codes[0]}`);
  await page.shot("diag-link-after");

  await page.eval(`(() => { window.saved = null; const make = URL.createObjectURL;
    URL.createObjectURL = (blob) => { window.saved = blob; return make.call(URL, blob); }; })()`);
  await page.tap("#record");
  await page.until(`window.saved`, "the recording", 20000);
  await page.idle(5000);
  assert.equal(await page.eval("window.saved.size"), 44 + 2 * 480000);
  assert.equal(await page.eval(`document.getElementById("save").hidden`), false);
  step("10 s recording is offered as WAV");
  await page.shot("diag-recorded");
  noProblems(page);
}

/** Runs one group of checks with its own server, profile and browser. */
async function run(check) {
  const work = await mkdtemp(join(tmpdir(), "ultrasonic-smoke-"));
  let browser;
  let page;
  let server;
  const stopServer = async () => {
    await server?.close();
    server = null;
  };
  try {
    // Served from a subdirectory, as GitHub Pages does.
    await cp(SITE, join(work, "www", "ultrasonic-games"), { recursive: true });
    await mkdir(join(work, "profile"));
    server = await startServer({ port: 0, root: join(work, "www") });
    browser = await launchFirefox(join(work, "profile"));
    page = await connect(browser.url);
    await page.size(PHONE);
    await check(page, `http://localhost:${server.port}/ultrasonic-games/`, stopServer);
  } catch (error) {
    console.error(`FAILED  ${error.message}`);
    if (page?.problems.length) console.error(page.problems.join("\n"));
    process.exitCode = 1;
  } finally {
    page?.close();
    await browser?.close();
    await stopServer();
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (SHOTS) await mkdir(SHOTS, { recursive: true });
await Promise.all([run(checkPages), run(checkSound)]);
if (!process.exitCode) step("no console errors or warnings");
