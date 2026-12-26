// SPDX-License-Identifier: GPL-3.0-or-later
// NET: what one device measures during a real match of game ID 15, and what the figures mean
// (architecture section 9). Pure: it is fed the station's messages and the present heard-time sample.

import { SAMPLE_RATE } from '../phy/profiles.js';

export const NET_GAME_ID = 15;
/** The match clock at which every device reports itself lost, which ends the match. */
export const NET_SECONDS = 60;
/** Gate 3: less than this from every peer, and a median latency below that with up to four devices. */
export const PASS_LOSS_PCT = 10;
export const PASS_LATENCY_MS = 1000;
const PASS_LATENCY_PLAYERS = 4;
/** A run that stopped before this is not the test. */
const FULL_SECONDS = 55;

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * The value below which a share `q` lies, of a mixture of even spreads: each segment holds `width` worth of
 * actions with latencies evenly from `from` to `from + width`.
 * @param {{from: number, width: number}[]} segments
 */
export function quantile(segments, q) {
  const edges = segments.flatMap(({ from, width }) => [[from, 1], [from + width, -1]]).sort((a, b) => a[0] - b[0]);
  if (!edges.length) return null;
  const wanted = q * segments.reduce((sum, s) => sum + s.width, 0);
  let [at] = edges[0];
  let below = 0;
  let density = 0;
  for (const [edge, change] of edges) {
    const next = below + density * (edge - at);
    if (density > 0 && next >= wanted - 1e-9) return at + (wanted - below) / density;
    below = next;
    at = edge;
    density += change;
  }
  return at;
}

export class NetMeter {
  #profile = null;
  #recalibrations = 0;
  #underruns = 0;
  #match = null; // { self, roster, startAt }
  #peers = new Map(); // id → { expected, heard, snr, covered, segments }
  #txErrorMs = null;
  #lost = false;

  /**
   * @param {{type: string}} message `state`, `match`, `clock`, `slot`, `heard` or `event` from the station
   * @param {number} now the present heard-time sample
   */
  receive(message, now) {
    if (message.type === 'state') this.#profile = message.state.profile ?? this.#profile;
    else if (message.type === 'event') {
      if (message.code === 'A08') this.#recalibrations++;
      if (message.code === 'A10') this.#underruns++;
    } else if (message.type === 'match') {
      const { self, roster, startAt } = message;
      this.#match = { self, roster: [...roster], startAt };
      this.#peers = new Map(roster.filter((id) => id !== self)
        .map((id) => [id, { expected: 0, heard: 0, snr: [], covered: 0, segments: [] }]));
      this.#txErrorMs = null;
      this.#lost = false;
    } else if (this.#match) {
      if (message.type === 'clock') this.#match.startAt = message.startAt;
      else if (message.type === 'slot') this.#slot(message, now);
      else if (message.type === 'heard') this.#heard(message, now);
    }
  }

  /** Seconds on the match clock, or null before a match is known. */
  seconds(now) {
    return this.#match ? (now - this.#match.startAt) / SAMPLE_RATE : null;
  }

  /** The 24-bit state for a frame whose payload is read now. */
  read(now) {
    const seconds = Math.max(0, this.seconds(now) ?? 0);
    this.#lost ||= seconds >= NET_SECONDS;
    // Once lost the state is the loss time, in 0.1 s, and stays the same.
    return this.#lost ? { phase: 1, bits: NET_SECONDS * 10 } : { phase: 0, bits: Math.floor(seconds * 100) };
  }

  #slot({ layout, player, sent, heard, snrDb, offset }, now) {
    if (layout !== 'match' || this.seconds(now) > NET_SECONDS) return;
    if (player === this.#match.self) {
      if (sent && offset !== null) this.#txErrorMs = Math.max(this.#txErrorMs ?? 0, (Math.abs(offset) * 1000) / SAMPLE_RATE);
      return;
    }
    const peer = this.#peers.get(player);
    if (!peer) return;
    peer.expected++;
    if (!heard) return;
    peer.heard++;
    if (snrDb !== null) peer.snr.push(snrDb);
  }

  /** The payload is here only now: `at` in the message is when its first sound arrived. */
  #heard({ sender, phase, bits }, now) {
    const peer = this.#peers.get(sender);
    if (!peer || phase > 1) return;
    // Actions up to the time this payload was read, and not carried by an earlier one, arrive with it.
    const read = Math.min(NET_SECONDS, phase === 0 ? bits / 100 : (bits & 0xffff) / 10);
    if (read <= peer.covered) return;
    peer.segments.push({ from: Math.max(0, this.seconds(now) - read), width: read - peer.covered });
    peer.covered = read;
  }

  /**
   * The figures of the run so far, keyed as in the NET report where they are part of it, or null without a match.
   * Actions that have not arrived count as arriving now.
   */
  result(now) {
    if (!this.#match) return null;
    const { self, roster } = this.#match;
    const seconds = Math.max(0, this.seconds(now));
    const end = Math.min(NET_SECONDS, seconds);
    const segments = [...this.#peers.values()].flatMap((peer) => (peer.covered < end
      ? [...peer.segments, { from: seconds - end, width: end - peer.covered }] : peer.segments));
    const ms = (q) => {
      const found = quantile(segments, q);
      return found === null ? null : 1000 * found;
    };
    const lossPct = Array(6).fill(null);
    const snrDb = Array(6).fill(null);
    for (const [id, peer] of this.#peers) {
      if (peer.expected) lossPct[id] = (100 * (peer.expected - peer.heard)) / peer.expected;
      snrDb[id] = median(peer.snr);
    }
    return {
      profile: this.#profile, slot: self, roster, players: roster.length, lossPct, snrDb, txErrorMs: this.#txErrorMs,
      latencyMedianMs: ms(0.5), latencyP95Ms: ms(0.95), recalibrations: this.#recalibrations, underruns: this.#underruns,
      seconds,
    };
  }
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/**
 * What a run found, in words, judged against Gate 3.
 * @returns {{verdict: 'ok'|'warn'|'bad', headline: string, reading: string, advice: string,
 *   devices: {name: string, loss: string, snr: string}[]}}
 */
export function describeNet(result) {
  const { profile, slot, roster, players, lossPct, snrDb, txErrorMs, latencyMedianMs, latencyP95Ms } = result;
  const peers = roster.filter((id) => id !== slot);
  // Rounded up, so that a loss just over the limit does not read as if it had passed.
  const devices = peers.map((id) => ({
    name: `Device ${id + 1}`,
    loss: lossPct[id] === null ? 'not measured' : `${Math.ceil(lossPct[id])}%`,
    snr: snrDb[id] === null ? 'not measured' : `${Math.floor(snrDb[id])} dB`,
  }));
  const lossy = peers.filter((id) => !(lossPct[id] < PASS_LOSS_PCT));
  const short = result.seconds < FULL_SECONDS;
  const judged = players <= PASS_LATENCY_PLAYERS;
  const slow = judged && !(latencyMedianMs < PASS_LATENCY_MS);

  const reading = [
    `${players} devices, profile ${profile ?? 'unknown'}; this is device ${slot + 1}.`,
    latencyMedianMs === null ? 'Latency not measured.'
      : `Latency ${seconds(latencyMedianMs)} typical, ${seconds(latencyP95Ms)} at the 95th percentile` +
        `${judged ? '' : ` (the 1 s limit is for up to ${PASS_LATENCY_PLAYERS} devices)`}.`,
    txErrorMs === null ? 'Own transmit timing not measured.' : `Own transmissions within ${Math.ceil(txErrorMs)} ms of the grid.`,
  ];
  if (short) reading.push(`The run ended after ${Math.floor(result.seconds)} of ${NET_SECONDS} s.`);

  const advice = [];
  if (short) advice.push('Keep every page open and in hearing, then run again.');
  if (lossy.length) advice.push('Move the devices closer together, facing each other, with the media volume at about half.');
  if (slow && !lossy.length) {
    advice.push(profile === 'E' || profile === 'R' ? 'Frames arrive, but slowly: try profile W or N.' : 'Frames arrive, but slowly.');
  }
  if (result.underruns || txErrorMs > 4) advice.push('Close other apps and tabs, and turn off battery saving.');
  if (result.recalibrations) advice.push('Do not plug in or pair audio devices while testing.');

  const bad = peers.some((id) => !(lossPct[id] < 50));
  const headline = short ? 'Cut short' : lossy.length ? 'Too many frames lost' : slow ? 'Too slow' : 'Pass';
  return {
    verdict: headline === 'Pass' ? 'ok' : bad ? 'bad' : 'warn',
    headline,
    reading: reading.join(' '),
    advice: advice.join(' '),
    devices,
  };
}
