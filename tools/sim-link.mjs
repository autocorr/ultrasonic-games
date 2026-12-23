// SPDX-License-Identifier: GPL-3.0-or-later
// Frame loss of the real modem code in simulated rooms:  node tools/sim-link.mjs [trials] [rooms] [profiles]
// For example:  node tools/sim-link.mjs 250 near,room N,W
// SNR is a full-level tone's direct path over the noise in 2 kHz for every profile. Each frame follows another,
// so it suffers that one's echoes. Uses one worker per processor.

import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { ChirpFinder, demodulate, measure, modulate } from "../site/src/phy/modem.js";
import { PROFILES } from "../site/src/phy/profiles.js";
import { ROOMS, addNoise, makeRandom, throughRoom } from "./channel.mjs";

const SNRS = [-6, -3, 0, 3, 6, 10, 20];
const SPEEDS = [0, 0.5];
const SEARCH = 480; // the receiver looks this far either side of the expected arrival (section 6.1)
const LEAD = 2048;

function simulate({ profile: id, room, speed, trials, seed }) {
  const profile = PROFILES[id];
  const random = makeRandom(seed);
  const finder = new ChirpFinder(profile, 2 * SEARCH + 1);
  const totals = SNRS.map(() => ({ lost: 0, raw: 0, snr: [], spread: [], offset: [], timing: [], micros: 0 }));
  for (let t = 0; t < trials; t++) {
    const frames = [0, 1].map(() => Uint8Array.from({ length: 7 }, () => 256 * random()));
    const sent = new Float32Array(LEAD + 2 * profile.slotLength);
    frames.forEach((frame, i) => sent.set(modulate(frame, profile), LEAD + i * profile.slotLength));
    const clean = throughRoom(sent, ROOMS[room], random, { speed });
    const expected = LEAD + profile.slotLength;
    SNRS.forEach((snrDb, i) => {
      const heard = addNoise(clean, snrDb, random);
      const from = expected - SEARCH;
      const start = process.hrtime.bigint();
      const { at } = finder.find(heard.subarray(from, from + finder.span));
      // The end may be cut by a late arrival; a real receiver would have more samples.
      const arrival = Math.min(from + at, heard.length - profile.frameLength);
      const received = demodulate(heard, arrival, profile);
      totals[i].micros += Number(process.hrtime.bigint() - start) / 1000;
      const result = measure(heard, arrival, profile, received, frames[1]);
      if (!received.frame.every((b, k) => b === frames[1][k])) totals[i].lost++;
      totals[i].raw += result.bitErrorRatio;
      totals[i].snr.push(result.snrDb);
      totals[i].timing.push(Math.abs(arrival - expected));
      if (result.delaySpreadMs !== null) totals[i].spread.push(result.delaySpreadMs);
      totals[i].offset.push(Math.abs(result.freqOffsetHz));
    });
  }
  return totals;
}

if (!isMainThread) {
  parentPort.on("message", (job) => parentPort.postMessage({ job, totals: simulate(job) }));
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const trials = Number(process.argv[2] ?? 100);
  const rooms = (process.argv[3] ?? "near,room,hard").split(",");
  const names = (process.argv[4] ?? "N,R,W").split(",");
  const CHUNK = 25;
  const jobs = [];
  for (const name of names) {
    const profile = PROFILES.findIndex((p) => p.name === name);
    for (const room of rooms) {
      if (profile < 0 || !ROOMS[room]) throw new RangeError(`no such profile or room: ${name} ${room}`);
      for (const speed of SPEEDS) {
        for (let done = 0; done < trials; done += CHUNK) {
          jobs.push({ profile, room, speed, trials: Math.min(CHUNK, trials - done), seed: 7919 * jobs.length + 1 });
        }
      }
    }
  }
  const merged = new Map();
  const queue = [...jobs];
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, () => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData });
    const next = () => {
      const job = queue.shift();
      if (job) worker.postMessage(job);
      else worker.terminate().then(resolve);
    };
    worker.on("error", reject);
    worker.on("message", ({ job, totals }) => {
      const key = [job.profile, job.room, job.speed].join();
      const sum = merged.get(key) ?? { job, n: 0, totals: SNRS.map(() => ({ lost: 0, raw: 0, snr: [], spread: [], offset: [], timing: [], micros: 0 })) };
      sum.n += job.trials;
      totals.forEach((t, i) => {
        for (const field of ["lost", "raw", "micros"]) sum.totals[i][field] += t[field];
        for (const field of ["snr", "spread", "offset", "timing"]) sum.totals[i][field].push(...t[field]);
      });
      merged.set(key, sum);
      next();
    });
    next();
  })));
  const median = (values) => values.sort((a, b) => a - b)[values.length >> 1] ?? NaN;
  const row = (label, values) => console.log(`  ${label.padEnd(22)}${values.map((v) => v.toFixed(1).padStart(7)).join("")}`);
  for (const job of jobs) {
    const key = [job.profile, job.room, job.speed].join();
    if (!merged.has(key)) continue;
    const { n, totals } = merged.get(key);
    merged.delete(key);
    console.log(`\n${PROFILES[job.profile].name}, ${job.room}, ${job.speed ? `moving ${job.speed} m/s` : "still"}, ${n} frames each`);
    row("SNR in 2 kHz, dB", SNRS);
    row("frames lost, %", totals.map((t) => (100 * t.lost) / n));
    row("raw bit errors, %", totals.map((t) => (100 * t.raw) / n));
    row("measured SNR, dB", totals.map((t) => median(t.snr)));
    row("delay spread, ms", totals.map((t) => median(t.spread)));
    row("offset size, Hz", totals.map((t) => median(t.offset)));
    row("timing error, samples", totals.map((t) => median(t.timing)));
    row("receive time, ms", totals.map((t) => t.micros / n / 1000));
  }
}
