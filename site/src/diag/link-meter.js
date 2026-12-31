// SPDX-License-Identifier: GPL-3.0-or-later
// What one device can tell about the links of a match, whatever the game: frames lost in both directions, signal, silences
// (architecture section 9). Pure: it is fed the station's messages and the present heard-time sample.

import { SAMPLE_RATE } from '../phy/profiles.js';

export const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const newPeer = (at) => ({
  expected: 0, heard: 0, snr: [], // of this peer's frames, here
  reports: 0, missed: 0, // what this peer said about ours
  heardAt: at, heardUsAt: at, silence: 0, silenceOfUs: 0, // samples
  doubted: false, // it has missed us since it last heard us
  gone: false, fallen: false, // no longer expected; fallen silent (L03) rather than left
});

export class LinkMeter {
  recalibrations = 0;
  underruns = 0;
  #profile;
  #match = null; // { self, roster }
  #peers = new Map();
  #txErrorMs = null;

  /** @param {string|null} [profile] the name, if it is known already */
  constructor(profile = null) {
    this.#profile = profile;
  }

  /**
   * @param {{type: string}} message `state`, `match`, `slot`, `heard`, `lost` or `event` from the station
   * @param {number} now the present heard-time sample
   */
  receive(message, now) {
    if (message.type === 'state') this.#profile = message.state.profile ?? this.#profile;
    else if (message.type === 'event') {
      if (message.code === 'A08') this.recalibrations++;
      if (message.code === 'A10') this.underruns++;
      if (message.code === 'L03' && this.#peers.has(message.detail?.player)) this.#peers.get(message.detail.player).fallen = true;
    } else if (message.type === 'match') {
      const { self, roster, startAt } = message;
      this.#match = { self, roster: [...roster] };
      this.#peers = new Map(roster.filter((id) => id !== self).map((id) => [id, newPeer(startAt)]));
      this.#txErrorMs = null;
    } else if (message.type === 'slot') this.#slot(message, now);
    else if (message.type === 'heard') this.#heard(message, now);
    else if (message.type === 'lost' && this.#peers.has(message.player)) this.#peers.get(message.player).gone = true;
  }

  #slot({ layout, player, sent, heard, snrDb, offset }, now) {
    if (!this.#match || layout !== 'match') return;
    if (player === this.#match.self) {
      if (sent && offset !== null) this.#txErrorMs = Math.max(this.#txErrorMs ?? 0, (Math.abs(offset) * 1000) / SAMPLE_RATE);
      return;
    }
    const peer = this.#peers.get(player);
    if (!peer || (peer.gone && !heard)) return; // one that left, or fell silent for long, is not expected any more
    peer.gone = peer.fallen = false;
    peer.expected++;
    if (heard) {
      peer.heard++;
      peer.silence = Math.max(peer.silence, now - peer.heardAt);
      peer.heardAt = now;
      if (snrDb !== null) peer.snr.push(snrDb);
    }
  }

  /** Every frame of a match says whom its sender heard in the cycle before. */
  #heard({ sender, heardUs }, now) {
    const peer = this.#peers.get(sender);
    if (!peer || heardUs === undefined) return;
    if (peer.reports++ === 0) return; // about the lobby
    if (heardUs) {
      if (peer.doubted) peer.silenceOfUs = Math.max(peer.silenceOfUs, now - peer.heardUsAt);
      peer.heardUsAt = now;
      peer.doubted = false;
    } else {
      peer.missed++;
      peer.doubted = true;
    }
  }

  /**
   * The figures so far, or null without a match. Arrays have one entry for each player ID, null where nothing is known.
   * `lossPct` is what this device missed of each player, `missedPct` what each player missed of this device.
   */
  result(now) {
    if (!this.#match) return null;
    const { self, roster } = this.#match;
    const [lossPct, missedPct, snrDb, silenceS, silenceOfUsS] = Array.from({ length: 5 }, () => Array(6).fill(null));
    for (const [id, peer] of this.#peers) {
      if (peer.expected) lossPct[id] = (100 * (peer.expected - peer.heard)) / peer.expected;
      if (peer.reports > 1) missedPct[id] = (100 * peer.missed) / (peer.reports - 1);
      snrDb[id] = median(peer.snr);
      const until = peer.gone && !peer.fallen ? peer.heardAt : now;
      if (peer.expected) silenceS[id] = Math.max(0, peer.silence, until - peer.heardAt) / SAMPLE_RATE;
      if (peer.reports > 1) silenceOfUsS[id] = Math.max(0, peer.silenceOfUs, peer.doubted ? until - peer.heardUsAt : 0) / SAMPLE_RATE;
    }
    return {
      profile: this.#profile, slot: self, roster, players: roster.length, lossPct, missedPct, snrDb, silenceS, silenceOfUsS,
      txErrorMs: this.#txErrorMs, recalibrations: this.recalibrations, underruns: this.underruns,
    };
  }
}

const HIGH_LOSS_PCT = 10;

/** What to do about the worst link, in one or two sentences. */
export function adviseLink({ roster, slot, lossPct, missedPct }) {
  const name = (id) => `Player ${id + 1}`;
  const peers = roster.filter((id) => id !== slot);
  const worst = (values) => peers.reduce((best, id) => ((values[id] ?? -1) > (values[best] ?? -1) ? id : best), peers[0]);
  const from = worst(lossPct);
  const to = worst(missedPct);
  const bad = (value) => value !== null && value >= HIGH_LOSS_PCT;
  if (bad(lossPct[from]) && bad(missedPct[from])) return `${name(from)} and this phone often miss each other. Move closer, with the screens facing.`;
  const [missed, loss] = [missedPct[to] ?? -1, lossPct[from] ?? -1];
  if (missed >= loss && bad(missedPct[to])) return `${name(to)} often misses this phone. Move closer, and keep your hand off the speaker.`;
  if (bad(lossPct[from])) return `This phone often misses ${name(from)}. Move closer, and keep your hand off the microphone.`;
  return missed < 0 && loss < 0 ? 'The figures come with the first messages.' : 'Few messages are lost.';
}

/** How good the worst link is, from 0 to 3 bars, or null if nothing is known yet. */
export function linkBars({ lossPct, missedPct }) {
  const known = [...lossPct, ...missedPct].filter((value) => value !== null);
  if (!known.length) return null;
  const worst = Math.max(...known);
  return worst < 5 ? 3 : worst < HIGH_LOSS_PCT * 2 ? 2 : worst < 50 ? 1 : 0;
}
