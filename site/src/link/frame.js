// SPDX-License-Identifier: GPL-3.0-or-later
// The 7-byte frame (architecture section 6.2). Pure JavaScript.

import { crc16 } from '../phy/coding.js';

export const FRAME_TYPE = Object.freeze({
  BEACON: 0, JOIN: 1, GRANT: 2, MEMBER: 3, START: 4, GAME: 5, LEAVE: 6, DIAG: 7,
});
/** Instead of a session ID, for frames that anyone may read: BEACON and DIAG. */
export const OPEN_SESSION = 0xffff;

/**
 * @param {{type: number, sender: number, cycle: number, body: number}} fields body is an unsigned 32-bit number
 * @param {number} sessionId
 * @returns {Uint8Array} 7 bytes
 */
export function packFrame({ type, sender, cycle, body }, sessionId) {
  const out = new Uint8Array(7);
  const view = new DataView(out.buffer);
  view.setUint8(0, (type << 5) | (sender << 2) | (cycle & 3));
  view.setUint32(1, body);
  view.setUint16(5, crc16(out.subarray(0, 5), sessionId));
  return out;
}

/** @returns {{type: number, sender: number, cycle: number, body: number}|null} null if the CRC is wrong */
export function unpackFrame(bytes, sessionId) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint16(5) !== crc16(bytes.subarray(0, 5), sessionId)) return null;
  const head = view.getUint8(0);
  return { type: head >> 5, sender: (head >> 2) & 7, cycle: head & 3, body: view.getUint32(1) };
}
