// SPDX-License-Identifier: GPL-3.0-or-later
// Short generated tones for game events. Kept below 12 kHz and a quarter of full scale, clear of the modem (architecture section 4).

const PEAK = 0.25;

/** Notes as [start ms, frequency Hz, length ms, share of the peak]. */
const NOTES = {
  shift: [[0, 330, 18, 0.12]],
  swap: [[0, 392, 22, 0.2]],
  rotate: [[0, 440, 24, 0.18]],
  hold: [[0, 392, 40, 0.25], [45, 523, 50, 0.25]],
  drop: [[0, 147, 60, 0.5]],
  lock: [[0, 196, 35, 0.3]],
  shoot: [[0, 587, 30, 0.25], [28, 880, 45, 0.25]],
  lift: [[0, 294, 50, 0.35], [45, 370, 50, 0.35], [90, 466, 80, 0.35]],
  clear: [[0, 523, 70, 0.45], [70, 659, 90, 0.45]],
  big: [[0, 523, 70, 0.6], [70, 659, 70, 0.6], [140, 784, 70, 0.6], [210, 1047, 160, 0.6]],
  chain: [[0, 659, 60, 0.6], [60, 784, 60, 0.6], [120, 988, 60, 0.6], [180, 1319, 180, 0.6]],
  danger: [[0, 277, 90, 0.5], [120, 277, 90, 0.5]],
  incoming: [[0, 233, 70, 0.4], [90, 233, 70, 0.4]],
  junk: [[0, 110, 140, 0.7]],
  faster: [[0, 587, 60, 0.4], [80, 587, 60, 0.4], [160, 880, 100, 0.4]],
  out: [[0, 494, 80, 0.4], [90, 370, 120, 0.4]],
  lost: [[0, 392, 140, 0.6], [150, 311, 140, 0.6], [300, 233, 300, 0.6]],
  won: [[0, 523, 110, 0.6], [120, 659, 110, 0.6], [240, 784, 110, 0.6], [360, 1047, 320, 0.6]],
  count: [[0, 440, 80, 0.4]],
};

/**
 * @param {AudioContext} context already allowed to play
 * @param {AudioNode} [output]
 */
export function makeSounds(context, output = context.destination) {
  const master = new GainNode(context, { gain: PEAK });
  const lowpass = new BiquadFilterNode(context, { type: "lowpass", frequency: 6000 });
  // Several sounds at once must still stay under the peak.
  const limit = new WaveShaperNode(context, { curve: Float32Array.from({ length: 257 }, (_, i) => Math.tanh((i - 128) / 128)) });
  limit.connect(lowpass).connect(master).connect(output);

  return {
    play(name) {
      if (context.state !== "running") return;
      for (const [at, frequency, length, level] of NOTES[name] ?? []) {
        const start = context.currentTime + at / 1000;
        const end = start + length / 1000;
        const tone = new OscillatorNode(context, { type: "triangle", frequency });
        const envelope = new GainNode(context, { gain: 0 });
        envelope.gain.setValueAtTime(0, start);
        envelope.gain.linearRampToValueAtTime(level, start + 0.004);
        envelope.gain.setValueAtTime(level, Math.max(start + 0.005, end - 0.012));
        envelope.gain.linearRampToValueAtTime(0, end);
        tone.connect(envelope).connect(limit);
        tone.start(start);
        tone.stop(end + 0.01);
      }
    },
  };
}

/** The sound for one game event, or null for none. */
export function soundFor(event) {
  if (event.type === "clear" && event.chain > 1) return "chain";
  if (event.type === "clear" && event.size) return event.size > 3 ? "big" : "clear";
  if (event.type === "clear") return event.rows === 4 || event.spin !== "none" || event.perfect ? "big" : "clear";
  return event.type in NOTES ? event.type : null;
}
