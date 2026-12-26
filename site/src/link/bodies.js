// SPDX-License-Identifier: GPL-3.0-or-later
// The 32-bit bodies of the frame types (architecture section 6.2). Pure JavaScript.

import { FRAME_TYPE } from './frame.js';

export const PROTOCOL_VERSION = 1;

/** Names and sizes in bits, most significant first. No name: reserved. One bit: true or false. */
const FIELDS = {
  [FRAME_TYPE.BEACON]: [['sessionId', 16], ['roster', 6], ['gameId', 4], ['version', 4], ['joinable', 1], [null, 1]],
  [FRAME_TYPE.JOIN]: [['nonce', 16], ['version', 4], [null, 12]],
  [FRAME_TYPE.GRANT]: [['nonce', 16], ['slot', 3], ['result', 3], ['roster', 6], [null, 4]],
  [FRAME_TYPE.MEMBER]: [['ready', 1], ['armed', 1], ['matchNumber', 8], ['heard', 6], ['about', 3], ['snrDb', 4],
    ['lastResult', 3], ['second', 1], [null, 5]],
  [FRAME_TYPE.START]: [['matchNumber', 8], ['countdown', 4], ['roster', 6], ['gameId', 4], ['options', 8], [null, 2]],
  [FRAME_TYPE.GAME]: [['phase', 2], ['heard', 6], ['bits', 24]],
  [FRAME_TYPE.LEAVE]: [['reason', 4], [null, 28]],
  [FRAME_TYPE.DIAG]: [['sequence', 12], ['heard', 6], ['pattern', 14]],
};

const NOT_HEARD = 15;
const snrToBits = (snrDb) => (snrDb === null ? NOT_HEARD : Math.max(0, Math.min(NOT_HEARD - 1, Math.floor(snrDb / 2))));
const bitsToSnr = (bits) => (bits === NOT_HEARD ? null : 2 * bits);

/** @param {number} type @param {object} fields @returns {number} an unsigned 32-bit number */
export function packBody(type, fields) {
  let body = 0;
  for (const [name, size] of FIELDS[type]) {
    const value = name === null ? 0 : name === 'snrDb' ? snrToBits(fields.snrDb) : Number(fields[name]);
    body = (body << size) | (value & (2 ** size - 1));
  }
  return body >>> 0;
}

/** @param {number} type 0–7 @param {number} body any 32 bits @returns {object} */
export function unpackBody(type, body) {
  const fields = {};
  let left = 32;
  for (const [name, size] of FIELDS[type]) {
    left -= size;
    const value = (body >>> left) & (2 ** size - 1);
    if (name !== null) fields[name] = name === 'snrDb' ? bitsToSnr(value) : size === 1 ? value === 1 : value;
  }
  return fields;
}
