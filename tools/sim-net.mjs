// SPDX-License-Identifier: GPL-3.0-or-later
// Whole stations playing through a simulated room:  node tools/sim-net.mjs [--players 4] [--profile E]
//   [--room near|…|clean] [--seed 1] [--minutes 1] [--trials 1]
// Each trial hosts, joins, readies up and plays one match of scripted game states. Phone #i (not its player ID)
// loses i seconds after the match length, so the last phone should win. With several trials, at most 8 worker
// threads run them.

import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { PROFILES } from "../site/src/phy/profiles.js";
import { makeAir } from "./air.mjs";
import { ROOMS, makeRandom } from "./channel.mjs";

const RATE = 48000;
const GAME_ID = 1;
/** Seconds: how long each stage may take, and how long the lobby is left to settle. */
const LIMIT = { host: 20, join: 45, start: 45, result: 45 };
const SETTLE = 8;

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? NaN;
const fixed = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : "-");

/**
 * One whole session. `Station` is the class of site/src/session/station.js, or anything with its interface.
 * @returns {Promise<{ok: boolean, lines: string[]}>} ok: a match was played and all agree on its result
 */
export async function simulate(Station, { players = 2, profile = "E", room = "near", seed = 1, minutes = 1 }) {
  const random = makeRandom(seed);
  const air = makeAir({ seed, room: room === "clean" ? null : room });
  const profileId = PROFILES.find((p) => p.name === profile).id;
  const length = 60 * minutes;
  const lines = [];

  const devices = Array.from({ length: players }, (_, index) => {
    const phone = air.addPhone({ delayMs: 80 + 220 * random(), ppm: 80 * random() - 40, blockMs: [0, 20, 40][Math.floor(3 * random())] });
    const device = { index, phone, state: {}, match: null, startAt: null, lossBits: null, counter: 0, events: new Map(), slots: [] };
    const receive = (message) => {
      if (message.type === "state") device.state = message.state;
      else if (message.type === "match") {
        device.match = message;
        device.startAt = message.startAt;
      } else if (message.type === "clock") device.startAt = message.startAt;
      else if (message.type === "want") {
        const played = device.startAt === null ? 0 : (phone.now - device.startAt) / RATE;
        if (device.lossBits === null && played >= length + index) device.lossBits = Math.round(10 * played) & 0xffff;
        const net = device.lossBits === null
          ? { phase: 0, bits: ++device.counter & 0xffffff }
          : { phase: 1, bits: device.lossBits };
        // The page answers in a message of its own, not from inside this one.
        queueMicrotask(() => device.station.receive({ type: "net", id: message.id, ...net }));
      } else if (message.type === "event") {
        const key = [message.code, JSON.stringify(message.detail)].filter((v) => v !== undefined).join(" ");
        device.events.set(key, (device.events.get(key) ?? 0) + 1);
      } else if (message.type === "slot" && message.layout === "match") {
        // Only while everyone plays: once results are final, phones fall silent by design.
        const played = (phone.now - device.startAt) / RATE;
        if (device.startAt !== null && played >= 0 && played < length) device.slots.push(message);
      }
    };
    device.station = new Station({
      random: makeRandom(seed * 101 + index),
      emit: (message) => (message.type === "play" || message.type === "stop" ? phone.send(message) : receive(message)),
    });
    phone.connect(device.station);
    return device;
  });
  const [host, ...guests] = devices;

  /** Runs the air until `done()`, or gives up after `limit` seconds or when a session ends. */
  const until = async (done, limit) => {
    const end = air.time + limit;
    while (!done()) {
      if (air.time >= end || devices.some((d) => d.state.phase === "ended")) return false;
      await air.run(0.05);
    }
    return true;
  };
  const phases = () => devices.map((d) => `${d.state.phase ?? "?"}${d.state.ended ? ` (${d.state.ended})` : ""}`).join(", ");
  const finish = (ok, failure) => {
    if (failure) lines.push(`FAILED: ${failure} at ${fixed(air.time)} s; phases: ${phases()}`);
    lines.push(`events: ${devices.map((d) => `#${d.index} ${[...d.events].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", ") || "none"}`).join(" | ")}`);
    lines.push(`levels, dB: ${devices.map((d) => `#${d.index} ${d.state.levelDb ?? "-"}${d.state.tooWeak ? " (too weak)" : ""}`).join("  ")}`);
    return { ok, lines };
  };

  host.station.receive({ type: "host", gameId: GAME_ID, profileId });
  if (!(await until(() => host.state.phase === "lobby", LIMIT.host))) return finish(false, "no lobby");
  lines.push(`hosting after ${fixed(air.time)} s`);

  // Guests tap within a second of each other.
  const taps = guests.map((device) => ({ device, at: air.time + random() })).sort((a, b) => a.at - b.at);
  const joined = new Map();
  const allIn = await until(() => {
    for (const tap of taps) {
      if (!tap.sent && air.time >= tap.at) {
        tap.sent = true;
        tap.device.station.receive({ type: "join" });
      }
      const { state } = tap.device;
      if (!joined.has(tap.device) && state.phase === "lobby" && state.self !== null) joined.set(tap.device, air.time - tap.at);
    }
    return joined.size === guests.length && host.state.players.length === players;
  }, LIMIT.join);
  lines.push(`time to join, s: ${guests.map((d) => `#${d.index} ${fixed(joined.get(d))}`).join("  ")}`);
  if (!allIn) return finish(false, "not everyone joined");

  await air.run(SETTLE);
  const readyAt = air.time;
  for (const device of devices) device.station.receive({ type: "ready", ready: true });
  if (!(await until(() => devices.every((d) => d.match && air.samples >= d.phone.timeOf(d.startAt)), LIMIT.start))) {
    return finish(false, "no start");
  }
  // Heard time `startAt` is this instant of the air, on each phone.
  const starts = devices.map((d) => (d.phone.timeOf(d.startAt) - d.phone.inDelay) / RATE);
  lines.push(`ready to start: ${fixed(Math.max(...starts) - readyAt)} s; starts differ by ${fixed(1000 * (Math.max(...starts) - Math.min(...starts)))} ms`);

  const agreed = await until(() => devices.every((d) => d.lossBits !== null && d.state.result?.final), length + players + LIMIT.result);

  lines.push("pair (from>to)  lost %   SNR dB   timing, samples (median, worst)");
  for (const from of devices) {
    for (const to of devices) {
      if (from === to) continue;
      const slots = to.slots.filter((s) => s.player === from.state.self);
      const offsets = slots.filter((s) => s.heard && s.offset !== null).map((s) => Math.abs(s.offset));
      const lost = (100 * slots.filter((s) => !s.heard).length) / slots.length;
      const snr = median(slots.filter((s) => s.snrDb !== null).map((s) => s.snrDb));
      lines.push(`  #${from.index}>#${to.index}`.padEnd(14) + `${fixed(lost).padStart(8)}${fixed(snr).padStart(9)}`
        + `${fixed(median(offsets), 0).padStart(10)}${fixed(Math.max(...offsets), 0).padStart(8)}   of ${slots.length}`);
    }
  }
  const late = devices.map((d) => d.slots.filter((s) => s.player === d.state.self && s.late).length);
  if (late.some(Boolean)) lines.push(`own slots skipped as late: ${late.join(", ")}`);

  const results = devices.map((d) => d.state.result);
  const same = results.every((r) => r?.final && JSON.stringify([r.winner, r.order]) === JSON.stringify([results[0].winner, results[0].order]));
  const expected = devices.at(-1).state.self;
  lines.push(same
    ? `result agreed: winner ${results[0].winner} (expected ${expected}), order ${JSON.stringify(results[0].order)}`
    : `results NOT agreed: ${JSON.stringify(results)}`);
  return finish(agreed && same, agreed ? null : "no final result");
}

const loadStation = async () => (await import("../site/src/session/station.js")).Station;

if (!isMainThread) {
  if (workerData?.simNet) parentPort.postMessage(await simulate(await loadStation(), workerData.simNet));
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      players: { type: "string", default: "2" },
      profile: { type: "string", default: "E" },
      room: { type: "string", default: "near" },
      seed: { type: "string", default: "1" },
      minutes: { type: "string", default: "1" },
      trials: { type: "string", default: "1" },
    },
  });
  const [players, seed, minutes, trials] = ["players", "seed", "minutes", "trials"].map((k) => Number(values[k]));
  const { profile, room } = values;
  if (!(players >= 2 && players <= 6)) throw new RangeError("players: 2 to 6");
  if (!PROFILES.some((p) => p.name === profile)) throw new RangeError(`no such profile: ${profile}`);
  if (room !== "clean" && !ROOMS[room]) throw new RangeError(`no such room: ${room}`);

  const jobs = Array.from({ length: trials }, (_, i) => ({ players, profile, room, minutes, seed: seed + i }));
  const run = trials === 1
    ? async (job) => simulate(await loadStation(), job)
    : (job) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { simNet: job } });
      worker.on("message", resolve);
      worker.on("error", reject);
      worker.on("exit", () => reject(new Error("a trial ended without a result")));
    });
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism(), trials) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await run(jobs[i]).catch((error) => ({ ok: false, lines: [`FAILED: ${error.stack}`] }));
    }
  }));
  results.forEach(({ lines }, i) => {
    console.log(`\n${players} players, ${profile}, ${room}, seed ${jobs[i].seed}`);
    for (const line of lines) console.log(line);
  });
  const good = results.filter((r) => r.ok).length;
  console.log(`\n${good} of ${trials} trials played to an agreed result`);
  if (good < trials) process.exitCode = 1;
}
