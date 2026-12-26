// SPDX-License-Identifier: GPL-3.0-or-later

const CLIP_LEVEL = 0.99;

/** How many samples reach full scale. */
export function countClipped(samples) {
  let clipped = 0;
  for (let i = 0; i < samples.length; i++) if (samples[i] >= CLIP_LEVEL || samples[i] <= -CLIP_LEVEL) clipped++;
  return clipped;
}
