// SPDX-License-Identifier: GPL-3.0-or-later
// What versus games have in common: junk in waiting, aiming, badges, the pace, and the 24-bit network state
// (architecture section 8.1).

import { makeStream, randomInt } from "../../shared/random.js";

export const PHASE = { playing: 0, lost: 1, left: 2 };
/** Aim choices. A number from 0 to 5 aims at that player. */
export const AIM = { random: 8, attackers: 9, badges: 10, finish: 11 };
export const NOBODY = 7;

export const MAX_PENDING = 12; // whole rows
export const MAX_SENT = 20;
const MAX_BADGES = 4; // 25% each
/** A bigger jump in one frame is believed only once a second frame agrees. */
const MAX_JUMP = 40;
/** A new attack total goes first until it has been sent this often. */
const PRIORITY_SENDS = 3;
const TOTAL_RANGE = 128;

const UNDER_ATTACK = [0, 0, 1, 3, 5, 7];
const SPEED_UP_TICKS = 90 * 60;

const STREAM = { junk: 16, aim: 32 }; // plus the player's ID

/** What an attack becomes with the bonuses for players aiming at you and for badges. */
export function strengthen(rows, { attackers = 0, badges = 0 }) {
  const sum = rows + UNDER_ATTACK[Math.min(attackers, UNDER_ATTACK.length - 1)];
  return Math.min(MAX_SENT, Math.floor((sum * (4 + Math.min(badges, MAX_BADGES))) / 4));
}

/**
 * The part of a game's state that this module works on.
 * @param {{seed: number, self?: number, roster?: number[]}} options as given to the game
 * @param {{perRow?: number, joins?: boolean}} [junk] `perRow` is how many units of junk make one row; `joins` adds
 *   a new attack to the last one waiting if both are from the same player and it has not begun its second warning
 */
export function newVersus({ seed, self = 0, roster = [self] }, { perRow = 1, joins = false } = {}) {
  const opponents = roster.filter((p) => p !== self).sort((a, b) => a - b);
  const state = {
    self, opponents, players: opponents.length + 1,
    tick: 0, phase: PHASE.playing, lostAtTick: null, lostTo: NOBODY, lostBadges: 0,
    speedFrom: null, sent: 0,
    perRow, joins, junk: [], junkRandom: makeStream(seed, STREAM.junk + self), lastJunkFrom: NOBODY,
    aim: AIM.random, aims: [], aimRandom: makeStream(seed, STREAM.aim + self), oddShare: 0,
    peers: [], lines: [], sendTurn: 0,
    // What happened: `news` arrives between ticks and joins the next tick's `events`.
    news: [], events: [],
  };
  for (const p of opponents) {
    state.peers[p] = newPeer();
    state.lines[p] = newLine();
  }
  takeAim(state);
  return state;
}

export const isSolo = (state) => state.opponents.length === 0;

/** Starts a tick: takes in news and the aim, and begins the speed-up. @returns {boolean} whether play goes on */
export function beginTick(state, input) {
  state.events = state.news;
  state.news = [];
  state.tick++;
  if (state.phase !== PHASE.playing) return false;
  if (input.aim !== undefined && input.aim !== state.aim) {
    state.aim = input.aim;
    takeAim(state, true);
  }
  if (state.speedFrom === null && !isSolo(state)
    && (state.tick >= SPEED_UP_TICKS || (livingOpponents(state).length + 1) * 2 <= state.players)) {
    state.speedFrom = state.tick;
    state.events.push({ type: "faster" });
  }
  return true;
}

/** The level in a match: 1 until the speed-up, 2 after ten more seconds, then one more every 20. */
export const matchLevel = (state) => (state.speedFrom === null ? 1 : 1 + Math.floor(((state.tick - state.speedFrom) / 60 + 10) / 20));
/** How long each warning lasts. */
export const warningTicks = (state, level) => (state.speedFrom === null ? 150 : level < 7 ? 90 : 30);

export function lose(state) {
  state.phase = PHASE.lost;
  state.lostAtTick = state.tick;
  state.lostTo = state.lastJunkFrom;
  state.lostBadges = badgesOf(state, state.self); // later news must not change it
  state.events.push({ type: "lost" });
}

const newPeer = () => ({
  phase: PHASE.playing, height: 0, pending: 0, aims: [],
  total: 0, // rows sent to this phone so far, modulo 128
  suspect: null,
  lostTo: NOBODY, badges: 0, lostAt: 0, // set once out
});
const newLine = () => ({ total: 0, sends: PRIORITY_SENDS, turn: 0 });

export const alive = (state, player) => state.peers[player]?.phase === PHASE.playing;
export const livingOpponents = (state) => state.opponents.filter((p) => alive(state, p));
export const attackersOf = (state) => livingOpponents(state).filter((p) => state.peers[p].aims.includes(state.self));
const pendingUnits = (state) => state.junk.reduce((sum, { rows }) => sum + rows, 0);
export const pendingRows = (state) => Math.ceil(pendingUnits(state) / state.perRow);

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

/** Cancels own pending junk, then sends the rest. All in units of junk. @returns {{cancelled: number, sent: number}} */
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
  state.sent += left;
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
  const room = Math.min(rows, MAX_PENDING * state.perRow - pendingUnits(state));
  if (room <= 0 || state.phase !== PHASE.playing) return;
  const last = state.junk.at(-1);
  if (state.joins && last?.from === from && last.stage === 0) last.rows += room;
  else state.junk.push({ from, rows: room, stage: 0, age: 0 });
  state.news.push({ type: "incoming", rows: room, from });
}

/** One tick for the first attack in line; later ones wait. Stage 0 warns, 1 warns again, 2 enters at the next landing without a clear. */
export function ageJunk(state, stageTicks) {
  const first = state.junk[0];
  if (!first || first.stage === 2 || ++first.age < stageTicks) return;
  first.stage++;
  first.age = 0;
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

/** The 24 bits for a player who left without losing, at this time on the match clock in 0.1 s. */
export const leftBits = (tenths) => ((NOBODY << 21) | Math.min(65535, tenths)) >>> 0;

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
