// SPDX-License-Identifier: GPL-3.0-or-later
// Live spectrum on a canvas. Browser only.

import { spectrumDb } from './spectrum.js';

const SIZE = 4096;
const LOW_HZ = 5000;
const HIGH_HZ = 22000;
const TOP_DB = -20;
const BOTTOM_DB = -120;
const BAND = [17500, 19500];
const FRAME_MS = 80;

/**
 * @param {HTMLCanvasElement} canvas
 * @param {(text: string) => void} onPeak a few times a second, the strongest sound in the modem band
 * @returns {{push: (samples: Float32Array, sampleRate: number) => void, draw: () => void}}
 */
export function createSpectrumView(canvas, onPeak) {
  const recent = new Float32Array(SIZE);
  let rate = 48000;
  let smooth = null;
  let lastFrame = 0;
  let lastPeak = 0;
  let queued = false;

  const draw = () => {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const style = getComputedStyle(canvas);
    const colour = (name) => style.getPropertyValue(name).trim();
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.font = `12px ${style.fontFamily}`;

    const left = 34;
    const top = 20;
    const bottom = height - 20;
    const x = (hz) => left + ((hz - LOW_HZ) / (HIGH_HZ - LOW_HZ)) * (width - left - 1);
    const y = (db) => top + ((TOP_DB - Math.min(TOP_DB, Math.max(BOTTOM_DB, db))) / (TOP_DB - BOTTOM_DB)) * (bottom - top);

    g.lineWidth = 1;
    g.strokeStyle = colour('--line');
    g.fillStyle = colour('--muted');
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (let db = -40; db >= BOTTOM_DB; db -= 40) {
      g.beginPath();
      g.moveTo(left, y(db));
      g.lineTo(width, y(db));
      g.stroke();
      g.fillText(`\u2212${-db}`, left - 6, y(db));
    }
    g.fillText('dB', left - 6, 8);
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    for (const khz of [5, 10, 15, 20]) g.fillText(khz === 20 ? '20 kHz' : `${khz}`, Math.max(left + 4, x(khz * 1000)), height);

    // The modem band: bracketed by lines and named, not only coloured.
    g.strokeStyle = colour('--ink');
    g.fillStyle = colour('--ink');
    for (const hz of BAND) {
      g.beginPath();
      g.moveTo(Math.round(x(hz)) + 0.5, top - 4);
      g.lineTo(Math.round(x(hz)) + 0.5, bottom);
      g.stroke();
    }
    g.fillText('17.5–19.5', x(18500), top - 4);

    if (!smooth) return;
    const perBin = rate / SIZE;
    g.beginPath();
    g.strokeStyle = colour('--accent-1');
    g.lineWidth = 2;
    g.lineJoin = 'round';
    let started = false;
    for (let px = left; px < width; px++) {
      // The loudest bin under each pixel, so that a narrow tone never disappears.
      const hz = LOW_HZ + ((px - left) / (width - left - 1)) * (HIGH_HZ - LOW_HZ);
      const next = hz + (HIGH_HZ - LOW_HZ) / (width - left - 1);
      let db = BOTTOM_DB;
      for (let k = Math.round(hz / perBin); k <= Math.round(next / perBin); k++) db = Math.max(db, smooth[k] ?? BOTTOM_DB);
      if (started) g.lineTo(px, y(db));
      else g.moveTo(px, y(db));
      started = true;
    }
    g.stroke();
  };

  const frame = (time) => {
    queued = false;
    if (time - lastFrame < FRAME_MS) return;
    lastFrame = time;
    const { freqs, db } = spectrumDb(recent, rate, SIZE);
    // Rises at once, falls slowly: short chirps stay visible.
    smooth = smooth && smooth.length === db.length ? db.map((v, k) => Math.max(v, smooth[k] - 4)) : db;
    draw();
    if (time - lastPeak < 300) return;
    lastPeak = time;
    let best = -1;
    for (let k = 0; k < db.length; k++) {
      if (freqs[k] >= BAND[0] && freqs[k] <= BAND[1] && (best < 0 || smooth[k] > smooth[best])) best = k;
    }
    onPeak(`Strongest in 17.5–19.5 kHz: ${(freqs[best] / 1000).toFixed(1)} kHz at ` +
      `${smooth[best] <= -159 ? 'silence' : `\u2212${Math.abs(Math.round(smooth[best]))} dBFS`}`);
  };

  new ResizeObserver(draw).observe(canvas);
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', draw);
  draw();

  return {
    draw,
    push(samples, sampleRate) {
      rate = sampleRate;
      const count = Math.min(SIZE, samples.length);
      recent.copyWithin(0, count);
      recent.set(samples.subarray(samples.length - count), SIZE - count);
      if (!queued) {
        queued = true;
        requestAnimationFrame(frame);
      }
    },
  };
}
