// SPDX-License-Identifier: GPL-3.0-or-later
// Opens microphone and speaker on one AudioContext and one sample counter (architecture section 4).

import { countClipped } from './clipping.js';
import { supportedPaths } from './paths.js';

const MODEM_RATE = 48000;
const PROCESSOR = 'ug-audio-io';
const CLOSE_TIMEOUT_MS = 2000;

/** An audio failure, identified by an event code from architecture section 9.2. */
export class AudioError extends Error {
  /**
   * @param {string} code event code, such as 'A01'
   * @param {string} detail
   * @param {unknown} [cause]
   */
  constructor(code, detail, cause) {
    super(`${code}: ${detail}`);
    this.name = 'AudioError';
    this.code = code;
    this.detail = detail;
    /** True if the browser may only have wanted a user tap: trying again from one can succeed. */
    this.needsTap = false;
    if (cause !== undefined) this.cause = cause;
  }
}

const describe = (error) => (error && (error.message || error.name)) || String(error);

function withTimeout(promise, ms, code, detail) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AudioError(code, detail)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const needsTap = (error) => Object.assign(error, { needsTap: true });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Asks for the microphone, but does not wait for an answer for ever. */
function requestMicrophone(nav, constraints, ms) {
  const asked = nav.mediaDevices.getUserMedia(constraints);
  let gaveUp = false;
  // An answer that comes after the limit must not leave the microphone open.
  asked.then((stream) => { if (gaveUp) for (const t of stream.getTracks()) t.stop(); }, () => {});
  return withTimeout(asked, ms, 'A01', 'no answer to the microphone request').catch((error) => {
    gaveUp = true;
    throw error instanceof AudioError ? error : microphoneError(error);
  });
}

/**
 * Waits for the context to run, asking again: without a tap, or after the permission prompt, iOS can
 * leave the first resume() pending for ever, while a new one works once the microphone is open.
 */
async function waitUntilRunning(context, ms) {
  const deadline = Date.now() + ms;
  if (context.state !== 'running') Promise.resolve(context.resume()).catch(() => {});
  while (context.state !== 'running') {
    if (Date.now() >= deadline) throw needsTap(new AudioError('A05', `audio context stayed ${context.state}`));
    await sleep(20);
  }
}

function microphoneError(error) {
  const name = error && error.name;
  const code = name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError' ? 'A01'
    : name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError' ? 'A02'
      : 'A05'; // typically the microphone is held by a call or another app
  return new AudioError(code, `microphone: ${describe(error)}`, error);
}

/**
 * Creates the context at the device rate and, only if that is not 48 kHz, again requesting 48 kHz.
 * Synchronous, so that both attempts happen inside the user's tap (required on iOS).
 */
function createContext(Context) {
  let context;
  try {
    context = new Context();
  } catch (error) {
    throw new AudioError('S03', `no audio context: ${describe(error)}`, error);
  }
  if (context.sampleRate === MODEM_RATE) return context;
  const deviceRate = context.sampleRate;
  closeQuietly(context);
  try {
    context = new Context({ sampleRate: MODEM_RATE });
  } catch (error) {
    throw new AudioError('A03', `cannot open 48000 Hz (device rate ${deviceRate})`, error);
  }
  if (context.sampleRate !== MODEM_RATE) {
    const got = context.sampleRate;
    closeQuietly(context);
    throw new AudioError('A03', `asked for 48000 Hz, got ${got}`);
  }
  return context;
}

function closeQuietly(context) {
  try {
    return Promise.resolve(context.close()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

function pickSpeaker(devices) {
  return devices.find((d) => d.kind === 'audiooutput' && /speaker/i.test(d.label) &&
    !/earpiece|receiver|handset|headset|headphone/i.test(d.label));
}

/**
 * Opens audio. Must be called directly from a user tap, with nothing awaited before it.
 * @param {object} [options]
 * @param {number} [options.path] audio path 0-3, see paths.js
 * @param {(event: {code: string, detail: string}) => void} [options.onEvent] non-fatal events
 * @param {object} [options.globals] browser objects, replaceable for tests
 * @param {number} [options.timeoutMs] limit for each start-up step after permission
 * @param {number} [options.permissionMs] how long the permission prompt may stay unanswered
 * @returns {Promise<AudioSession>}
 * @throws {AudioError}
 */
export async function openAudio({ path = 0, onEvent, globals = globalThis, timeoutMs = 4000, permissionMs = 60000 } = {}) {
  const nav = globals.navigator;
  const Context = globals.AudioContext || globals.webkitAudioContext;
  if (globals.isSecureContext === false) throw new AudioError('S01', 'page is not served over HTTPS');
  if (!nav || !nav.mediaDevices || !nav.mediaDevices.getUserMedia) throw new AudioError('S02', 'no microphone API');
  if (!Context || !globals.AudioWorkletNode) throw new AudioError('S03', 'no audio worklet');
  if (!supportedPaths(globals).includes(path)) throw new RangeError(`audio path ${path} is not supported here`);

  const undo = []; // run in reverse order on failure and on close
  const release = async () => {
    while (undo.length) {
      try {
        // In order: routing is restored only after the context has closed.
        const step = undo.pop()();
        if (step) await Promise.race([step, sleep(CLOSE_TIMEOUT_MS)]);
      } catch {
        // Keep releasing the rest.
      }
    }
  };

  try {
    // Everything up to getUserMedia is synchronous, inside the user gesture.
    if (path === 1) {
      const previous = nav.audioSession.type;
      undo.push(() => { nav.audioSession.type = previous; });
      nav.audioSession.type = 'play-and-record';
    }
    const context = createContext(Context);
    undo.push(() => closeQuietly(context));
    if (!context.audioWorklet) throw new AudioError('S03', 'no audio worklet');
    Promise.resolve(context.resume()).catch(() => {});

    let output = context.destination;
    let element = null;
    let elementPlaying = null;
    if (path === 2) {
      output = context.createMediaStreamDestination();
      element = new globals.Audio();
      element.srcObject = output.stream;
      undo.push(() => { element.pause(); element.srcObject = null; });
      elementPlaying = Promise.resolve(element.play()).then(() => null, (error) => error || new Error('refused'));
    }

    const stream = await requestMicrophone(nav, {
      audio: { echoCancellation: path === 3, noiseSuppression: false, autoGainControl: false },
    }, permissionMs);
    undo.push(() => { for (const t of stream.getTracks()) t.stop(); });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new AudioError('A02', 'no audio track');

    await waitUntilRunning(context, timeoutMs);

    let sinkLabel = null;
    if (path === 2) {
      const failure = await withTimeout(elementPlaying, timeoutMs, 'A05', 'media element did not start')
        .catch((error) => error);
      if (failure) throw needsTap(new AudioError('A05', `media element: ${describe(failure)}`, failure));
      const choose = async () => {
        const speaker = pickSpeaker(await nav.mediaDevices.enumerateDevices());
        await element.setSinkId(speaker ? speaker.deviceId : '');
        return speaker ? speaker.label : 'default';
      };
      try {
        sinkLabel = await withTimeout(choose(), timeoutMs, 'A05', 'no answer');
      } catch (error) {
        throw new AudioError('A05', `output selection: ${describe(error)}`, error);
      }
    }

    try {
      const url = new URL('./worklet.js', import.meta.url).href;
      await withTimeout(context.audioWorklet.addModule(url), 3 * timeoutMs, 'S03', 'no answer');
    } catch (error) {
      throw new AudioError('S03', `worklet failed to load: ${describe(error)}`, error);
    }

    let source;
    try {
      // Firefox before 148 throws here when the microphone and context rates differ.
      source = context.createMediaStreamSource(stream);
    } catch (error) {
      const rate = track.getSettings && track.getSettings().sampleRate;
      throw new AudioError('A03', `cannot connect microphone (${rate || 'unknown'} Hz): ${describe(error)}`, error);
    }
    undo.push(() => source.disconnect());

    let node;
    try {
      node = new globals.AudioWorkletNode(context, PROCESSOR, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        // Keep the microphone's own channel layout: downmixing left-only stereo would halve it.
        channelCount: 2,
        channelCountMode: 'max',
      });
    } catch (error) {
      throw new AudioError('S03', `worklet node: ${describe(error)}`, error);
    }
    undo.push(() => {
      node.port.postMessage({ type: 'stop' });
      node.port.onmessage = null;
      node.disconnect();
    });

    // iOS can still interrupt the context while the steps above run.
    await waitUntilRunning(context, timeoutMs);
    const session = createSession({ context, node, track, path, onEvent, release, undo });
    session.sinkLabel = sinkLabel;
    source.connect(node);
    node.connect(output);
    // Do not return until samples flow, so now() is meaningful.
    await withTimeout(session.ready, timeoutMs, 'A05', 'no audio from the worklet');
    delete session.ready;
    return session;
  } catch (error) {
    await release();
    throw error instanceof AudioError || error instanceof RangeError
      ? error
      : new AudioError('A05', describe(error), error);
  }
}

function createSession({ context, node, track, path, onEvent, release, undo }) {
  const rate = context.sampleRate;
  const listeners = new Set();
  const pending = new Map();
  let nextId = 1;
  let counter = 0;
  let closing = null;
  let silent = 0;
  let silenceReported = false;
  let lastClip = -Infinity;
  let lastGap = -Infinity;
  let microphoneEnded = null;
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });

  const emit = (code, detail) => {
    if (closing || !onEvent) return;
    try {
      onEvent({ code, detail });
    } catch (error) {
      if (globalThis.reportError) globalThis.reportError(error);
    }
  };

  const checkLevels = (start, samples) => {
    const clipped = countClipped(samples);
    if (samples.every((v) => v === 0)) {
      silent += samples.length;
      if (silent > rate && !silenceReported) {
        silenceReported = true;
        emit('A06', 'microphone has delivered only zeros for over 1 s');
      }
    } else {
      silent = 0;
      silenceReported = false;
    }
    if (clipped && start - lastClip >= rate) {
      lastClip = start;
      emit('A09', `${clipped} clipped samples`);
    }
  };

  node.port.onmessage = ({ data }) => {
    if (closing) return;
    if (data.type === 'capture') {
      const { start, samples } = data;
      counter = start + samples.length;
      markReady();
      checkLevels(start, samples);
      for (const listener of listeners) {
        try {
          listener({ start, samples });
        } catch (error) {
          if (globalThis.reportError) globalThis.reportError(error);
        }
      }
    } else if (data.type === 'played') {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      entry.resolve({ started: !data.late, late: data.late });
    } else if (data.type === 'gap') {
      if (data.at - lastGap >= rate) {
        lastGap = data.at;
        emit('A10', `${data.length} samples skipped`);
      }
    }
  };

  node.onprocessorerror = () => emit('A05', 'the audio worklet stopped with an error');
  context.onstatechange = () => {
    if (closing || context.state === 'running' || context.state === 'closed') return;
    emit('A05', `audio context ${context.state}`);
    Promise.resolve(context.resume()).catch(() => {});
  };
  track.onended = () => {
    emit('A05', 'microphone stopped');
    if (!closing) microphoneEnded?.();
  };
  track.onmute = () => emit('A05', 'microphone muted by the system');
  undo.push(() => { node.onprocessorerror = null; context.onstatechange = null; track.onended = null; track.onmute = null; });

  const trackSettings = track.getSettings ? { ...track.getSettings() } : {};
  const processingOn = ['echoCancellation', 'noiseSuppression', 'autoGainControl']
    .filter((key) => trackSettings[key] !== undefined && trackSettings[key] !== false);
  if (path !== 3 && processingOn.length) emit('A04', `still on: ${processingOn.join(', ')}`);

  const ms = (seconds) => (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null);

  return {
    ready,
    sampleRate: rate,
    path,
    context,
    trackSettings,
    get baseLatencyMs() { return ms(context.baseLatency); },
    get outputLatencyMs() { return ms(context.outputLatency); },

    /** Sample counter just past the newest captured block; the true position is at or after this. */
    now: () => counter,

    /** @param {(block: {start: number, samples: Float32Array}) => void} callback */
    onCapture(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },

    /**
     * Gives the worklet a second port, see worklet.js. Throws if the browser cannot pass a port on.
     * @param {MessagePort} port
     */
    connect(port) {
      node.port.postMessage({ type: 'connect', port }, [port]);
    },

    /** @param {() => void} callback called if the microphone stops for good */
    onMicrophoneEnd(callback) {
      microphoneEnded = callback;
    },

    /**
     * Plays `samples` starting exactly at sample `atSample`, or not at all.
     * Resolves when playback starts, or when it is found to be too late.
     * @param {Float32Array} samples copied; the caller keeps its buffer
     * @param {number} atSample
     * @returns {Promise<{started: boolean, late: boolean}>}
     */
    play(samples, atSample) {
      if (closing) return Promise.reject(new AudioError('A05', 'audio session is closed'));
      if (!Number.isFinite(atSample)) return Promise.reject(new RangeError('atSample must be a number'));
      const id = nextId++;
      const copy = Float32Array.from(samples);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        node.port.postMessage({ type: 'play', id, at: Math.round(atSample), samples: copy }, [copy.buffer]);
      });
    },

    /** Stops the microphone, closes the context and restores routing. Safe to call repeatedly. */
    close() {
      if (!closing) {
        closing = release();
        for (const { reject } of pending.values()) reject(new AudioError('A05', 'audio session closed'));
        pending.clear();
        listeners.clear();
      }
      return closing;
    },
  };
}
