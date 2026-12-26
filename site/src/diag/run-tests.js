// SPDX-License-Identifier: GPL-3.0-or-later
// Runs the diagnostics tests: order, level search, interruptions, and what each result means.
// No DOM use. Everything the browser provides is passed in, so it runs in Node.

import { AudioError } from '../audio/engine.js';
import { SEARCH_LEVELS, formatLevel } from './levels.js';
import { LinkListener, describeLink, describeUnfinished, linkEvents, makePlan, renderBlock } from './link.js';
import { analyzeLoop, makeLoopStimulus } from './loop-signal.js';
import { NET_GAME_ID, NET_SECONDS, NetMeter, describeNet } from './net.js';
import { encodeReport } from './report.js';

/** Gate 1: every tone in the modem band must reach this. */
export const PASS_SNR_DB = 12;

const TONES_KHZ = [15, 16, 17, 17.5, 18, 18.5, 19, 19.5, 20];
const BAND = TONES_KHZ.map((khz, index) => ({ khz, index })).filter(({ khz }) => khz >= 17.5 && khz <= 19.5);
/** Provisional: about 15 dB above what a phone microphone makes by itself in this band. */
const STRONG_NOISE_DBFS = -60;
const DELAY_CHANGE_MS = 4; // section 6.1
/** Path 3 leaves echo cancellation on, which removes the device's own sound: not hearing it is expected. */
const CANCELLING_PATH = 3;
/** How long LINK listens for a sender: longer than the longest run. */
const LINK_WAIT_S = 300;
/** Time for the hand that started the sender to move away. */
const LINK_LEAD_S = 2;
/** A NET run shorter than this says nothing about the network. */
const NET_MIN_S = 10;
/** When NET gives up waiting for the result of its match. */
const NET_LIMIT_S = NET_SECONDS + 20;
/** Slots a NET host stays on after its result, so that the others reach theirs. */
const NET_LINGER_SLOTS = 12;
/** Why a session ended, in words. */
const ENDINGS = {
  left: 'The session was left.',
  'host-left': 'The host left.',
  'host-lost': 'The host was not heard any more.',
  timeout: 'Joining took too long.',
  full: 'The group is full: six devices at most.',
  version: 'The other device runs a different version of the site. Reload both while online.',
  'in-match': 'That group has already started. Wait for it to finish, then join.',
  'no-sound': 'This device could not hear its own sound.',
};
/** Failures that no other audio path can avoid. */
const FATAL = ['S01', 'S02', 'S03', 'A01', 'A02'];

/** The user stopped the run. Not a fault, so it has no event code. */
export class Stopped extends Error {
  constructor() {
    super('stopped by the user');
    this.name = 'Stopped';
  }
}

// ---- Level search and its meaning -------------------------------------------

/** The delay moved so far during a run that the tones could not be located (see analyzeLoop). */
const DELAY_LOST_MS = 20;
const delayLost = (result) => result.delayVarMs !== null && result.delayVarMs > DELAY_LOST_MS;

/** Whether a LOOP measurement meets Gate 1. The delay must have been confirmed after the tones. */
export const loopPasses = (result) =>
  result.heard && result.delayVarMs !== null && BAND.every(({ index }) => result.snrDb[index] !== null && result.snrDb[index] >= PASS_SNR_DB);

/**
 * Tries levels in order until one passes, the microphone clips, or none is left. A level that failed while
 * clipping, or while the delay jumped, is tried once more: a knock or a glitch says nothing about the level.
 * @param {(levelDb: number, index: number) => Promise<object>} measure gives an analyzeLoop result
 * @param {readonly number[]} [levels]
 * @returns {Promise<{levelDb: number, result: object, reason: 'pass'|'clipped'|'last',
 *   runs: {levelDb: number, result: object}[]}>} the last level tried; rejects if `measure` does
 */
export async function searchLevel(measure, levels = SEARCH_LEVELS) {
  const runs = [];
  for (let i = 0; i < levels.length; i++) {
    const levelDb = levels[i];
    let result = await measure(levelDb, i);
    runs.push({ levelDb, result });
    if (!loopPasses(result) && (result.clipped || delayLost(result))) {
      result = await measure(levelDb, i);
      runs.push({ levelDb, result });
    }
    const reason = loopPasses(result) ? 'pass' : result.clipped ? 'clipped' : i === levels.length - 1 ? 'last' : null;
    if (reason) return { levelDb, result, reason, runs };
  }
  throw new RangeError('no transmit level to try');
}

/**
 * Events that a finished search justifies. Not hearing a quiet transmission is not a fault.
 * Clipping (A09) and a silent microphone (A06) are missing here because the audio engine reports them.
 */
export function loopEvents({ levelDb, result, reason, runs }, path = 0) {
  const events = [];
  const add = (code, detail) => events.push({ code, detail });
  if (reason === 'last' && levelDb === 0 && path !== CANCELLING_PATH) {
    const weak = BAND.filter(({ index }) => result.snrDb[index] !== null && result.snrDb[index] < PASS_SNR_DB);
    if (!result.heard) add('A07', 'chirps not heard at 0 dB');
    else if (weak.length) add('P03', `weak at 0 dB: ${weak.map((t) => t.khz).join(', ')} kHz`);
  }
  if (reason !== 'pass' && result.noiseFloorDbfs !== null && result.noiseFloorDbfs > STRONG_NOISE_DBFS) {
    add('P01', `noise ${Math.round(result.noiseFloorDbfs)} dBFS in 17.5–19.5 kHz`);
  }
  const delays = runs.filter((r) => r.result.heard).map((r) => r.result.delayMs);
  const spread = Math.max(0, ...runs.map((r) => r.result.delayVarMs ?? 0),
    delays.length ? Math.max(...delays) - Math.min(...delays) : 0);
  if (spread > DELAY_CHANGE_MS) add('A08', `delay varied by ${Math.round(spread)} ms`);
  return events;
}

// Rounded down, so that a tone just under the threshold does not read as if it had passed.
const formatSnr = (snr) => (snr === null ? 'not measured' : snr <= 0 ? '0 dB or below' : `${Math.floor(snr)} dB`);

/**
 * What a LOOP search found, in words.
 * @returns {{verdict: 'ok'|'warn'|'bad', headline: string, reading: string, advice: string,
 *   tones: {khz: number, snr: string, inBand: boolean, ok: boolean}[]}}
 */
export function describeLoop({ levelDb, result, reason }, path = 0) {
  const level = formatLevel(levelDb);
  const tones = TONES_KHZ.map((khz, i) => ({
    khz,
    snr: formatSnr(result.snrDb[i]),
    inBand: khz >= 17.5 && khz <= 19.5,
    ok: result.snrDb[i] !== null && result.snrDb[i] >= PASS_SNR_DB,
  }));
  if (!result.heard && path === CANCELLING_PATH && reason !== 'clipped') {
    return {
      verdict: 'warn',
      headline: 'Not heard, as expected',
      reading: 'Echo cancellation is on for this path, and it removes the device\u2019s own sound.',
      advice: '',
      tones,
    };
  }
  if (!result.heard) {
    return {
      verdict: 'bad',
      headline: 'Not heard',
      reading: `This device did not hear its own chirps at ${level}.`,
      advice: reason === 'clipped' ? 'The microphone is overloaded: find a quieter place, or lower the media volume.'
        : levelDb < 0 ? 'Try a higher level.'
          : 'Check that media sound is not muted, raise the media volume one step, and run again.',
      tones,
    };
  }
  const reached = tones.filter((t) => t.inBand && t.ok);
  const missed = tones.filter((t) => t.inBand && !t.ok);
  const delay = `Delay ${Math.round(result.delayMs)} ms, ${result.delayVarMs === null ? 'not confirmed at the end'
    : result.delayVarMs > DELAY_CHANGE_MS ? `varying by ${Math.round(result.delayVarMs)} ms` : 'steady'}.`;
  if (delayLost(result)) {
    return {
      verdict: 'warn',
      headline: `Delay jumped at ${level}`,
      reading: `The sound shifted during the test, so the tones could not be measured. ${delay}`,
      advice: 'Close other apps and tabs, then run again.',
      tones,
    };
  }
  if (BAND.every(({ index }) => result.snrDb[index] === null)) {
    return {
      verdict: 'warn',
      headline: `Levels not measured at ${level}`,
      reading: `Chirps heard, but the microphone gives pure silence between sounds, so there is no noise to compare with. ${delay}`,
      advice: 'Try another audio path or browser.',
      tones,
    };
  }
  if (!missed.length && result.delayVarMs === null) {
    return {
      verdict: 'warn',
      headline: `Delay not confirmed at ${level}`,
      reading: `17.5–19.5 kHz all reached ${PASS_SNR_DB} dB, but the closing chirps were not heard. ${delay}`,
      advice: 'Find a quieter place and run again.',
      tones,
    };
  }
  const pass = reason === 'pass';
  const reading = pass ? `17.5–19.5 kHz all reached ${PASS_SNR_DB} dB. ${delay}`
    : `${reached.length ? `Reached ${PASS_SNR_DB} dB: ${reached.map((t) => t.khz).join(', ')} kHz`
      : `No tone from 17.5 to 19.5 kHz reached ${PASS_SNR_DB} dB`}. ` +
      `Too weak: ${missed.map((t) => `${t.khz} (${t.snr})`).join(', ')}. ${delay}`;
  return {
    verdict: pass ? 'ok' : 'warn',
    headline: pass ? `Pass at ${level}` : `Below target at ${level}`,
    reading,
    advice: pass ? ''
      : reason === 'clipped' ? 'Stopped because the microphone clipped: find a quieter place, or lower the media volume.'
        : levelDb < 0 ? 'Try a higher level.'
          : 'Raise the media volume one step and run again.',
    tones,
  };
}

const NAMES = {
  ios: 'iOS or iPadOS', android: 'Android', desktop: 'a computer',
  webkit: 'WebKit', chromium: 'Chromium', gecko: 'Firefox',
};

/** What ENV found, in words. `opened` is false if there was no audio session to inspect. */
export function describeEnv(values, opened = true) {
  const browser = `${NAMES[values.engine] ?? 'Unknown browser'}${values.version === null ? '' : ` ${values.version}`} ` +
    `on ${NAMES[values.os] ?? 'an unknown system'}`;
  if (!opened) {
    return {
      verdict: 'bad', headline: 'Audio did not open',
      reading: `${browser}. The audio settings could not be read.`, advice: '',
    };
  }
  const state = (name, off) => `${name} ${off === null ? 'not reported' : off ? 'off' : 'still on'}`;
  const good = values.contextRate === 48000 && values.ecOff === true && values.nsOff === true;
  return {
    verdict: good ? 'ok' : 'warn',
    headline: good ? 'Audio is set up as wanted' : 'Audio settings differ',
    reading: `${browser}, ${values.contextRate / 1000} kHz, ${state('echo cancellation', values.ecOff)}, ` +
      `${state('noise suppression', values.nsOff)}.`,
    advice: '',
  };
}

// ---- Measuring ----------------------------------------------------------------

/** Collects samples [from, from + length) by their counter, whatever is missing staying zero. */
function captureRange(session, from, length, onProgress) {
  const samples = new Float32Array(length);
  let stop;
  const done = new Promise((resolve) => {
    stop = session.onCapture((block) => {
      const skip = Math.max(0, from - block.start);
      const at = block.start + skip - from;
      if (skip < block.samples.length && at < length) {
        samples.set(block.samples.subarray(skip, skip + Math.min(block.samples.length - skip, length - at)), at);
      }
      const have = block.start + block.samples.length - from;
      onProgress?.(Math.min(1, Math.max(0, have / length)));
      if (have >= length) {
        stop();
        resolve(samples);
      }
    });
  });
  return { done, stop: () => stop() };
}

/** Lets a newly opened microphone settle: some start with silence or a changing gain. */
async function settle(session, guard, seconds, onProgress) {
  const capture = captureRange(session, session.now(), Math.round(seconds * session.sampleRate), onProgress);
  try {
    await guard.race(capture.done);
  } finally {
    capture.stop();
  }
}

/** One LOOP measurement at one level, in an open session. */
async function measureLoop(session, guard, levelDb, onProgress) {
  const { samples, layout } = makeLoopStimulus(session.sampleRate, levelDb);
  // now() lags the hardware a little, so allow for more than that; try again if the page was slow.
  for (const lead of [0.15, 0.5, 1.5]) {
    const playStart = session.now() + Math.round(lead * session.sampleRate);
    const capture = captureRange(session, playStart, layout.length, onProgress);
    try {
      const { late } = await guard.race(session.play(samples, playStart));
      if (late) continue;
      const heard = await guard.race(capture.done);
      return analyzeLoop({ samples: heard, start: playStart, playStart, layout, sampleRate: session.sampleRate });
    } finally {
      capture.stop();
    }
  }
  throw new AudioError('A10', 'the device was too busy to start playback on time');
}

/** Turns a stop, an interruption, or audio that ceases to flow into a rejection of whatever is awaited. */
class Guard {
  /**
   * @param {(beat: () => void) => () => void} subscribe calls `beat` while audio flows
   * @param {number} stallMs
   * @param {boolean} [flowing] false: audio is only expected once the first beat has come
   */
  constructor(subscribe, stallMs, flowing = true) {
    this.failed = new Promise((_, reject) => { this.fail = reject; });
    this.failed.catch(() => {});
    let last = flowing ? Date.now() : Infinity;
    this.unsubscribe = subscribe(() => { last = Date.now(); });
    this.timer = setInterval(() => {
      if (Date.now() - last > stallMs) this.fail(new AudioError('A05', 'the microphone stopped delivering audio'));
    }, Math.min(500, stallMs));
  }

  race(promise) {
    return Promise.race([this.failed, promise]);
  }

  end() {
    clearInterval(this.timer);
    this.unsubscribe();
  }
}

// ---- Runner ---------------------------------------------------------------------

/**
 * Runs one job at a time. Each public run method must be called directly from a user tap: iOS opens
 * audio only then. They return false, doing nothing, while another job is running, and never reject.
 */
export class TestRunner {
  #job = null; // { stopped, guard, dropTap }

  /**
   * @param {object} deps
   * @param {typeof import('../audio/engine.js').openAudio} deps.openAudio
   * @param {typeof import('../session/client.js').openStation} [deps.openStation] for NET
   * @param {(message: object|null, self?: number|null) => void} [deps.onSlot] every `slot` message of a NET run;
   *   null when a run begins
   * @param {import('./events.js').EventLog} deps.log
   * @param {(session: object|null) => Promise<object>} deps.collect gives the ENV values
   * @param {() => Promise<{release: () => any}>} [deps.keepAwake]
   * @param {() => boolean} [deps.isHidden]
   * @param {(message: string|null, action?: () => void, label?: string) => void} [deps.askTap] shows a button
   *   whose tap calls `action` directly; null removes it
   * @param {(result: object) => void} deps.onResult
   * @param {(state: {message: string, fraction: number}|null) => void} [deps.onProgress] null when finished
   * @param {(samples: Float32Array, sampleRate: number) => void} [deps.onAudio] every captured block
   * @param {number} [deps.stallMs]
   * @param {number} [deps.linkWaitS] how long LINK listens in vain, in seconds of audio
   */
  constructor({
    openAudio, log, collect, keepAwake = async () => ({ release() {} }), isHidden = () => false,
    askTap = null, onResult, onProgress = () => {}, onAudio = null, stallMs = 3000,
    linkWaitS = LINK_WAIT_S, openStation = null, onSlot = () => {},
  }) {
    Object.assign(this, { openAudio, log, collect, keepAwake, isHidden, askTap, onResult, onProgress, onAudio, stallMs, linkWaitS,
      openStation, onSlot });
  }

  get busy() {
    return this.#job !== null;
  }

  /** Ends the current job. It is over once `busy` is false. */
  stop() {
    const job = this.#job;
    if (!job) return;
    job.stopped = true;
    job.guard?.fail(new Stopped());
    job.dropTap?.(new Stopped());
  }

  /** Call when the page is hidden: the system stops audio then, so nothing measured would be true. */
  interrupt(detail) {
    const guard = this.#job?.guard;
    if (guard) guard.fail(new AudioError('A05', detail));
  }

  /** ENV alone. */
  runEnv() {
    return this.#run((job) => this.#visit(job, { path: 0, env: true, levels: null }));
  }

  /**
   * LOOP on one path.
   * @param {number} path
   * @param {number|null} [levelDb] one fixed level, or null to search
   */
  runLoop(path, levelDb = null) {
    const levels = levelDb === null ? SEARCH_LEVELS : [levelDb];
    return this.#run((job) => this.#visit(job, { path, env: false, levels }));
  }

  /** ENV, then LOOP with a level search on each path in turn. */
  runAll(paths) {
    return this.#run(async (job) => {
      for (const [index, path] of paths.entries()) {
        const fatal = await this.#visit(job, {
          path, env: index === 0, levels: SEARCH_LEVELS, where: `Path ${path} (${index + 1} of ${paths.length})`,
        });
        if (fatal) return;
      }
    });
  }

  /**
   * LINK, sending side: plays every block of the plan until the end or until stopped.
   * @param {number} path
   * @param {{profileIds: number[], testBand?: boolean}} options
   */
  linkSend(path, options) {
    return this.#run((job) => this.#reportFailure('LINK', path, () =>
      this.#withSession(job, path, async (session, guard) => {
        const plan = makePlan({ ...options, senderPath: path });
        await settle(session, guard, LINK_LEAD_S, (fraction) =>
          this.onProgress({ message: 'Sending soon. The other device must be listening already.', fraction }));
        // Each block is queued as soon as the one before it starts, so even a long delay on this page does no harm.
        const queue = (block, start) => {
          const played = session.play(renderBlock(plan, block), start);
          played.catch(() => {}); // awaited below, unless the run ends first
          return played;
        };
        const lead = Math.round(0.5 * session.sampleRate);
        const sound = renderBlock(plan, plan.blocks[0]);
        const origin = session.now() + lead;
        let played = session.play(sound, origin);
        for (const block of plan.blocks) {
          const start = origin + block.offset;
          if ((await guard.race(played)).late) throw new AudioError('A10', 'the device was too busy to send on time');
          const next = plan.blocks[block.index + 1];
          if (next) played = queue(next, origin + next.offset);
          const shown = `Sending ${block.profile.name} at ${formatLevel(block.levelDb)}. ` +
            'Stop when the other device has finished.';
          const wait = captureRange(session, start, block.length,
            (fraction) => this.onProgress({ message: shown, fraction: (block.offset + fraction * block.length) / plan.length }));
          try {
            await guard.race(wait.done);
          } finally {
            wait.stop();
          }
        }
        this.onResult({ test: 'LINK', title: 'LINK sender', path, code: null, event: null, verdict: 'ok', headline: 'All sent',
          reading: 'Every block was sent. The codes are on the listening device.', advice: '' });
      })));
  }

  /**
   * LINK, listening side: gives one report for each profile the sender uses.
   * @param {number} path
   */
  linkListen(path) {
    return this.#run((job) => this.#reportFailure('LINK', path, () =>
      this.#withSession(job, path, async (session, guard) => {
        const begin = session.now();
        let unsubscribe;
        let results = 0;
        // Share of real time spent receiving: Gate 2 wants under 10%.
        const cost = { ms: 0, samples: 0 };
        const finished = new Promise((resolve, reject) => {
          const listener = new LinkListener({
            onResult: (result) => { results++; this.#linkResult(path, result, cost); },
            onUnfinished: (profiles) => {
              results++;
              this.onResult({ test: 'LINK', path, code: null, event: null, ...describeUnfinished(profiles) });
            },
          });
          unsubscribe = session.onCapture((block) => {
            try {
              const from = performance.now();
              const { locked } = listener;
              listener.feed(block);
              if (locked) {
                cost.ms += performance.now() - from;
                cost.samples += block.samples.length;
              }
              const { progress } = listener;
              const waited = (block.start - begin) / session.sampleRate;
              if (progress) {
                this.onProgress({ message: `Receiving ${progress.profile.name} at ${formatLevel(progress.levelDb)}: ` +
                  `${progress.good} of ${progress.frames} frames good`, fraction: progress.frames / 64 });
              } else if (!listener.done) {
                this.onProgress({ message: 'Listening. Start sending on the other device now.', fraction: 0 });
              }
              if (listener.done || (!listener.locked && waited > this.linkWaitS)) resolve(listener);
            } catch (error) {
              reject(error);
            }
          });
        });
        let listener;
        try {
          listener = await guard.race(finished);
        } finally {
          unsubscribe();
        }
        if (results) return;
        const garbled = listener.strayPreambles >= 8;
        if (garbled) this.log.add('P02', `${listener.strayPreambles} preambles, no frame`);
        this.onResult({ test: 'LINK', path, code: null, event: garbled ? 'P02' : null, verdict: 'bad',
          headline: 'No frames received',
          reading: garbled ? 'Preambles were heard, but no frame could be read.'
            : 'No sender was heard.',
          advice: 'Start listening first, then send, with the devices closer together.' });
      })));
  }

  #linkResult(path, result, cost) {
    for (const { code, detail } of linkEvents(result)) this.log.add(code, detail);
    const { profile, levelDb, senderPath, lost } = result;
    const code = encodeReport('LINK', {
      profile: profile.name, testBand: profile.testBand, startMissed: result.missedStart, path, senderPath, levelDb, lost,
      rawBerPct: result.rawBer === null ? null : 100 * result.rawBer, snrMedianDb: result.snrMedianDb, snrP10Db: result.snrP10Db,
      delaySpreadMs: result.delaySpreadMs, freqOffsetHz: result.freqOffsetHz,
    });
    const title = `LINK ${profile.name}${profile.testBand ? ' test band' : ''}`;
    const words = describeLink(result);
    const percent = Math.max(1, Math.round((100 * cost.ms) / (cost.samples / 48)));
    this.onResult({ test: 'LINK', title, path, code, event: null, ...words, reading: `${words.reading} Processor load ${percent}%.` });
  }

  /**
   * NET, hosting: offers a session of game 15 and starts its match when told to.
   * @param {number} path
   * @param {number} profileId
   */
  netHost(path, profileId) {
    return this.#run((job) => this.#reportFailure('NET', path, () =>
      this.#net(job, path, { type: 'host', gameId: NET_GAME_ID, profileId })));
  }

  /**
   * NET, joining the session another device hosts.
   * @param {number} path
   */
  netJoin(path) {
    return this.#run((job) => this.#reportFailure('NET', path, () => this.#net(job, path, { type: 'join' })));
  }

  async #net(job, path, request) {
    const hosting = request.type === 'host';
    const meter = new NetMeter();
    this.onSlot(null);
    // The station reports its own events and the audio's here; #open logs them.
    const station = await this.#open(job, path, (options) => this.openStation({
      ...options,
      onEvent: (event) => {
        options.onEvent(event);
        meter.receive({ type: 'event', ...event }, 0); // only their number matters
        // The modem worker died: nothing more will come.
        if (event.code === 'S06') job.guard?.fail(Object.assign(new AudioError('S06', event.detail), { logged: true }));
      },
    }));
    const guard = new Guard((beat) => station.on('slot', beat), this.stallMs, false);
    job.guard = guard;
    const subscriptions = [];
    let asking = null;
    const ask = (label, message, action) => {
      if (label === asking) return;
      asking = label;
      if (label === null) this.askTap?.(null);
      else this.askTap?.(message, () => { ask(null); action(); }, label);
    };

    try {
      if (job.stopped) throw new Stopped();
      if (this.isHidden()) throw new AudioError('A05', 'the page was hidden');
      let state = null;
      let lingering = null; // slots left before a host that has its figures leaves
      let finish;
      const finished = new Promise((resolve, reject) => {
        finish = resolve;
        const listen = (type, handle) => subscriptions.push(station.on(type, (message) => {
          try {
            meter.receive(message, station.now());
            handle?.(message);
          } catch (error) {
            reject(error);
          }
        }));
        const complete = () => {
          if (lingering !== null) return;
          this.#netResult(path, meter.result(station.now()), state);
          if (!hosting || state.ended) finish();
          else lingering = NET_LINGER_SLOTS;
        };
        const show = () => {
          const elapsed = meter.seconds(station.now());
          const count = state.players.filter((p) => !p.lost).length;
          const group = state.code ? `Code ${state.code}, ${count} device${count === 1 ? '' : 's'}` : '';
          const missing = state.missing?.length ? ` Not ready last time: device ${state.missing.map((id) => id + 1).join(', ')}.` : '';
          const message = lingering !== null ? 'Finishing, so that the others can too.' : {
            calibrating: 'Calibrating: short chirps.',
            checking: 'Listening for other groups.',
            found: `Another group is on the air, code ${state.code}.`,
            searching: 'Searching for the host.',
            joining: 'Host found, joining.',
            lobby: `${group}.${missing} ${!hosting ? 'Waiting for the host to start.'
              : count < 2 ? 'Waiting for devices to join.' : 'Start when every device is listed.'}`,
            arming: `${group}. Getting everyone ready.`,
            countdown: `${group}. Starting in ${state.countdown}.`,
            match: `${group}. ${Math.max(0, Math.ceil(NET_SECONDS - (elapsed ?? 0)))} s left.`,
            result: `${group}. Collecting the result.`,
          }[state.phase] ?? 'Starting.';
          this.onProgress({ message, fraction: elapsed === null ? 0 : Math.min(1, Math.max(0, elapsed / NET_SECONDS)) });
          return message;
        };

        listen('state', (message) => {
          state = message.state;
          if (state.ended === 'crashed') return; // reported as S06 already
          if (lingering !== null) {
            if (state.ended) finish();
            return;
          }
          const me = state.players.find((p) => p.self);
          const inGroup = ['lobby', 'arming', 'countdown', 'match'].includes(state.phase);
          if (!hosting && inGroup && state.gameId !== NET_GAME_ID) {
            this.onResult({ test: 'NET', path, code: null, event: null, verdict: 'warn', headline: 'That group is in a game',
              reading: `The group found (code ${state.code}) is playing a game, not running NET.`,
              advice: 'Move out of its hearing, or have your own group tap Host NET first.' });
            finish();
            return;
          }
          const text = show();
          const elapsed = meter.seconds(station.now());
          const over = (state.phase === 'result' && state.result?.final) || state.phase === 'lobby';
          if (elapsed !== null && (state.ended || (elapsed > 0 && over))) {
            complete();
          } else if (state.ended) {
            this.onResult({ test: 'NET', path, code: null, event: state.ended === 'no-sound' ? 'A07' : null, verdict: 'bad',
              headline: 'Did not start', reading: ENDINGS[state.ended] ?? state.ended, advice: '' });
            finish();
          } else if (state.phase === 'found') {
            ask('Host anyway', `${text} Stop and tap Join NET to join it.`, () => station.send({ ...request, force: true }));
          } else if (state.phase === 'lobby' && hosting) {
            const count = state.players.filter((p) => !p.lost).length;
            if (count < 2 || me?.ready) ask(null);
            else ask(`Start with ${count} devices`, text, () => station.send({ type: 'ready', ready: true }));
          } else {
            if (state.phase === 'lobby' && me && !me.ready) station.send({ type: 'ready', ready: true });
            ask(null);
          }
        });
        listen('match');
        listen('clock');
        listen('heard');
        listen('audio-lost', ({ detail }) => reject(new AudioError('A05', detail)));
        listen('slot', (message) => {
          this.onSlot(message, state?.self ?? null);
          if (lingering !== null) {
            if (--lingering <= 0) finish();
          } else if (state) {
            show();
            if (meter.seconds(station.now()) > NET_LIMIT_S) complete();
          }
        });
      });
      station.readNet = () => meter.read(station.now());
      station.send(request);
      try {
        await guard.race(finished);
      } catch (error) {
        if (lingering === null) throw error; // the figures are already shown
      }
    } finally {
      ask(null);
      job.guard = null;
      guard.end();
      for (const unsubscribe of subscriptions) unsubscribe();
      this.onProgress({ message: 'Telling the others that this device leaves.', fraction: 1 });
      await station.close();
    }
  }

  #netResult(path, figures, state) {
    if (figures.seconds < NET_MIN_S) {
      this.onResult({ test: 'NET', path, code: null, event: null, verdict: 'bad', headline: 'Did not finish',
        reading: `The run ended at once. ${ENDINGS[state.ended] ?? ''}`.trim(), advice: 'Run it again.' });
      return;
    }
    const { profile, slot, players, lossPct, txErrorMs, latencyMedianMs, latencyP95Ms, recalibrations, underruns } = figures;
    const code = encodeReport('NET', {
      profile, slot, players, lossPct, txErrorMs, latencyMedianMs, latencyP95Ms, recalibrations, underruns,
    });
    const words = describeNet(figures);
    if (state.ended) words.reading = `${words.reading} ${ENDINGS[state.ended] ?? ''}`.trim();
    this.onResult({ test: 'NET', path, code, event: null, ...words });
  }

  /**
   * Keeps the microphone open, feeding onAudio, until stopped.
   * @param {number} path
   */
  listen(path) {
    return this.#run((job) => this.#reportFailure('LISTEN', path, () =>
      this.#withSession(job, path, async (_session, guard) => {
        this.onProgress({ message: 'Listening', fraction: 0 });
        await guard.failed;
      })));
  }

  /**
   * Records raw audio and hands it over; nothing is stored here.
   * @param {number} path
   * @param {(samples: Float32Array, sampleRate: number) => void} onRecording
   * @param {number} [seconds]
   */
  record(path, onRecording, seconds = 10) {
    return this.#run((job) => this.#reportFailure('RECORD', path, () =>
      this.#withSession(job, path, async (session, guard) => {
        const capture = captureRange(session, session.now(), Math.round(seconds * session.sampleRate),
          (fraction) => this.onProgress({ message: `Recording ${seconds} s`, fraction }));
        try {
          onRecording(await guard.race(capture.done), session.sampleRate);
        } finally {
          capture.stop();
        }
      })));
  }

  /** Runs `body` synchronously up to its first await, so that it is still inside the tap. */
  async #run(body) {
    if (this.#job) return false;
    const job = { stopped: false, guard: null, dropTap: null };
    this.#job = job;
    let awake;
    try {
      const work = body(job);
      awake = this.keepAwake().catch(() => null);
      await work;
    } catch (error) {
      if (!(error instanceof Stopped)) {
        this.onResult({ test: 'ERROR', path: null, code: null, event: null, verdict: 'bad',
          headline: 'Unexpected error', reading: String(error?.message ?? error), advice: 'Reload the page and try again.' });
      }
    } finally {
      awake?.then((lock) => lock?.release());
      this.#job = null;
      this.onProgress(null);
    }
    return true;
  }

  #logError(error) {
    if (!error.logged) this.log.add(error.code, error.detail);
  }

  /** Opens a path, asking for another tap if the browser wants one. */
  async #open(job, path, opener = (options) => this.openAudio(options)) {
    const onEvent = ({ code, detail }) => {
      this.log.add(code, detail);
      // Audio was cut: whatever is being measured is no longer true.
      if (code === 'A05') job.guard?.fail(Object.assign(new AudioError('A05', detail), { logged: true }));
    };
    const open = () => {
      this.onProgress({ message: 'Opening audio. Allow the microphone if asked.', fraction: 0 });
      return opener({ path, onEvent });
    };
    try {
      return await open();
    } catch (error) {
      if (!error?.needsTap || !this.askTap || job.stopped) throw error;
    }
    return this.#afterTap(job, 'The browser needs another tap to start sound.', open);
  }

  /** Waits for a tap, then calls `action` inside it. */
  async #afterTap(job, message, action) {
    if (job.stopped) throw new Stopped();
    try {
      return await new Promise((resolve, reject) => {
        job.dropTap = reject;
        this.askTap(message, () => resolve(action()));
      });
    } finally {
      job.dropTap = null;
      this.askTap(null);
    }
  }

  async #withSession(job, path, body, opened = null) {
    const session = await (opened ?? this.#open(job, path));
    const guard = new Guard((beat) => session.onCapture(beat), this.stallMs);
    const unsubscribe = this.onAudio && session.onCapture(({ samples }) => this.onAudio(samples, session.sampleRate));
    job.guard = guard;
    try {
      if (job.stopped) throw new Stopped();
      if (this.isHidden()) throw new AudioError('A05', 'the page was hidden');
      return await body(session, guard);
    } finally {
      job.guard = null;
      guard.end();
      unsubscribe?.();
      await session.close();
    }
  }

  /** ENV and/or LOOP on one path in one session. Returns true if other paths cannot work either. */
  async #visit(job, { path, env, levels, where = `Path ${path}` }) {
    let envPending = env;
    const body = async (session, guard) => {
      if (envPending) {
        await this.#env(session, guard);
        envPending = false;
      } else {
        await settle(session, guard, 1, (fraction) => this.onProgress({ message: `LOOP: ${where}, getting ready`, fraction }));
      }
      if (levels) await this.#loop(session, guard, path, levels, where);
    };
    const fail = async (error) => {
      if (!(error instanceof AudioError)) throw error;
      this.#logError(error);
      const failure = { event: error.code, verdict: 'bad' };
      if (envPending) {
        // Still worth a code: it says what the browser offers.
        const values = await this.collect(null);
        this.onResult({ test: 'ENV', path: null, code: encodeReport('ENV', values), ...describeEnv(values, false), ...failure });
      }
      if (levels) {
        this.onResult({ test: 'LOOP', path, code: null, headline: 'Did not finish', reading: error.detail, advice: '', ...failure });
      }
      return FATAL.includes(error.code);
    };

    try {
      await this.#withSession(job, path, body);
      return false;
    } catch (error) {
      if (!(error instanceof AudioError) || error.code !== 'A05' || error.needsTap || !this.askTap) return fail(error);
      this.#logError(error);
    }
    // Interrupted, for example by a call or the screen locking: one more try when the user is back.
    try {
      const session = await this.#afterTap(job, 'The test was interrupted (A05). Keep this page open and the screen on.',
        () => this.#open(job, path));
      await this.#withSession(job, path, body, session);
      return false;
    } catch (error) {
      return fail(error);
    }
  }

  async #env(session, guard) {
    // Over a second of audio, so that a silent microphone shows (A06) and latencies are known.
    await settle(session, guard, 1.3, (fraction) => this.onProgress({ message: 'ENV: reading audio settings', fraction }));
    const values = await guard.race(this.collect(session));
    this.onResult({ test: 'ENV', path: null, code: encodeReport('ENV', values), event: null, ...describeEnv(values) });
  }

  async #loop(session, guard, path, levels, where) {
    const search = await searchLevel((levelDb, i) => {
      const step = levels.length > 1 ? `, level ${i + 1} of up to ${levels.length}` : '';
      return measureLoop(session, guard, levelDb, (fraction) =>
        this.onProgress({ message: `LOOP: ${where}, ${formatLevel(levelDb)}${step}`, fraction }));
    }, levels);
    for (const { code, detail } of loopEvents(search, path)) this.log.add(code, detail);
    const { result, levelDb } = search;
    const code = encodeReport('LOOP', {
      path, levelDb, snrDb: result.snrDb, delayMs: result.delayMs, delayVarMs: result.delayVarMs,
      noiseFloorDbfs: result.noiseFloorDbfs, clipped: result.clipped,
    });
    this.onResult({ test: 'LOOP', path, code, event: null, ...describeLoop(search, path) });
  }

  async #reportFailure(test, path, body) {
    try {
      await body();
    } catch (error) {
      if (!(error instanceof AudioError)) throw error;
      this.#logError(error);
      this.onResult({ test, path, code: null, event: error.code, verdict: 'bad', headline: 'Audio failed',
        reading: error.detail, advice: '' });
    }
  }
}
