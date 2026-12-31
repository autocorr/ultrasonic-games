// SPDX-License-Identifier: GPL-3.0-or-later
// One phone's part in a session: lobby, match, result (architecture section 7). It is a client of Link and tells the page
// what happens in messages. Pure: no clock of its own, time is slots and samples of the link.
//
// The host's frames in a lobby (BEACON, GRANT, MEMBER, START) always lie in slot 0 of a lobby cycle, so any of them says where the
// lobby is. Every frame holds totals, so each handler below must give the same state if frames before it were lost or come twice.

import { FRAME_TYPE as TYPE, OPEN_SESSION } from '../link/frame.js';
import { PROTOCOL_VERSION, packBody, unpackBody } from '../link/bodies.js';
import { PROFILES } from '../phy/profiles.js';
import { matchSeed } from '../shared/random.js';
import { GRANT, Grants } from './grants.js';
import { Level } from './level.js';
import { LOBBY_SLOTS, cycleAt, findStart, lobbyLayout, matchLayout, nearestSlot, playerAt } from './layout.js';
import { GAME_PHASE, Match } from './match.js';

const HOST = 0;
/** All in cycles. */
const UNHEARD_CYCLES = 8;
const ARMING_CYCLES = 8;
const JOIN_CYCLES = 12;
const BEACON_ONLY_CYCLES = 3;
/** After this many without the reference player, the next one leads the grid. After as many with nobody in place, anyone does. */
const SILENT_CYCLES = 4;
/** A phone that has heard nobody in place for this long joins others elsewhere who hear each other. */
const ALONE_CYCLES = 2;
/** How old an SNR may be when it is reported. The host sends frames at a known level only every second cycle. */
const SNR_CYCLES = 2;
const HOST_SNR_CYCLES = 4;

/** A host sends a BEACON at least every second cycle. */
const LISTEN_SLOTS = 2 * LOBBY_SLOTS + 1;
const ARMING = 15; // countdown value in START
const COUNTDOWN = 2;
const RUNNING = 0; // the match goes on, and `options` is its cycle number
/** Why a join was refused. */
const REFUSALS = { [GRANT.full]: 'full', [GRANT.version]: 'version', [GRANT.inMatch]: 'in-match' };
/** After so many, a new player counts as lost if it stays silent. */
const PATIENT_GRANTS = 3;
/** So many slots after its own a member may answer START again. */
const SECOND_ANSWER = 3;
const LEAVE_SENDS = 2;
/** A payload can be fixed this many slots before it is sent. */
const SEND_LAG = 4;

const LAST_RESULT = { draw: 6, none: 7 };
const CODE_LETTERS = 'BCDFGHJKLMNPRSTV';

/** Whether only a lobby can hold this frame. */
const isLobbyFrame = (type, { countdown }) => type !== TYPE.GAME && type !== TYPE.LEAVE && !(type === TYPE.START && countdown === RUNNING);

const ALL_PLAYERS = 0b111111;
const bit = (id) => 1 << id;
const idsOf = (mask) => [0, 1, 2, 3, 4, 5].filter((id) => mask & bit(id));

/** Four letters by which players see that they are together. */
export const sessionCode = (sessionId) => [12, 8, 4, 0].map((shift) => CODE_LETTERS[(sessionId >> shift) & 15]).join('');

/** What this phone knows about another one. */
const newPeer = (slot) => ({
  heardSlot: slot,
  inMask: false, // decoded in its latest slot
  snrDb: null,
  measured: null, // {snrDb, slot}: from a frame sent at its regular level
  heardAtDb: null,
  ready: false,
  armed: null, // match number
});

export class Session {
  #makeLink;
  #random;
  #emit;
  #link = null;
  #level = null;
  #shown = ''; // latest state sent out
  #events = new Set(); // that go out once in a session

  #phase = 'idle';
  #ended = null;
  #hosting = null; // what `host` asked for
  #checkUntil = null;
  #sessionId = null;
  #self = null;
  #gameId = null;
  #roster = 0;
  #peers = [];
  #ready = false;
  /** Newest last. Each holds until the next one begins. */
  #layouts = [];
  #leaving = null;
  #onGridSlot = 0; // when a frame was last heard in its place, or the grid was taken from one

  // Host
  #grants = new Grants();
  #sinceBeacon = Infinity; // cycles
  #probeNext = false;
  #beaconOnlyUntil = 0;
  #aboutTurn = 0;
  #missing = [];

  // Not host
  #joining = null;
  #nonce = null;
  #absent = 0; // BEACONs in a row whose roster lacks this phone

  #matchNumber = 0; // host: latest one used
  #arming = null;
  /** The latest match, kept in the lobby after it. */
  #match = null;
  #startAt = null; // sample, as last told to the page
  #disputed = false; // G02 went out
  #net = null; // the game's latest answer

  /**
   * @param {{makeLink: (client: object, profile: object|null) => object, random: () => number, emit: (message: object) => void}} options
   */
  constructor({ makeLink, random, emit }) {
    this.#makeLink = makeLink;
    this.#random = random;
    this.#emit = emit;
  }

  // ---- From the page ------------------------------------------------------------

  host({ gameId, profileId, force = false }) {
    const profile = PROFILES[profileId];
    if (!profile || !['idle', 'ended', 'found'].includes(this.#phase)) return;
    this.#hosting = { gameId, force };
    if (this.#phase === 'found' && force && this.#link.profile === profile) this.#open();
    else this.#begin(profile, () => (force ? this.#open() : this.#listen('checking')));
    this.#update();
  }

  join() {
    if (this.#phase === 'found') this.#listen('searching');
    else if (['idle', 'ended'].includes(this.#phase)) this.#begin(null, () => this.#listen('searching'));
    this.#update();
  }

  leave() {
    if (['idle', 'ended'].includes(this.#phase) || this.#leaving) return;
    this.#sayGoodbye('left');
    this.#update();
  }

  ready({ ready }) {
    if (!['lobby', 'arming'].includes(this.#phase)) return;
    this.#ready = Boolean(ready);
    if (this.#isHost && !ready) this.#armingFailed([]);
    this.#update();
  }

  game({ gameId }) {
    if (!this.#isHost || this.#phase !== 'lobby' || gameId === this.#gameId) return;
    this.#gameId = gameId;
    this.#clearReady();
    this.#update();
  }

  /** The game's answer to `want`. */
  net({ id, phase, bits }) {
    if (!this.#inMatch || id < this.#match.start || id < (this.#net?.id ?? 0)) return;
    this.#net = { id, phase, bits };
    this.#match.setStanding(this.#self, phase, bits);
    this.#match.judge(this.#now());
    this.#update();
  }

  /** The audio stood still for about this many samples. */
  skew({ samples }) {
    if (!this.#link) return;
    const before = this.#now();
    this.#link.skew(samples);
    if (!this.#layouts.length) return;
    const away = this.#now() - before;
    const tooLong = this.#phase === 'lobby' && away >= UNHEARD_CYCLES * LOBBY_SLOTS;
    // Others were not silent while this phone was deaf. After a long time a host has lost its members, though, and a member its place.
    if (!tooLong || !this.#isHost) this.#shiftTimers(away);
    if (tooLong && !this.#isHost) this.#joinAgain(this.#now(), this.#self);
    this.#update();
  }

  // ---- From the link ------------------------------------------------------------

  onAudio(end) {
    if (this.#phase !== 'checking' || end < this.#checkUntil) return;
    this.#open();
    this.#update();
  }

  onApproach(slot) {
    if (this.#ownsMatchSlot(slot)) this.#emit({ type: 'want', id: slot });
  }

  frameFor(slot) {
    if (!this.#layouts.length) return null;
    const content = this.#contentFor(slot);
    this.#update();
    if (!content) return null;
    const { type, sender = this.#self, fields, probe = false } = content;
    const levelDb = (probe ? this.#level.probe() : this.#level.db) ?? 0;
    if (!probe) this.#level.sent(slot);
    return {
      type, sender, cycle: cycleAt(this.#layoutAt(slot), slot), body: packBody(type, fields), levelDb,
      sessionId: type === TYPE.BEACON ? OPEN_SESSION : this.#sessionId,
    };
  }

  onHeard(frame) {
    const { type, sender } = frame;
    if (sender >= LOBBY_SLOTS || type === TYPE.DIAG || frame.open !== (type === TYPE.BEACON)) return false;
    const fields = unpackBody(type, frame.body);
    if (type === TYPE.BEACON && !this.#isBeacon(sender, fields)) return false;
    let corrects = false;
    if (this.#phase === 'checking') {
      if (type === TYPE.BEACON) this.#found(fields);
    } else if (this.#phase === 'searching') {
      if (type === TYPE.BEACON) this.#meet(frame, fields);
    } else if (this.#layouts.length) {
      corrects = this.#hear(frame, fields);
    }
    this.#update();
    return corrects;
  }

  onSlotEnd(slot, { sent, late, heard, preamble, snrDb, offset }) {
    if (!this.#layouts.length) return;
    const layout = this.#layoutAt(slot);
    const owner = playerAt(layout, slot);
    const player = this.#isPlayer(owner) ? owner : null;
    this.#emit({ type: 'slot', slot, layout: layout.kind, player, sent, late, heard, preamble, snrDb, offset });
    if (player !== null && player !== this.#self) this.#peers[player].inMask = this.#peers[player].heardSlot >= slot;
    this.#pass(slot);
    this.#update();
  }

  // ---- Beginning and end --------------------------------------------------------

  #begin(profile, next) {
    this.#reset();
    this.#phase = 'calibrating';
    const link = this.#makeLink(this, profile);
    this.#link = link;
    link.sessionId = null;
    link.calibrate().then(
      () => { if (this.#link === link && this.#phase === 'calibrating') next(); },
      () => { if (this.#link === link && this.#phase === 'calibrating') this.#end('no-sound'); },
    ).then(() => this.#update());
  }

  #reset() {
    this.#ended = null;
    this.#sessionId = this.#self = this.#gameId = null;
    this.#roster = 0;
    this.#peers = [];
    this.#layouts = [];
    this.#leaving = this.#joining = this.#nonce = this.#arming = this.#match = this.#net = null;
    this.#ready = false;
    this.#level = null;
    this.#grants = new Grants();
    this.#missing = [];
    this.#matchNumber = 0;
    this.#onGridSlot = 0;
    this.#absent = 0;
    this.#events.clear();
  }

  #listen(phase) {
    this.#phase = phase;
    this.#sessionId = null;
    this.#link.search();
    this.#checkUntil = phase === 'checking' ? this.#link.end + LISTEN_SLOTS * this.#link.profile.slotLength : null;
  }

  #found({ sessionId }) {
    this.#phase = 'found';
    this.#sessionId = sessionId;
    this.#event('L01', { code: sessionCode(sessionId) });
  }

  /** Host: opens a session of its own. */
  #open() {
    this.#sessionId = Math.floor(this.#random() * OPEN_SESSION);
    this.#link.sessionId = this.#sessionId;
    this.#self = HOST;
    this.#gameId = this.#hosting.gameId;
    this.#roster = bit(HOST);
    this.#level = new Level(this.#link.profile.name);
    this.#sinceBeacon = Infinity;
    this.#beaconOnlyUntil = 0;
    this.#link.startGrid();
    this.#enterLobby(lobbyLayout(0));
  }

  /** Joining phone: a session's BEACON was heard. */
  #meet({ arrival, profile, cycle }, { sessionId, roster, gameId, version, joinable }) {
    this.#sessionId = sessionId;
    if (version !== PROTOCOL_VERSION) return this.#refuse('version');
    if (!joinable) return this.#refuse('full');
    const slot = cycle * LOBBY_SLOTS;
    this.#gameId = gameId;
    this.#roster = roster;
    this.#level = new Level(profile.name);
    this.#link.sessionId = sessionId;
    this.#link.lockTo({ arrival, slot, profile });
    this.#enterLobby(lobbyLayout(0));
    this.#joinAgain(slot);
  }

  #refuse(reason) {
    if (reason === 'version') this.#event('S05');
    else this.#event('L07', { reason });
    this.#end(reason);
  }

  #sayGoodbye(reason) {
    const slot = this.#now();
    if (this.#self === null || this.#others().length === 0) this.#end(reason);
    else this.#leaving = { reason, sends: LEAVE_SENDS, last: slot, until: slot + 2 * LOBBY_SLOTS + SEND_LAG };
  }

  #end(reason) {
    this.#phase = 'ended';
    this.#ended = reason;
    this.#layouts = [];
    this.#leaving = null;
  }

  // ---- Sending ------------------------------------------------------------------

  /** @returns {{type: number, sender?: number, fields: object, probe?: boolean}|null} */
  #contentFor(slot) {
    if (this.#phase === 'joining') return this.#joinContent(slot);
    const layout = this.#layoutAt(slot);
    if (playerAt(layout, slot) !== this.#self) return this.#secondAnswer(slot);
    if (this.#leaving) {
      if (this.#leaving.sends === 0) return null;
      this.#leaving.sends--;
      this.#leaving.last = slot;
      return { type: TYPE.LEAVE, fields: { reason: 0 } };
    }
    if (layout.kind === 'match') {
      if (!this.#match.final) return this.#gameContent(slot);
      if (!this.#isHost) return null;
      this.#returnToLobby(lobbyLayout(slot));
    }
    return this.#isHost ? this.#hostContent(slot) : this.#memberContent(slot);
  }

  #joinContent(slot) {
    const lobby = this.#layoutAt(slot);
    const position = playerAt(lobby, slot);
    const cycleStart = slot - position;
    const joining = this.#joining;
    if (joining.cycleStart !== cycleStart) {
      joining.cycleStart = cycleStart;
      const taken = this.#placesOfOthers(this.#roster) | joining.taken;
      const free = idsOf(ALL_PLAYERS & ~taken).filter((id) => id >= position);
      // Two phones that want the last place would collide for ever.
      const skip = joining.tries > 0 && free.length === 1 && this.#random() < 0.5;
      joining.slot = skip || !free.length ? null : cycleStart + free[Math.floor(this.#random() * free.length)];
    }
    if (joining.slot !== slot) return null;
    joining.tries++;
    return { type: TYPE.JOIN, sender: position, fields: { nonce: this.#nonce, version: PROTOCOL_VERSION }, probe: true };
  }

  #gameContent(slot) {
    if (this.#isHost && this.#someoneNeedsStart(slot)) {
      const { number, start, players, gameId } = this.#match;
      return this.#startContent({ number, players, gameId, options: (slot - start) / players.length }, RUNNING);
    }
    const { phase, bits } = this.#net ?? { phase: GAME_PHASE.playing, bits: 0 };
    this.#match.sending(phase, slot);
    return { type: TYPE.GAME, fields: { phase, bits, heard: this.#heardMask() } };
  }

  #startContent({ number, players, gameId, options }, countdown) {
    return { type: TYPE.START, fields: { matchNumber: number, countdown, roster: this.#maskOf(players), gameId, options } };
  }

  /**
   * A phone that was away since the arming cannot tell the match clock from GAME frames. While a player has not been heard in
   * the match, the host names its cycle every other time, and more rarely once the player counts as lost.
   */
  #someoneNeedsStart(slot) {
    const { start, players, standings } = this.#match;
    const cycle = (slot - start) / players.length;
    const absent = this.#others().map((id) => standings[id]).filter(({ met, left }) => !met && !left);
    return cycle > 0 && cycle < 256 && absent.some(({ silent }) => cycle % (silent ? 8 : 2) === 0);
  }

  #memberContent(slot) {
    // Nothing from the host for this long while armed: the match may have begun, and its slots are other ones.
    if (this.#arming && slot - this.#peers[HOST].heardSlot > SILENT_CYCLES * LOBBY_SLOTS) return null;
    const others = this.#others();
    const about = others[this.#aboutTurn++ % others.length];
    const armed = this.#arming !== null && this.#ready;
    const match = this.#match;
    return {
      type: TYPE.MEMBER,
      fields: {
        ready: this.#ready, armed, matchNumber: armed ? this.#arming.number : match?.number ?? 0,
        heard: this.#heardMask(), about, snrDb: this.#reportedSnr(about, slot),
        lastResult: armed ? LAST_RESULT.none : this.#lastResult(),
      },
    };
  }

  /**
   * The first players' own slots come too soon after START to answer it. So while arming, a member answers once more in a
   * free slot of the same cycle.
   */
  #secondAnswer(slot) {
    if (this.#phase !== 'arming' || this.#isHost || this.#leaving) return null;
    const place = playerAt(this.#layoutAt(slot), slot);
    if (place !== this.#self + SECOND_ANSWER || this.#isPlayer(place) || slot - place !== this.#arming.since) return null;
    const answer = this.#memberContent(slot);
    if (answer) answer.fields.second = true;
    return answer;
  }

  #hostContent(slot) {
    if (this.#arming === null) this.#tryArming(slot);
    else if (this.#others().every((id) => this.#peers[id].armed === this.#arming.number)) {
      this.#schedule({ ...this.#arming, start: slot + COUNTDOWN * LOBBY_SLOTS });
    } else if (slot >= this.#arming.since + ARMING_CYCLES * LOBBY_SLOTS) this.#armingFailed();

    const plan = this.#inMatch ? this.#match : this.#arming;
    if (plan) {
      const countdown = this.#inMatch ? (plan.start - slot) / LOBBY_SLOTS : ARMING;
      return this.#startContent(plan, countdown);
    }

    // GRANTs carry the roster too, so when several phones wait for one, fewer BEACONs will do.
    const beacon = this.#sinceBeacon >= (this.#grants.waiting > 1 ? 2 : 1) || slot < this.#beaconOnlyUntil;
    this.#sinceBeacon++;
    if (!beacon && this.#grants.waiting) return this.#grantContent(slot);
    // A host has no other way to say how it hears its members and whether it is ready.
    if (!beacon && this.#others().length) return this.#memberContent(slot);
    this.#sinceBeacon = 0;
    this.#probeNext = !this.#probeNext;
    return {
      type: TYPE.BEACON,
      fields: {
        sessionId: this.#sessionId, roster: this.#roster, gameId: this.#gameId, version: PROTOCOL_VERSION,
        joinable: this.#roster !== ALL_PLAYERS,
      },
      probe: this.#level.db === null || this.#probeNext,
    };
  }

  #grantContent(now) {
    const { nonce, slot, result, sends } = this.#grants.next();
    if (result === GRANT.accepted && sends <= PATIENT_GRANTS) this.#peers[slot].heardSlot = now; // it cannot be missed yet
    return { type: TYPE.GRANT, fields: { nonce, slot, result, roster: this.#roster }, probe: true };
  }

  #heardMask() {
    return this.#maskOf(this.#others().filter((id) => this.#peers[id].inMask));
  }

  #reportedSnr(about, slot) {
    const { measured } = this.#peers[about] ?? {};
    return measured && slot - measured.slot <= this.#snrAge(about) ? measured.snrDb : null;
  }

  #lastResult() {
    const winner = this.#match?.result?.winner ?? 'none';
    return LAST_RESULT[winner] ?? winner;
  }

  // ---- Hearing ------------------------------------------------------------------

  #isBeacon(sender, { sessionId, roster }) {
    return sender === HOST && sessionId !== OPEN_SESSION && (roster & bit(HOST)) !== 0;
  }

  /** A frame during a session. @returns {boolean} whether it may correct the grid */
  #hear(frame, fields) {
    const { type, sender } = frame;
    if (type === TYPE.BEACON && fields.sessionId !== this.#sessionId) {
      this.#event('P04', { code: sessionCode(fields.sessionId) });
      return false;
    }
    if (type === TYPE.JOIN) {
      if (this.#isHost) this.#askedToJoin(fields);
      return false;
    }
    if (sender === this.#self) {
      this.#event('L04');
      if (!this.#isHost && this.#phase === 'lobby') this.#joinAgain(this.#now());
      return false;
    }
    const slot = this.#place(frame, fields);
    if (slot === null) return false;

    const { snrDb, cycle } = frame;
    const follow = this.#follows(sender, fields.heard ?? 0, slot);
    // Off the grid, one of the two has to move, never both: the one that hears nobody else. Two that are both alone must not swap
    // grids either, so the lower number waits longer.
    const { length } = this.#layoutAt(slot).players;
    const inCompany = ((fields.heard ?? 0) & ~bit(this.#self)) !== 0;
    const patience = inCompany ? ALONE_CYCLES : sender < this.#self ? SILENT_CYCLES : UNHEARD_CYCLES;
    const alone = slot - this.#onGridSlot >= patience * length;
    const strayed = fields.heard !== undefined && !inCompany
      && this.#others().some((id) => id !== sender && slot - this.#peers[id].heardSlot < SILENT_CYCLES * length);
    if (slot !== frame.slot && ((follow && !strayed) || (this.#isPlayer(sender) && (this.#link.unsure || alone)))) {
      this.#link.lockTo({ arrival: frame.arrival, slot, profile: frame.profile });
      this.#level.restart();
      this.#onGridSlot = slot;
    } else if (slot === frame.slot) this.#onGridSlot = slot;
    if (sender === HOST && isLobbyFrame(type, fields)) this.#hostInLobby(type, slot, cycle);

    if (this.#isPlayer(sender)) {
      const peer = this.#peers[sender];
      peer.heardSlot = Math.max(peer.heardSlot, slot);
      peer.inMask = true;
      peer.snrDb = snrDb;
      const probe = type === TYPE.BEACON || type === TYPE.GRANT;
      if (!probe || this.#reportedSnr(sender, slot) === null) peer.measured = { snrDb, slot };
    }
    switch (type) {
      case TYPE.BEACON: this.#onBeacon(fields, slot); break;
      case TYPE.GRANT: if (sender === HOST) this.#onGrant(fields, slot); break;
      case TYPE.MEMBER: this.#onMember(sender, fields, slot); break;
      case TYPE.START: if (sender === HOST) this.#onStart(fields, slot); break;
      case TYPE.GAME: this.#onGame(frame, fields, slot); break;
      case TYPE.LEAVE: this.#onLeave(sender, slot); break;
    }
    return follow;
  }

  /** The slot a frame was sent in, from the grid or else from its sender and cycle number. Null: it does not fit. */
  #place({ type, sender, cycle, slot, arrival }, fields) {
    const expected = slot ?? this.#link.slotAt(arrival);
    const runs = type === TYPE.START && fields.countdown === RUNNING;
    if (runs && !this.#inMatch) return Math.round(expected); // it brings its own reckoning
    if (type === TYPE.GAME && !this.#inMatch) {
      if (this.#phase === 'joining') return Math.round(expected);
      return this.#startLate({ sender, cycle, expected, exact: slot !== null });
    }
    const inMatchSlots = type === TYPE.GAME || runs || (type === TYPE.LEAVE && this.#layoutAt(Math.round(expected)).kind === 'match');
    if (this.#inMatch && !inMatchSlots && type !== TYPE.LEAVE) {
      // Back in the lobby, or not yet out of it. Only the host says where the lobby is.
      if (this.#phase !== 'countdown') return sender === HOST ? Math.round(expected) : null;
    }
    const layout = inMatchSlots ? this.#layouts.at(-1) : this.#layouts.findLast(({ kind }) => kind === 'lobby');
    const place = fields.second ? sender + SECOND_ANSWER : sender;
    const fits = slot !== null && playerAt(layout, slot) === place && cycleAt(layout, slot) === cycle;
    if (fits || (slot !== null && (type === TYPE.LEAVE || (sender === HOST && !inMatchSlots)))) return slot;
    // Between slots, or in a wrong one: a grid may be off by whole slots.
    return slot === null || type === TYPE.GAME ? nearestSlot(layout, place, cycle, expected) : null;
  }

  /**
   * Whether this phone's grid follows that player's: the lowest-numbered one heard of late. A phone that hears nobody below itself
   * is followed by others, unless one of them hears such a player.
   */
  #follows(sender, heardBySender, slot) {
    if (this.#isHost || !this.#isPlayer(sender)) return false;
    const recent = slot - SILENT_CYCLES * this.#layoutAt(slot).players.length;
    if (this.#others().some((id) => id < sender && this.#peers[id].heardSlot > recent)) return false;
    return this.#self === null || sender < this.#self || (heardBySender & (bit(this.#self) - 1)) !== 0;
  }

  /** The host sends lobby frames: whatever this phone thought, there is a lobby, and a cycle of it begins with this slot. */
  #hostInLobby(type, slot, cycle) {
    if (this.#isHost) return;
    const layout = lobbyLayout(slot, cycle);
    if (this.#inMatch && this.#phase !== 'countdown') this.#returnToLobby(layout);
    else if (!this.#inMatch) {
      this.#layouts = [layout];
      if (this.#arming && type !== TYPE.START) this.#armingFailed();
    }
  }

  #onBeacon({ roster, gameId }, slot) {
    if (gameId !== this.#gameId) this.#ready = false;
    this.#gameId = gameId;
    this.#setRoster(roster);
    if (this.#phase !== 'joining') return this.#countAbsence(roster);
    const joining = this.#joining;
    joining.taken = joining.tries === 0 ? this.#placesOfOthers(roster) : joining.taken & roster;
    if (roster !== joining.taken) joining.since = slot; // a new player who may be this phone: wait for the GRANT
    this.#checkFull();
  }

  /** Dropped by the host: join again after two such frames in a row, as one may be older than this phone's GRANT. */
  #countAbsence(roster) {
    this.#absent = roster & bit(this.#self) ? 0 : this.#absent + 1;
    if (this.#absent >= 2) this.#joinAgain(this.#now(), this.#self);
  }

  #onGrant({ nonce, slot: id, result, roster }, slot) {
    if (this.#phase !== 'joining') {
      if (id === this.#self && nonce !== this.#nonce && result === GRANT.accepted) { // the place was given away
        this.#event('L04');
        this.#joinAgain(slot);
      }
      return;
    }
    if (nonce !== this.#nonce) {
      if (result === GRANT.accepted) {
        this.#joining.taken |= bit(id) & ALL_PLAYERS;
        this.#joining.since = slot; // the host is busy with the others
      }
      this.#checkFull();
    } else if (result !== GRANT.accepted) {
      if (REFUSALS[result]) this.#refuse(REFUSALS[result]);
    } else if (id !== HOST && id < LOBBY_SLOTS && roster & bit(id)) {
      this.#self = id;
      this.#joining = null;
      this.#absent = 0;
      this.#phase = 'lobby';
      this.#setRoster(roster);
      this.#level.answered();
    }
  }

  /** Joining is hopeless once every place is known to be somebody else's. */
  #checkFull() {
    if (this.#joining.taken === ALL_PLAYERS) this.#refuse('full');
  }

  #onMember(sender, { ready, armed, matchNumber, about, snrDb, lastResult }, slot) {
    if (this.#phase === 'joining') {
      this.#joining.taken |= bit(sender);
      if (sender === this.#joining.place) this.#joining.place = null;
    }
    if (!this.#isPlayer(sender) || this.#phase === 'joining') return;
    const peer = this.#peers[sender];
    peer.ready = ready;
    peer.armed = armed ? matchNumber : null;
    if (about === this.#self) {
      peer.heardAtDb = snrDb;
      this.#level.report(sender, snrDb, { slot, age: this.#snrAge(this.#self), listeners: this.#others() });
    }
    const mine = this.#lastResult();
    if (!armed && this.#match?.final && matchNumber === this.#match.number && !this.#disputed
      && ![mine, lastResult].includes(LAST_RESULT.none) && mine !== lastResult) {
      this.#disputed = true;
      this.#event('G02', { player: sender, mine, theirs: lastResult });
    }
    if (this.#isHost) {
      this.#grants.settle(sender);
      if (this.#arming && !ready) this.#armingFailed([sender]);
    }
  }

  #onStart({ matchNumber, countdown, roster, gameId, options }, slot) {
    if (this.#phase === 'joining') return this.#refuse('in-match');
    const players = idsOf(roster);
    if (!players.includes(HOST) || players.length < 2) return;
    if (!players.includes(this.#self)) return this.#countAbsence(roster);
    this.#absent = 0;
    const plan = { number: matchNumber, gameId, options, players };
    if (countdown === ARMING) {
      if (this.#inMatch || (!this.#ready && this.#arming?.number !== matchNumber)) return;
      this.#setRoster(roster);
      this.#missing = [];
      const before = this.#arming?.number === matchNumber ? this.#arming : { begun: slot, away: false };
      this.#arming = { ...plan, since: slot, begun: before.begun, away: before.away };
      this.#phase = 'arming';
    } else if (countdown >= 1 && countdown <= COUNTDOWN) {
      this.#setRoster(roster);
      this.#schedule({ ...plan, start: slot + countdown * LOBBY_SLOTS });
    } else if (countdown === RUNNING) {
      this.#startIs({ ...plan, options: this.#arming?.options ?? 0, start: slot - options * players.length });
    }
  }

  /** The host has named the start of the running match. */
  #startIs(plan) {
    if (this.#isHost) return;
    const { start } = plan;
    if (!this.#inMatch) {
      this.#event('G01');
      this.#schedule(plan);
    } else if (this.#match.number === plan.number && this.#match.start !== start) {
      this.#match.start = start;
      this.#layouts = [matchLayout(start, plan.players)];
    }
  }

  #onGame({ sender, arrival }, { phase, heard, bits }, slot) {
    if (this.#phase === 'joining') return this.#refuse('in-match');
    const match = this.#match;
    if (match.final || !this.#isPlayer(sender)) return;
    const mine = (heard & bit(this.#self)) !== 0;
    this.#level.mask(sender, mine, slot);
    if (mine) match.heardBy(sender, slot);
    if (phase > GAME_PHASE.left || match.standings[sender].left) return;
    Object.assign(match.standings[sender], { met: true, silent: false });
    match.setStanding(sender, phase, bits);
    match.judge(slot);
    this.#emit({ type: 'heard', sender, phase, bits, at: arrival, heardUs: mine });
  }

  #onLeave(sender, slot) {
    if (sender === HOST && !['match', 'result'].includes(this.#phase)) return this.#end('host-left');
    if (!this.#isPlayer(sender)) return;
    this.#roster &= ~bit(sender);
    this.#level.forget(sender);
    this.#grants.settle(sender);
    if (this.#inMatch) {
      const standing = this.#match.standings[sender];
      if (standing.left) return;
      standing.left = true;
      this.#match.drop(sender);
      this.#match.judge(slot);
      this.#emit({ type: 'lost', player: sender });
      if (this.#match.final && sender === HOST) this.#end('host-left');
    } else if (this.#isHost) this.#armingFailed([]);
  }

  // ---- Lobby --------------------------------------------------------------------

  #enterLobby(layout) {
    this.#layouts = [layout];
    this.#phase = 'lobby';
    this.#onGridSlot = Math.max(this.#onGridSlot, layout.base);
    this.#arming = null;
    this.#clearReady();
    this.#setRoster(this.#roster);
  }

  #setRoster(roster) {
    const slot = this.#now();
    for (const id of idsOf(roster)) {
      if (!(this.#roster & bit(id)) || !this.#peers[id]) this.#peers[id] = newPeer(slot);
    }
    for (const id of idsOf(this.#roster & ~roster)) this.#level.forget(id);
    this.#roster = roster;
  }

  #clearReady() {
    this.#ready = false;
    for (const peer of this.#peers) if (peer) Object.assign(peer, { ready: false, armed: null });
  }

  /** @param {number} slot @param {number|null} [place] this phone's own until now, unless someone else is heard there */
  #joinAgain(slot, place = null) {
    this.#nonce ??= Math.floor(this.#random() * 65536);
    this.#joining = { since: slot, tries: 0, cycleStart: null, slot: null, place, taken: 0 };
    this.#joining.taken = this.#placesOfOthers(this.#roster);
    this.#phase = 'joining';
    this.#self = null;
    this.#ready = false;
    this.#arming = null;
    this.#absent = 0;
    this.#link.sessionId = this.#sessionId;
  }

  /** While joining: the places on a roster, except the one that may still be this phone's. */
  #placesOfOthers(roster) {
    const { place } = this.#joining;
    return place === null ? roster : roster & ~bit(place);
  }

  #askedToJoin({ nonce, version }) {
    if (this.#phase !== 'lobby' || this.#leaving) return;
    if (version !== PROTOCOL_VERSION) {
      this.#event('S05');
      return this.#grants.refuse(nonce, GRANT.version);
    }
    const id = this.#grants.admit(nonce, idsOf(ALL_PLAYERS & ~this.#roster));
    if (id === null) return;
    this.#level.answered();
    this.#level.forget(id);
    this.#setRoster(this.#roster | bit(id));
    this.#peers[id] = newPeer(this.#now());
  }

  // ---- Arming and countdown -----------------------------------------------------

  /** Host: everyone is ready, so ask them to confirm the match. */
  #tryArming(slot) {
    const others = this.#others();
    if (this.#inMatch || !this.#ready || !others.length || !others.every((id) => this.#peers[id].ready)) return;
    this.#matchNumber = (this.#matchNumber % 255) + 1;
    this.#missing = [];
    this.#arming = { number: this.#matchNumber, gameId: this.#gameId, options: 0, players: idsOf(this.#roster), since: slot };
    this.#phase = 'arming';
  }

  #armingFailed(missing) {
    if (!this.#arming) return;
    const { number, players } = this.#arming;
    this.#missing = missing ?? players.filter((id) => id !== HOST && id !== this.#self && this.#peers[id].armed !== number);
    this.#arming = null;
    this.#phase = 'lobby';
    this.#clearReady();
  }

  #schedule({ number, gameId, options, players, start }) {
    if (this.#phase === 'countdown' && this.#match.number === number) {
      if (this.#match.start === start) return;
    } else if (this.#inMatch) return;
    this.#match = new Match({ number, gameId, options, players, start, self: this.#self });
    this.#startAt = this.#link.timeOf(start);
    this.#arming = null;
    this.#net = null;
    this.#disputed = false;
    this.#layouts = [this.#layouts.at(this.#phase === 'countdown' ? 0 : -1), matchLayout(start, players)];
    this.#phase = 'countdown';
    this.#emit({
      type: 'match', matchNumber: number, seed: matchSeed(this.#sessionId, number), gameId, roster: players, self: this.#self,
      options, startAt: this.#startAt,
    });
    if (this.#now() >= start) this.#play();
  }

  /**
   * Armed, but every START of the countdown was missed. A phone that was away meanwhile waits for the host to name the cycle.
   * @returns {number|null} the slot of the GAME frame that showed it
   */
  #startLate({ sender, cycle, expected, exact }) {
    if (this.#phase !== 'arming' || this.#isHost || this.#arming.away) return null;
    const { players, since, begun } = this.#arming;
    const found = findStart({
      lobby: this.#layouts[0], players, sender, cycle, expected, exact,
      earliest: since + (1 + COUNTDOWN) * LOBBY_SLOTS, // the countdown began in the cycle after the last START heard
      latest: begun + (ARMING_CYCLES + COUNTDOWN) * LOBBY_SLOTS,
    });
    if (!found) return null;
    this.#event('G01');
    this.#schedule({ ...this.#arming, start: found.start });
    return found.slot;
  }

  // ---- Match --------------------------------------------------------------------

  #play() {
    this.#phase = 'match';
    this.#level.restart();
    const { start, players } = this.#match;
    for (const id of players) if (id !== this.#self) this.#peers[id].heardSlot = Math.max(this.#peers[id].heardSlot, start, this.#now());
  }

  #passMatch(slot) {
    const match = this.#match;
    for (const player of match.fallenSilent(slot, this.#peers)) {
      this.#event('L03', { player });
      this.#emit({ type: 'lost', player });
    }
    match.judge(slot);
    match.settle(slot, this.#peers);
    const lostTouch = match.loseTouch(slot, this.#peers);
    if (!match.final) return;
    this.#phase = 'result';
    // Going back to the lobby would end the match for others, who may well still hear each other.
    if (lostTouch && this.#isHost && match.others.length > 1 && !this.#leaving) return this.#sayGoodbye('lost-touch');
    if (match.standings[HOST].left) this.#end('host-left');
  }

  /** @param {object} layout of the lobby that follows */
  #returnToLobby(layout) {
    this.#match.close(layout.base);
    this.#beaconOnlyUntil = layout.base + BEACON_ONLY_CYCLES * LOBBY_SLOTS;
    this.#sinceBeacon = Infinity;
    this.#grants.clear();
    this.#level.restart();
    const before = this.#layouts.at(-1);
    this.#enterLobby(layout);
    if (this.#isHost) this.#layouts = [before, layout]; // it knows its return before the slots until then have ended
    for (const id of idsOf(this.#roster)) this.#peers[id].heardSlot = Math.max(this.#peers[id].heardSlot, layout.base);
  }

  // ---- Time ---------------------------------------------------------------------

  #now() {
    return this.#layouts.length ? Math.floor(this.#link.slotAt(this.#link.end)) : 0;
  }

  /** A slot has ended. */
  #pass(slot) {
    if (this.#phase === 'countdown' && slot + 1 >= this.#match.start) this.#play();
    if (this.#phase === 'match') this.#passMatch(slot);
    else if (this.#phase === 'result') {
      // The host may take longer to be sure of its result, and then its first BEACONs may be lost.
      const wait = UNHEARD_CYCLES * (this.#match.players.length + LOBBY_SLOTS);
      if (!this.#isHost && slot - this.#match.finalSlot >= wait) this.#end('host-lost');
    } else if (this.#phase === 'joining') {
      if (slot - this.#joining.since >= JOIN_CYCLES * LOBBY_SLOTS) {
        this.#event('L02');
        this.#end('timeout');
      }
    } else if (this.#phase === 'lobby' || this.#phase === 'arming') this.#passLobby(slot);

    if (this.#isHost && this.#link.unsure && this.#layouts.length) this.#goOnAlone(slot);
    if (this.#leaving && slot >= (this.#leaving.sends ? this.#leaving.until : this.#leaving.last)) this.#end(this.#leaving.reason);
  }

  #passLobby(slot) {
    const lost = this.#others().filter((id) => slot - this.#peers[id].heardSlot >= UNHEARD_CYCLES * LOBBY_SLOTS);
    if (!this.#isHost) {
      if (!lost.includes(HOST)) return;
      this.#event('L03', { player: HOST });
      return this.#end('host-lost');
    }
    if (this.#arming) return;
    for (const id of lost) {
      this.#event('L03', { player: id });
      this.#setRoster(this.#roster & ~bit(id));
      this.#grants.settle(id);
    }
  }

  /** A host that lost the grid waits for any player's frame. With nobody left to send one, its own estimate is the grid. */
  #goOnAlone(slot) {
    const size = this.#layoutAt(slot).players.length;
    if (this.#others().some((id) => slot - this.#peers[id].heardSlot < UNHEARD_CYCLES * size)) return;
    const next = this.#now();
    this.#link.lockTo({ arrival: this.#link.timeOf(next), slot: next, profile: this.#link.profile });
  }

  #shiftTimers(slots) {
    for (const peer of this.#peers) {
      if (!peer) continue;
      peer.heardSlot += slots;
      if (peer.measured) peer.measured.slot += slots;
    }
    if (this.#joining) this.#joining.since += slots;
    if (this.#arming) this.#arming.away = true;
    if (this.#leaving) this.#leaving.until += slots;
    if (this.#inMatch) this.#match.shift(slots);
  }

  // ---- Small questions ----------------------------------------------------------

  get #isHost() {
    return this.#self === HOST;
  }

  /** From the moment its start is known until the lobby after it. */
  get #inMatch() {
    return ['countdown', 'match', 'result'].includes(this.#phase);
  }

  #players() {
    return this.#inMatch ? this.#match.players : idsOf(this.#roster);
  }

  #others() {
    return this.#players().filter((id) => id !== this.#self);
  }

  #isPlayer(id) {
    return this.#players().includes(id);
  }

  #maskOf(ids) {
    return ids.reduce((mask, id) => mask | bit(id), 0);
  }

  #snrAge(id) {
    return (id === HOST ? HOST_SNR_CYCLES : SNR_CYCLES) * LOBBY_SLOTS;
  }

  #layoutAt(slot) {
    return this.#layouts.findLast(({ base }) => base <= slot) ?? this.#layouts[0];
  }

  #ownsMatchSlot(slot) {
    if (!this.#inMatch || this.#match.final) return false;
    const layout = this.#layoutAt(slot);
    return layout.kind === 'match' && playerAt(layout, slot) === this.#self;
  }

  // ---- To the page --------------------------------------------------------------

  /** Codes about another session or a mix-up go out once in a session; the others each time they happen. */
  #event(code, detail = null) {
    if (['P04', 'L04', 'S05'].includes(code)) {
      const key = code + JSON.stringify(detail);
      if (this.#events.has(key)) return;
      this.#events.add(key);
    }
    this.#emit({ type: 'event', code, detail });
  }

  #tooWeak = false;

  /** Sends out what has changed. */
  #update() {
    const tooWeak = this.#level?.tooWeak ?? false;
    if (tooWeak && !this.#tooWeak) this.#event('P03');
    this.#tooWeak = tooWeak;

    if (this.#inMatch) {
      const startAt = this.#link.timeOf(this.#match.start);
      if (Math.round(startAt) !== Math.round(this.#startAt)) {
        this.#startAt = startAt;
        this.#emit({ type: 'clock', startAt });
      }
    }

    const state = this.#state();
    const shown = JSON.stringify(state);
    if (shown === this.#shown) return;
    this.#shown = shown;
    this.#emit({ type: 'state', state });
  }

  #state() {
    const { result = null, final = false, number = null } = this.#match ?? {};
    const countdown = this.#phase === 'countdown'
      ? Math.max(1, Math.min(COUNTDOWN, Math.ceil((this.#match.start - this.#now()) / LOBBY_SLOTS))) : null;
    return {
      phase: this.#phase,
      code: this.#sessionId === null ? null : sessionCode(this.#sessionId),
      profile: this.#link?.profile?.name ?? null,
      self: this.#self,
      isHost: this.#isHost,
      gameId: this.#gameId,
      levelDb: this.#level?.db ?? null,
      tooWeak: this.#tooWeak,
      unsure: this.#layouts.length > 0 && this.#link.unsure,
      players: this.#players().map((id) => this.#playerState(id)),
      countdown,
      matchNumber: this.#arming?.number ?? number,
      missing: this.#missing,
      result: result && { ...result, final },
      ended: this.#ended,
    };
  }

  #playerState(id) {
    const self = id === this.#self;
    const { snrDb = null, heardAtDb = null, ready, armed } = this.#peers[id] ?? {};
    const standing = this.#inMatch ? this.#match.standings[id] : null;
    return {
      id, self, host: id === HOST,
      ready: self ? this.#ready : Boolean(ready),
      armed: this.#arming !== null && (self ? this.#ready : armed === this.#arming.number),
      snrDb: self || snrDb === null ? null : Math.round(snrDb),
      heardAtDb: self ? null : heardAtDb,
      lost: Boolean(standing?.left || standing?.silent),
    };
  }
}
