// SPDX-License-Identifier: GPL-3.0-or-later
// Attacks, junk, aiming and the 24-bit network state (architecture section 8.1).

import { random, randomInt } from "../../shared/random.js";
import { VISIBLE_ROWS } from "./pieces.js";

export const PHASE = { playing: 0, lost: 1, left: 2 };
/** Aim choices. A number from 0 to 5 aims at that player. */
export const AIM = { random: 8, attackers: 9, badges: 10, finish: 11 };
export const NOBODY = 7;

export const MAX_PENDING = 12;
export const MAX_SENT = 20;
const MAX_BADGES = 4; // 25% each
const NEW_GAP_CHANCE = 0.3;
/** A bigger jump in one frame is believed only once a second frame agrees. */
const MAX_JUMP = 40;
/** A new attack total goes first until it has been sent this often. */
const PRIORITY_SENDS = 3;
const TOTAL_RANGE = 128;

const PLAIN = [0, 0, 1, 2, 4];
const SPIN = [0, 2, 4, 6];
const MINI = [0, 0, 1, 2];
const COMBO = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5];
const UNDER_ATTACK = [0, 0, 1, 3, 5, 7];

/**
 * Junk rows one clear is worth, before it cancels anything.
 * @param {{rows: number, spin?: "none"|"mini"|"full", combo?: number, backToBack?: boolean, perfect?: boolean,
 *   attackers?: number, badges?: number}} clear `combo` is 0 for the first clear in a row
 */
export function attackOf({ rows, spin = "none", combo = 0, backToBack = false, perfect = false, attackers = 0, badges = 0 }) {
  if (!rows) return 0;
  const base = (spin === "full" ? SPIN : spin === "mini" ? MINI : PLAIN)[rows];
  const sum = base + COMBO[Math.min(combo, COMBO.length - 1)] + (backToBack ? 1 : 0) + (perfect ? 4 : 0)
    + UNDER_ATTACK[Math.min(attackers, UNDER_ATTACK.length - 1)];
  return Math.min(MAX_SENT, Math.floor((sum * (4 + Math.min(badges, MAX_BADGES))) / 4));
}

export const newPeer = () => ({
  phase: PHASE.playing, height: 0, pending: 0, aims: [],
  total: 0, // rows sent to this phone so far, modulo 128
  suspect: null,
  lostTo: NOBODY, badges: 0, lostAt: 0, // set once out
});
export const newLine = () => ({ total: 0, sends: PRIORITY_SENDS, turn: 0 });

export const alive = (state, player) => state.peers[player]?.phase === PHASE.playing;
export const livingOpponents = (state) => state.opponents.filter((p) => alive(state, p));
export const attackersOf = (state) => livingOpponents(state).filter((p) => state.peers[p].aims.includes(state.self));
export const pendingRows = (state) => state.junk.reduce((sum, { rows }) => sum + rows, 0);

/** Badges a player holds: one for each player they finished, plus the badges those players held. */
export function badgesOf(state, player) {
  let count = 0;
  for (const p of state.opponents) {
    const peer = state.peers[p];
    if (p !== player && peer.phase !== PHASE.playing && peer.lostTo === player) count += 1 + peer.badges;
  }
  return count;
}

// ---- Aiming -------------------------------------------------------------------

/** Works out whom the next attack goes to. `again` makes the random choice choose anew. */
export function takeAim(state, again = false) {
  const living = livingOpponents(state);
  if (!living.length) return void (state.aims = []);
  if (living.includes(state.aim)) return void (state.aims = [state.aim]); // otherwise random, until that player is back

  let from = living;
  if (state.aim === AIM.attackers) {
    const attackers = attackersOf(state);
    if (attackers.length) return void (state.aims = attackers);
  } else if (state.aim > AIM.random) {
    const value = state.aim === AIM.badges ? (p) => badgesOf(state, p) : (p) => state.peers[p].height + state.peers[p].pending;
    const most = Math.max(...living.map(value));
    from = living.filter((p) => value(p) === most);
  }
  if (state.aims.length === 1 && from.includes(state.aims[0]) && !again) return;
  state.aims = [from[randomInt(state.aimRandom, from.length)]];
}

// ---- Junk ---------------------------------------------------------------------

/** Cancels own pending junk, then sends the rest. @returns {{cancelled: number, sent: number}} */
export function launch(state, rows) {
  let left = rows;
  while (left && state.junk.length) {
    const used = Math.min(left, state.junk[0].rows);
    state.junk[0].rows -= used;
    left -= used;
    if (!state.junk[0].rows) state.junk.shift();
  }
  const cancelled = rows - left;
  takeAim(state);
  if (!left || !state.aims.length) return { cancelled, sent: 0 };
  // Several targets share the attack; the odd rows go to a different one each time.
  const n = state.aims.length;
  state.aims.forEach((player, i) => {
    const share = Math.floor(left / n) + ((i + state.oddShare) % n < left % n ? 1 : 0);
    if (!share) return;
    const line = state.lines[player];
    line.total = (line.total + share) % TOTAL_RANGE;
    line.sends = 0;
  });
  state.oddShare = (state.oddShare + n - (left % n)) % n;
  takeAim(state, true);
  return { cancelled, sent: left };
}

/** Queues junk from another player, up to the most that can wait. */
export function receiveJunk(state, from, rows) {
  const room = Math.min(rows, MAX_PENDING - pendingRows(state));
  if (room <= 0 || state.phase !== PHASE.playing) return;
  state.junk.push({ from, rows: room, stage: 0, age: 0 });
  state.news.push({ type: "incoming", rows: room, from });
}

/** One tick for the first attack in line; later ones wait. Stage 0 warns, 1 warns again, 2 enters at the next landing without a clear. */
export function ageJunk(state, stageTicks) {
  const first = state.junk[0];
  if (!first || first.stage === 2 || ++first.age < stageTicks) return;
  first.stage++;
  first.age = 0;
}

/** The open column for the next attack. It usually stays where it was. */
export function nextGap(state, columns) {
  if (state.gap < 0) state.gap = randomInt(state.gapRandom, columns);
  else if (random(state.gapRandom) < NEW_GAP_CHANCE) {
    state.gap = (state.gap + 1 + randomInt(state.gapRandom, columns - 1)) % columns;
  }
  return state.gap;
}

// ---- Network state ------------------------------------------------------------

// A mask over the other five players leaves out the sender's own place.
const place = (sender, player) => (player > sender ? player - 1 : player);
const playerAt = (sender, bit) => (bit >= sender ? bit + 1 : bit);

/**
 * This player's state for one frame. Each frame carries the attack total for one opponent: a changed total first,
 * then all in turn. Call it once for each frame sent.
 */
export function readNet(state) {
  if (state.phase !== PHASE.playing) {
    return (state.lostTo << 21) | (Math.min(31, state.lostBadges) << 16) | Math.min(65535, Math.floor(state.lostAtTick / 6));
  }
  // Every fourth frame goes to whoever has waited longest, so constant attacks on one never silence another.
  const inTurn = ++state.sendTurn % 4 === 0;
  let to = state.self;
  let line = newLine();
  for (const p of livingOpponents(state)) {
    const other = state.lines[p];
    const sooner = inTurn || other.sends === line.sends ? other.turn < line.turn : other.sends < line.sends;
    if (to === state.self || sooner) [to, line] = [p, other];
  }
  line.sends = Math.min(PRIORITY_SENDS, line.sends + 1);
  line.turn = state.sendTurn;
  const mask = state.aims.reduce((bits, p) => bits | (1 << place(state.self, p)), 0);
  return (to << 21) | (line.total << 14) | (mask << 9) | (Math.min(31, state.height) << 4) | pendingRows(state);
}

/** Takes in one frame's state from another player. Repeats and gaps are harmless. */
export function applyNet(state, sender, phase, bits) {
  const peer = state.peers[sender];
  if (!peer || !state.opponents.includes(sender)) return;
  const was = peer.phase;
  peer.phase = phase;
  if (phase !== PHASE.playing) {
    // Leaving after a loss does not undo the loss.
    if (was === PHASE.playing || phase === PHASE.lost) {
      peer.lostTo = bits >>> 21;
      peer.badges = (bits >>> 16) & 31;
      peer.lostAt = bits & 65535;
    }
    peer.aims = [];
    if (was === PHASE.playing) state.news.push({ type: "out", player: sender, by: peer.lostTo });
  } else {
    peer.height = (bits >>> 4) & 31;
    peer.pending = bits & 15;
    peer.aims = [0, 1, 2, 3, 4].filter((bit) => (bits >>> 9) & (1 << bit)).map((bit) => playerAt(sender, bit));
    if (bits >>> 21 === state.self) takeTotal(state, sender, peer, (bits >>> 14) & 127);
  }
  takeAim(state);
}

function takeTotal(state, sender, peer, total) {
  const jump = (total - peer.total + TOTAL_RANGE) % TOTAL_RANGE;
  if (jump > MAX_JUMP) {
    const agrees = peer.suspect !== null && (total - peer.suspect + TOTAL_RANGE) % TOTAL_RANGE <= MAX_JUMP;
    if (!agrees) return void (peer.suspect = total);
  }
  peer.suspect = null;
  peer.total = total;
  // Going backwards means an earlier frame was wrong: start again from here.
  if (jump && jump < TOTAL_RANGE / 2) receiveJunk(state, sender, jump);
}

/** How full a stack looks, 0 to 1. */
export const danger = (height) => Math.min(1, height / VISIBLE_ROWS);
