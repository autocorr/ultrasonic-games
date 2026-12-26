// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import { packBody, unpackBody } from '../site/src/link/bodies.js';
import { FRAME_TYPE as TYPE } from '../site/src/link/frame.js';
import { makeRandom } from '../tools/channel.mjs';

test('bodies have the layout of the specification', () => {
  const cases = [
    ['BEACON', { sessionId: 0xabcd, roster: 0b000101, gameId: 9, version: 1, joinable: true }, '1010101111001101 000101 1001 0001 1 0'],
    ['JOIN', { nonce: 0x8001, version: 1 }, '1000000000000001 0001 000000000000'],
    ['GRANT', { nonce: 0xffff, slot: 5, result: 3, roster: 0b100001 }, '1111111111111111 101 011 100001 0000'],
    ['MEMBER', { ready: true, armed: false, matchNumber: 200, heard: 0b011111, about: 4, snrDb: 18, lastResult: 6, second: true },
      '1 0 11001000 011111 100 1001 110 1 00000'],
    ['START', { matchNumber: 255, countdown: 15, roster: 0b111111, gameId: 1, options: 0x81 }, '11111111 1111 111111 0001 10000001 00'],
    ['GAME', { phase: 1, heard: 0b110000, bits: 0x80ff01 }, '01 110000 100000001111111100000001'],
    ['LEAVE', { reason: 2 }, '0010 0000000000000000000000000000'],
    ['DIAG', { sequence: 0xabc, heard: 0b1, pattern: 0x2001 }, '101010111100 000001 10000000000001'],
  ];
  for (const [name, fields, bits] of cases) {
    const body = parseInt(bits.replaceAll(' ', ''), 2);
    assert.equal(packBody(TYPE[name], fields), body, name);
    assert.deepEqual(unpackBody(TYPE[name], body), fields, name);
  }
});

test('SNR goes in 2 dB steps, rounded down, and "not heard" is something else than weak', () => {
  const sent = (snrDb) => unpackBody(TYPE.MEMBER, packBody(TYPE.MEMBER, { snrDb })).snrDb;
  assert.deepEqual([null, -7, 0, 1.9, 2, 13.5, 28, 40].map(sent), [null, 0, 0, 0, 2, 12, 28, 28]);
});

test('any 32 bits can be read, and mean the same when sent again', () => {
  const random = makeRandom(1);
  for (let i = 0; i < 2000; i++) {
    const type = i % 8;
    const fields = unpackBody(type, Math.floor(random() * 2 ** 32));
    assert.deepEqual(unpackBody(type, packBody(type, fields)), fields);
  }
});
