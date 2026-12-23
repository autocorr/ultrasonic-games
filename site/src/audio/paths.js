// SPDX-License-Identifier: GPL-3.0-or-later
// The selectable audio routing methods (architecture section 4).

/** Audio paths. `id` is the value stored in report codes. */
export const AUDIO_PATHS = Object.freeze([
  Object.freeze({ id: 0, name: 'Standard', description: 'Processing off, default routing.' }),
  Object.freeze({ id: 1, name: 'Play and record', description: 'Processing off, audio session set to play-and-record.' }),
  Object.freeze({ id: 2, name: 'Media element', description: 'Processing off, sound sent through a media element to a chosen speaker.' }),
  Object.freeze({ id: 3, name: 'Echo cancellation on', description: 'Comparison and last resort.' }),
]);

/**
 * Ids of the paths this browser can run. Paths 0 and 3 need no optional features.
 * @param {object} [globals] object holding `navigator`, `HTMLMediaElement`, `AudioContext`
 * @returns {number[]}
 */
export function supportedPaths(globals = globalThis) {
  const ids = [0];
  const session = globals.navigator && globals.navigator.audioSession;
  if (session && 'type' in session) ids.push(1);
  const element = globals.HTMLMediaElement;
  const context = globals.AudioContext || globals.webkitAudioContext;
  if (element && 'setSinkId' in element.prototype &&
      context && 'createMediaStreamDestination' in context.prototype) ids.push(2);
  ids.push(3);
  return ids;
}
