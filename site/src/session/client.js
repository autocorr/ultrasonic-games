// SPDX-License-Identifier: GPL-3.0-or-later
// The page's end of the modem: opens audio, starts the worker, and joins the two (architecture section 2).

import { AudioError, openAudio as openBrowserAudio } from '../audio/engine.js';

const WORKER_TIMEOUT_MS = 15000;
/** How long the first block may take to arrive at the worker through the worklet's port. */
const WIRE_TIMEOUT_MS = 500;
const RESUME_TIMEOUT_MS = 2000;
/** Saying twice that this phone leaves takes up to 5.1 s, in the lobby with profile E. */
const LEAVE_TIMEOUT_MS = 6000;
/** Less than this between the two clocks is jitter, not a standstill. */
const STANDSTILL_S = 0.1;
/** How far the estimate of now may run ahead of what the audio side has shown. */
const LEAD_S = 0.1;

const startWorker = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

function report(error) {
  if (globalThis.reportError) globalThis.reportError(error);
}

function guard(callback, argument) {
  try {
    callback?.(argument);
  } catch (error) {
    report(error);
  }
}

/**
 * Estimates the sample being captured now. The base is the worklet's own counter, as its blocks
 * report it, carried forward by the page's clock: the blocks arrive unevenly and late, never early,
 * so the largest difference seen is the best one. It never runs backwards.
 */
function createNow(audio, clock) {
  const rate = audio.sampleRate;
  const time = () => clock() * rate / 1000;
  let counter = audio.now();
  let at = time();
  let offset = counter - at;
  let last = 0;
  audio.onCapture(({ start, samples }) => {
    const p = time();
    counter = start + samples.length;
    const seen = counter - p;
    // Far below what was expected: the audio clock stood still. Else forget old extremes slowly (clock drift).
    offset = seen < offset - LEAD_S * rate ? seen : Math.max(seen, offset - (p - at) * 0.001);
    at = p;
  });
  return () => {
    const limit = Math.max(counter, (audio.context.currentTime || 0) * rate) + LEAD_S * rate;
    last = Math.max(last, Math.round(Math.min(time() + offset, limit)));
    return last;
  };
}

/** Sends 'skew' after a standstill of the audio clock, and 'audio-lost' if it does not come back. */
function watchInterruptions({ audio, page, wallClock, send, lost }) {
  const { context } = audio;
  const rate = audio.sampleRate;
  const read = () => ({ wall: wallClock() / 1000, audio: context.currentTime });
  const hidden = () => page?.visibilityState === 'hidden';
  let good = read(); // both clocks when audio last flowed
  let mark = null; // `good` from before a possible standstill
  let timer = null;

  const suspect = () => {
    mark ??= good;
    clearTimeout(timer);
    timer = null;
  };
  const retry = () => {
    if (hidden()) return;
    Promise.resolve(context.resume()).catch(() => {});
    timer ??= setTimeout(() => {
      timer = null;
      if (!hidden() && context.state !== 'running') lost(`audio context stayed ${context.state}`);
    }, RESUME_TIMEOUT_MS);
  };
  const onState = () => {
    if (context.state === 'running') return;
    suspect();
    if (context.state === 'closed') lost('audio context closed');
    else retry();
  };
  const onVisibility = () => {
    suspect();
    if (!hidden() && context.state !== 'running') retry();
  };

  context.addEventListener('statechange', onState);
  page?.addEventListener('visibilitychange', onVisibility);
  const offCapture = audio.onCapture(() => {
    if (context.state !== 'running') return;
    good = read();
    if (!mark || hidden()) return;
    const still = (good.wall - mark.wall) - (good.audio - mark.audio);
    mark = null;
    if (still > STANDSTILL_S) send({ type: 'skew', samples: Math.round(still * rate) });
  });
  audio.onMicrophoneEnd(() => lost('microphone stopped'));

  return () => {
    clearTimeout(timer);
    offCapture();
    context.removeEventListener('statechange', onState);
    page?.removeEventListener('visibilitychange', onVisibility);
  };
}

/** Passes audio between worklet and worker, for browsers where they cannot talk directly. */
function relay(audio, worker, onPlay) {
  let next = null;
  onPlay(({ id, at, samples }) => {
    audio.play(samples, at).then(
      ({ late }) => worker.postMessage({ type: 'played', id, late }),
      () => {}, // closed
    );
  });
  worker.postMessage({ type: 'relay' });
  audio.onCapture(({ start, samples }) => {
    if (next !== null && start !== next) worker.postMessage({ type: 'gap', at: next, length: start - next });
    next = start + samples.length;
    worker.postMessage({ type: 'capture', start, samples });
  });
}

/**
 * Starts the modem. Call directly from a tap, with nothing awaited before it.
 * @param {object} [options]
 * @param {number} [options.path] audio path, see audio/paths.js
 * @param {(event: {code: string, detail: string}) => void} [options.onEvent] audio and modem events
 * @param {typeof openBrowserAudio} [options.openAudio] replaceable for tests, as are the next four
 * @param {() => Worker} [options.makeWorker]
 * @param {Document} [options.page] for its visibility
 * @param {() => number} [options.clock] milliseconds, steady
 * @param {() => number} [options.wallClock] milliseconds, going on while the device sleeps: performance.now() may not
 * @returns {Promise<Station>}
 * @throws {AudioError} S06 if the worker does not start
 */
export async function openStation({
  path = 0, onEvent, openAudio = openBrowserAudio, makeWorker = startWorker,
  page = globalThis.document, clock = () => performance.now(), wallClock = () => Date.now(),
} = {}) {
  const event = (code, detail) => guard(onEvent, { code, detail });
  const noWorker = (detail, cause) => new AudioError('S06', detail, cause);

  let worker;
  try {
    worker = makeWorker();
  } catch (error) {
    throw noWorker(`cannot create the worker: ${error.message}`, error);
  }

  let onMessage = null; // set once the station exists
  let onPlay = null;
  let early = null; // the state, if one comes before the station exists
  let crashed = false;
  let station;
  let timer;
  let wired;
  let up;
  let failed;
  const started = new Promise((resolve, reject) => {
    up = resolve;
    failed = reject;
    timer = setTimeout(() => reject(noWorker('the worker did not start')), WORKER_TIMEOUT_MS);
  });
  const wire = new Promise((resolve) => { wired = resolve; });
  const crash = (detail) => {
    failed(noWorker(detail)); // only counts while opening
    if (crashed) return;
    crashed = true;
    if (!onMessage) return;
    event('S06', detail);
    onMessage({ type: 'state', state: { ...station.state, phase: 'ended', ended: 'crashed' } });
  };
  worker.onerror = (error) => {
    error.preventDefault?.();
    crash(error.message || 'the worker failed to load');
  };
  worker.onmessage = ({ data }) => {
    if (data.type === 'up') up();
    else if (data.type === 'wired') wired(true);
    else if (data.type === 'crash') crash(data.detail);
    else if (data.type === 'play') onPlay?.(data);
    else if (onMessage) onMessage(data);
    else if (data.type === 'state') early = data.state;
  };

  // Not awaited before this: the audio context must be created inside the tap (iOS).
  // The station reports clipping (A09): it knows which sound is this phone's own.
  const opening = openAudio({ path, onEvent: ({ code, detail }) => { if (code !== 'A09') event(code, detail); } });
  let audio;
  try {
    [audio] = await Promise.all([opening, started]);
  } catch (error) {
    worker.terminate();
    opening.then((late) => late.close(), () => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }

  try {
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ type: 'port', port: port1 }, [port1]);
    audio.connect(port2);
    timer = setTimeout(() => wired(false), WIRE_TIMEOUT_MS);
  } catch {
    wired(false);
  }
  const direct = await wire;
  clearTimeout(timer);
  if (crashed) {
    worker.terminate();
    await audio.close();
    throw noWorker('the worker stopped while starting');
  }
  if (!direct) relay(audio, worker, (handler) => { onPlay = handler; });

  const listeners = new Map();
  const dispatch = (message) => {
    for (const callback of listeners.get(message.type) ?? []) guard(callback, message);
  };
  const post = (message) => worker.postMessage(message);
  const stopWatching = watchInterruptions({
    audio, page, wallClock, send: post, lost: (detail) => dispatch({ type: 'audio-lost', detail }),
  });
  let closing = null;
  let left = null; // resolves close()'s wait for LEAVE

  station = {
    state: early,
    /** @type {null | (() => {phase: number, bits: number})} the game's state, for each 'want' */
    readNet: null,
    context: audio.context,
    now: createNow(audio, clock),
    send(message) {
      if (!closing) post(message);
    },
    on(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
      return () => { listeners.get(type)?.delete(callback); };
    },
    close() {
      closing ??= (async () => {
        stopWatching();
        const inSession = () => station.state && !['idle', 'ended'].includes(station.state.phase);
        // Without running audio, or a worker, LEAVE cannot go out.
        if (!crashed && audio.context.state === 'running') {
          post({ type: 'leave' });
          if (inSession()) {
            let limit;
            await new Promise((resolve) => {
              left = () => { if (!inSession()) resolve(); };
              limit = setTimeout(resolve, LEAVE_TIMEOUT_MS);
            });
            clearTimeout(limit);
          }
        }
        onMessage = null;
        onPlay = null;
        listeners.clear();
        await audio.close();
        worker.terminate();
      })();
      return closing;
    },
  };

  onMessage = (message) => {
    if (message.type === 'state') {
      station.state = message.state;
      left?.();
    } else if (message.type === 'want' && station.readNet) {
      try {
        const { phase, bits } = station.readNet();
        station.send({ type: 'net', id: message.id, phase, bits });
      } catch (error) {
        report(error); // no answer: the station sends the last state again
      }
    } else if (message.type === 'event') {
      event(message.code, message.detail);
    }
    dispatch(message);
  };

  return station;
}
