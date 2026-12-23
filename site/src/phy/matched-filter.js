// SPDX-License-Identifier: GPL-3.0-or-later
// Finds copies of a known sound in a recording. Pure JavaScript.

import { fft } from './fft.js';

const EDGE_HZ = 300; // the pass band fades out between one and two of these beyond the template's band
const MIN_AMPLITUDE = 3e-5; // -90 dBFS: below this a "match" is numerical residue

/**
 * Prepares a normalised matched filter for recordings of up to `length` samples. The function returned gives
 * rho[i], near 1 where the signal from i onwards is a scaled copy of the template, and amplitude[i], the
 * scale of that copy. Both are limited to the template's band, and are zero where the template would run
 * past the end.
 * @param {{template: ArrayLike<number>, low: number, high: number, sampleRate: number, length: number}} options
 * @returns {(signal: ArrayLike<number>) => {rho: Float64Array, amplitude: Float64Array}}
 */
export function createMatchedFilter({ template, low, high, sampleRate, length }) {
  let size = 1;
  while (size < length + template.length) size *= 2;
  const hr = new Float64Array(size);
  const hi = new Float64Array(size);
  hr.set(template);
  fft(hr, hi);

  // Only this range of bins matters.
  const first = Math.max(1, Math.ceil(((low - 2 * EDGE_HZ) * size) / sampleRate));
  const last = Math.min(size / 2 - 1, Math.floor(((high + 2 * EDGE_HZ) * size) / sampleRate));
  const gains = new Float64Array(size / 2);
  let templateEnergy = 0;
  for (let k = first; k <= last; k++) {
    const f = (k * sampleRate) / size;
    const outside = f < low - EDGE_HZ ? low - EDGE_HZ - f : f > high + EDGE_HZ ? f - high - EDGE_HZ : 0;
    gains[k] = 0.5 + 0.5 * Math.cos((Math.PI * outside) / EDGE_HZ);
    hr[k] *= gains[k];
    hi[k] *= gains[k];
    templateEnergy += (2 * (hr[k] * hr[k] + hi[k] * hi[k])) / size;
  }

  return (signal) => {
    if (signal.length > length) throw new RangeError('signal is longer than the filter was made for');
    const xr = new Float64Array(size);
    const xi = new Float64Array(size);
    xr.set(signal);
    fft(xr, xi);
    // Analytic (positive-frequency only) signals, so magnitudes are envelopes, not carrier ripples.
    const bandR = new Float64Array(size);
    const bandI = new Float64Array(size);
    const corrR = new Float64Array(size);
    const corrI = new Float64Array(size);
    for (let k = first; k <= last; k++) {
      const br = xr[k] * gains[k];
      const bi = xi[k] * gains[k];
      bandR[k] = 2 * br;
      bandI[k] = 2 * bi;
      corrR[k] = 2 * (br * hr[k] + bi * hi[k]);
      corrI[k] = 2 * (bi * hr[k] - br * hi[k]);
    }
    fft(bandR, bandI, true);
    fft(corrR, corrI, true);

    const energy = new Float64Array(size + 1);
    for (let i = 0; i < size; i++) energy[i + 1] = energy[i] + (bandR[i] * bandR[i] + bandI[i] * bandI[i]) / 2;

    const rho = new Float64Array(signal.length);
    const amplitude = new Float64Array(signal.length);
    for (let i = 0; i + template.length <= signal.length; i++) {
      const match = Math.hypot(corrR[i], corrI[i]);
      const local = energy[i + template.length] - energy[i];
      if (local > 0 && match / templateEnergy >= MIN_AMPLITUDE) {
        rho[i] = match / Math.sqrt(templateEnergy * local);
        amplitude[i] = match / templateEnergy;
      }
    }
    return { rho, amplitude };
  };
}
