// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the real pages in headless Firefox:  node tools/smoke.mjs [--shots DIR] [--dark] [--only pages|sound|quads|trios|updraft|play|friends|net] [--firefox PATH]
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
  "dom.disable_open_during_load": false, // the script opens a window for each phone
};

/** What the simulated room does to the sound of a page before a microphone hears it. */
const ROOM = { delayMs: 150, gain: 0.1, noise: 0.0075 };

/**
 * Runs in each page before its scripts: the microphone hears the page's own output, delayed and noisy, and that of
 * the other pages. Those are windows opened by the first one, which keeps the list of all that are on the air.
 */
const AIR = `() => {
  if (!navigator.mediaDevices) return; // about:blank
  const { delayMs, gain, noise } = ${JSON.stringify(ROOM)};
  let context = null;
  let mine = null;
  // The first page makes the audio contexts of all, or each window would have a clock of its own and sound would break
  // off between them.
  const hub = window.opener ?? window;
  window.RealContext = window.AudioContext;
  window.AudioContext = class extends hub.RealContext {
    constructor(...args) { super(...args); context = this; }
  };
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const phone = { context, speaker: new MediaStreamAudioDestinationNode(context, { channelCount: 1 }) };
    const mic = new MediaStreamAudioDestinationNode(phone.context, { channelCount: 1 });
    const hiss = new AudioBuffer({ length: 96000, sampleRate: context.sampleRate });
    const data = hiss.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = noise * (2 * Math.random() - 1);
    const source = new AudioBufferSourceNode(context, { buffer: hiss, loop: true });
    source.connect(mic);
    source.start();
    phone.input = new DelayNode(context, { maxDelayTime: 1, delayTime: delayMs / 1000 });
    phone.input.connect(new GainNode(context, { gain })).connect(mic);
    phone.others = []; // kept, or they might be collected as garbage
    phone.hear = (other) => {
      const heard = phone.context.createMediaStreamSource(other.speaker.stream);
      heard.connect(phone.input);
      phone.others.push(heard);
    };
    hub.onAir = (hub.onAir ?? []).filter((other) => other.context.state !== "closed");
    for (const other of hub.onAir) { phone.hear(other); other.hear(phone); }
    hub.onAir.push(phone);
    mine = phone;
    for (const track of mic.stream.getTracks()) {
      track.getSettings = () => ({ ...constraints.audio, sampleRate: 48000 });
    }
    return mic.stream;
  };
  const connect = AudioNode.prototype.connect;
  AudioWorkletNode.prototype.connect = function (...args) {
    if (mine?.context === this.context) for (const node of [mine.input, mine.speaker]) connect.call(this, node);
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

/** The browser's first tab, driven over WebDriver BiDi. */
async function connect(url) {
  const socket = new WebSocket(`${url}/session`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("cannot reach Firefox"));
  });
  const waiting = new Map();
  const pages = new Map(); // by browsing context
  let nextId = 1;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "event") {
      const { level, text, stackTrace, source } = message.params;
      if (message.method === "log.entryAdded" && (level === "error" || level === "warn")) {
        pages.get(source.context)?.problems.push(`${level}: ${text} ${stackTrace?.callFrames?.[0]?.url ?? ""}`);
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
  const contexts = async () => (await send("browsingContext.getTree")).contexts.map(({ context }) => context);
  const add = (context) => {
    const page = makePage(context, send);
    pages.set(context, page);
    return page;
  };
  const page = add((await contexts())[0]);
  /** A window of its own, which AIR joins to the first page. */
  page.open = async (address) => {
    await page.eval(`void window.open("${address}", "_blank", "popup,width=${PHONE.width},height=${PHONE.height}")`);
    const context = (await contexts()).find((id) => !pages.has(id));
    const opened = add(context);
    await opened.size(PHONE);
    await opened.goto(address);
    return opened;
  };
  page.close = () => socket.close();
  return page;
}

function makePage(context, send) {
  const page = {
    problems: [],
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
    keys: (values) => send("input.performActions", { context, actions: [{ type: "key", id: "keys",
      actions: values.flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]) }] }),
    swipe: ([x0, y0], [x1, y1], ms) => send("input.performActions", { context, actions: [
      { type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions: [
        { type: "pointerMove", x: x0, y: y0 }, { type: "pointerDown", button: 0 },
        ...[0.25, 0.5, 0.75, 1].map((at) => ({ type: "pointerMove", x: Math.round(x0 + (x1 - x0) * at), y: Math.round(y0 + (y1 - y0) * at), duration: Math.round(ms / 4) })),
        { type: "pointerUp", button: 0 },
      ] }] }),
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

  await page.send("script.addPreloadScript", { functionDeclaration: AIR });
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
  await page.send("script.addPreloadScript", { functionDeclaration: AIR });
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

/** Quads by keys and touch: a solo game, pausing, going back, and a practice match. */
async function checkQuads(page, base) {
  // Reads what the canvas shows through the page's own modules: the game state is not otherwise reachable.
  await page.send("script.addPreloadScript", { functionDeclaration: `() => {
    window.steps = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (f) => raf((now) => { window.steps++; f(now); });
  }` });
  const visible = (selector) => `!document.querySelector("${selector}").closest("[hidden]")`;
  const ink = () => page.eval(`(() => { const c = document.querySelector("#stage canvas");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let hash = 0; for (let i = 0; i < d.length; i += 4) hash = (Math.imul(hash, 31) + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; return hash; })()`);
  const key = (value, times = 1) => page.keys(Array(times).fill(value));
  const SPACE = " ";
  const LEFT = "\uE012";
  const UP = "\uE013";

  await page.goto(base);
  await page.until(`!document.getElementById("quads-solo").disabled`, "the menu");
  await page.shot("menu");
  await page.tap("#quads-solo");
  await page.until(visible("#count"), "the countdown");
  await page.shot("quads-count", PHONE, "viewport");
  await page.until(`!${visible("#count")}`, "the start");
  const before = await ink();
  await key(LEFT, 2);
  await key(UP);
  await key(SPACE);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.notEqual(await ink(), before);
  await page.swipe([200, 300], [200, 480], 100);
  await page.swipe([200, 300], [90, 300], 300);
  await page.shot("quads-solo", PHONE, "viewport");
  step("Quads starts, and answers keys and touch");

  await page.tap("#pause");
  await page.until(visible("#overlay"), "the pause");
  await page.shot("quads-paused", PHONE, "viewport");
  await page.tap("[data-main]");
  await page.until(`!${visible("#count")} && !${visible("#overlay")}`, "the game to go on");
  await page.eval("history.back()");
  await page.until(visible("#overlay"), "going back to pause");
  assert.equal(await page.eval(visible("#menu")), false);
  await page.eval("history.back()");
  await page.until(visible("#menu"), "the menu");
  assert.equal(await page.eval(visible("#stage")), false);
  step("Quads pauses, resumes, and going back pauses before it leaves");

  // Dropping without looking loses quickly.
  await page.tap("#quads-solo");
  await page.until(visible("#count"), "the countdown");
  await page.until(`!${visible("#count")}`, "the start");
  for (let i = 0; i < 60 && !(await page.eval(visible("#overlay"))); i++) {
    await key(SPACE);
    await new Promise((resolve) => setTimeout(resolve, 30)); // two drops in one tick would count as one
  }
  await page.until(visible("#overlay"), "the end of the game");
  assert.match(await page.eval(`document.getElementById("overlay").innerText`), /Game over[^]*Score \d+[^]*Play again/);
  await page.shot("quads-over", PHONE, "viewport");
  await new Promise((resolve) => setTimeout(resolve, 800)); // the result ignores early taps
  await page.tap("[data-quit]");
  await page.until(visible("#menu"), "the menu");

  await page.choose("bots", "5");
  await page.choose("skill", "2");
  await page.tap("#quads-practice");
  await page.until(`!${visible("#count")}`, "the start");
  await page.eval("window.steps = 0");
  const from = Date.now();
  for (let i = 0; i < 24; i++) {
    await key(LEFT, i % 5);
    await key(SPACE);
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (i === 7) await page.shot("quads-practice", PHONE, "viewport");
    if (await page.eval(visible("#overlay"))) break;
  }
  const rate = (await page.eval("window.steps")) / ((Date.now() - from) / 1000);
  await page.until(visible("#overlay"), "the end of the match", 60000);
  assert.match(await page.eval(`document.getElementById("overlay").innerText`), /You came \d.. of 6[^]*Sent/);
  await page.shot("quads-result", PHONE, "viewport");
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem("ultrasonic-games:settings")).bots`), 5);
  step(`a match against five computers runs to its result, at ${rate.toFixed(0)} frames a second`);
  noProblems(page);
}

/** The play screen itself, with a match that records its inputs and can be put into any state. */
async function checkPlay(page, base) {
  const { width, height } = PHONE;
  await page.goto(base);
  await page.until(`!document.getElementById("quads-solo").disabled`, "the menu");
  await page.eval(`(async () => {
    const { play } = await import("./src/ui/play.js");
    const quads = (await import("./src/games/quads/index.js")).default;
    const AudioContext = window.AudioContext;
    window.contexts = [];
    window.AudioContext = class extends AudioContext { constructor(...a) { super(...a); window.contexts.push(this); } };
    const make = () => {
      const state = quads.create({ seed: 1 });
      window.game = { state, log: [], games: (window.game?.games ?? 0) + 1 };
      const { log } = window.game;
      return { state, tick(input) { log.push(input); quads.step(state, input); } };
    };
    const button = document.createElement("button");
    button.id = "begin";
    button.textContent = "begin";
    document.body.prepend(button);
    button.addEventListener("click", () => {
      window.left = false;
      play({ game: quads, match: make(), again: make, stage: document.getElementById("stage"), sound: () => true,
        describe: () => ({ title: "End", lines: [] }) }).then(() => { window.left = true; });
    });
  })()`);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const hidden = (id) => page.eval(`document.getElementById("${id}").hidden`);
  const playing = async () => {
    await page.until(`!document.getElementById("count").hidden`, "the countdown");
    await page.until(`document.getElementById("count").hidden && document.getElementById("overlay").hidden`, "play");
  };
  const did = (name) => page.eval(`game.log.reduce((n, i) => n + Number(i.${name} ?? 0), 0)`);
  const reset = () => page.eval(`void (game.log.length = 0)`);
  const touch = (x, y) => page.swipe([x, y], [x, y], 0);

  await page.tap("#begin");
  await page.until(`!document.getElementById("count").hidden`, "the countdown");
  await page.swipe([200, 300], [200, 480], 80);
  await page.keys([" "]);
  await playing();
  assert.deepEqual([await did("drop"), await page.eval("game.state.pieces")], [0, 0]);
  await touch(width - 60, height / 2);
  await pause(100);
  assert.equal(await did("rotate"), 1);
  await touch(100, height / 2);
  await pause(100);
  assert.equal(await did("rotate"), 0);
  // The resting piece locks by itself in the middle of a flick.
  await page.eval(`(async () => { const { dropDistance } = await import("./src/games/quads/rules.js");
    const { state } = game; state.active.y -= dropDistance(state); state.lowest = state.active.y; state.lockTicks = 22; })()`);
  await page.swipe([200, 250], [200, 550], 260);
  await pause(100);
  assert.deepEqual([await did("drop"), await page.eval("game.state.pieces")], [0, 1]);
  step("the countdown ignores drops, taps turn by side, and a flick never reaches the next piece");

  await reset();
  await page.eval(`(() => { const until = performance.now() + 1500; while (performance.now() < until); })()`);
  await pause(100);
  const caught = await page.eval("game.log.length");
  assert.ok(caught < 45, `a stall is not replayed: ${caught} ticks`);
  await page.eval(`(() => { Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange")); delete document.visibilityState; })()`);
  assert.equal(await hidden("overlay"), false);
  await reset();
  await pause(150);
  assert.equal(await page.eval("game.log.length"), 0);
  step("a stall slows the game, and a hidden page pauses it");

  await page.tap("[data-main]");
  await playing();
  const lose = () => page.eval(`(() => { game.state.board.fill(8, 0, 9); game.state.board.fill(8, 40, 218);
    game.state.active.y = 19; game.state.active.x = 3; game.state.lockTicks = 29; game.state.lockMoves = 15; })()`);
  const play = `(() => { const b = document.querySelector("[data-main]").getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`;
  await lose();
  await page.until(`!document.getElementById("overlay").hidden`, "the end");
  await touch(...(await page.eval(play)).map(Math.round));
  await page.keys([" ", " "]);
  await pause(100);
  assert.equal(await hidden("overlay"), false, "a late tap must not start a new game");
  await pause(800);
  await page.keys([" "]);
  await pause(50);
  assert.equal(await hidden("overlay"), false, "nor a late Space");
  await page.keys(["\uE007"]);
  await playing();
  assert.equal(await page.eval("game.games"), 2);
  step("the result stays up through late taps, and Enter plays again");

  await page.tap("#pause");
  await page.tap("[data-quit]");
  await page.until("window.left", "leaving");
  await pause(200);
  assert.deepEqual(await page.eval(`[location.href, history.state?.depth ?? 0, contexts.map((c) => c.state)]`), [base, 0, ["suspended"]]);
  await page.keys(["p", " "]);
  assert.equal(await hidden("stage"), true);
  step("leaving silences the sound and returns the history to the menu");
  noProblems(page);
}

/** Trios by touch and keys, on the real play screen, with the game state in reach. */
async function checkTrios(page, base) {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const { width, height } = PHONE;
  await page.goto(base);
  await page.until(`!document.getElementById("trios-solo").disabled`, "the menu");
  await page.tap("#trios-practice");
  await page.until(`!document.getElementById("count").hidden`, "the countdown");
  await page.shot("trios-count", PHONE, "viewport");
  await page.until(`document.getElementById("count").hidden`, "the start");
  await page.eval("history.back()");
  await page.until(`!document.getElementById("overlay").hidden`, "going back to pause");
  await page.tap("[data-quit]");
  await page.until(`!document.getElementById("menu").hidden`, "the menu");
  step("Trios starts from the menu, pauses and leaves");

  await page.eval(`(async () => {
    const { play } = await import("./src/ui/play.js");
    const trios = (await import("./src/games/trios/index.js")).default;
    const { addSlab } = await import("./src/games/trios/rules.js");
    const { makePractice } = await import("./src/session/practice.js");
    const make = () => { const match = makePractice({ game: trios, seed: 4, bots: 3, skill: 1 }); window.game = { state: match.state, match, trios, addSlab }; return match; };
    const button = document.createElement("button");
    button.id = "begin";
    button.textContent = "begin";
    document.body.prepend(button);
    button.addEventListener("click", () => play({ game: trios, match: make(), again: make, stage: document.getElementById("stage"),
      sound: () => true, describe: () => ({ title: "End", lines: [] }) }));
  })()`);
  await page.tap("#begin");
  await page.until(`!document.getElementById("count").hidden`, "the countdown");
  await page.until(`document.getElementById("count").hidden`, "the start");
  // The place of a cell on the screen. The canvas fills the stage.
  const place = async (x, y) => (await page.eval(`(() => { const at = game.trios.layout(game.state, { width: ${width}, height: ${height}, dpr: devicePixelRatio });
    return [at.board.x + (${x} + 0.5) * at.cell, at.board.y + at.board.h - (${y} + 0.5 + game.state.rise) * at.cell]; })()`)).map(Math.round);
  const row = (y) => page.eval(`[...game.state.kind.subarray(${y} * 6, ${y} * 6 + 6)]`);
  const raised = () => page.eval("game.state.raised");
  const board = [[1, 2, 3, 4, 5, 1], [2, 3, 4, 5, 1, 2], [3, 4, 5, 1, 2, 3]];
  const reset = () => page.eval(`(() => { const s = game.state; for (const c of [s.kind, s.mode, s.timer, s.chained]) c.fill(0);
    s.slabs.length = 0; s.kind.set(${JSON.stringify(board.flat())}); s.rise = 0; s.stop = 1e9; s.raising = false; })()`);

  await reset();
  await page.swipe(await place(0, 2), await place(3, 2), 250);
  await pause(300);
  assert.deepEqual(await row(2), [4, 5, 1, 3, 2, 3]);
  await reset();
  const [x, y] = await place(2, 2);
  await page.swipe([x, y], [x + 16, y], 40);
  await pause(200);
  assert.deepEqual(await row(2), [3, 4, 1, 5, 2, 3]);
  await page.swipe([x - 12, y], [x - 12, y], 0);
  await pause(200);
  assert.deepEqual(await row(2), [3, 1, 4, 5, 2, 3]);
  const before = await raised();
  await page.swipe([x, y], [x, y - 120], 80);
  await pause(400);
  assert.equal(await raised(), before + 1);
  step("Trios: a swipe carries a block, a short swipe and a tap swap one, an upward flick raises one row");

  await reset();
  await page.keys(["\uE014", " "]); // makes the frame appear
  await pause(150);
  assert.ok(await page.eval("game.state.cursor !== null"));
  await page.shot("trios-keys", PHONE, "viewport");
  await page.eval(`(() => { const s = game.state; s.cursor = null; s.stop = 0;
    game.addSlab(s, { x: 0, y: 14, w: 6, h: 2, from: 1 }); s.junk.push({ from: 2, rows: 3, stage: 1, age: 0 }, { from: 1, rows: 4, stage: 0, age: 0 });
    s.kind.set([1, 1, 2, 1, 5, 3], 18); })()`);
  await pause(700);
  await page.swipe(await place(3, 3), await place(2, 3), 80);
  await pause(250);
  await page.shot("trios-clearing", PHONE, "viewport");
  await pause(850);
  await page.shot("trios-opening", PHONE, "viewport");
  await page.eval("(() => { window.steps = 0; const f = () => { window.steps++; requestAnimationFrame(f); }; f(); })()");
  await pause(2000);
  step(`Trios draws at ${Math.round((await page.eval("window.steps")) / 2)} frames a second`);
  await page.eval(`(() => { const s = game.state; for (let i = 0; i < 72; i++) { s.kind[i] = 1 + (i % 6 + 2 * Math.floor(i / 6)) % 5; s.mode[i] = s.timer[i] = 0; }
    s.slabs.length = 0; s.junk.length = 0; s.stop = 0; })()`);
  await pause(900);
  await page.shot("trios-top", PHONE, "viewport");
  await page.until(`!document.getElementById("overlay").hidden`, "the loss", 20000);
  step("Trios ends when the stack stays at the top");
  noProblems(page);
}

/** Updraft by touch and keys, on the real play screen, with the game state in reach. */
async function checkUpdraft(page, base) {
  const { width, height } = PHONE;
  await page.goto(base);
  await page.until(`!document.getElementById("updraft-solo").disabled`, "the menu");
  await page.tap("#updraft-solo");
  await page.until(`!document.getElementById("count").hidden`, "the countdown");
  await page.shot("updraft-count", PHONE, "viewport");
  await page.until(`document.getElementById("count").hidden`, "the start");
  await page.eval("history.back()");
  await page.until(`!document.getElementById("overlay").hidden`, "going back to pause");
  await page.tap("[data-quit]");
  await page.until(`!document.getElementById("menu").hidden`, "the menu");
  step("Updraft starts from the menu, pauses and leaves");

  await page.eval(`(async () => {
    const { play } = await import("./src/ui/play.js");
    const updraft = (await import("./src/games/updraft/index.js")).default;
    const { addDrop, newBlock } = await import("./src/games/updraft/rules.js");
    const { makePractice } = await import("./src/session/practice.js");
    const make = () => { const match = makePractice({ game: updraft, seed: 4, bots: 3, skill: 0 }); window.game = { state: match.state, updraft, addDrop, newBlock }; return match; };
    const button = document.createElement("button");
    button.id = "begin";
    button.textContent = "begin";
    document.body.prepend(button);
    button.addEventListener("click", () => play({ game: updraft, match: make(), again: make, stage: document.getElementById("stage"),
      sound: () => true, describe: () => ({ title: "End", lines: [] }) }));
  })()`);
  await page.tap("#begin");
  await page.until(`!document.getElementById("count").hidden`, "the countdown");
  await page.until(`document.getElementById("count").hidden`, "the start");
  const place = async (x, y) => (await page.eval(`(() => { const at = game.updraft.layout(game.state, { width: ${width}, height: ${height}, dpr: devicePixelRatio });
    return [at.board.x + (${x} + 0.5) * at.cell, at.board.y + at.board.h - (${y} + 0.5) * at.cell]; })()`)).map(Math.round);
  const column = (x) => page.eval(`game.state.ground[${x}].map((block) => block.kind)`);
  // Columns from the left, each from the bottom up. No new blocks come.
  const reset = (columns) => page.eval(`(() => { const s = game.state; s.rafts.length = s.drops.length = s.junk.length = 0; s.untilDrop = 1e9; s.label = null;
    s.ground = ${JSON.stringify(columns)}.map((kinds) => kinds.map((kind) => game.newBlock(s, kind))); })()`);
  const board = [[1, 2, 3, 4, 5], [2, 1, 4, 3, 6], [4, 1, 5, 6, 2], [3, 5, 6, 2], [6, 4, 2, 5], [5, 3, 1], [2, 6, 3], [4, 5]];

  await reset(board);
  await page.swipe(await place(7, 0), await place(7, 1), 120);
  await sleep(200);
  assert.deepEqual(await column(7), [5, 4]);
  const [x, y] = await place(6, 1);
  await page.swipe([x, y], [x, y - 13], 40);
  await sleep(200);
  assert.deepEqual(await column(6), [2, 3, 6]);
  await page.swipe(await place(0, 0), await place(0, 1), 100);
  await page.until("game.state.rafts.length === 1", "the lift-off");
  await sleep(350);
  await page.shot("updraft-flight", PHONE, "viewport");
  await page.until("!game.state.rafts.length", "the landing");
  assert.equal(await page.eval("game.state.ground.flat().length + game.state.cleared"), 31, "every block lands or gets away");
  step("Updraft: a swipe carries a block, a flick moves it one row, and a line lifts what lies on it");

  await reset(board);
  await page.eval(`game.state.rafts.push({ y: 7, v: 0.03, links: 1, gone: 0, parts: [3, 4, 5].map((x) => ({ x, low: 0, blocks: [game.newBlock(game.state, x - 1), game.newBlock(game.state, x - 2)] })) })`);
  const [fx, fy] = await place(3, 3);
  await page.swipe([fx, fy], [fx, fy - 70], 60);
  await page.until("game.state.rafts[0]?.parts[0].blocks.length === 3", "the shot to arrive");
  await page.shot("updraft-shot", PHONE, "viewport");
  assert.deepEqual(await column(3), [3, 5, 6]);
  step("Updraft: a flick shoots the top block at a raft");

  await reset(board);
  await page.keys(["\uE013", " "]); // makes the frame appear
  await sleep(150);
  assert.ok(await page.eval("game.state.cursor !== null"));
  await page.eval(`(() => { const s = game.state; for (let x = 0; x < 8; x++) game.addDrop(s, x, 7); s.junk.push({ from: 2, rows: 3, stage: 0, age: 0 }); })()`);
  await sleep(1700);
  await page.shot("updraft-weights", PHONE, "viewport");
  assert.ok(await page.eval("game.state.ground.every((blocks) => blocks.at(-1).kind === 7)"));
  await page.eval("(() => { window.steps = 0; const f = () => { window.steps++; requestAnimationFrame(f); }; f(); })()");
  await sleep(2000);
  step(`Updraft draws at ${Math.round((await page.eval("window.steps")) / 2)} frames a second`);
  await reset(Array.from({ length: 8 }, (_, n) => Array.from({ length: n < 3 ? 12 : 6 }, (_, m) => 1 + ((n * 2 + m) % 6))));
  await sleep(700);
  await page.shot("updraft-top", PHONE, "viewport");
  await page.until(`!document.getElementById("overlay").hidden`, "the loss", 20000);
  step("Updraft ends when a column stays at the top");
  noProblems(page);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Three phones, each a window with the whole site, that hear only each other: a match of Quads from the lobby to the next one. */
async function checkFriends(page, base) {
  await page.send("script.addPreloadScript", { functionDeclaration: AIR });
  await page.goto(base);
  const phones = [page, await page.open(base), await page.open(base)];
  const [host, ...guests] = phones;
  const each = (work) => Promise.all(phones.map(work));
  /** One after the other: Firefox can lose a tap while another window is being touched. */
  const tapEach = async (selector) => { for (const phone of phones) await phone.tap(selector); };
  const text = (id) => `document.getElementById("${id}").innerText`;
  const shown = (selector) => `!document.querySelector("${selector}").closest("[hidden]")`;
  const started = Date.now();
  const since = () => `${((Date.now() - started) / 1000).toFixed(0)} s`;

  await host.until(`!document.getElementById("friends-host").disabled`, "the menu");
  await host.tap("#friends-host");
  await host.tap("#friends-games button");
  await host.until(shown("#friends-lobby"), "the host's lobby", 20000);
  await host.shot("friends-alone", PHONE, "viewport");
  for (const phone of guests) await phone.tap("#friends-join");
  await each((phone) => phone.until(`${shown("#friends-lobby")} && document.querySelectorAll("#friends-players li").length === 3`, "all three", 40000));
  const codes = await each((phone) => phone.eval(text("friends-code")));
  assert.match(codes[0], /^[A-Z]{4}$/);
  assert.deepEqual(codes, Array(3).fill(codes[0]));
  step(`three phones meet by sound, code ${codes[0]}, after ${since()}`);
  await host.shot("friends-lobby", PHONE, "viewport");

  const begun = Date.now();
  await tapEach("#friends-ready");
  await host.until(`document.getElementById("friends-players").innerText.split("✓").length === 4 || ${shown("#stage")}`, "everyone to be ready", 20000);
  await guests[0].shot("friends-ready", PHONE, "viewport");
  await each((phone) => phone.until(`${shown("#stage")} && ${shown("#count")}`, "the countdown", 30000));
  await guests[1].shot("friends-count", PHONE, "viewport");
  await each((phone) => phone.until(`${shown("#stage")} && !${shown("#count")}`, "the start", 20000));
  step(`the match begins ${((Date.now() - begun) / 1000).toFixed(1)} s after everyone is ready`);

  const lose = async (phone) => {
    for (let i = 0; i < 80 && !(await phone.eval(`/You are out/.test(${text("count")}) || ${shown("#overlay")}`)); i++) {
      await phone.keys([" "]);
      await sleep(40);
    }
  };
  await lose(guests[0]);
  await sleep(3000); // the others hear of it
  await guests[1].shot("friends-match", PHONE, "viewport");
  await guests[0].shot("friends-out", PHONE, "viewport");

  // The connection panel, while this phone still plays.
  const watcher = guests[1];
  const codesOf = async (phone) => (await phone.eval(text("connection-codes"))).match(/^5A\S+$/gm).map((code) => decodeReport(code).values);
  await watcher.tap("#pause");
  await watcher.tap("#overlay [data-connection]");
  await watcher.until(`${shown("#connection")} && document.querySelectorAll("#connection-players tr").length === 2`, "the connection panel");
  await sleep(1500);
  await watcher.shot("connection", PHONE, "viewport");
  const [playing] = await codesOf(watcher);
  assert.deepEqual([playing.gameId, playing.ending, playing.players], [1, "playing", 3]);
  assert.ok(playing.missedPct[0] !== null && playing.lossPct[0] !== null, "both directions are known");
  await watcher.eval(`document.getElementById("connection-strip").click()`);
  await watcher.eval("history.back()");
  await watcher.until(`!${shown("#connection")}`, "Back to close the panel");
  assert.equal(await watcher.eval(shown("#overlay")), true, "Back closes only the panel");
  await watcher.tap("[data-main]");
  await sleep(1000);
  assert.equal(await watcher.eval(`!${shown("#overlay")} && document.getElementById("strip").clientWidth > 0`), true);
  const [overlap] = await watcher.eval(`[document.querySelector("#stage canvas").getBoundingClientRect().bottom - document.getElementById("strip").getBoundingClientRect().top]`);
  assert.ok(overlap <= 0, `the thin plot covers ${overlap} px of the game`);
  await watcher.shot("connection-strip", PHONE, "viewport");
  step(`the connection panel opens during a match, and the thin plot stays, after ${since()}`);
  await lose(guests[1]);
  await each((phone) => phone.until(`${shown("#overlay")} && !document.querySelector("[data-main]").disabled`, "the final result", 30000));
  const results = await each((phone) => phone.eval(text("overlay")));
  assert.match(results[0], /You won/);
  assert.match(results[1], /You came 3rd of 3[^]*Player 1 won/);
  assert.match(results[2], /You came 2nd of 3[^]*Player 1 won/);
  await host.shot("friends-won", PHONE, "viewport");
  await guests[1].shot("friends-lost", PHONE, "viewport");
  step(`all three agree who won, after ${since()}`);

  await sleep(800);
  await host.tap("#overlay [data-connection]");
  await host.until(shown("#connection"), "the panel after a match");
  await host.shot("connection-result");
  assert.deepEqual((await codesOf(host)).map((m) => m.ending), ["won"]);
  await host.tap("#connection-close");
  assert.equal(await host.eval(shown("#overlay")), true);

  await sleep(800); // the result ignores early taps
  await tapEach("[data-main]");
  await each((phone) => phone.until(`${shown("#stage")} && ${shown("#count")}`, "the next match", 40000));
  step(`"Play again" on every phone starts the next match, after ${since()}`);
  await each((phone) => phone.until(`!${shown("#count")}`, "the start", 20000));
  await guests[0].eval("history.back()");
  await guests[0].until(shown("#overlay"), "the question whether to leave");
  await sleep(800);
  await guests[0].tap("[data-quit]");
  await guests[0].until(shown("#menu"), "the menu");
  const joinLocked = `document.getElementById("friends-join").disabled`;
  assert.equal(await guests[0].eval(joinLocked), true, "audio is still in use");
  await guests[0].shot("friends-farewell", PHONE, "viewport");
  await guests[0].until(`!${joinLocked}`, "the end of the old session", 8000);
  await lose(guests[1]);
  await host.until(`${shown("#overlay")} && /You won/.test(${text("overlay")}) && !document.querySelector("[data-main]").disabled`, "the second result", 40000);
  step(`a player leaves a match, the others finish it, after ${since()}`);
  await host.tap("[data-quit]");
  await host.until(shown("#menu"), "the menu");
  await guests[1].tap("[data-main]");
  await guests[1].until(`${shown("#friends-status")} && /host left/.test(${text("friends-status")})`, "the news that the host left", 20000);
  step(`the host leaves, and the last player is told, after ${since()}`);

  await host.until(`!${joinLocked}`, "the end of the old session", 8000);
  await host.tap("#friends-host");
  await host.tap("#friends-games button");
  await host.until(shown("#friends-lobby"), "a second session", 20000);
  await host.eval(`(() => { const game = document.getElementById("friends-game"); game.value = 2; game.dispatchEvent(new Event("change")); })()`);
  await guests[1].tap("#friends-leave");
  await guests[1].until(`!${joinLocked}`, "the end of the old session", 8000);
  await guests[1].tap("#friends-join");
  await host.until(`document.querySelectorAll("#friends-players li").length === 2`, "a guest in the second session", 40000);
  step(`a new session with the same phones, after ${since()}`);

  await guests[1].until(`document.getElementById("friends-game").value === "2" && !document.getElementById("friends-ready").disabled`, "the news of the game", 20000);
  await host.tap("#friends-ready");
  await guests[1].tap("#friends-ready");
  const two = [host, guests[1]];
  await Promise.all(two.map((phone) => phone.until(`${shown("#stage")} && !${shown("#count")}`, "Trios to start", 40000)));
  assert.equal(await guests[1].eval(`document.querySelector("#stage canvas").getAttribute("aria-label")`), "Trios game");
  await host.shot("friends-trios", PHONE, "viewport");
  for (let i = 0; i < 400 && !(await guests[1].eval(shown("#overlay"))); i++) { // raises the stack until it stays at the top
    await guests[1].keys(["\uE008"]);
    await sleep(60);
  }
  await Promise.all(two.map((phone) => phone.until(`${shown("#overlay")} && !document.querySelector("[data-main]").disabled`, "the result in Trios", 30000)));
  assert.match(await host.eval(text("overlay")), /You won/);
  assert.match(await guests[1].eval(text("overlay")), /You came 2nd of 2[^]*Player 1 won/);
  step(`a match of Trios, with a winner both agree on, after ${since()}`);
  await host.goto(`${base}diag.html`);
  await host.until(`document.documentElement.hasAttribute("data-ready")`, "the diagnostics page");
  assert.match(await host.eval(text("codes")), /^Trios \d+ [^]*\n5A/, "the codes of matches are on the diagnostics page too");
  for (const phone of phones) noProblems(phone);
}

/** NET between two phones, up to a code from each. */
async function checkNet(page, base) {
  await page.send("script.addPreloadScript", { functionDeclaration: AIR });
  const address = `${base}diag.html`;
  await page.goto(address);
  const phones = [page, await page.open(address)];
  const [host, guest] = phones;
  const message = (pattern) => `${pattern}.test(document.getElementById("message").textContent)`;
  await host.tap("#net-host");
  await host.until(message(/Code [A-Z]{4}, 1 device/), "the host's session", 20000);
  await guest.tap("#net-join");
  await host.until(`document.getElementById("tap").textContent === "Start with 2 devices" && !document.getElementById("tap").hidden`, "the start button", 40000);
  await host.shot("net-lobby", PHONE, "viewport");
  await host.tap("#tap");
  await guest.until(message(/\b[1-4]\d s left/), "the match", 60000);
  await guest.shot("net-running");
  await Promise.all(phones.map((phone) => phone.idle(90000)));
  const codes = [];
  for (const [slot, phone] of phones.entries()) {
    const [{ title, badge, codes: [code] }] = await phone.results();
    const seen = decodeReport(code).values;
    assert.match(title, /^NET/);
    // With E, half a cycle, a frame's airtime and the audio delay come to about 1 s.
    assert.ok(seen.latencyMedianMs >= 700 && seen.latencyMedianMs <= 1300, `${seen.latencyMedianMs} ms`);
    assert.ok(["Pass", "Too slow"].includes(badge), badge);
    assert.deepEqual([seen.profile, seen.slot, seen.players, seen.recalibrations, seen.underruns], ["E", slot, 2, 0, 0]);
    assert.deepEqual(seen.lossPct.map((loss) => loss === null), [0, 1, 2, 3, 4, 5].map((id) => id !== 1 - slot));
    codes.push(code);
    noProblems(phone);
  }
  await host.shot("net-result");
  step(`NET runs for a minute between two phones: ${codes.join("  ")}`);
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
const PARTS = { pages: checkPages, sound: checkSound, quads: checkQuads, trios: checkTrios, updraft: checkUpdraft, play: checkPlay, friends: checkFriends, net: checkNet };
const only = option("--only");
await Promise.all((only ? [PARTS[only]] : Object.values(PARTS)).map(run));
if (!process.exitCode) step("no console errors or warnings");
